import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { FollowingEntry, FollowingSyncStatus } from '@fast-social/contracts';
import { createApp } from '../../app.ts';
import { openDatabase } from '../../db/database.ts';
import { SettingsRepository } from '../../repositories/settings-repository.ts';
import { XClient, XRelationshipRateLimitError } from './x-client.ts';
import { parseXFollowingPage } from './x-parser.ts';
import { XRequestQueue, withQueuedXRequests } from './request-queue.ts';
import { X_OPERATIONS } from './x-operations.ts';

function payload(entries: unknown[], terminate = false) {
  const instructions = [
    { type: 'TimelineAddEntries', entries },
    ...(terminate ? [{ type: 'TimelineTerminateTimeline', direction: 'Bottom' }] : []),
  ];
  return { data: { user: { result: { rest_id: '1', timeline: { timeline: { instructions } } } } } };
}

function userEntry(id: string, fields: Record<string, unknown> = {}) {
  return {
    entryId: `user-${id}`,
    content: { itemContent: { user_results: { result: {
      rest_id: id,
      core: { screen_name: `target${id}`, name: `Target ${id}` },
      profile_bio: { description: 'About' },
      ...fields,
    } } } },
  };
}

const bottom = { entryId: 'cursor-bottom-1', content: { cursorType: 'Bottom', value: 'next-page' } };

test('Following parser keeps explicit inbound and blue verification evidence with pagination validation', () => {
  const page = parseXFollowingPage(payload([
    userEntry('9', { relationship_perspectives: { following: true, followed_by: true }, is_blue_verified: true, verification: { verified: false } }),
    userEntry('9'),
    userEntry('10', { relationship_perspectives: { following: true, followed_by: false }, legacy: { followed_by: true }, is_blue_verified: true, verification: { verified: false } }),
    userEntry('11', { legacy: { followed_by: true } }),
    userEntry('12', { relationship_perspectives: { following: true, followed_by: 'true' }, verification: { verified: true } }),
    bottom,
  ]), '1');
  assert.deepEqual(page.users.map(({ id, username, bio, followedBy, blueVerified }) => ({ id, username, bio, followedBy, blueVerified })), [
    { id: '9', username: 'target9', bio: 'About', followedBy: true, blueVerified: true },
    { id: '10', username: 'target10', bio: 'About', followedBy: false, blueVerified: true },
    { id: '11', username: 'target11', bio: 'About', followedBy: true, blueVerified: undefined },
    { id: '12', username: 'target12', bio: 'About', followedBy: null, blueVerified: undefined },
  ]);
  assert.equal(page.nextCursor, 'next-page');
  assert.deepEqual(parseXFollowingPage(payload([bottom], true), '1'), { users: [], nextCursor: null });
  assert.deepEqual(parseXFollowingPage(payload([bottom]), '1'), { users: [], nextCursor: 'next-page' });
  assert.deepEqual(parseXFollowingPage(payload([]), '1'), { users: [], nextCursor: null });
  assert.throws(() => parseXFollowingPage(payload([userEntry('9')]), '2'), /结构不完整/);
  assert.throws(() => parseXFollowingPage(payload([{ entryId: 'user-99', content: { itemContent: {} } }]), '1'), /结构不完整/);
  assert.throws(() => parseXFollowingPage(payload([bottom, { content: { cursorType: 'Bottom', value: 'other' } }]), '1'), /结构不完整/);
  assert.throws(() => parseXFollowingPage({ data: {} }, '1'), /结构不完整/);
});

test('Following pages read immediately with the selected account and Profile allowance; 429 preserves reset', async () => {
  const db = openDatabase(':memory:');
  const settings = new SettingsRepository(db);
  const account = settings.configuration.saveAccount({
    name: 'Fake', username: 'selected', cookie: 'auth_token=fake; ct0=fake; twid=u%3D1',
  });
  settings.configuration.saveAccount({
    name: 'Other', username: 'other', cookie: 'auth_token=other; ct0=other; twid=u%3D2',
  });
  let now = 0;
  const queue = new XRequestQueue({ now: () => now, wait: async ms => { now += ms; } });
  const calls: number[] = [];
  const resetSeconds = Math.floor(Date.now() / 1000) + 600;
  const reader = new XClient(settings, queue, async (url, init) => {
    const first = calls.length === 0;
    calls.push(now);
    const request = new URL(String(url));
    const headers = new Headers(init?.headers);
    assert.equal(request.origin + request.pathname, `https://x.com/i/api/graphql/${X_OPERATIONS.following.id}/Following`);
    assert.equal(init?.method ?? 'GET', 'GET');
    assert.equal(headers.get('cookie'), 'auth_token=fake; ct0=fake; twid=u%3D1');
    assert.equal(headers.get('referer'), 'https://x.com/selected/following');
    assert.equal(headers.has('x-client-transaction-id'), false);
    assert.deepEqual(JSON.parse(request.searchParams.get('variables')!), {
      userId: '1', count: 20, includePromotedContent: false, withGrokTranslatedBio: true,
      ...(first ? {} : { cursor: 'next-page' }),
    });
    const features = JSON.parse(request.searchParams.get('features')!);
    assert.equal(features.responsive_web_graphql_timeline_navigation_enabled, true);
    assert.equal(request.searchParams.get('fieldToggles'), null);
    return first ? Response.json(payload([userEntry('9'), bottom])) : new Response(null, {
      status: 429, headers: { 'x-rate-limit-reset': String(resetSeconds), 'retry-after': '10' },
    });
  });
  try {
    await assert.rejects(reader.fetchFollowingPage(account.id, '2'), /身份已变化/);
    await withQueuedXRequests(async () => {
      assert.equal((await reader.fetchFollowingPage(account.id, '1')).nextCursor, 'next-page');
      await assert.rejects(reader.fetchFollowingPage(account.id, '1', 'next-page'),
        error => error instanceof XRelationshipRateLimitError && error.status === 429 && error.retryAt === resetSeconds * 1000);
    });
    assert.deepEqual(calls, [0, 0]);
    assert.equal(settings.configuration.requestLimits.view(account.id).used.profile, 2);
  } finally {
    queue.stop();
    db.close();
  }
});

test('Following sync publishes mutual evidence from Following alone and retains it on a failed scan', async () => {
  const db = openDatabase(':memory:');
  const settings = new SettingsRepository(db);
  const account = settings.configuration.saveAccount({
    name: 'Fake', username: 'selected', cookie: 'auth_token=fake; ct0=fake; twid=u%3D1',
  });
  const calls: string[] = [];
  let mode: 'initial' | 'error' | 'changed' = 'initial';
  const app = createApp({
    database: db,
    xRequestQueue: new XRequestQueue({ intervalMs: 0 }),
    fetchImpl: async (url, init) => {
      const endpoint = new URL(String(url));
      const operation = endpoint.pathname.split('/').at(-1)!;
      calls.push(operation);
      assert.equal(endpoint.origin, 'https://x.com');
      assert.equal(init?.method ?? 'GET', 'GET');
      assert.equal(operation, 'Following');
      assert.equal(new Headers(init?.headers).has('x-client-transaction-id'), false);
      if (mode === 'error') return new Response(null, { status: 404 });
      return Response.json(payload(mode === 'initial' ? [
        userEntry('9', { relationship_perspectives: { followed_by: true }, is_blue_verified: true, verification: { verified: false } }),
        userEntry('10', { relationship_perspectives: { followed_by: true } }),
      ] : [
        userEntry('9', { relationship_perspectives: { followed_by: false }, is_blue_verified: false }),
        userEntry('11'),
      ]));
    },
  });
  const list = `/api/accounts/${account.id}/following`;
  const sync = `${list}/sync`;
  async function runSync(expectedStatus: 'done' | 'failed'): Promise<Map<string, FollowingEntry>> {
    assert.equal((await app.inject({ method: 'POST', url: sync })).json().data.status, 'running');
    let state: FollowingSyncStatus | undefined;
    for (let i = 0; i < 30; i++) {
      state = (await app.inject({ method: 'GET', url: sync })).json().data;
      if (state?.status !== 'running') break;
      await setImmediate();
    }
    assert.equal(state?.status, expectedStatus);
    if (expectedStatus === 'failed') assert.match(state.error ?? '', /Following.*404/);
    const rows: FollowingEntry[] = (await app.inject({ method: 'GET', url: list })).json().data;
    return new Map(rows.map(row => [row.user.id, row]));
  }
  try {
    assert.equal((await app.inject({ method: 'GET', url: sync })).json().data.enabled, false);
    const first = await runSync('done');
    assert.ok([...first.values()].every(row => row.status === 'following' && row.followedBy && row.summaryStatus === 'none'));
    assert.equal(first.size, 2);
    assert.equal(first.get('9')?.user.blueVerified, true);
    mode = 'error';
    assert.deepEqual(await runSync('failed'), first);
    mode = 'changed';
    const second = await runSync('done');
    assert.equal(second.get('9')?.followedBy, false);
    assert.equal(second.get('9')?.user.blueVerified, false);
    assert.equal(second.get('10')?.status, 'not_following');
    assert.equal(second.get('10')?.followedBy, true);
    assert.equal(second.get('11')?.followedBy, null);
    assert.deepEqual(calls, ['Following', 'Following', 'Following']);
  } finally {
    await app.close();
  }
});
