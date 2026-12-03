import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FollowingEntry, FollowingSyncPage, SocialAccount, WorkflowRecord } from '@fast-social/contracts';

type SyncedUser = FollowingSyncPage['users'][number];
type RelationshipObservation = { at: string; previous?: StoredFollowingEntry };

export class FollowingRepository {
  private readonly db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    // Recover interrupted work without resending a social action.
    for (const entry of this.all()) {
      if (entry.status !== 'pending' && entry.summaryStatus !== 'running') continue;
      if (entry.status === 'pending') { entry.status = 'uncertain'; entry.error = '服务中断，请先刷新核对关注关系'; }
      if (entry.summaryStatus === 'running') entry.summaryStatus = 'pending';
      this.save(entry);
    }
    this.importHistory();
  }
  all(): StoredFollowingEntry[] { return (this.db.prepare('SELECT value FROM following_users ORDER BY rowid DESC').all() as {value:string}[]).map(row => JSON.parse(row.value)); }
  list(actorId: string, search = ''): StoredFollowingEntry[] {
    const q = search.trim().toLowerCase();
    const rows = this.db.prepare('SELECT value FROM following_users WHERE actor_id=? ORDER BY rowid DESC').all(actorId) as { value: string }[];
    return rows.map(row => JSON.parse(row.value) as StoredFollowingEntry)
      .filter(row => !q || [row.user.name, row.user.username, row.user.bio, row.summary].join('\n').toLowerCase().includes(q));
  }
  listVisible(actorId: string, search = ''): StoredFollowingEntry[] {
    const deleted = this.deletedKeys(actorId);
    return this.list(actorId, search).filter(row => !tombstoneKeys(row.user).some(key => deleted.has(key)));
  }
  get(actorId: string, id: string): StoredFollowingEntry | undefined {
    const row = this.db.prepare('SELECT value FROM following_users WHERE actor_id=? AND id=?').get(actorId, id) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as StoredFollowingEntry : undefined;
  }
  find(actorId: string, user: Pick<SocialAccount, 'id' | 'username'>): StoredFollowingEntry | undefined {
    if (user.id) {
      const known = this.db.prepare("SELECT value FROM following_users WHERE actor_id=? AND target_id=? AND target_id<>''")
        .get(actorId, user.id) as { value: string } | undefined;
      if (known) return JSON.parse(known.value) as StoredFollowingEntry;
    }
    const match = (user.id
      ? this.db.prepare("SELECT value FROM following_users WHERE actor_id=? AND target_id='' AND username=? COLLATE NOCASE ORDER BY rowid DESC LIMIT 1")
      : this.db.prepare('SELECT value FROM following_users WHERE actor_id=? AND username=? COLLATE NOCASE ORDER BY rowid DESC LIMIT 1'))
      .get(actorId, user.username) as { value: string } | undefined;
    return match ? JSON.parse(match.value) as StoredFollowingEntry : undefined;
  }
  create(actorId: string, user: SocialAccount, source: FollowingEntry['source']): StoredFollowingEntry {
    return { id: randomUUID(), actorId, user, source, status: 'uncertain', followedBy: null, followedAt: null, checkedAt: null,
      updatedAt: new Date().toISOString(), error: null, summary: '', summaryStatus: source === 'sync' ? 'none' : 'pending', summaryError: null, summaryUpdatedAt: null };
  }
  save(entry: StoredFollowingEntry, observation?: RelationshipObservation): StoredFollowingEntry {
    // Store the time Fast Social first confirmed a local relationship, not its creation time on X.
    const confirmed = entry.status === 'following' || (entry.status === 'not_following' && entry.followedBy === true);
    if (observation && !entry.relationshipRecordedAt) {
      const previous = observation.previous;
      // A legacy synced row already recorded a confirmed relation at its saved local timestamp.
      // Keep that timestamp even if the latest manual check finds the relation no longer exists.
      const previouslySynced = previous?.source === 'sync' && Number.isFinite(Date.parse(previous.updatedAt))
        ? previous.updatedAt : undefined;
      if (confirmed || previouslySynced) {
        const first = previouslySynced ?? observation.at;
        const relationshipRecordedAt = entry.followedAt && Date.parse(entry.followedAt) < Date.parse(first) ? entry.followedAt : first;
        entry = { ...entry, relationshipRecordedAt };
      }
    }
    this.db.prepare('INSERT INTO following_users(id,actor_id,target_id,username,value) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET target_id=excluded.target_id,username=excluded.username,value=excluded.value')
      .run(entry.id, entry.actorId, entry.user.id, entry.user.username, JSON.stringify(entry));
    return entry;
  }
  removeUnsent(id: string): void { this.db.prepare('DELETE FROM following_users WHERE id=?').run(id); }

  readSetting<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as T : undefined;
  }

  writeSetting(key: string, value: unknown): void {
    this.db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, JSON.stringify(value));
  }

  saveScanPage(scanId: string, index: number, users: SyncedUser[], saveState: () => void): void {
    this.transaction(() => {
      this.writeSetting(`${scanPrefix(scanId)}${String(index).padStart(10, '0')}`, { direction: 'following', users });
      saveState();
    });
  }

  followingPageCount(scanId: string): number {
    const row = this.db.prepare(`SELECT count(*) AS pages FROM settings
      WHERE key GLOB ? AND json_extract(value, '$.direction') = 'following'`).get(`${scanPrefix(scanId)}*`) as { pages: number };
    return row.pages;
  }

  private scanUsers(scanId: string): Map<string, SyncedUser> {
    const rows = this.db.prepare(`SELECT value FROM settings
      WHERE key GLOB ? AND json_extract(value, '$.direction') = 'following' ORDER BY key`).all(`${scanPrefix(scanId)}*`) as { value: string }[];
    const users = new Map<string, SyncedUser>();
    for (const row of rows) {
      const page = JSON.parse(row.value) as { users: SyncedUser[] };
      for (const user of page.users) {
        const previous = users.get(user.id);
        users.set(user.id, {
          ...preserveKnownBlueVerification(user, previous),
          followedBy: relationEvidence(user.followedBy) ?? previous?.followedBy,
        });
      }
    }
    return users;
  }

  discardScan(scanId: string | undefined, saveState: () => void): void {
    this.transaction(() => {
      if (scanId) this.clearScanPages(scanId);
      saveState();
    });
  }

  isDeleted(actorId: string, user: Pick<SocialAccount, 'id' | 'username'>): boolean {
    const deleted = this.deletedKeys(actorId);
    return tombstoneKeys(user).some(key => deleted.has(key));
  }

  deleteRecord(entry: StoredFollowingEntry): void {
    this.transaction(() => {
      const deleted = this.deletedKeys(entry.actorId);
      deleted.add(followingTargetKey(entry.user));
      this.writeSetting(deletedKey(entry.actorId), [...deleted]);
      this.db.prepare('DELETE FROM following_users WHERE id=? AND actor_id=?').run(entry.id, entry.actorId);
    });
  }

  restoreAndSave(entry: StoredFollowingEntry, observation: RelationshipObservation): StoredFollowingEntry {
    return this.transaction(() => {
      const deleted = this.deletedKeys(entry.actorId);
      const size = deleted.size;
      for (const key of tombstoneKeys(entry.user)) deleted.delete(key);
      if (size !== deleted.size) this.writeSetting(deletedKey(entry.actorId), [...deleted]);
      return this.save(entry, observation);
    });
  }

  /** Commit the complete Following list and its checkpoint as a single local write. */
  commitSync(actorId: string, scanId: string, now: string, changes: string[], finish: () => void): void {
    this.transaction(() => {
      const followed = this.scanUsers(scanId);
      const deleted = this.deletedKeys(actorId);
      const existing = this.list(actorId);
      const byId = new Map(existing.filter(row => row.user.id).map(row => [row.user.id, row]));
      const unresolved = new Map(existing.filter(row => !row.user.id).map(row => [row.user.username.toLowerCase(), row]));
      const protectedTargets = new Set(changes);
      const seen = new Set<string>();
      for (const [id, { followedBy, ...user }] of followed) {
        if (id === actorId || tombstoneKeys(user).some(key => deleted.has(key))) continue;
        const handle = user.username.toLowerCase();
        const old = byId.get(id) ?? unresolved.get(handle);
        if (old && !old.user.id) unresolved.delete(handle);
        if (old) seen.add(old.id);
        if (tombstoneKeys(user).some(key => protectedTargets.has(key)) || (old && preserveUncertain(old))) continue;
        const entry = old ?? this.create(actorId, user, 'sync');
        this.save({
          ...entry,
          user: preserveKnownBlueVerification(user, old?.user),
          status: 'following',
          followedBy: relationEvidence(followedBy) ?? (old?.status === 'following' ? old.followedBy : null),
          automationOptOut: isAutomationOptOut(entry),
          checkedAt: now,
          updatedAt: old?.updatedAt ?? now,
          error: null,
        }, { at: now, previous: old });
      }
      for (const entry of existing) {
        if (seen.has(entry.id) || !entry.user.id || preserveUncertain(entry)
          || tombstoneKeys(entry.user).some(key => protectedTargets.has(key))) continue;
        this.save({
          ...entry,
          status: 'not_following',
          automationOptOut: isAutomationOptOut(entry),
          checkedAt: now,
          error: null,
        });
      }
      this.clearScanPages(scanId);
      finish();
    });
  }

  private deletedKeys(actorId: string): Set<string> {
    return new Set(this.readSetting<string[]>(deletedKey(actorId)) ?? []);
  }

  private clearScanPages(scanId: string): void {
    this.db.prepare('DELETE FROM settings WHERE key GLOB ?').run(`${scanPrefix(scanId)}*`);
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private importHistory(): void {
    if (this.db.prepare("SELECT key FROM settings WHERE key='following_history_v1'").get()) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const records = this.db.prepare('SELECT value FROM workflow_records').all() as {value:string}[];
      for (const row of records) {
        const record = JSON.parse(row.value) as WorkflowRecord;
        if (!record.accountId || !record.actions.some(a => a.type === 'follow' && ['done', 'uncertain'].includes(a.status) && a.result !== '跳过当前账号')) continue;
        const owner = this.db.prepare('SELECT actor_id FROM managed_accounts WHERE id=?').get(record.accountId) as {actor_id:string} | undefined;
        if (!owner?.actor_id) continue;
        const user = { id: record.resume?.userId ?? '', username: record.post.author.replace(/^@/, ''), name: record.post.author, bio: '', fetchedAt: '' };
        if (this.isDeleted(owner.actor_id, user) || this.find(owner.actor_id, user)) continue;
        const entry = this.create(owner.actor_id, user, 'history');
        entry.followedAt = record.actions.some(a => a.type === 'follow' && a.status === 'done') ? record.createdAt : null;
        entry.error = '历史关注记录，等待核对当前关系';
        this.save(entry);
      }
      this.db.prepare("INSERT INTO settings VALUES ('following_history_v1','true')").run();
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}

export type StoredFollowingEntry = FollowingEntry & { automationOptOut?: boolean };

export function isAutomationOptOut(entry: StoredFollowingEntry): boolean {
  // Existing rows used `not_following` as their opt-out; losing membership in a sync does not opt out.
  return entry.automationOptOut ?? (entry.status === 'not_following' && entry.source !== 'sync');
}

export function preserveKnownBlueVerification<T extends SocialAccount>(user: T, previous?: SocialAccount): T {
  if (typeof user.blueVerified !== 'boolean' && user.id && previous?.id === user.id && typeof previous.blueVerified === 'boolean') {
    return { ...user, blueVerified: previous.blueVerified };
  }
  return user;
}

function relationEvidence(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function preserveUncertain(entry: StoredFollowingEntry): boolean {
  return entry.status === 'pending' || (entry.status === 'uncertain' && entry.source !== 'history');
}

const deletedKey = (actorId: string) => `following_deleted_v1:${actorId}`;
const scanPrefix = (scanId: string) => `following_sync_page_v1:${scanId}:`;

function tombstoneKeys(user: Pick<SocialAccount, 'id' | 'username'>): string[] {
  const handle = `username:${user.username.replace(/^@/, '').toLowerCase()}`;
  return user.id ? [`id:${user.id}`, handle] : [handle];
}

export function followingTargetKey(user: Pick<SocialAccount, 'id' | 'username'>): string {
  return user.id ? `id:${user.id}` : `username:${user.username.replace(/^@/, '').toLowerCase()}`;
}
