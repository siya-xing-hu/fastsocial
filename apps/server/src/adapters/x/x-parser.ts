import type { FollowingSyncPage, FollowingSyncUser, SocialPost, SocialAccount, TimelinePage } from "@fast-social/contracts";

type JsonObject = Record<string, unknown>;

export function parseXUserId(payload: unknown): string {
  const data = asObject(payload);
  const user = getPath(data, ["data", "user", "result"]);
  const id = asString(asObject(user)?.rest_id);
  if (!id) throw new Error("X 用户响应结构已变化，无法解析用户 ID");
  return id;
}

export function parseXTimeline(payload: unknown): SocialPost[] {
  const results: SocialPost[] = [];
  const seen = new Set<string>();
  walk(payload, (candidate) => {
    const tweet = unwrapTweet(asObject(candidate.tweet_results)?.result);
    if (!tweet) return;
    const post = mapTweet(tweet);
    if (!post || seen.has(post.id)) return;
    seen.add(post.id);
    results.push(post);
  });
  return results;
}

export function parseXHomeTimeline(payload: unknown): SocialPost[] {
  const home = asObject(getPath(payload, ["data", "home"]));
  const instructions = asObject(home?.home_timeline_urt ?? home?.home_timeline)?.instructions;
  if (!Array.isArray(instructions)) throw new Error("X 首页响应结构已变化，无法读取 Post");
  const posts: SocialPost[] = [];
  const seen = new Set<string>();
  const append = (value: unknown) => {
    const item = asObject(value);
    if (item?.promotedMetadata) return;
    const tweet = unwrapTweet(asObject(item?.tweet_results)?.result);
    const post = tweet && mapTweet(tweet);
    if (!post || seen.has(post.id)) return;
    seen.add(post.id);
    posts.push(post);
  };
  for (const value of instructions) {
    const instruction = asObject(value);
    const entries = instruction?.entries ?? (instruction?.entry ? [instruction.entry] : []);
    if (!Array.isArray(entries)) continue;
    for (const value of entries) {
      const entry = asObject(value), content = asObject(entry?.content);
      if (content?.promotedMetadata || String(entry?.entryId ?? "").startsWith("promoted-")) continue;
      append(content?.itemContent);
      if (Array.isArray(content?.items)) {
        for (const value of content.items) append(asObject(asObject(value)?.item)?.itemContent);
      }
    }
  }
  return posts.slice(0, 20);
}

function mapTweet(tweet: JsonObject): SocialPost | null {
  const legacy = asObject(tweet.legacy);
  const core = asObject(tweet.core);
  const userResult = asObject(asObject(core?.user_results)?.result);
  const userLegacy = asObject(userResult?.legacy);
  const userCore = asObject(userResult?.core);
  const id = asString(tweet.rest_id) ?? asString(legacy?.id_str);
  const author = asString(userCore?.screen_name) ?? asString(userLegacy?.screen_name);
  const text = extractText(tweet, legacy);
  const createdAt = asString(legacy?.created_at);
  if (!id || !author || !text || !createdAt) return null;

  const repost = unwrapTweet(asObject(legacy?.retweeted_status_result)?.result);
  const quote = unwrapTweet(asObject(tweet.quoted_status_result ?? legacy?.quoted_status_result)?.result);
  const reply = Boolean(asString(legacy?.in_reply_to_status_id_str));
  return {
    id,
    platform: "x",
    author,
    text: repost ? extractText(repost, asObject(repost.legacy)) ?? text : text,
    createdAt: normalizeDate(createdAt),
    url: `https://x.com/${author}/status/${id}`,
    ...(quote
      ? { quotedText: extractText(quote, asObject(quote.legacy)) ?? undefined }
      : {}),
    ...(reply ? { replyToId: asString(legacy?.in_reply_to_status_id_str) } : {}),
    ...(asString(userResult?.rest_id) ? { authorId: asString(userResult?.rest_id) } : {}),
    ...(asString(legacy?.in_reply_to_user_id_str) ? { replyToUserId: asString(legacy?.in_reply_to_user_id_str) } : {}),
    ...(asString(legacy?.conversation_id_str) ? { conversationId: asString(legacy?.conversation_id_str) } : {}),
    ...(typeof legacy?.favorited === 'boolean' ? { liked: legacy.favorited } : {}),
    ...(quote?.rest_id ? { quotedPostId: asString(quote.rest_id) } : {}),
    type: repost ? "repost" : reply ? "reply" : "post",
  };
}

function extractText(tweet: JsonObject, legacy: JsonObject | undefined): string | null {
  const noteResult = asObject(asObject(asObject(tweet.note_tweet)?.note_tweet_results)?.result);
  return asString(noteResult?.text) ?? asString(legacy?.full_text) ?? null;
}

function unwrapTweet(value: unknown): JsonObject | null {
  const object = asObject(value);
  if (!object) return null;
  if (object.__typename === "TweetWithVisibilityResults") {
    return unwrapTweet(object.tweet);
  }
  if (object.__typename === "Tweet" || (object.rest_id && object.legacy)) {
    return object;
  }
  const result = asObject(asObject(object.tweet_results)?.result);
  return result ? unwrapTweet(result) : null;
}

function walk(value: unknown, visit: (value: JsonObject) => void): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, visit);
    return;
  }
  const object = asObject(value);
  if (!object) return;
  visit(object);
  for (const child of Object.values(object)) walk(child, visit);
}

function getPath(value: unknown, path: string[]): unknown {
  let current: unknown = value;
  for (const key of path) current = asObject(current)?.[key];
  return current;
}

function normalizeDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

function asObject(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export function parseXAccount(payload: unknown, username: string): SocialAccount {
  const user = asObject(getPath(payload, ['data', 'user', 'result']));
  return mapXAccount(user, parseXUserId(payload), username);
}

function mapXAccount(user: JsonObject | undefined, id: string, username: string): SocialAccount {
  const legacy = asObject(user?.legacy);
  const core = asObject(user?.core);
  return {
    id,
    username: asString(core?.screen_name) ?? asString(legacy?.screen_name) ?? username,
    name: asString(core?.name) ?? asString(legacy?.name) ?? username,
    bio: asString(asObject(user?.profile_bio)?.description) ?? asString(legacy?.description) ?? '',
    fetchedAt: new Date().toISOString(),
    ...(typeof user?.is_blue_verified === 'boolean' ? { blueVerified: user.is_blue_verified } : {}),
  };
}

export function parseXFollowingPage(payload: unknown, actorId: string): FollowingSyncPage {
  const invalid = () => new Error('X 关注关系响应结构不完整，保留上次同步结果');
  const owner = asObject(getPath(payload, ['data', 'user', 'result']));
  const instructions = getPath(owner, ['timeline', 'timeline', 'instructions'])
    ?? getPath(owner, ['timeline_v2', 'timeline', 'instructions']);
  if (!owner || (owner.rest_id !== undefined && owner.rest_id !== actorId) || !Array.isArray(instructions)) {
    throw invalid();
  }

  const users = new Map<string, FollowingSyncUser>();
  const cursors = new Set<string>();
  let foundPage = instructions.length === 0;
  let terminated = false;
  for (const rawInstruction of instructions) {
    const instruction = asObject(rawInstruction);
    if (instruction?.type === 'TimelineTerminateTimeline') {
      if (instruction.direction === 'Bottom') {
        foundPage = true;
        terminated = true;
      }
      continue;
    }
    if (instruction?.type !== 'TimelineAddEntries' && instruction?.type !== 'TimelineReplaceEntry') continue;
    const entries = instruction.type === 'TimelineAddEntries' ? instruction.entries : [instruction.entry];
    if (!Array.isArray(entries)) throw invalid();
    if (instruction.type === 'TimelineAddEntries') foundPage = true;
    for (const rawEntry of entries) {
      const entry = asObject(rawEntry);
      const content = asObject(entry?.content);
      if (!entry || !content) throw invalid();
      if (content.cursorType === 'Bottom') {
        const cursor = asString(content.value);
        if (!cursor) throw invalid();
        foundPage = true;
        cursors.add(cursor);
        continue;
      }
      if (content.cursorType === 'Top') continue;
      const item = asObject(content.itemContent);
      if (item?.promotedMetadata || content.promotedMetadata) continue;
      const user = asObject(asObject(item?.user_results)?.result);
      const id = asString(user?.rest_id);
      const username = asString(asObject(user?.core)?.screen_name) ?? asString(asObject(user?.legacy)?.screen_name);
      if (!id || !/^\d+$/.test(id) || !username || !/^[A-Za-z0-9_]{1,15}$/.test(username) || id === actorId) {
        throw invalid();
      }
      const followedBy = asObject(user?.relationship_perspectives)?.followed_by ?? asObject(user?.legacy)?.followed_by;
      const prior = users.get(id);
      users.set(id, {
        ...prior,
        ...mapXAccount(user, id, username),
        followedBy: typeof followedBy === 'boolean' ? followedBy : prior?.followedBy ?? null,
      });
    }
  }
  if (!foundPage || cursors.size > 1) throw invalid();
  return { users: [...users.values()], nextCursor: terminated ? null : cursors.values().next().value ?? null };
}

export function parseXTimelinePage(payload: unknown, username: string): TimelinePage {
  const instructions = getPath(payload, ['data', 'user', 'result', 'timeline', 'timeline', 'instructions'])
    ?? getPath(payload, ['data', 'user', 'result', 'timeline_v2', 'timeline', 'instructions']);
  if (!Array.isArray(instructions)) throw new Error('X 时间线结构已变化，无法确认分页完整性');
  let nextCursor: string | null = null;
  const entries: unknown[] = [];
  for (const instruction of instructions) {
    const object = asObject(instruction);
    // Pinned and promoted entries are not part of the chronological window.
    if (object?.type === 'TimelinePinEntry') continue;
    if (Array.isArray(object?.entries)) entries.push(...object.entries);
    if (object?.entry) entries.push(object.entry);
  }
  walk(entries, candidate => {
    if (candidate.cursorType === 'Bottom' && typeof candidate.value === 'string') nextCursor = candidate.value;
  });
  const regularEntries = entries.filter(value => {
    const entry = asObject(value), content = asObject(entry?.content);
    return !String(entry?.entryId ?? '').startsWith('promoted-') && !content?.promotedMetadata
      && !asObject(content?.itemContent)?.promotedMetadata;
  });
  const boundaryPostIds = regularEntries.flatMap(value => {
    const item = asObject(asObject(asObject(value)?.content)?.itemContent);
    const tweet = unwrapTweet(asObject(item?.tweet_results)?.result);
    const post = tweet && mapTweet(tweet);
    return post?.type === 'post' && post.author.toLowerCase() === username.toLowerCase() ? [post.id] : [];
  });
  return { posts: parseXTimeline(regularEntries).filter(post => post.author.toLowerCase() === username.toLowerCase()), nextCursor, boundaryPostIds };
}
