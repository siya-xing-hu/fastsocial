import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_ACCOUNT_DAILY_LIMITS } from '@fast-social/contracts';
import { openDatabase } from '../../db/database.ts';
import { SettingsRepository } from '../../repositories/settings-repository.ts';
import { AccountRequestLimitError } from '../../configuration/request-limits.ts';
import { OutreachXClient, parseHomePage, parseHomePosts } from '../../outreach/x-client.ts';
import { XRequestQueue, withQueuedXRequests } from './request-queue.ts';
import { parseNotificationsPage, parseRepliesPage, parseLikeState, parseOwnPosts } from './interaction-parser.ts';
import { getXAccountFailure } from './errors.ts';

const date = 'Tue Dec 01 00:00:00 +0000 2026';
const tweet = (id: string, authorId = '2', replyToId: string | null = '100', replyToUserId = '1', liked: boolean | undefined = false) => ({
  __typename: 'Tweet', rest_id: id,
  core: { user_results: { result: { rest_id: authorId, core: { screen_name: `user${authorId}`, name: `User ${authorId}` },
    relationship_perspectives: { following: false, followed_by: true } } } },
  legacy: { id_str: id, user_id_str: authorId, full_text: 'Mock interaction', created_at: date, favorited: liked,
    ...(replyToId ? { in_reply_to_status_id_str: replyToId, in_reply_to_user_id_str: replyToUserId } : {}), conversation_id_str: '100' },
});
const item = (value: unknown) => ({ itemType: 'TimelineTweet', tweet_results: { result: value } });
const entry = (value: unknown, entryId = 'tweet-mock') => ({ entryId, content: { entryType: 'TimelineTimelineItem', itemContent: item(value) } });
const cursor = (value = 'next', cursorType = 'Bottom') => ({ entryId: `cursor-${cursorType}`, content: { cursorType, value } });
const module = (values: unknown[]) => ({ entryId: 'conversationthread-mock', content: { entryType: 'TimelineTimelineModule', items: values.map(value => ({ item: { itemContent: item(value) } })) } });
const instructions = (entries: unknown[]) => [{ type: 'TimelineAddEntries', entries }];
const notifications = (entries: unknown[], actorId = '1') => ({ data: { viewer_v2: { user_results: { result: {
  rest_id: actorId, notification_timeline: { timeline: { instructions: instructions(entries) } },
} } } } });
const detail = (entries: unknown[]) => ({ data: { threaded_conversation_with_injections_v2: { instructions: instructions(entries) } } });
const own = (entries: unknown[], actorId = '1') => ({ data: { user: { result: { rest_id: actorId, timeline: { timeline: { instructions: instructions(entries) } } } } } });
const home = (entries: unknown[]) => ({ data: { home: { home_timeline_urt: { instructions: instructions(entries) } } } });

function fixture(fetchImpl: typeof fetch, limits = DEFAULT_ACCOUNT_DAILY_LIMITS, queue = new XRequestQueue({ intervalMs: 0 })) {
  const db = openDatabase(':memory:'), settings = new SettingsRepository(db);
  const account = settings.configuration.saveAccount({ name: 'Mock actor', username: 'user1', cookie: 'auth_token=fake; ct0=fake-csrf; twid=u%3D1', dailyLimits: limits });
  const client = new OutreachXClient(settings, queue, fetchImpl);
  return { db, settings, account, client, identity: client.identity(account.id) };
}

test('notifications select direct replies, not aggregate references, quotes, own posts, ads or third-party replies', () => {
  const quote = tweet('201');
  const main = { ...tweet('200'), quoted_status_result: { result: quote } };
  const aggregate = { content: { itemContent: { itemType: 'TimelineNotification', template: { targetObjects: [{ tweet_results: { result: tweet('202') } }] } } } };
  const promoted = entry(tweet('203')); Object.assign(promoted.content.itemContent, { promotedMetadata: {} });
  const page = parseNotificationsPage(notifications([entry(main), aggregate, promoted, entry(tweet('204', '1')),
    entry(tweet('205', '3', '99', '4')), entry(tweet('206', '2', null)), entry(main), cursor()]), '1');
  assert.deepEqual(page.items.map(value => value.post.id), ['200']);
  assert.equal(page.nextCursor, 'next');
  const post = page.items[0]!.post;
  assert.equal(post.authorId, '2'); assert.equal(post.replyToId, '100'); assert.equal(post.replyToUserId, '1');
  assert.equal(post.conversationId, '100'); assert.equal(post.liked, false); assert.equal(page.items[0]!.followedBy, true);
});

test('reply modules select only direct comments and keep the normal bottom cursor', () => {
  const page = parseRepliesPage(detail([entry(tweet('100', '1', null)), module([tweet('200'), tweet('201', '3', '200', '2'), tweet('202', '1')]), cursor()]), '1', '100');
  assert.deepEqual(page.items.map(value => value.post.id), ['200']); assert.equal(page.nextCursor, 'next');
  assert.equal(parseRepliesPage(detail([cursor('spam', 'ShowMoreThreads')]), '1', '100').nextCursor, null);
});

test('like state requires exact focal ID and explicit boolean; nested quote state cannot substitute it', () => {
  for (const liked of [true, false]) assert.equal(parseLikeState(detail([entry(tweet('100', '1', null, '1', liked))]), '100'), liked);
  const missing = tweet('100', '1', null); delete (missing.legacy as Record<string, unknown>).favorited;
  for (const payload of [detail([entry(missing)]), detail([entry(tweet('101'))]), detail([entry({ ...tweet('101'), quoted_status_result: { result: tweet('100') } })])])
    assert.throws(() => parseLikeState(payload, '100'), /明确点赞状态/);
});

test('own posts exclude replies, reposts, pins and other authors and sort newest first', () => {
  const payload = own([entry(tweet('100', '1', null)), entry(tweet('300', '1', null)), entry(tweet('200', '2', null)), entry(tweet('400', '1'))]);
  payload.data.user.result.timeline.timeline.instructions.push({ type: 'TimelinePinEntry', entry: entry(tweet('900', '1', null)) } as never);
  assert.deepEqual(parseOwnPosts(payload, '1').map(post => post.id), ['300', '100']);
  assert.throws(() => parseOwnPosts(own([], '9'), '1'), /结构不完整/);
});

test('malformed pages, ambiguous cursors and identity mismatch cannot silently advance a scan', () => {
  const bad = notifications([{ content: { itemContent: { itemType: 'TimelineTweet' } } }]);
  for (const payload of [{}, notifications([], '9'), bad, notifications([cursor('a'), cursor('b')])])
    assert.throws(() => parseNotificationsPage(payload, '1'), /结构不完整/);
  assert.deepEqual(parseNotificationsPage(notifications([]), '1'), { items: [], nextCursor: null });
  const terminated = notifications([cursor()]);
  terminated.data.viewer_v2.user_results.result.notification_timeline.timeline.instructions.push({ type: 'TimelineTerminateTimeline', direction: 'Bottom' } as never);
  assert.equal(parseNotificationsPage(terminated, '1').nextCursor, null);
});

test('home pages retain all eligible items and use the shared ordinary bottom cursor', () => {
  const quoted = { ...tweet('200', '2', null), quoted_status_result: { result: tweet('900', '3', null) } };
  const promoted = entry(tweet('901', '3', null)); Object.assign(promoted.content.itemContent, { promotedMetadata: {} });
  const payload = home([entry(quoted), entry(quoted), promoted,
    ...Array.from({ length: 21 }, (_, index) => entry(tweet(String(index + 201), '2', null))), cursor('top', 'Top'), cursor('older')]);
  const page = parseHomePage(payload);
  assert.equal(page.items.length, 22); assert.equal(page.nextCursor, 'older');
  assert.ok(page.items.every(item => !['900', '901'].includes(item.post.id)));
  assert.equal(parseHomePosts(payload).length, 20, 'legacy single-page callers retain their item limit');
  const replaced = { data: { home: { home_timeline: { instructions: [{ type: 'TimelineReplaceEntry', entry: cursor('replacement') }] } } } };
  assert.deepEqual(parseHomePage(replaced), { items: [], nextCursor: 'replacement' });
  payload.data.home.home_timeline_urt.instructions.push({ type: 'TimelineTerminateTimeline', direction: 'Bottom' } as never);
  assert.equal(parseHomePage(payload).nextCursor, null);
  assert.deepEqual(parseHomePage(home([])), { items: [], nextCursor: null });
  for (const invalid of [{}, home([cursor('a'), cursor('b')]), home([cursor('')]), home([{}])])
    assert.throws(() => parseHomePage(invalid), /结构已变化|结构不完整/);
});

test('homePage classifies cursor-based POST reads as immediate reads and still charges home quota', async () => {
  let now = 0;
  const waits: number[] = [];
  const requests: Record<string, unknown>[] = [];
  const queue = new XRequestQueue({ now: () => now, wait: async delay => { waits.push(delay); now += delay; } });
  const f = fixture(async (input, init) => {
    assert.equal(new URL(String(input)).pathname.split('/').at(-1), 'HomeTimeline');
    assert.equal(init?.method, 'POST');
    assert.match(new Headers(init?.headers).get('cookie')!, /twid=u%3D1/);
    const body = JSON.parse(String(init?.body)); requests.push(body.variables);
    assert.equal(body.queryId, new URL(String(input)).pathname.split('/').at(-2));
    assert.equal(body.variables.count, 20); assert.equal(body.variables.includePromotedContent, false);
    return Response.json(home([entry(tweet(body.variables.cursor ? '201' : '200', '2', null)), ...(body.variables.cursor ? [] : [cursor('older')])]));
  }, DEFAULT_ACCOUNT_DAILY_LIMITS, queue);
  try {
    await withQueuedXRequests(async () => {
      const first = await f.client.homePage(f.identity);
      assert.equal(first.nextCursor, 'older'); assert.equal(first.items[0]?.post.id, '200');
      const second = await f.client.homePage(f.identity, first.nextCursor!);
      assert.equal(second.nextCursor, null); assert.equal(second.items[0]?.post.id, '201');
      const single = await f.client.home(f.identity, ['10', '11']);
      assert.equal(single.length, 1);
    });
    assert.equal(requests.length, 3); assert.deepEqual(waits, []);
    assert.equal(requests[0]?.cursor, undefined); assert.equal(requests[1]?.cursor, 'older');
    assert.deepEqual(requests[0]?.seenTweetIds, []); assert.deepEqual(requests[2]?.seenTweetIds, ['10', '11']);
    const { used } = f.settings.configuration.requestLimits.view(f.account.id);
    assert.equal(used.home, 3); assert.equal(used.posts, 0);
  } finally { f.db.close(); }
});

test('home pages reject HTTP 200 business errors without returning partial items or retrying', async () => {
  let sends = 0;
  const f = fixture(async () => { sends++; return Response.json({ ...home([entry(tweet('200'))]), errors: [{ code: 131 }] }); });
  try {
    await assert.rejects(f.client.homePage(f.identity, 'older'), /X 请求失败.*131/);
    assert.equal(sends, 1); assert.equal(f.settings.configuration.requestLimits.view(f.account.id).used.home, 1);
  } finally { f.db.close(); }
});

test('home pages refuse exhausted quota and a changed actor before sending', async () => {
  let sends = 0;
  const f = fixture(async () => { sends++; return Response.json(home([])); }, { ...DEFAULT_ACCOUNT_DAILY_LIMITS, home: 0 });
  try {
    await assert.rejects(f.client.homePage(f.identity), AccountRequestLimitError);
    f.settings.update({ x: { cookies: [{ id: f.account.id, name: 'Mock actor', enabled: true, cookie: 'auth_token=new; ct0=new; twid=u%3D9' }] } });
    await assert.rejects(f.client.homePage(f.identity, 'older'), /账号已改变/);
    assert.equal(sends, 0);
  } finally { f.db.close(); }
});

test('interaction adapters preserve account, cursor and target and charge distinct read/write quotas', async () => {
  const requests: Array<{ name: string; method: string | undefined; variables: Record<string, unknown> }> = [];
  const f = fixture(async (input, init) => {
    const url = new URL(String(input)), name = url.pathname.split('/').at(-1)!;
    const payload = init?.body ? JSON.parse(String(init.body)) : Object.fromEntries([...url.searchParams].map(([k, v]) => [k, JSON.parse(v)]));
    assert.match(new Headers(init?.headers).get('cookie')!, /auth_token=fake/);
    assert.equal(new Headers(init?.headers).get('x-csrf-token'), 'fake-csrf');
    requests.push({ name, method: init?.method, variables: payload.variables });
    if (name === 'NotificationsTimeline') return Response.json(notifications([entry(tweet('200')), cursor()]));
    if (name === 'UserTweets') return Response.json(own([entry(tweet('100', '1', null))]));
    if (name === 'TweetDetail') return Response.json(detail([entry(tweet('100', '1', null, '1', true)), module([tweet('200')])]));
    assert.equal(name, 'FavoriteTweet'); assert.equal(payload.queryId, url.pathname.split('/').at(-2));
    return Response.json({ data: { favorite_tweet: 'Done' } });
  });
  try {
    await f.client.notificationsPage(f.identity, 'older-notifications');
    await f.client.ownPosts(f.identity);
    await f.client.repliesPage(f.identity, '100', 'older-comments');
    assert.equal(await f.client.likeState(f.identity, '100'), true);
    await f.client.like(f.identity, '100');
    assert.deepEqual(requests.map(x => x.name), ['NotificationsTimeline', 'UserTweets', 'TweetDetail', 'TweetDetail', 'FavoriteTweet']);
    assert.equal(requests[0]!.variables.cursor, 'older-notifications'); assert.equal(requests[0]!.variables.timeline_type, 'All');
    assert.equal(requests[1]!.variables.userId, '1'); assert.equal(requests[2]!.variables.focalTweetId, '100');
    assert.equal(requests[1]!.variables.withCommunity, true); assert.equal(requests[1]!.variables.includePromotedContent, false);
    assert.equal(requests[2]!.variables.cursor, 'older-comments'); assert.equal(requests[4]!.variables.tweet_id, '100');
    assert.deepEqual(requests.map(x => x.method), ['GET', 'GET', 'GET', 'GET', 'POST']);
    const { used } = f.settings.configuration.requestLimits.view(f.account.id);
    assert.equal(used.notifications, 1); assert.equal(used.posts, 3); assert.equal(used.like, 1); assert.equal(used.reply, 0);
  } finally { f.db.close(); }
});

test('unconfirmed or rejected likes never retry and do not invalidate a working Cookie', async () => {
  for (const response of [{ data: {} }, { data: { favorite_tweet: 'Done' }, errors: [{ code: 226 }] }]) {
    let sends = 0;
    const f = fixture(async () => { sends++; return Response.json(response); });
    try {
      await assert.rejects(f.client.like(f.identity, '100'), /未确认点赞结果|拒绝了点赞请求/);
      assert.equal(sends, 1); assert.equal(f.settings.configuration.requestLimits.view(f.account.id).used.like, 1);
      assert.notEqual(f.settings.getX().cookies.find(x => x.id === f.account.id)?.status, 'invalid');
    } finally { f.db.close(); }
  }
});

test('like and notification quota refusal, stale account and invalid target never send', async () => {
  let sends = 0;
  const f = fixture(async () => { sends++; return Response.json({}); }, { ...DEFAULT_ACCOUNT_DAILY_LIMITS, like: 0, notifications: 0 });
  try {
    await assert.rejects(f.client.like(f.identity, '100'), AccountRequestLimitError);
    await assert.rejects(f.client.notificationsPage(f.identity), AccountRequestLimitError);
    await assert.rejects(f.client.like(f.identity, 'not-an-id'), /ID 无效/);
    f.settings.update({ x: { cookies: [{ id: f.account.id, name: 'Mock actor', enabled: true, cookie: 'auth_token=new; ct0=new; twid=u%3D9' }] } });
    await assert.rejects(f.client.likeState(f.identity, '100'), /账号已改变/);
    assert.equal(sends, 0);
  } finally { f.db.close(); }
});

test('interaction reads do not delay or reset the shared task write interval', async () => {
  let now = 0;
  const waits: number[] = [], calls: Array<{ name: string; at: number }> = [];
  const queue = new XRequestQueue({ now: () => now, wait: async delay => { waits.push(delay); now += delay; } });
  const f = fixture(async input => {
    const name = new URL(String(input)).pathname.split('/').at(-1)!;
    calls.push({ name, at: now });
    if (name === 'NotificationsTimeline') return Response.json(notifications([]));
    if (name === 'UserTweets') return Response.json(own([entry(tweet('100', '1', null))]));
    if (name === 'TweetDetail') return Response.json(detail([entry(tweet('100', '1', null)), module([tweet('200')])]));
    assert.equal(name, 'FavoriteTweet');
    return Response.json({ data: { favorite_tweet: 'Done' } });
  }, DEFAULT_ACCOUNT_DAILY_LIMITS, queue);
  try {
    await withQueuedXRequests(async () => {
      await f.client.notificationsPage(f.identity);
      await f.client.like(f.identity, '100');
      now = 2_000;
      await f.client.ownPosts(f.identity);
      await f.client.repliesPage(f.identity, '100');
      assert.equal(await f.client.likeState(f.identity, '100'), false);
      assert.deepEqual(waits, []);
      await f.client.like(f.identity, '200');
    });
    assert.deepEqual(calls.map(call => call.at), [0, 0, 2_000, 2_000, 2_000, 10_000]);
    assert.deepEqual(waits, [8_000]);
  } finally { queue.stop(); f.db.close(); }
});

test('queued likes recheck credentials after waiting and do not consume quota when blocked', async () => {
  let now = 0, sends = 0;
  let mutate: () => void = () => {};
  const queue = new XRequestQueue({ now: () => now, wait: async delay => { now += delay; mutate(); } });
  const f = fixture(async () => { sends++; return Response.json({ data: { favorite_tweet: 'Done' } }); }, DEFAULT_ACCOUNT_DAILY_LIMITS, queue);
  try {
    mutate = () => f.settings.update({ x: { cookies: [{ id: f.account.id, name: 'Mock actor', enabled: true, cookie: 'auth_token=new; ct0=new; twid=u%3D1' }] } });
    await withQueuedXRequests(async () => {
      await f.client.like(f.identity, '100');
      await assert.rejects(f.client.like(f.identity, '101'), /Cookie|凭证/);
    });
    assert.equal(sends, 1); assert.equal(f.settings.configuration.requestLimits.view(f.account.id).used.like, 1);
  } finally { f.db.close(); }
});

test('X writes distinguish account errors from target refusals, GraphQL failures and transport errors', async () => {
  const resetAt = 4_102_444_800_000;
  const cases = [
    { response: () => new Response('login expired', { status: 401 }), kind: 'authentication' },
    { response: () => Response.json({ errors: [{ extensions: { code: '89' } }] }), kind: 'authentication' },
    { response: () => new Response('rate limited', { status: 429, headers: { 'retry-after': new Date(resetAt).toUTCString() } }), kind: 'rate_limit' },
    { response: () => Response.json({ errors: [{ code: 88 }] }, { headers: { 'x-rate-limit-reset': String(resetAt / 1000) } }), kind: 'rate_limit' },
    { response: () => Response.json({ errors: [{ code: 200 }] }, { status: 403 }), kind: undefined },
    { response: () => new Response('<html>Cloudflare</html>', { status: 403 }), kind: undefined },
    { response: () => Response.json({ errors: [{ code: 144 }] }, { status: 404 }), kind: undefined },
    { response: () => Response.json({ errors: [{ code: 226 }] }), kind: undefined },
    { response: () => Response.json({ errors: [{ message: 'expired Cookie; 429' }] }), kind: undefined },
    { response: () => { throw new Error('connection reset'); }, kind: undefined },
  ];
  for (const scenario of cases) {
    let sends = 0;
    const f = fixture(async url => {
      assert.ok(String(url).endsWith('/FavoriteTweet')); sends++; return scenario.response();
    });
    try {
      await assert.rejects(f.client.like(f.identity, '100'), error => {
        const failure = getXAccountFailure(error);
        assert.equal(failure?.kind, scenario.kind);
        if (failure) assert.equal(failure.writeResultUncertain, false);
        if (failure?.kind === 'rate_limit') assert.equal(failure.retryAt, resetAt);
        return true;
      });
      assert.equal(sends, 1);
      assert.equal(f.settings.getX().cookies[0]?.status === 'invalid', scenario.kind === 'authentication');
      assert.equal(f.settings.configuration.requestLimits.view(f.account.id).used.like, 1);
    } finally { f.db.close(); }
  }
});

test('account errors during post-follow confirmation retain the uncertain sent-write boundary', async () => {
  const resetAt = 4_102_444_800_000;
  for (const mode of ['authentication', 'rate_limit', 'local_quota'] as const) {
    let writes = 0, reads = 0;
    const f = fixture(async url => {
      if (String(url).endsWith('/friendships/create.json')) {
        writes++; return Response.json({ id_str: '2', following: false });
      }
      assert.ok(String(url).includes('/UserByRestId?')); reads++;
      return mode === 'authentication' ? new Response('login expired', { status: 401 })
        : new Response('rate limited', { status: 429, headers: { 'x-rate-limit-reset': String(resetAt / 1000) } });
    }, { ...DEFAULT_ACCOUNT_DAILY_LIMITS, profile: mode === 'local_quota' ? 0 : 10 });
    try {
      await assert.rejects(f.client.follow(f.identity, '2'), error => {
        assert.ok(error instanceof Error); assert.match(error.message, /关注请求已发送/);
        assert.ok(!(error instanceof AccountRequestLimitError), 'a sent follow is not an unsent local quota refusal');
        const failure = getXAccountFailure(error);
        assert.equal(failure?.kind, mode === 'authentication' ? 'authentication' : 'rate_limit');
        assert.equal(failure?.writeResultUncertain, true);
        if (failure?.kind === 'rate_limit') assert.equal(failure.retryAt,
          mode === 'local_quota' ? Date.parse(f.settings.configuration.requestLimits.view(f.account.id).resetsAt) : resetAt);
        return true;
      });
      assert.equal(writes, 1); assert.equal(reads, mode === 'local_quota' ? 0 : 1);
    } finally { f.db.close(); }
  }
});
