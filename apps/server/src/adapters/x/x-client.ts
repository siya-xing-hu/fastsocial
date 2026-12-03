import type { SettingsRepository } from "../../repositories/settings-repository.ts";
import type { StoredXCookie } from "../../repositories/settings-repository.ts";
import { X_FEATURES, X_OPERATIONS, X_WEB_BEARER_TOKEN, X_WEB_USER_AGENT } from "./x-operations.ts";
import { parseXTimeline, parseXUserId, parseXAccount, parseXTimelinePage, parseXHomeTimeline, parseXFollowingPage } from "./x-parser.ts";
import type { FollowingSyncPage, SocialPost, SocialAccount, TimelinePage } from "@fast-social/contracts";
import { AccountRequestLimitError } from '../../configuration/request-limits.ts';
import { withXRequestGuard, type XRequestQueue } from './request-queue.ts';

export type FetchLike = typeof fetch;
export type RandomLike = () => number;

const X_AUTH_ERROR_CODES = new Set([32, 89, 99, 215, 353]);

class XAuthenticationError extends Error {}

export class XRelationshipRateLimitError extends Error {
  readonly status = 429;
  readonly retryAt: number | null;
  constructor(retryAt: number | null) {
    super('X 关注关系读取已限流，暂停本次同步');
    this.retryAt = retryAt;
  }
}

export class XClient {
  private readonly settings: SettingsRepository;
  private readonly fetchImpl: FetchLike;
  private readonly random: RandomLike;
  private readonly requests: XRequestQueue;

  constructor(
    settings: SettingsRepository,
    requests: XRequestQueue,
    fetchImpl: FetchLike = fetch,
    random: RandomLike = Math.random,
  ) {
    this.settings = settings;
    this.requests = requests;
    this.fetchImpl = fetchImpl;
    this.random = random;
  }

  async fetchRecentPosts(username: string, cookieId?: string): Promise<SocialPost[]> {
    const user = username.trim().replace(/^@/, "");
    if (!user) throw new Error("请填写 X 用户名");

    return this.withCookie((cookie, id) => this.fetchWithCookie(user, cookie, id), cookieId);
  }

  async fetchHomePosts(accountId: string): Promise<SocialPost[]> {
    if (!accountId.trim()) throw new Error("请选择要测试的账号");
    return this.withCookie(async (cookie, id) => parseXHomeTimeline(await this.graphql(
      cookie, X_OPERATIONS.homeTimeline,
      { count: 20, includePromotedContent: false, withCommunity: true, seenTweetIds: [] },
      "https://x.com/home", id,
    )), accountId);
  }

  async fetchAccount(username: string, cookieId?: string): Promise<SocialAccount> {
    const user = username.trim().replace(/^@/, '');
    return this.withCookie(async (cookie, id) => parseXAccount(await this.graphql(cookie,
      X_OPERATIONS.userByScreenName, { screen_name: user, withGrokTranslatedBio: true },
      `https://x.com/${encodeURIComponent(user)}`, id), user), cookieId);
  }

  async fetchTimelinePage(account: SocialAccount, cursor?: string, surface: "posts" | "replies" = "posts", cookieId?: string): Promise<TimelinePage> {
    return this.withCookie(async (cookie, id) => parseXTimelinePage(await this.graphql(cookie,
      surface === "replies" ? X_OPERATIONS.userReplies : X_OPERATIONS.userTweets, {
        userId: account.id, count: 40, includePromotedContent: false,
        withCommunity: true, withVoice: true, withQuickPromoteEligibilityTweetFields: false, ...(cursor ? { cursor } : {}),
      }, `https://x.com/${encodeURIComponent(account.username)}${surface === 'replies' ? '/with_replies' : ''}`, id), account.username), cookieId);
  }

  async fetchFollowingPage(accountId: string, actorId: string, cursor?: string): Promise<FollowingSyncPage> {
    const account = this.settings.configuration.accounts().find(item => item.id === accountId);
    if (!account || account.actorId !== actorId || !/^\d+$/.test(actorId)) throw new Error('执行账号身份已变化，无法同步关注关系');
    const referer = `https://x.com/${encodeURIComponent(account.username)}/following`;
    return this.withCookie(async (cookie, id) => {
      const payload = await this.graphql(cookie, X_OPERATIONS.following, {
        userId: actorId,
        count: 20,
        includePromotedContent: false,
        withGrokTranslatedBio: true,
        ...(cursor ? { cursor } : {}),
      }, referer, id);
      return parseXFollowingPage(payload, actorId);
    }, accountId);
  }

  private async withCookie<T>(action: (cookie: string, accountId: string) => Promise<T>, cookieId?: string): Promise<T> {
    const candidates = this.cookieCandidates(cookieId).slice(0, cookieId ? 1 : 2);
    if (!cookieId && candidates.length === 1) candidates.push(candidates[0]!);
    let lastError: unknown;
    for (const entry of candidates) {
      const storedCookie = entry.cookie ?? '';
      try {
        const result = await withXRequestGuard(
          () => assertCurrentXCookie(this.settings, entry.id, storedCookie, entry.enabled),
          () => action(storedCookie.trim(), entry.id),
        );
        this.settings.updateXCookieStatus(entry.id, storedCookie, 'valid');
        return result;
      } catch (error) {
        if (error instanceof AccountRequestLimitError) throw error;
        lastError = error;
        if (error instanceof XAuthenticationError) {
          this.settings.updateXCookieStatus(entry.id, storedCookie, 'invalid', error.message);
          if (candidates[1]?.id === entry.id) break;
        }
      }
    }
    if (lastError instanceof XAuthenticationError) {
      throw new Error(`X Cookie 认证失败：${lastError.message}`);
    }
    throw lastError ?? new Error('没有可用的 X Cookie');
  }

  private async fetchWithCookie(user: string, cookie: string, accountId: string): Promise<SocialPost[]> {
    const referer = `https://x.com/${encodeURIComponent(user)}`;
    const userPayload = await this.graphql(cookie, X_OPERATIONS.userByScreenName, {
      screen_name: user,
      withGrokTranslatedBio: true,
    }, referer, accountId);
    const userId = parseXUserId(userPayload);
    const timeline = await this.graphql(cookie, X_OPERATIONS.userTweets, {
      userId,
      count: 40,
      includePromotedContent: false,
      withQuickPromoteEligibilityTweetFields: false,
      withVoice: true,
    }, referer, accountId);
    return parseXTimeline(timeline).filter(
      (post) => post.author.toLowerCase() === user.toLowerCase(),
    );
  }

  private cookieCandidates(cookieId?: string): StoredXCookie[] {
    const all = this.settings.getX().cookies;
    if (cookieId) {
      const selected = all.find((entry) => entry.id === cookieId);
      if (!selected) throw new Error("指定的 X Cookie 不存在");
      if (!selected.cookie?.trim()) throw new Error(`X Cookie「${selected.name}」尚未配置`);
      return [selected];
    }

    const configured = all.filter((entry) => Boolean(entry.cookie?.trim()));
    if (configured.length === 0) throw new Error("请先配置 X Cookie");
    const enabled = configured.filter((entry) => entry.enabled);
    if (enabled.length === 0) throw new Error("没有已启用的 X Cookie");
    const usable = enabled.filter((entry) => entry.status !== "invalid");
    if (usable.length === 0) throw new Error("所有已启用的 X Cookie 均已失效，请更新 Cookie");

    // Quotas are enforced at each request; a quota rejection never rotates to another Cookie.
    const shuffled = [...usable];
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
      const other = Math.max(0, Math.min(index, Math.floor(this.random() * (index + 1))));
      [shuffled[index], shuffled[other]] = [shuffled[other]!, shuffled[index]!];
    }
    return shuffled;
  }

  private async graphql(
    cookie: string,
    operation: {
      id: string;
      name: string;
      fieldToggles?: Record<string, boolean>;
      method?: "GET" | "POST";
      features?: readonly (keyof typeof X_FEATURES)[];
    },
    variables: Record<string, unknown>,
    referer: string,
    accountId: string,
  ): Promise<unknown> {
    if (!readCookie(cookie, "auth_token")) {
      throw new XAuthenticationError("Cookie 中缺少 auth_token");
    }
    const csrf = readCookie(cookie, "ct0");
    if (!csrf) throw new XAuthenticationError("Cookie 中缺少 ct0");

    const relationship = operation.name === X_OPERATIONS.following.name;
    const features = operation.features
      ? Object.fromEntries(operation.features.map(key => [key, X_FEATURES[key]]))
      : X_FEATURES;
    const parameters = { variables, features, ...(operation.fieldToggles ? { fieldToggles: operation.fieldToggles } : {}) };
    const post = operation.method === "POST";
    const query = new URLSearchParams(Object.entries(parameters).map(([key, value]) => [key, JSON.stringify(value)]));
    const url = `https://x.com/i/api/graphql/${operation.id}/${operation.name}${post ? "" : `?${query}`}`;
    return this.requests.request('read', async () => {
      const response = await this.fetchImpl(url, {
        ...(post ? { method: "POST", body: JSON.stringify({ ...parameters, queryId: operation.id }) } : {}),
        signal: AbortSignal.timeout(15_000),
        redirect: "error",
        headers: {
          ...(post ? { "content-type": "application/json" } : {}),
          authorization: `Bearer ${X_WEB_BEARER_TOKEN}`,
          cookie,
          "x-csrf-token": csrf,
          "x-twitter-active-user": "yes",
          "x-twitter-auth-type": "OAuth2Session",
          "x-twitter-client-language": "en",
          // X's web endpoints can return an empty 404 to requests missing browser
          // context even when the operation ID and session Cookie are valid.
          "user-agent": X_WEB_USER_AGENT,
          origin: "https://x.com",
          referer,
          "accept-language": "en-US,en;q=0.9",
          "sec-fetch-dest": "empty",
          "sec-fetch-mode": "cors",
          "sec-fetch-site": "same-origin",
          accept: "*/*",
        },
      });
      if (relationship && response.status === 429) {
        throw new XRelationshipRateLimitError(relationshipRetryAt(response.headers));
      }
      if (response.status === 401) {
        throw new XAuthenticationError("X 接口拒绝了该 Cookie（401）");
      }
      if (response.status === 403) {
        const payload = await readResponseJson(response);
        if (hasAuthenticationError(payload)) {
          throw new XAuthenticationError(authenticationErrorMessage(payload));
        }
        throw new Error("X 接口请求失败（403）");
      }
      if (!response.ok) {
        const hint = response.status === 404
          ? "；请核对当前 X 网页的请求标识和浏览器请求头"
          : "";
        const error = new Error(`X 网页请求 ${operation.name} 失败（${response.status}）${hint}`);
        throw relationship ? Object.assign(error, { status: response.status }) : error;
      }
      const payload = await response.json();
      if (hasAuthenticationError(payload)) {
        throw new XAuthenticationError(authenticationErrorMessage(payload));
      }
      const errors = responseErrors(payload);
      if (relationship && errors.some(error => Number(error.code ?? error.extensions?.code) === 88)) {
        throw new XRelationshipRateLimitError(relationshipRetryAt(response.headers));
      }
      if (errors.length) {
        throw new Error(errors[0]?.message || "X 接口返回错误");
      }
      return payload;
    }, () => {
      this.settings.configuration.requestLimits.consume(accountId, operation.name === X_OPERATIONS.homeTimeline.name ? 'home'
        : operation.name === X_OPERATIONS.userTweets.name || operation.name === X_OPERATIONS.userReplies.name ? 'posts' : 'profile');
    }, { accountId, operation: operation.name });
  }
}

function relationshipRetryAt(headers: Headers): number | null {
  const reset = headers.get('x-rate-limit-reset');
  const retry = headers.get('retry-after');
  const resetAt = reset && /^\d+$/.test(reset) ? Number(reset) * 1000 : 0;
  const retryAt = retry ? /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry) : 0;
  const candidates = [resetAt, retryAt].filter(value => Number.isFinite(value) && value > 0);
  return candidates.length ? Math.max(...candidates) : null;
}

export function assertCurrentXCookie(settings: SettingsRepository, accountId: string, expectedCookie: string, expectedEnabled = true): void {
  const current = settings.getX().cookies.find(entry => entry.id === accountId);
  if (!current || current.enabled !== expectedEnabled || current.cookie?.trim() !== expectedCookie.trim())
    throw new Error('排队期间账号 Cookie 已修改、禁用或删除，X 请求未发送');
}

interface XResponseError {
  code?: number | string;
  message?: string;
  extensions?: { code?: number | string };
}

function responseErrors(payload: unknown): XResponseError[] {
  if (!payload || typeof payload !== "object") return [];
  const errors = (payload as { errors?: unknown }).errors;
  return Array.isArray(errors) ? errors as XResponseError[] : [];
}

function hasAuthenticationError(payload: unknown): boolean {
  return responseErrors(payload).some((error) => {
    const value = error.code ?? error.extensions?.code;
    return X_AUTH_ERROR_CODES.has(Number(value));
  });
}

function authenticationErrorMessage(payload: unknown): string {
  return responseErrors(payload).find((error) => {
    const value = error.code ?? error.extensions?.code;
    return X_AUTH_ERROR_CODES.has(Number(value));
  })?.message || "X Cookie 已失效";
}

async function readResponseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
}

function readCookie(cookie: string, name: string): string | undefined {
  for (const part of cookie.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}
