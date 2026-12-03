import assert from 'node:assert/strict';
import test from 'node:test';
import type { SocialPost, Workflow } from '@fast-social/contracts';
import type { OutreachAdapter, OutreachIdentity, OutreachPage, OutreachPost } from '../outreach/types.ts';
import { fetchInteractionBatch } from './interaction-source.ts';

const identity: OutreachIdentity = { actorId: '1', cookieId: 'account' };
const post = (id: string, type: SocialPost['type'] = 'post'): SocialPost => ({ id, type, author: 'author', text: id,
  platform: 'x', createdAt: '2026-12-02T00:00:00Z', url: `https://x.com/author/status/${id}` });
const reply = (id: string, userId = '2'): OutreachPost => ({ post: { ...post(id, 'reply'), replyToId: '100' },
  userId, name: 'Author', following: false, followedBy: false });
const workflow = (source: 'notifications' | 'own_replies', extra: Partial<Workflow> = {}): Workflow => ({
  id: 'workflow', name: 'Interactions', source, accountId: 'account', usernames: [], condition: 'all',
  intervalMinutes: 15, enabled: true, actions: [{ type: 'notify', content: '' }], createdAt: '',
  lastCheckedAt: null, lastError: null, ...extra,
});
const adapter = (extra: Partial<OutreachAdapter>): OutreachAdapter => ({ identity: () => identity,
  home: async () => [], follow: async () => ({ following: true, followedBy: false }),
  reply: async () => '900', relationship: async () => ({ following: false, followedBy: false }), ...extra,
});

test('notifications retain complete pages and deduplicate only within the current round', async () => {
  const calls: (string | undefined)[] = [];
  const x = adapter({ notificationsPage: async (actor, cursor) => {
    assert.deepEqual(actor, identity); calls.push(cursor);
    return cursor ? { items: [reply('11'), reply('12'), reply('13')], nextCursor: 'older' }
      : { items: [reply('10'), reply('11')], nextCursor: 'next' };
  } });
  const w = workflow('notifications', { maxPages: 2 });
  const first = await fetchInteractionBatch(w, identity, x);
  const second = await fetchInteractionBatch(w, identity, x);
  assert.deepEqual(first.items.map(item => item.post.id), ['10', '11', '12', '13']);
  assert.deepEqual(second, first); assert.equal(first.nextScan, null);
  assert.deepEqual(calls, [undefined, 'next', undefined, 'next']);
});

test('notifications read through empty or irrelevant pages without treating them as a stopping boundary', async () => {
  const calls: (string | undefined)[] = [];
  const x = adapter({ notificationsPage: async (_actor, cursor) => {
    calls.push(cursor);
    if (!cursor) return { items: [reply('10', '1'), { ...reply('11'), post: post('11') }], nextCursor: 'empty' };
    return cursor === 'empty' ? { items: [], nextCursor: 'next' } : { items: [reply('12')], nextCursor: null };
  } });
  const result = await fetchInteractionBatch(workflow('notifications', { maxPages: 5 }), identity, x);
  assert.deepEqual(calls, [undefined, 'empty', 'next']); assert.deepEqual(result.items.map(item => item.post.id), ['12']);
  assert.equal(result.nextScan, null);
});

test('notifications ignore every legacy cursor regardless of actor or source and do not mutate the workflow', async () => {
  for (const interactionScan of [
    { source: 'notifications' as const, actorId: '1', cursor: 'saved' },
    { source: 'notifications' as const, actorId: 'other', cursor: 'saved' },
    { source: 'own_replies' as const, actorId: '1', cursor: 'saved', postIds: ['100'], postIndex: 0 },
  ]) {
    const w = workflow('notifications', { interactionScan }), before = structuredClone(w);
    const result = await fetchInteractionBatch(w, identity, adapter({ notificationsPage: async (_actor, cursor) => {
      assert.equal(cursor, undefined); return { items: [reply('10')], nextCursor: 'older' };
    } }));
    assert.equal(result.nextScan, null); assert.deepEqual(w, before);
  }
});

test('notification repeated cursors and network failures reject without changing old stored state', async () => {
  for (const failure of ['cycle', 'network']) {
    const w = workflow('notifications', { maxPages: 2, interactionScan: { source: 'notifications', actorId: '1', cursor: 'saved' } });
    const before = structuredClone(w);
    const x = adapter({ notificationsPage: async (_actor, cursor) => {
      assert.notEqual(cursor, 'saved');
      if (failure === 'network') throw new Error('offline');
      return { items: [reply('10')], nextCursor: 'next' };
    } });
    await assert.rejects(fetchInteractionBatch(w, identity, x), failure === 'cycle' ? /重复游标/ : /offline/);
    assert.deepEqual(w, before);
  }
});

test('own replies refresh the latest roots every round and discard old frozen roots and cursors', async () => {
  let ownReads = 0;
  const calls: Array<[string, string | undefined]> = [];
  const x = adapter({ ownPosts: async actor => {
    assert.deepEqual(actor, identity); ownReads++;
    return [post('100'), post(String(101 + ownReads)), post('101')];
  }, repliesPage: async (actor, root, cursor) => {
    assert.deepEqual(actor, identity); calls.push([root, cursor]);
    const number = Number(cursor ?? '0');
    return { items: [reply(String(200 + Number(root) + number))], nextCursor: String(number + 1) };
  } });
  const w = workflow('own_replies', { interactionScan: { source: 'own_replies', actorId: '1', postIds: ['90'], postIndex: 0, cursor: 'saved' } });
  const before = structuredClone(w);
  const first = await fetchInteractionBatch(w, identity, x);
  assert.equal(ownReads, 1); assert.deepEqual(calls, [['102', undefined], ['102', '1'], ['102', '2'], ['102', '3'], ['102', '4']]);
  const second = await fetchInteractionBatch(w, identity, x);
  assert.equal(ownReads, 2); assert.deepEqual(calls.slice(5), [['103', undefined], ['103', '1'], ['103', '2'], ['103', '3'], ['103', '4']]);
  assert.equal(first.nextScan, null); assert.equal(second.nextScan, null); assert.deepEqual(w, before);
});

test('own reply page budget is shared by all selected roots without a cross-round continuation', async () => {
  const calls: string[] = [];
  const w = workflow('own_replies', { ownPostLimit: 20 });
  const x = adapter({ ownPosts: async () => [post('100'), post('101'), post('102'), post('103'), post('104'), post('105')],
    repliesPage: async (_actor, id, cursor) => { assert.equal(cursor, undefined); calls.push(id); return { items: [], nextCursor: null }; } });
  assert.equal((await fetchInteractionBatch(w, identity, x)).nextScan, null);
  assert.equal((await fetchInteractionBatch(w, identity, x)).nextScan, null);
  assert.deepEqual(calls, [...Array(2)].flatMap(() => ['105', '104', '103', '102', '101']));
});

test('own replies deduplicate within a round and reset cursor tracking for each root', async () => {
  const calls: Array<[string, string | undefined]> = [];
  const x = adapter({ ownPosts: async () => [post('100'), post('101')], repliesPage: async (_actor, root, cursor) => {
    calls.push([root, cursor]);
    return { items: cursor ? [reply('202'), reply('203')] : [reply('201')], nextCursor: cursor ? null : 'next' };
  } });
  const result = await fetchInteractionBatch(workflow('own_replies'), identity, x);
  assert.deepEqual(calls, [['101', undefined], ['101', 'next'], ['100', undefined], ['100', 'next']]);
  assert.deepEqual(result.items.map(item => item.post.id), ['201', '202', '203']); assert.equal(result.nextScan, null);
});

test('own Post selection excludes replies and reposts, deduplicates, and obeys configured and default limits', async () => {
  for (const limit of [undefined, 2]) {
    const reads: string[] = [];
    const x = adapter({ ownPosts: async () => [post('999', 'reply'), post('998', 'repost'), post('106'), post('106'),
      post('101'), post('105'), post('102'), post('103'), post('104')],
    repliesPage: async (_actor, id) => { reads.push(id); return { items: [], nextCursor: null }; } });
    const result = await fetchInteractionBatch(workflow('own_replies', { ownPostLimit: limit }), identity, x);
    assert.deepEqual(reads, limit === undefined ? ['106', '105', '104', '103', '102'] : ['106', '105']);
    assert.equal(result.nextScan, null);
  }
});

test('own replies handle empty pages and reject conversation cursor cycles without using old scan state', async () => {
  const empty = await fetchInteractionBatch(workflow('own_replies'), identity, adapter({ ownPosts: async () => [],
    repliesPage: async () => { throw new Error('must not read replies'); } }));
  assert.deepEqual(empty, { items: [], nextScan: null });
  const pages: OutreachPage[] = [{ items: [], nextCursor: 'next' }, { items: [reply('201')], nextCursor: null }];
  const result = await fetchInteractionBatch(workflow('own_replies'), identity, adapter({ ownPosts: async () => [post('100')],
    repliesPage: async () => pages.shift()! }));
  assert.deepEqual(result.items.map(item => item.post.id), ['201']); assert.equal(result.nextScan, null);
  const w = workflow('own_replies', { interactionScan: { source: 'own_replies', actorId: '1', postIds: [], postIndex: 10, cursor: 'saved' } });
  const before = structuredClone(w);
  await assert.rejects(fetchInteractionBatch(w, identity, adapter({ ownPosts: async () => [post('100')],
    repliesPage: async () => ({ items: [], nextCursor: 'repeated' }) })), /重复游标/);
  assert.deepEqual(w, before);
});

test('missing interaction APIs fail explicitly without trying other account sources', async () => {
  for (const source of ['notifications', 'own_replies'] as const)
    await assert.rejects(fetchInteractionBatch(workflow(source), identity, adapter({})), /接口不可用/);
});

for (const maxPages of [undefined, 1, 2, 5]) test(`notification page budget ${maxPages ?? 'omitted'} starts fresh on every round`, async () => {
  const expectedPages = maxPages ?? 1, calls: (string | undefined)[] = [];
  const x = adapter({ notificationsPage: async (_identity, cursor) => {
    calls.push(cursor); const index = Number(cursor ?? 0);
    return { items: [reply(String(100 + index))], nextCursor: String(index + 1) };
  } });
  const w = workflow('notifications', { maxPages }), before = structuredClone(w);
  const first = await fetchInteractionBatch(w, identity, x);
  const second = await fetchInteractionBatch(w, identity, x);
  assert.equal(first.items.length, expectedPages); assert.deepEqual(second, first);
  assert.equal(first.nextScan, null); assert.equal(calls.length, expectedPages * 2);
  assert.equal(calls[0], undefined); assert.equal(calls[expectedPages], undefined); assert.deepEqual(w, before);
});

for (const maxPages of [1, 2, 5]) test(`own reply page budget ${maxPages} excludes root preparation and restarts its replies each round`, async () => {
  let ownReads = 0;
  const cursors: (string | undefined)[] = [];
  const x = adapter({ ownPosts: async () => { ownReads++; return [post('90')]; },
    repliesPage: async (_identity, root, cursor) => {
      assert.equal(root, '90'); cursors.push(cursor); const index = Number(cursor ?? 0);
      return { items: [reply(String(100 + index))], nextCursor: String(index + 1) };
    } });
  const w = workflow('own_replies', { maxPages }), before = structuredClone(w);
  const first = await fetchInteractionBatch(w, identity, x);
  const second = await fetchInteractionBatch(w, identity, x);
  assert.equal(ownReads, 2); assert.equal(cursors.length, maxPages * 2); assert.equal(first.items.length, maxPages);
  assert.equal(cursors[0], undefined); assert.equal(cursors[maxPages], undefined);
  assert.equal(first.nextScan, null); assert.deepEqual(second, first); assert.deepEqual(w, before);
});

for (const source of ['notifications', 'own_replies'] as const) test(`${source} partial failures do not mutate saved legacy state or return partial candidates`, async () => {
  const w = workflow(source, { maxPages: 2, interactionScan: { source, actorId: '1', cursor: 'saved',
    ...(source === 'own_replies' ? { postIds: ['80'], postIndex: 0 } : {}) } });
  const before = structuredClone(w), cursors: (string | undefined)[] = [];
  const read = async (cursor?: string): Promise<OutreachPage> => {
    cursors.push(cursor);
    if (cursor === 'next') throw new Error('mock second-page failure');
    return { items: [reply('100')], nextCursor: 'next' };
  };
  const x = adapter({ notificationsPage: (_identity, cursor) => read(cursor), ownPosts: async () => [post('90')],
    repliesPage: (_identity, root, cursor) => { assert.equal(root, '90'); return read(cursor); } });
  await assert.rejects(fetchInteractionBatch(w, identity, x), /mock second-page failure/);
  assert.deepEqual(cursors, [undefined, 'next']); assert.deepEqual(w, before);
});
