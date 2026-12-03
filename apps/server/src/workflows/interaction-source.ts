import { workflowPageLimit, type Workflow } from '@fast-social/contracts';
import type { OutreachAdapter, OutreachIdentity, OutreachPost } from '../outreach/types.ts';

type InteractionScan = NonNullable<Workflow['interactionScan']>;

/** Each round reads a fresh bounded window; legacy cross-round cursors are ignored. */
export async function fetchInteractionBatch(
  w: Workflow,
  identity: OutreachIdentity,
  x: OutreachAdapter,
): Promise<{ items: OutreachPost[]; nextScan: InteractionScan | null }> {
  if (w.source !== 'notifications' && w.source !== 'own_replies') throw new Error('互动监听来源无效');
  const source = w.source;
  const maxPages = workflowPageLimit(w);
  const items = new Map<string, OutreachPost>();
  const eligible = (item: OutreachPost) => item.post.type === 'reply' && item.userId !== identity.actorId;
  const append = (page: OutreachPost[]) => {
    for (const item of page) if (eligible(item) && !items.has(item.post.id)) items.set(item.post.id, item);
  };
  const result = () => ({ items: [...items.values()], nextScan: null });
  const advance = (nextCursor: string | null, cursors: Set<string>) => {
    if (nextCursor && cursors.has(nextCursor)) throw new Error('X 互动分页返回重复游标，监听进度保持不变');
    if (nextCursor) cursors.add(nextCursor);
    return nextCursor || undefined;
  };

  if (source === 'notifications') {
    if (!x.notificationsPage) throw new Error('X 通知读取接口不可用');
    let cursor: string | undefined;
    const cursors = new Set<string>();
    for (let requests = 0; requests < maxPages; requests++) {
      const page = await x.notificationsPage(identity, cursor);
      append(page.items);
      const nextCursor = advance(page.nextCursor, cursors);
      if (!nextCursor) break;
      cursor = nextCursor;
    }
    return result();
  }

  if (!x.ownPosts || !x.repliesPage) throw new Error('X 原帖回复读取接口不可用');
  let requests = 0;
  const limit = w.ownPostLimit ?? 5;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('监听自己的原帖数量需为 1–20');
  const posts = await x.ownPosts(identity);
  // Choosing the latest roots is a preparation read, separate from the comment-page budget.
  const postIds = [...new Set(posts.filter(post => post.type === 'post' && /^[1-9]\d*$/.test(post.id)).map(post => post.id))]
    .sort((left, right) => BigInt(left) > BigInt(right) ? -1 : 1).slice(0, limit);
  let postIndex = 0, cursor: string | undefined;
  let cursors = new Set<string>();
  while (postIndex < postIds.length && requests < maxPages) {
    const page = await x.repliesPage(identity, postIds[postIndex]!, cursor);
    requests++;
    append(page.items);
    cursor = advance(page.nextCursor, cursors);
    if (!cursor) {
      postIndex++;
      cursors = new Set();
    }
  }
  return result();
}
