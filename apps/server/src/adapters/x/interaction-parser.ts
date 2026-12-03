import type { SocialPost } from '@fast-social/contracts';
import type { OutreachPage, OutreachPost } from '../../outreach/types.ts';
import { parseXTimeline } from './x-parser.ts';

type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
const id = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d*$/.test(value);
const bool = (value: unknown): boolean | null => typeof value === 'boolean' ? value : null;
const invalid = () => new Error('X 互动时间线响应结构不完整，监听进度保持不变');
function path(value: unknown, keys: string[]): unknown {
  for (const key of keys) value = object(value)?.[key];
  return value;
}

/** Only ordinary Bottom cursors continue a page; hidden-thread cursors are separate actions. */
export function parseTimelineCursor(instructions: unknown): string | null {
  if (!Array.isArray(instructions)) throw invalid();
  const cursors = new Set<string>();
  let foundPage = instructions.length === 0, terminated = false;
  for (const raw of instructions) {
    const instruction = object(raw);
    if (!instruction) throw invalid();
    if (instruction.type === 'TimelineTerminateTimeline' && instruction.direction === 'Bottom') {
      foundPage = true; terminated = true; continue;
    }
    if (instruction.type !== 'TimelineAddEntries' && instruction.type !== 'TimelineReplaceEntry') continue;
    const entries = instruction.type === 'TimelineAddEntries' ? instruction.entries : [instruction.entry];
    if (!Array.isArray(entries)) throw invalid();
    foundPage = true;
    for (const rawEntry of entries) {
      const content = object(object(rawEntry)?.content);
      if (!content) throw invalid();
      if (content.cursorType === 'Bottom') {
        if (typeof content.value !== 'string' || !content.value) throw invalid();
        cursors.add(content.value);
      }
    }
  }
  if (!foundPage || cursors.size > 1) throw invalid();
  return terminated ? null : cursors.values().next().value ?? null;
}

/** Parse only actual timeline items. Quoted posts and notification references are never candidates. */
function timeline(instructions: unknown): OutreachPage {
  const nextCursor = parseTimelineCursor(instructions);
  if (!Array.isArray(instructions)) throw invalid();
  const posts = new Map<string, OutreachPost>();
  const append = (raw: unknown) => {
    const item = object(raw);
    if (!item) throw invalid();
    if (item.promotedMetadata || item.itemType !== 'TimelineTweet') return;
    const wrapped = object(path(item, ['tweet_results', 'result']));
    if (!wrapped) throw invalid();
    const tweet = wrapped.__typename === 'TweetWithVisibilityResults' ? object(wrapped.tweet) : wrapped;
    if (!tweet) throw invalid();
    if (tweet.__typename === 'TweetTombstone' || tweet.__typename === 'TweetUnavailable') return;
    const user = object(path(tweet, ['core', 'user_results', 'result']));
    const legacy = object(user?.legacy);
    const post = parseXTimeline({ tweet_results: { result: tweet } }).find(post => post.id === tweet.rest_id);
    if (!post || !id(post.id) || !id(user?.rest_id) || !/^[A-Za-z0-9_]{1,15}$/.test(post.author)) throw invalid();
    if (legacy?.protected === true || object(user?.privacy)?.protected === true || post.type === 'repost') return;
    const relationship = object(user?.relationship_perspectives);
    const name = object(user?.core)?.name ?? legacy?.name;
    posts.set(post.id, { post, userId: user.rest_id, name: typeof name === 'string' ? name : post.author,
      following: bool(relationship?.following ?? legacy?.following), followedBy: bool(relationship?.followed_by ?? legacy?.followed_by) });
  };
  for (const raw of instructions) {
    const instruction = object(raw);
    if (!instruction) throw invalid();
    if (instruction.type !== 'TimelineAddEntries' && instruction.type !== 'TimelineReplaceEntry') continue;
    const entries = instruction.type === 'TimelineAddEntries' ? instruction.entries : [instruction.entry];
    if (!Array.isArray(entries)) throw invalid();
    for (const rawEntry of entries) {
      const entry = object(rawEntry), content = object(entry?.content);
      if (!entry || !content) throw invalid();
      // ShowMoreThreads opens filtered/spam content, not the ordinary page continuation.
      if (content.cursorType) continue;
      if (content.promotedMetadata || String(entry.entryId ?? '').startsWith('promoted-')) continue;
      if (content.itemContent) append(content.itemContent);
      else if (Array.isArray(content.items)) {
        for (const rawItem of content.items) append(path(rawItem, ['item', 'itemContent']));
      } else throw invalid();
    }
  }
  return { items: [...posts.values()], nextCursor };
}

export function parseNotificationsPage(payload: unknown, actorId: string): OutreachPage {
  const owner = object(path(payload, ['data', 'viewer_v2', 'user_results', 'result']));
  if (!owner || (owner.rest_id !== undefined && owner.rest_id !== actorId)) throw invalid();
  const page = timeline(path(owner, ['notification_timeline', 'timeline', 'instructions']));
  return { ...page, items: page.items.filter(({ post, userId }) => userId !== actorId && post.type === 'reply' && post.replyToUserId === actorId) };
}

function detail(payload: unknown): OutreachPage {
  return timeline(path(payload, ['data', 'threaded_conversation_with_injections_v2', 'instructions']));
}
export function parseRepliesPage(payload: unknown, actorId: string, postId: string): OutreachPage {
  const page = detail(payload);
  return { ...page, items: page.items.filter(({ post, userId }) => userId !== actorId && post.type === 'reply'
    && post.replyToId === postId && post.replyToUserId === actorId) };
}
export function parseLikeState(payload: unknown, postId: string): boolean {
  const post = detail(payload).items.find(({ post }) => post.id === postId)?.post;
  if (typeof post?.liked !== 'boolean') throw new Error('X 未返回目标帖子的明确点赞状态，不能重发点赞');
  return post.liked;
}
export function parseOwnPosts(payload: unknown, actorId: string): SocialPost[] {
  const owner = object(path(payload, ['data', 'user', 'result']));
  if (!owner || owner.rest_id !== actorId) throw invalid();
  const instructions = path(owner, ['timeline', 'timeline', 'instructions']) ?? path(owner, ['timeline_v2', 'timeline', 'instructions']);
  return timeline(instructions).items.filter(item => item.userId === actorId && item.post.type === 'post')
    .map(item => item.post).sort((a, b) => BigInt(a.id) > BigInt(b.id) ? -1 : 1);
}
