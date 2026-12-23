import { createHash, randomUUID } from 'node:crypto';
import type { FollowingSyncPage, FollowingSyncProgress, FollowingSyncStatus, SocialAccount } from '@fast-social/contracts';
import { withQueuedXRequests, withXRequestGuard } from '../adapters/x/request-queue.ts';
import { AccountRequestLimitError } from '../configuration/request-limits.ts';
import { ValidationError } from '../http/validation.ts';
import { errorDetails, trace, withTrace } from '../observability/trace.ts';
import type { SettingsRepository } from '../repositories/settings-repository.ts';
import { followingTargetKey, type FollowingRepository } from './repository.ts';

export const FOLLOWING_SYNC_INTERVAL_MS = 3 * 60 * 60_000;
export const FOLLOWING_SYNC_BATCH_PAGES = 5;
const CHECK_SCHEDULE_MS = 15_000;

export type FollowingPageReader = (
  accountId: string, actorId: string, cursor?: string,
) => Promise<FollowingSyncPage>;

type Scan = FollowingSyncProgress & {
  id: string;
  credential: string;
  cursor: string | null;
  visited: string[];
  changedTargets: string[];
};

type State = {
  accountId: string;
  enabled: boolean;
  status: FollowingSyncStatus['status'];
  lastCompletedAt: string | null;
  scheduledAt: number | null;
  retryNotBefore: number;
  pages: number;
  error: string | null;
  revision: number;
  scan: Scan | null;
  completedProgress: FollowingSyncProgress | null;
};

type StoredScan = Omit<Scan, keyof FollowingSyncProgress> & Partial<FollowingSyncProgress> & {
  direction?: 'following' | 'followers' | 'complete';
  pageCount?: number;
};

type StoredProgress = Pick<FollowingSyncProgress, 'followingPages'> & Partial<Pick<FollowingSyncProgress, 'complete'>> & {
  direction?: 'following' | 'followers' | 'complete';
};

type StoredState = Omit<State, 'retryNotBefore' | 'scan' | 'completedProgress'> & {
  retryNotBefore?: number;
  cooldownUntil?: number;
  scan: StoredScan | null;
  completedProgress?: StoredProgress | null;
};

class InvalidRelationPage extends Error {}

export class FollowingSync {
  private active = new Map<string, Promise<void>>();
  private legacyCounts = new Map<string, { scanId: string; pageCount: number; followingPages: number }>();
  private timer?: ReturnType<typeof setInterval>;
  private stopping = false;
  private readonly repo: FollowingRepository;
  private readonly settings: SettingsRepository;
  private readonly identity: (accountId: string) => string;
  private readonly commitLock: (actorId: string, work: () => Promise<void>) => Promise<void>;
  private readonly fetchPage?: FollowingPageReader;
  private readonly now: () => number;

  constructor(
    repo: FollowingRepository,
    settings: SettingsRepository,
    identity: (accountId: string) => string,
    commitLock: (actorId: string, work: () => Promise<void>) => Promise<void>,
    fetchPage?: FollowingPageReader,
    now: () => number = Date.now,
  ) {
    this.repo = repo;
    this.settings = settings;
    this.identity = identity;
    this.commitLock = commitLock;
    this.fetchPage = fetchPage;
    this.now = now;
  }

  status(actorId: string, accountId: string): FollowingSyncStatus {
    const state = this.state(actorId, accountId);
    return {
      enabled: state.enabled,
      status: state.status,
      lastCompletedAt: state.lastCompletedAt,
      nextRunAt: state.scheduledAt === null ? null : new Date(state.scheduledAt).toISOString(),
      pages: state.pages,
      error: state.error,
      progress: state.status === 'done' ? state.completedProgress
        : state.status !== 'idle' && state.scan ? scanProgress(state.scan) : null,
    };
  }

  configure(actorId: string, accountId: string, enabled: boolean): FollowingSyncStatus {
    this.ensureAvailable();
    if (enabled) this.credential(actorId, accountId);
    const state = this.state(actorId, accountId);
    if (state.enabled === enabled) return this.status(actorId, accountId);

    state.enabled = enabled;
    this.scheduleNext(state);
    if (!enabled && this.active.has(actorId)) {
      state.revision++;
      state.status = state.scan?.followingPages ? 'partial' : 'idle';
      state.error = null;
    }
    this.save(actorId, state);
    return this.status(actorId, accountId);
  }

  run(actorId: string, accountId: string, fromStart = false): FollowingSyncStatus {
    this.ensureAvailable();
    if (this.active.has(actorId)) {
      if (fromStart) throw new ValidationError('关注同步正在运行，请等待本批完成后再从头执行');
      return this.status(actorId, accountId);
    }
    const state = this.state(actorId, accountId);
    if (state.retryNotBefore > this.now()) {
      const time = new Intl.DateTimeFormat('zh-CN', {
        timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
      }).format(state.retryNotBefore);
      throw new ValidationError(`关注同步受 X 限流或账号读取额度限制，请在北京时间 ${time} 后继续`);
    }
    const credential = this.credential(actorId, accountId);
    if (fromStart) this.settings.configuration.requestLimits.assertAvailable(accountId, 'profile');
    const replaceScan = fromStart || !state.scan || state.scan.credential !== credential;
    const oldScanId = state.scan?.id;
    if (replaceScan) {
      state.scan = {
        id: randomUUID(), credential, complete: false, cursor: null, visited: [], followingPages: 0, changedTargets: [],
      };
    }
    const revision = ++state.revision;
    state.pages = 0;
    state.status = 'running';
    state.error = null;
    this.scheduleNext(state);
    if (replaceScan) this.repo.discardScan(oldScanId, () => this.save(actorId, state));
    else this.save(actorId, state);

    // Defer execution until the active lock is visible to repeated manual clicks and the scheduler.
    const work = withTrace({ accountId, actorId, job: 'following-sync', jobId: state.scan!.id }, () =>
      Promise.resolve().then(() => this.readBatch(actorId, accountId, revision, credential)).finally(() => this.active.delete(actorId)));
    this.active.set(actorId, work);
    return this.status(actorId, accountId);
  }

  relationChanged(actorId: string, target: Pick<SocialAccount, 'id' | 'username'>): void {
    const stored = this.repo.readSetting<StoredState>(stateKey(actorId));
    const state = stored && this.normalizeState(actorId, stored);
    if (!state?.scan) return;
    // A scan spanning multiple batches must distinguish newer changes on individual targets.
    const key = followingTargetKey(target);
    if (state.scan.changedTargets.includes(key)) return;
    state.scan.changedTargets.push(key);
    this.save(actorId, state);
  }

  start(): void {
    if (this.timer || !this.fetchPage || this.stopping) return;
    this.timer = setInterval(() => this.tick(), CHECK_SCHEDULE_MS);
    this.timer.unref();
    this.tick();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    clearInterval(this.timer);
    await Promise.allSettled(this.active.values());
  }

  private tick(): void {
    for (const account of this.settings.configuration.accounts()) {
      if (!account.actorId || !account.cookieConfigured || account.status === 'invalid' || this.active.has(account.actorId)) continue;
      const state = this.state(account.actorId, account.id);
      if (!state.enabled || state.scheduledAt === null || Math.max(state.scheduledAt, state.retryNotBefore) > this.now()) continue;
      try {
        this.run(account.actorId, account.id);
      } catch (error) {
        state.status = 'failed';
        state.error = message(error);
        this.scheduleNext(state);
        this.save(account.actorId, state);
      }
    }
  }

  private async readBatch(actorId: string, accountId: string, revision: number, credential: string): Promise<void> {
    const current = () => {
      this.ensureAvailable();
      const state = this.state(actorId, accountId);
      if (state.revision !== revision || !state.scan) throw new ValidationError('关注同步已停止或关系已变化');
      if (this.credential(actorId, accountId) !== credential) throw new ValidationError('账号凭证已更新，请重新同步');
      return { state, scan: state.scan };
    };

    try {
      await withQueuedXRequests(() => withXRequestGuard(() => current(), async () => {
        for (let attempt = 0; attempt < FOLLOWING_SYNC_BATCH_PAGES; attempt++) {
          const { scan } = current();
          if (scan.complete) break;
          const page = await this.fetchPage!(accountId, actorId, scan.cursor ?? undefined);
          const latest = current();
          verifyPage(page);
          if (page.nextCursor !== null && scan.visited.includes(page.nextCursor)) {
            throw new InvalidRelationPage('X 返回了重复的关注列表游标，本轮结果未提交');
          }

          const next = latest.scan;
          if (page.nextCursor === null) {
            next.complete = true;
            next.cursor = null;
            next.visited = [];
          } else {
            next.cursor = page.nextCursor;
            next.visited.push(page.nextCursor);
          }
          next.followingPages++;
          latest.state.pages++;
          this.repo.saveScanPage(next.id, next.followingPages, page.users, () => this.save(actorId, latest.state));
        }
      }));

      const { state, scan } = current();
      if (!scan.complete) {
        state.status = 'partial';
        this.scheduleNext(state);
        this.save(actorId, state);
        trace('following.sync.partial', '本批关注同步已保存续页', { pages: state.pages, nextRunAt: state.scheduledAt });
        return;
      }

      await this.commitLock(actorId, async () => {
        const latest = current();
        const completedAt = new Date(this.now()).toISOString();
        latest.state.status = 'done';
        latest.state.lastCompletedAt = completedAt;
        latest.state.completedProgress = scanProgress(latest.scan);
        latest.state.scan = null;
        this.scheduleNext(latest.state);
        this.repo.commitSync(actorId, latest.scan.id, completedAt, latest.scan.changedTargets, () => this.save(actorId, latest.state));
        trace('following.sync.done', '关注列表已同步', { pages: latest.scan.followingPages });
      });
    } catch (error) {
      const state = this.state(actorId, accountId);
      const retryAt = retryTime(error, this.now());
      if (state.revision !== revision) {
        // Switching off a plan cannot discard a throttle from a request already sent.
        if (retryAt > state.retryNotBefore) {
          state.retryNotBefore = retryAt;
          if (state.scheduledAt !== null) state.scheduledAt = Math.max(state.scheduledAt, retryAt);
          this.save(actorId, state);
        }
        return;
      }
      state.status = this.stopping ? state.scan?.followingPages ? 'partial' : 'idle' : 'failed';
      state.error = this.stopping ? null : message(error);
      state.retryNotBefore = Math.max(state.retryNotBefore, retryAt);
      this.scheduleNext(state);
      // Bad cursors and invalid pages cannot be resumed indefinitely; leave the last published list intact.
      if (error instanceof InvalidRelationPage || (statusCode(error) === 400 && state.scan?.cursor)) {
        const scanId = state.scan?.id;
        state.scan = null;
        this.repo.discardScan(scanId, () => this.save(actorId, state));
      } else {
        this.save(actorId, state);
      }
      if (!this.stopping) trace('following.sync.error', '关注同步失败，保留已发布记录', { error: errorDetails(error) });
    }
  }

  private credential(actorId: string, accountId: string): string {
    const cookie = this.settings.getX().cookies.find(item => item.id === accountId);
    if (!cookie?.enabled || !cookie.cookie?.trim() || cookie.status === 'invalid' || this.identity(accountId) !== actorId) {
      throw new ValidationError('该账号的 X Cookie 或账号身份已变化，请检查账号设置');
    }
    return createHash('sha256').update(accountId).update('\0').update(cookie.cookie).digest('hex');
  }

  private ensureAvailable(): void {
    if (this.stopping) throw new ValidationError('服务正在停止');
    if (!this.fetchPage) throw new ValidationError('当前服务尚未启用关注同步');
  }

  private state(actorId: string, accountId: string): State {
    const saved = this.repo.readSetting<StoredState>(stateKey(actorId));
    const previous = saved && this.normalizeState(actorId, saved);
    if (previous?.accountId !== accountId) return {
      accountId, enabled: false, status: 'idle', lastCompletedAt: previous?.lastCompletedAt ?? null, scheduledAt: null,
      retryNotBefore: previous?.retryNotBefore ?? 0, error: null, pages: 0, revision: previous?.revision ?? 0, scan: previous?.scan ?? null,
      completedProgress: null,
    };
    if (previous.status === 'running' && !this.active.has(actorId)) {
      previous.status = previous.scan?.followingPages ? 'partial' : 'idle';
    }
    return previous;
  }

  private normalizeState(actorId: string, stored: StoredState): State {
    const { cooldownUntil, retryNotBefore, scan, completedProgress, ...rest } = stored;
    const restoredScan = this.restoreScanProgress(actorId, scan);
    // Old state combined scheduling and retry backoff; only a genuine rate-limit failure keeps that wait.
    const knownRateLimit = rest.status === 'failed' && rest.error !== null
      && (/^X 关注关系读取已限流/.test(rest.error) || (/^账号「/.test(rest.error) && /每日额度已用尽|已禁止.+每日额度/.test(rest.error)));
    // This exact obsolete failure can now resume directly at the local publish step.
    const obsoleteFollowerFailure = rest.status === 'failed' && scan?.direction === 'followers' && restoredScan?.complete
      && /^X 网页请求 Followers 失败（404）(?:；|$)/.test(rest.error ?? '');
    return {
      ...rest,
      ...(obsoleteFollowerFailure ? { status: 'partial', error: null } : {}),
      retryNotBefore: retryNotBefore ?? (knownRateLimit ? cooldownUntil ?? 0 : 0),
      scan: restoredScan,
      completedProgress: completedProgress ? {
        followingPages: completedProgress.followingPages,
        complete: completedProgress.complete ?? completedProgress.direction === 'complete',
      } : null,
    };
  }

  private restoreScanProgress(actorId: string, scan: StoredScan | null): Scan | null {
    if (!scan) {
      this.legacyCounts.delete(actorId);
      return null;
    }
    let followingPages = scan.followingPages;
    if (followingPages !== undefined) {
      this.legacyCounts.delete(actorId);
    } else {
      // Older checkpoints only recorded the total. Derive the outbound count once
      // without materializing user profiles; the next normal write persists it.
      const pageCount = scan.pageCount ?? 0;
      const cached = this.legacyCounts.get(actorId);
      if (cached?.scanId === scan.id && cached.pageCount === pageCount) followingPages = cached.followingPages;
      else {
        followingPages = pageCount > 0 ? this.repo.followingPageCount(scan.id) : 0;
        this.legacyCounts.set(actorId, { scanId: scan.id, pageCount, followingPages });
      }
    }
    // Once the old scan reached Followers, its Following pages already contain a complete list.
    // Never resume the inbound cursor or infer inbound flags from those older pages.
    const inboundStage = scan.direction === 'followers' || scan.direction === 'complete';
    return {
      id: scan.id, credential: scan.credential, followingPages,
      complete: scan.complete ?? (inboundStage && followingPages > 0),
      cursor: inboundStage ? null : scan.cursor,
      visited: inboundStage ? [] : scan.visited,
      changedTargets: scan.changedTargets,
    };
  }

  private scheduleNext(state: State): void {
    state.scheduledAt = state.enabled ? Math.max(this.now() + FOLLOWING_SYNC_INTERVAL_MS, state.retryNotBefore) : null;
  }

  private save(actorId: string, state: State): void {
    this.repo.writeSetting(stateKey(actorId), state);
  }
}

const stateKey = (actorId: string) => `following_sync_v1:${actorId}`;

function verifyPage(page: FollowingSyncPage): void {
  if (!page || !Array.isArray(page.users) || page.users.some(user => !user || !/^\d+$/.test(user.id) || !/^[A-Za-z0-9_]{1,15}$/.test(user.username))
    || (page.nextCursor !== null && (typeof page.nextCursor !== 'string' || !page.nextCursor.trim()))) {
    throw new InvalidRelationPage('X 返回了无效的关注列表，本轮结果未提交');
  }
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

function statusCode(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const result = (error as { status?: number; statusCode?: number }).status ?? (error as { statusCode?: number }).statusCode;
  return typeof result === 'number' ? result : undefined;
}

function retryTime(error: unknown, now: number): number {
  let retryAt: unknown;
  if (error instanceof AccountRequestLimitError) retryAt = Date.parse(error.resetsAt);
  else if (statusCode(error) === 429) retryAt = (error as { retryAt?: unknown }).retryAt;
  else return 0;
  return typeof retryAt === 'number' && Number.isFinite(retryAt) && retryAt > now && retryAt <= 8.64e15
    ? retryAt : now + FOLLOWING_SYNC_INTERVAL_MS;
}

function scanProgress({ complete, followingPages }: Scan): FollowingSyncProgress {
  return { complete, followingPages };
}
