import assert from 'node:assert/strict';
import test from 'node:test';
import { RANDOM_WORKFLOW_ACCOUNT, workflowConfiguration, type SocialPost, type WorkflowInput } from '@fast-social/contracts';
import { openDatabase } from '../db/database.ts';
import { SettingsRepository } from '../repositories/settings-repository.ts';
import { AccountRequestLimitError } from '../configuration/request-limits.ts';
import type { OutreachPost } from '../outreach/types.ts';
import { WorkflowRepository } from './repository.ts';
import { WorkflowService } from './service.ts';
import { validateWorkflow } from './routes.ts';
import { AccountRepository } from '../repositories/account-repository.ts';
import { MonitorRepository } from '../repositories/monitor-repository.ts';
import { MonitorRunner } from '../monitor/monitor-runner.ts';
import type { BatchInput, BatchMatcher } from '../ai/batch-matcher.ts';
import type { TelegramNotifier } from '../telegram/telegram-notifier.ts';
import { FollowingRepository } from '../following/repository.ts';
import { FollowingService } from '../following/service.ts';
import { XRequestQueue } from '../adapters/x/request-queue.ts';
import { parseLikeState } from '../adapters/x/interaction-parser.ts';

const item = (id: string, userId = '2', extra: Partial<SocialPost> = {}): OutreachPost => ({
  post: { id, platform: 'x', author: 'author', text: `Post ${id}`, type: 'post',
    createdAt: '2026-12-02T00:00:00Z', url: `https://x.com/author/status/${id}`, ...extra },
  userId, name: 'Author', following: false, followedBy: false,
});

function fixture() {
  const db = openDatabase(':memory:'), settings = new SettingsRepository(db), repo = new WorkflowRepository(db);
  const actor = settings.configuration.saveAccount({ name: 'Actor', username: 'actor', cookie: 'auth_token=mock; ct0=mock; twid=u%3D1' });
  const other = settings.configuration.saveAccount({ name: 'Other', username: 'other', cookie: 'auth_token=mock-other; ct0=mock-other; twid=u%3D3' });
  const state = {
    entries: [item('100')], homeReads: 0, aiReads: 0, randomReads: 0, random: 0.1,
    likes: [] as string[], likeReads: [] as string[], liked: new Set<string>(),
    notifications: [] as string[],
  };
  const deps: ConstructorParameters<typeof WorkflowService>[0] = {
    repository: repo, settings,
    x: {
      identity: id => ({ cookieId: id, actorId: settings.configuration.accounts().find(account => account.id === id)!.actorId }),
      home: async () => { state.homeReads++; return state.entries; },
      likeState: async (identity, id) => { const key = `${identity.actorId}:${id}`; state.likeReads.push(key); return state.liked.has(key); },
      like: async (identity, id) => {
        const key = `${identity.actorId}:${id}`; state.likes.push(key); state.liked.add(key);
      },
      follow: async () => { throw new Error('unexpected follow'); },
      reply: async () => { throw new Error('unexpected reply'); },
      relationship: async () => ({ following: false, followedBy: false }),
    },
    timeline: async () => { throw new Error('unexpected user timeline'); }, userId: async () => '2',
    evaluateBatch: async (_condition, posts) => { state.aiReads++; return posts.map(post => ({ postId: post.id, matched: true, message: 'matched' })); },
    generate: async () => { throw new Error('unexpected generation'); },
    notify: async (_content, post) => { state.notifications.push(post.id); },
    random: () => { state.randomReads++; return state.random; },
  };
  const input: WorkflowInput = { name: 'Like workflow', accountId: actor.id, source: 'home', usernames: [],
    condition: 'All posts', intervalMinutes: 15, enabled: true, actions: [{ type: 'like', probability: 100 }] };
  return { db, settings, repo, actor, other, state, deps, input };
}

async function retry(service: WorkflowService, workflowId: string, confirmUncertain = false) {
  const plan = service.retryPlan(workflowId);
  assert.ok(service.retryOnce(workflowId, { configuration: plan.configuration, runId: plan.run?.id, revision: plan.revision,
    recordIds: plan.records.map(record => record.id), restoreEnabled: plan.restoreEnabled, confirmUncertain }));
  await service.run(workflowId);
}

function replyQuota(h: ReturnType<typeof fixture>, blockedPost: string) {
  const state = { limited: true, sent: [] as string[] };
  h.deps.x.reply = async (_identity, postId) => {
    if (state.limited && postId === blockedPost)
      throw new AccountRequestLimitError('Actor', 'reply', 1, 1, '2099-01-01T00:00:00Z');
    state.sent.push(postId);
    return '900';
  };
  return state;
}

const fixedReply = { type: 'reply', mode: 'text', text: 'Mock reply' } as const;

function userListener(h: ReturnType<typeof fixture>, forbidAI: boolean) {
  const accounts = new AccountRepository(h.db), reads = { profile: 0, pages: 0, ai: 0 };
  const runner = new MonitorRunner({ accounts, monitors: new MonitorRepository(h.db), telegram: {} as TelegramNotifier,
    social: {
      fetchAccount: async (username, cookieId) => {
        assert.equal(cookieId, h.actor.id); reads.profile++;
        return { id: '2', username, name: 'Author', bio: 'Mock profile', fetchedAt: '2026-12-02T00:00:00Z' };
      },
      fetchTimelinePage: async (_account, _cursor, surface, cookieId) => {
        assert.equal(cookieId, h.actor.id); assert.equal(surface, 'posts'); reads.pages++;
        return { posts: h.state.entries.map(entry => entry.post), nextCursor: null };
      },
      fetchRecentPosts: async () => { throw new Error('must use the paginated user listener'); },
    },
    matcher: { analyze: async (input: BatchInput) => {
      reads.ai++;
      if (forbidAI) throw new Error('disabled user filtering must not call AI');
      return { memory: null, decisions: input.rules.flatMap(rule => rule.postIds.map(postId => ({
        postId, ruleId: rule.id, status: 'match', reason: 'AI match', evidenceIds: [postId],
      }))) };
    } } as unknown as BatchMatcher,
  });
  h.deps.userListener = runner;
  return { accounts, reads };
}

test('notification filtering and existing-state checks do not wait; only missing follow and like writes use ten-second slots', async () => {
  const h = fixture(), events: string[] = [], waits: number[] = [];
  let now = 0, newlyFollowing = false;
  const queue = new XRequestQueue({ now: () => now, wait: async ms => { waits.push(ms); now += ms; } });
  const read = <T>(name: string, work: () => T) => queue.request('read', async () => { events.push(`${name}:${now}`); return work(); });
  const write = <T>(name: string, work: () => T) => queue.request('write', async () => { events.push(`${name}:${now}`); return work(); });
  const entries = [
    { ...item('100', '2', { author: 'snapshot', type: 'reply', liked: true }), following: true },
    item('101', '4', { author: 'remote', type: 'reply' }),
    item('102', '5', { author: 'newauthor', type: 'reply' }),
  ];
  const tracked = new FollowingService(new FollowingRepository(h.db), h.settings, {
    identity: h.deps.x.identity,
    profile: async (_identity, username) => read(`profile:${username}`, () => ({
      account: { id: username === 'remote' ? '4' : '5', username, name: username, bio: '', fetchedAt: '' },
      following: username === 'remote' || newlyFollowing, followedBy: false,
    })),
    follow: async () => write('follow', () => { newlyFollowing = true; return { following: true, followedBy: false }; }),
    unfollow: async () => { throw new Error('unexpected unfollow'); },
  }, async () => ({ summary: 'mock portrait', summaryEvidence: [] }));
  h.deps.x.notificationsPage = async (_identity, cursor) => read(`notifications:${cursor ?? 'top'}`, () =>
    cursor ? { items: [entries[2]!], nextCursor: null } : { items: entries.slice(0, 2), nextCursor: 'next' });
  h.deps.x.follow = tracked.follow.bind(tracked);
  h.deps.x.followSkipReason = tracked.followSkipReason.bind(tracked);
  h.deps.x.likeState = async (_identity, id) => read(`like-state:${id}`, () => id === '101');
  h.deps.x.like = async (_identity, id) => write(`like:${id}`, () => { h.state.likes.push(id); });
  h.deps.deferPortraits = tracked.deferPortraits.bind(tracked);
  h.deps.evaluateBatch = async (_condition, posts) => {
    events.push(`condition-ai:${now}`); now += 2_000;
    return posts.map(post => ({ postId: post.id, matched: true, message: 'matched' }));
  };
  const service = new WorkflowService(h.deps), w = h.repo.save({ ...h.input, source: 'notifications', maxPages: 2,
    actions: [{ type: 'follow' }, { type: 'like', probability: 100 }] });
  try {
    await queue.run(async () => { events.push(`previous-write:${now}`); });
    await service.run(w.id);
    for (let i = 0; i < 20 && tracked.list(w.accountId)[0]?.summaryStatus !== 'done'; i++)
      await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.runs()[0]?.status, 'done');
    assert.deepEqual(events.slice(0, 9), ['previous-write:0', 'notifications:top:0', 'notifications:next:0', 'condition-ai:0',
      'profile:remote:2000', 'like-state:101:2000', 'profile:newauthor:2000', 'follow:10000', 'like-state:102:10000']);
    assert.deepEqual(events.slice(9), ['like:102:20000', 'profile:newauthor:20000']);
    assert.deepEqual(waits, [8_000, 10_000]); assert.equal(now, 20_000);
    assert.deepEqual(h.state.likes, ['102']);
    assert.deepEqual([service.runs()[0]?.checked, service.runs()[0]?.completed, service.runs()[0]?.skipped], [3, 1, 2]);
    assert.ok(h.repo.records(w.id).filter(record => record.post.id !== '102').every(record =>
      record.status === 'skipped' && record.actions.every(action => action.status === 'skipped')));
  } finally { await service.stop(); await tracked.stop(); queue.stop(); h.db.close(); }
});

test('a probability-skipped like still runs the next notification action', async () => {
  const h = fixture(); h.state.random = 0.9;
  const service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, actions: [{ type: 'like', probability: 20 }, { type: 'notify', content: '' }] });
  try {
    await service.run(w.id);
    assert.deepEqual(h.state.likes, []); assert.deepEqual(h.state.likeReads, []);
    assert.deepEqual(h.state.notifications, ['100']); assert.equal(h.state.randomReads, 1);
    assert.deepEqual(h.repo.records(w.id)[0]?.actions.map(action => action.status), ['skipped', 'done']);
    assert.equal(service.runs()[0]?.status, 'done'); assert.equal(service.runs()[0]?.completed, 1);
  } finally { await service.stop(); h.db.close(); }
});

test('a fresh round resamples a previously skipped like without resending a successful notification', async () => {
  const h = fixture(); h.state.random = 0.9;
  let service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, aiFilterEnabled: false, condition: '',
    actions: [{ type: 'like', probability: 20 }, { type: 'notify', content: 'once' }] });
  try {
    await service.run(w.id);
    const firstRun = service.runs()[0]!.id;
    assert.deepEqual(h.state.likes, []); assert.deepEqual(h.state.notifications, ['100']);
    assert.equal(h.state.randomReads, 1); assert.equal(h.repo.seen(w.id, '100'), true);
    await service.stop(); service = new WorkflowService(h.deps); h.state.random = 0.1;
    await service.run(w.id);
    assert.notEqual(service.runs()[0]?.id, firstRun);
    assert.deepEqual(h.state.likes, ['1:100']); assert.deepEqual(h.state.notifications, ['100']);
    assert.equal(h.state.randomReads, 2); assert.equal(h.state.homeReads, 2);
    assert.equal(service.runs()[0]?.checked, 1); assert.equal(service.runs()[0]?.completed, 1);
    assert.equal(service.runs()[0]?.skipped, 0);
    assert.deepEqual(h.repo.records(w.id)[0]?.actions.map(step => step.status), ['done', 'skipped']);
  } finally { await service.stop(); h.db.close(); }
});

test('a like-only round with no selected actions is skipped and the next round may draw again', async () => {
  const h = fixture(); h.state.random = 0.9;
  const service = new WorkflowService(h.deps), w = h.repo.save({ ...h.input, aiFilterEnabled: false, condition: '',
    actions: [{ type: 'like', probability: 20 }] });
  try {
    await service.run(w.id);
    assert.equal(service.runs()[0]?.completed, 0); assert.equal(service.runs()[0]?.skipped, 1);
    assert.equal(h.repo.records(w.id)[0]?.status, 'skipped');
    h.state.random = 0.1;
    await service.run(w.id);
    assert.equal(h.state.randomReads, 2); assert.deepEqual(h.state.likes, ['1:100']);
    assert.equal(service.runs()[0]?.completed, 1); assert.equal(service.runs()[0]?.skipped, 0);
  } finally { await service.stop(); h.db.close(); }
});

for (const legacyCounts of [false, true]) test(`skipped and completed record counts survive retry without duplication (${legacyCounts ? 'legacy missing counters' : 'current snapshot'})`, async () => {
  const h = fixture(); h.state.entries = [item('100'), item('101'), item('102')]; h.state.liked.add('1:100');
  let limited = true;
  const originalLike = h.deps.x.like!;
  h.deps.x.like = async (...args) => {
    if (limited && args[1] === '102') throw new AccountRequestLimitError('Actor', 'like', 1, 1, '2099-01-01T00:00:00Z');
    await originalLike(...args);
  };
  let service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, aiFilterEnabled: false, condition: '' });
  try {
    await service.run(w.id);
    const runId = service.runs()[0]!.id;
    assert.deepEqual([service.runs()[0]?.status, service.runs()[0]?.completed, service.runs()[0]?.skipped], ['limited', 1, 1]);
    await service.stop();
    if (legacyCounts) {
      const checkpoint = h.repo.checkpoint(w.id)!;
      delete checkpoint.run.skipped;
      delete checkpoint.progress!.skipped;
      h.repo.saveCheckpoint(checkpoint);
    }
    service = new WorkflowService(h.deps); limited = false;
    h.state.liked.add('1:102'); // The user liked the blocked post before recovery.
    assert.deepEqual([service.runs()[0]?.completed, service.runs()[0]?.skipped], [1, 1]);
    await retry(service, w.id);
    assert.equal(service.runs()[0]?.id, runId);
    assert.deepEqual([service.runs()[0]?.status, service.runs()[0]?.completed, service.runs()[0]?.skipped], ['done', 1, 2]);
    assert.deepEqual(h.state.likes, ['1:101']); assert.equal(h.state.homeReads, 1);
    assert.equal(h.repo.records(w.id).filter(record => record.status === 'skipped').length, 2);
    await service.stop(); service = new WorkflowService(h.deps);
    assert.deepEqual([service.runs()[0]?.completed, service.runs()[0]?.skipped], [1, 2]);
  } finally { await service.stop(); h.db.close(); }
});

test('reply and notification history survives the display limit and matches type ordinals after actions are reordered', async () => {
  const h = fixture(), replies: string[] = [];
  h.deps.x.reply = async (_identity, _id, text) => { replies.push(text); return String(900 + replies.length); };
  let service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, aiFilterEnabled: false, condition: '', actions: [
    { type: 'reply', mode: 'text', text: 'first reply' }, { type: 'notify', content: 'first notice' },
    { type: 'reply', mode: 'text', text: 'second reply' }, { type: 'notify', content: 'second notice' },
  ] });
  try {
    await service.run(w.id);
    const original = h.repo.records(w.id)[0]!;
    assert.equal(original.actorId, '1'); assert.equal(original.resume, undefined);
    assert.deepEqual(replies, ['first reply', 'second reply']); assert.equal(h.state.notifications.length, 2);
    // History UI is capped at 100, but external-action protection must inspect the full history.
    for (let i = 0; i < 100; i++) h.repo.record({ ...original, id: `unrelated-${i}`, post: item(String(1000 + i)).post });
    assert.equal(h.repo.records(w.id).length, 100);
    assert.ok(h.repo.records(w.id).every(record => record.post.id !== '100'));
    const edited = h.repo.save({ ...w, condition: 'edited condition', actions: [
      { type: 'notify', content: 'edited first notice' }, { type: 'reply', mode: 'text', text: 'edited first reply' },
      { type: 'notify', content: 'edited second notice' }, { type: 'reply', mode: 'text', text: 'edited second reply' },
      { type: 'like', probability: 100 },
    ] }, w.id);
    await service.stop(); service = new WorkflowService(h.deps);
    await service.run(w.id);
    assert.deepEqual(replies, ['first reply', 'second reply']); assert.equal(h.state.notifications.length, 2);
    assert.deepEqual(h.state.likes, ['1:100']);
    assert.deepEqual(h.repo.records(w.id)[0]?.actions.map(step => step.status), ['skipped', 'skipped', 'skipped', 'skipped', 'done']);
    assert.equal(service.runs()[0]?.completed, 1); assert.equal(service.runs()[0]?.skipped, 0);
    h.repo.save({ ...edited, actions: [...edited.actions, { type: 'reply', mode: 'text', text: 'third reply' },
      { type: 'notify', content: 'third notice' }] }, w.id);
    await service.run(w.id);
    assert.deepEqual(replies, ['first reply', 'second reply', 'third reply']); assert.equal(h.state.notifications.length, 3);
    await service.run(w.id);
    assert.equal(replies.length, 3); assert.equal(h.state.notifications.length, 3);
    assert.equal(service.runs()[0]?.completed, 0); assert.equal(service.runs()[0]?.skipped, 1);
  } finally { await service.stop(); h.db.close(); }
});

test('reply and notification history is isolated by workflow and stable actor across account changes', async () => {
  const h = fixture(), replies: string[] = [];
  h.deps.x.reply = async identity => { replies.push(identity.actorId); return String(900 + replies.length); };
  const service = new WorkflowService(h.deps);
  const input: WorkflowInput = { ...h.input, aiFilterEnabled: false, condition: '',
    actions: [{ type: 'reply', mode: 'text', text: 'hello' }, { type: 'notify', content: '' }] };
  const w = h.repo.save(input), second = h.repo.save({ ...input, name: 'Independent workflow' });
  try {
    await service.run(w.id);
    // A stable X actor still owns the action after its old managed-account ID is retired.
    const original = h.repo.records(w.id)[0]!;
    h.repo.record({ ...original, accountId: 'retired-managed-account' });
    await service.run(second.id);
    h.repo.save({ ...w, accountId: h.other.id }, w.id);
    await service.run(w.id);
    assert.deepEqual(replies, ['1', '1', '3']); assert.equal(h.state.notifications.length, 3);
    h.repo.save(w, w.id); await service.run(w.id);
    assert.deepEqual(replies, ['1', '1', '3']); assert.equal(h.state.notifications.length, 3);
    assert.equal(service.runs().find(run => run.workflowId === w.id)?.skipped, 1);
    await service.run(w.id);
    assert.deepEqual(replies, ['1', '1', '3']); assert.equal(h.state.notifications.length, 3);
  } finally { await service.stop(); h.db.close(); }
});

for (const evidence of [
  { name: 'permanent actor across retired account', actorId: '1', accountId: 'retired', skip: true },
  { name: 'legacy resume actor across retired account', resumeActorId: '1', accountId: 'retired', skip: true },
  { name: 'unknown legacy actor on this account', accountId: 'current', skip: true },
  { name: 'unknown legacy actor on another account', accountId: 'retired', skip: false },
  { name: 'known other actor despite matching account', actorId: '3', accountId: 'current', skip: false },
  { name: 'known actor takes precedence over stale resume', actorId: '3', resumeActorId: '1', accountId: 'current', skip: false },
]) test(`historical action identity uses ${evidence.name}`, async () => {
  const h = fixture(), replies: string[] = [];
  h.deps.x.reply = async (_identity, id) => { replies.push(id); return '900'; };
  const w = h.repo.save({ ...h.input, aiFilterEnabled: false, condition: '', actions: [
    { type: 'reply', mode: 'text', text: 'hello' }, { type: 'notify', content: '' },
  ] });
  h.repo.record({ id: 'historic-success', workflowId: w.id, actorId: evidence.actorId,
    accountId: evidence.accountId === 'current' ? h.actor.id : evidence.accountId,
    ...(evidence.resumeActorId ? { resume: { configuration: '', userId: '2', following: false, actorId: evidence.resumeActorId } } : {}),
    post: item('100').post, reason: 'historical success', status: 'done',
    actions: [{ type: 'reply', status: 'done' }, { type: 'notify', status: 'done' }], createdAt: '2026-12-01T00:00:00Z' });
  const service = new WorkflowService(h.deps);
  try {
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done');
    assert.equal(replies.length, evidence.skip ? 0 : 1); assert.equal(h.state.notifications.length, evidence.skip ? 0 : 1);
    assert.equal(service.runs()[0]?.skipped, evidence.skip ? 1 : 0);
    assert.equal(service.runs()[0]?.completed, evidence.skip ? 0 : 1);
  } finally { await service.stop(); h.db.close(); }
});

for (const type of ['reply', 'notify'] as const) for (const status of ['running', 'uncertain'] as const)
test(`historical ${status} ${type} cannot be resent by starting a fresh round`, async () => {
  const h = fixture(), replies: string[] = [];
  h.deps.x.reply = async (_identity, id) => { replies.push(id); return '900'; };
  const action: WorkflowInput['actions'][number] = type === 'reply'
    ? { type, mode: 'text', text: 'hello' } : { type, content: 'notice' };
  const w = h.repo.save({ ...h.input, aiFilterEnabled: false, condition: '', actions: [action] });
  h.repo.record({ id: 'ambiguous-old-round', workflowId: w.id, accountId: h.actor.id, actorId: '1',
    post: item('100').post, reason: 'old round', status: 'uncertain', actions: [{ type, status }], createdAt: '2026-12-01T00:00:00Z' });
  const service = new WorkflowService(h.deps);
  try {
    await service.run(w.id);
    assert.deepEqual(replies, []); assert.deepEqual(h.state.notifications, []);
    assert.equal(service.runs()[0]?.status, 'done');
    assert.equal(service.runs()[0]?.skipped, 1);
    const current = h.repo.records(w.id).find(record => record.id !== 'ambiguous-old-round')!;
    assert.equal(current.status, 'skipped');
    assert.equal(current.actions[0]?.status, 'skipped');
    assert.match(current.actions[0]?.result ?? '', /确认|核对|不确定/);
    await service.run(w.id);
    assert.deepEqual(replies, []); assert.deepEqual(h.state.notifications, []);
  } finally { await service.stop(); h.db.close(); }
});

for (const aiFilterEnabled of [undefined, false]) test(`restart retains sampled likes and completed actions with AI ${aiFilterEnabled === false ? 'disabled' : 'enabled by default'}`, async () => {
  const h = fixture(); h.state.entries.push(item('101'));
  const replies = replyQuota(h, '101');
  const draws = [0.1, 0.9];
  h.deps.random = () => { h.state.randomReads++; return draws.shift() ?? 0.1; };
  let service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, aiFilterEnabled, condition: aiFilterEnabled === false ? '' : h.input.condition,
    actions: [{ type: 'like', probability: 50 }, fixedReply, { type: 'notify', content: '' }] });
  try {
    await service.run(w.id);
    const original = service.runs()[0]!;
    assert.equal(original.status, 'limited'); assert.equal(h.state.randomReads, 2);
    assert.deepEqual(h.state.likes, ['1:100']); assert.deepEqual(h.state.notifications, ['100']);
    assert.deepEqual(h.repo.records(w.id).find(record => record.post.id === '101')?.actions.map(action => action.status), ['skipped', 'pending', 'pending']);
    await service.stop(); service = new WorkflowService(h.deps); replies.limited = false;
    await retry(service, w.id);
    assert.deepEqual([service.runs()[0]?.id, service.runs()[0]?.status, service.runs()[0]?.completed], [original.id, 'done', 2]);
    assert.equal(h.state.randomReads, 2); assert.equal(h.state.homeReads, 1); assert.equal(h.state.aiReads, aiFilterEnabled === false ? 0 : 1);
    assert.deepEqual(h.state.likes, ['1:100']); assert.deepEqual(h.state.notifications, ['100', '101']);
    assert.deepEqual(replies.sent, ['100', '101']);
    assert.deepEqual(h.repo.records(w.id).find(record => record.post.id === '101')?.actions.map(action => action.status), ['skipped', 'done', 'done']);
  } finally { await service.stop(); h.db.close(); }
});

for (const source of ['home', 'notifications', 'own_replies', 'user'] as const) test(`disabled AI filtering previews and executes ${source} through the normal durable queue`, async () => {
  const h = fixture();
  h.state.entries = [item('100'), item('101'), item('100')];
  h.deps.evaluateBatch = async () => { h.state.aiReads++; throw new Error('disabled filtering must not call AI'); };
  const listener = source === 'user' ? userListener(h, true) : undefined;
  const interactionItems = () => h.state.entries.map(entry => ({ ...entry, post: { ...entry.post, type: 'reply' as const, replyToId: '90' } }));
  h.deps.x.notificationsPage = async identity => { assert.equal(identity.actorId, '1'); return { items: interactionItems(), nextCursor: null }; };
  h.deps.x.ownPosts = async () => [item('90', '1').post];
  h.deps.x.repliesPage = async (_identity, root) => { assert.equal(root, '90'); return { items: interactionItems(), nextCursor: null }; };
  const service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, source, usernames: source === 'user' ? ['author'] : [], aiFilterEnabled: false, condition: '' });
  const originalLike = h.deps.x.like!;
  h.deps.x.like = async (...args) => {
    const checkpoint = h.repo.checkpoint(w.id)!;
    assert.equal(checkpoint.analysisComplete, true); assert.equal(checkpoint.recordIds.length, 2);
    assert.deepEqual(h.repo.checkpointRecords(checkpoint).map(record => record.post.id).sort(), ['100', '101']);
    await originalLike(...args);
  };
  try {
    const preview = await service.preview(w);
    assert.deepEqual(preview.map(result => result.post.id).sort(), ['100', '101']);
    assert.ok(preview.every(result => result.matched)); assert.equal(h.state.aiReads, 0);
    assert.deepEqual(h.state.likes, []); assert.equal(h.repo.checkpoint(w.id), undefined);
    assert.equal(h.repo.seen(w.id, '100'), false); assert.equal(h.repo.get(w.id)?.lastSeenPostId, null);
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.equal(service.runs()[0]?.completed, 2);
    assert.equal(service.runs()[0]?.aiFilterEnabled, false); assert.equal(service.runs()[0]?.aiMatched, 0);
    assert.equal(service.runs()[0]?.checked, 2); assert.equal(service.runs()[0]?.matched, 2);
    assert.deepEqual([...h.state.likes].sort(), ['1:100', '1:101']); assert.equal(h.state.aiReads, 0);
    assert.equal(h.repo.seen(w.id, '100'), true); assert.equal(h.repo.seen(w.id, '101'), true);
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.equal(h.state.likes.length, 2);
    assert.equal(service.runs()[0]?.checked, 2); assert.equal(service.runs()[0]?.completed, 0);
    assert.equal(service.runs()[0]?.skipped, 2);
    if (listener) {
      assert.equal(listener.reads.ai, 0); assert.equal(listener.accounts.profile('2'), null);
      assert.ok(listener.reads.pages >= 2);
    }
  } finally { await service.stop(); h.db.close(); }
});

for (const source of ['home', 'user'] as const) test(`legacy ${source} configurations still use AI during preview and execution`, async () => {
  const h = fixture(), listener = source === 'user' ? userListener(h, false) : undefined;
  const service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, source, usernames: source === 'user' ? ['author'] : [] });
  try {
    assert.equal(w.aiFilterEnabled, undefined);
    assert.equal((await service.preview(w))[0]?.matched, true);
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done');
    assert.equal(listener ? listener.reads.ai : h.state.aiReads, 2);
    assert.deepEqual(h.state.likes, ['1:100']);
  } finally { await service.stop(); h.db.close(); }
});

test('disabled user AI filtering restores a quota-limited round without refetching or generating a portrait', async () => {
  const h = fixture(); h.state.entries.push(item('101'));
  const replies = replyQuota(h, '101');
  const listener = userListener(h, true);
  let service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, source: 'user', usernames: ['author'], aiFilterEnabled: false, condition: '',
    actions: [{ type: 'like', probability: 100 }, fixedReply, { type: 'notify', content: '' }] });
  try {
    await service.run(w.id);
    const initial = service.runs()[0]!;
    assert.equal(initial.status, 'limited'); assert.equal(h.repo.get(w.id)?.lastSeenPostId, null);
    assert.deepEqual(h.state.likes, ['1:100', '1:101']); assert.equal(listener.reads.ai, 0);
    const reads = { ...listener.reads };
    await service.stop(); service = new WorkflowService(h.deps); replies.limited = false;
    await retry(service, w.id);
    assert.equal(service.runs()[0]?.id, initial.id); assert.equal(service.runs()[0]?.status, 'done');
    assert.deepEqual(listener.reads, reads); assert.deepEqual(h.state.likes, ['1:100', '1:101']);
    assert.deepEqual(h.state.notifications, ['100', '101']); assert.equal(listener.accounts.profile('2'), null);
    assert.equal(h.repo.get(w.id)?.lastSeenPostId, null);
  } finally { await service.stop(); h.db.close(); }
});

test('disabling selection AI still generates replies explicitly configured to use a reply Skill', async () => {
  const h = fixture(), drafts: string[] = [];
  let generated = 0;
  h.deps.evaluateBatch = async () => { throw new Error('selection AI must remain disabled'); };
  h.deps.generateReply = async (accountId, post, action) => {
    assert.equal(accountId, h.actor.id); assert.equal(post.id, '100'); assert.equal(action.mode, 'skill');
    generated++; return 'Mock Skill reply';
  };
  h.deps.x.reply = async (identity, postId, text) => {
    assert.equal(identity.actorId, '1'); assert.equal(postId, '100'); drafts.push(text); return '200';
  };
  const service = new WorkflowService(h.deps), w = h.repo.save({ ...h.input, aiFilterEnabled: false, condition: '',
    actions: [{ type: 'reply', mode: 'skill', elements: 'Briefly acknowledge the idea' }] });
  try {
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.equal(service.runs()[0]?.aiMatched, 0);
    assert.equal(generated, 1); assert.deepEqual(drafts, ['Mock Skill reply']);
    assert.equal(h.repo.records(w.id)[0]?.actions[0]?.replyText, 'Mock Skill reply');
  } finally { await service.stop(); h.db.close(); }
});

test('disabled AI user listening accepts a long Post without the AI token-budget constraint', async () => {
  const h = fixture(); h.state.entries[0]!.post.text = '很长的原始帖子内容'.repeat(5000);
  const listener = userListener(h, true), service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, source: 'user', usernames: ['author'], aiFilterEnabled: false, condition: '' });
  try {
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.equal(listener.reads.ai, 0);
    assert.deepEqual(h.state.likes, ['1:100']); assert.equal(h.repo.get(w.id)?.lastSeenPostId, null);
    assert.equal(h.repo.records(w.id)[0]?.post.text, h.state.entries[0]!.post.text);
  } finally { await service.stop(); h.db.close(); }
});

test('concurrent workflows for one actor claim the same like once and both continue later actions', async () => {
  const h = fixture(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const originalLike = h.deps.x.like!;
  h.deps.x.like = async (...args) => { entered.resolve(); await release.promise; await originalLike(...args); };
  const service = new WorkflowService(h.deps);
  const input: WorkflowInput = { ...h.input, actions: [{ type: 'like', probability: 100 }, { type: 'notify', content: '' }] };
  const first = h.repo.save(input), second = h.repo.save({ ...input, name: 'Second' });
  try {
    const firstRun = service.run(first.id), secondRun = service.run(second.id);
    await entered.promise; release.resolve(); await Promise.all([firstRun, secondRun]);
    assert.deepEqual(h.state.likes, ['1:100']); assert.deepEqual(h.state.likeReads, ['1:100']);
    assert.deepEqual(h.state.notifications, ['100', '100']); assert.equal(h.repo.likeState('1', '100'), 'done');
    assert.ok(service.runs().every(run => run.status === 'done'));
    assert.deepEqual([h.repo.records(first.id)[0]!.actions[0]!.status, h.repo.records(second.id)[0]!.actions[0]!.status].sort(), ['done', 'skipped']);
  } finally { release.resolve(); await service.stop(); h.db.close(); }
});

test('a lost like response leaves a durable no-resend claim and lets other actions finish', async () => {
  const h = fixture(); h.state.entries.push(item('101'));
  const originalLike = h.deps.x.like!;
  h.deps.x.like = async (...args) => {
    await originalLike(...args);
    if (args[1] === '100') throw new Error('mock response lost after X accepted the like');
  };
  let service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, actions: [{ type: 'like', probability: 100 }, { type: 'notify', content: '' }] });
  try {
    await service.run(w.id);
    const original = service.runs()[0]!;
    assert.equal(original.status, 'done'); assert.equal(original.completed, 2);
    assert.equal(h.repo.likeState('1', '100'), 'uncertain');
    const record = h.repo.records(w.id).find(r => r.post.id === '100')!;
    assert.equal(record.status, 'done');
    assert.deepEqual(record.actions.map(action => action.status), ['skipped', 'done']);
    assert.match(record.actions[0]?.result ?? '', /mock response lost/);
    assert.deepEqual(h.state.likes, ['1:100', '1:101']);
    assert.deepEqual(h.state.notifications, ['100', '101']);

    await service.stop(); service = new WorkflowService(h.deps);
    await service.run(w.id);
    assert.notEqual(service.runs()[0]?.id, original.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.equal(h.repo.likeState('1', '100'), 'uncertain');
    assert.deepEqual(h.state.likes, ['1:100', '1:101']);
    assert.deepEqual(h.state.likeReads, ['1:100', '1:101']);
    assert.deepEqual(h.state.notifications, ['100', '101']);
    assert.equal(h.state.homeReads, 2); assert.equal(h.state.aiReads, 2);
    assert.equal(service.runs()[0]?.completed, 0); assert.equal(service.runs()[0]?.skipped, 2);
  } finally { await service.stop(); h.db.close(); }
});

test('missing explicit like state skips the write and continues the same post and later posts', async () => {
  const h = fixture(); h.state.entries.push(item('101'));
  const originalLikeState = h.deps.x.likeState!;
  h.deps.x.likeState = async (identity, postId) => postId === '100'
    ? parseLikeState({ data: { threaded_conversation_with_injections_v2: { instructions: [] } } }, postId)
    : originalLikeState(identity, postId);
  const service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, actions: [{ type: 'like', probability: 100 }, { type: 'notify', content: '' }] });
  try {
    await service.run(w.id);
    assert.equal(h.repo.get(w.id)?.enabled, true);
    assert.deepEqual([service.runs()[0]?.status, service.runs()[0]?.completed, service.runs()[0]?.skipped], ['done', 2, 0]);
    assert.equal(h.repo.likeState('1', '100'), undefined);
    assert.deepEqual(h.state.likes, ['1:101']);
    assert.deepEqual(h.state.notifications, ['100', '101']);
    const record = h.repo.records(w.id).find(r => r.post.id === '100')!;
    assert.equal(record.status, 'done');
    assert.deepEqual(record.actions.map(action => action.status), ['skipped', 'done']);
    assert.match(record.actions[0]?.result ?? '', /明确点赞状态/);
  } finally { await service.stop(); h.db.close(); }
});

test('another actor may independently like the same Post', async () => {
  const h = fixture(), service = new WorkflowService(h.deps);
  const first = h.repo.save(h.input), second = h.repo.save({ ...h.input, accountId: h.other.id, name: 'Other actor' });
  try {
    await Promise.all([service.run(first.id), service.run(second.id)]);
    assert.deepEqual([...h.state.likes].sort(), ['1:100', '3:100']);
    assert.equal(h.repo.likeState('1', '100'), 'done'); assert.equal(h.repo.likeState('3', '100'), 'done');
    assert.ok(service.runs().every(run => run.status === 'done'));
  } finally { await service.stop(); h.db.close(); }
});

test('notification rounds ignore historical cursors while action retry reuses the saved latest queue', async () => {
  const h = fixture(), cursors: (string | undefined)[] = [];
  const replies = replyQuota(h, '100');
  h.deps.x.notificationsPage = async (identity, cursor) => {
    assert.equal(identity.actorId, '1'); cursors.push(cursor);
    return { items: cursor ? [] : [item('100', '2', { type: 'reply', replyToId: '90' })], nextCursor: String(Number(cursor ?? 0) + 1) };
  };
  let service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, source: 'notifications', maxPages: 5,
    actions: [{ type: 'like', probability: 100 }, fixedReply, { type: 'notify', content: '' }] });
  const originalScan = { source: 'notifications' as const, actorId: '1', cursor: '10' };
  h.repo.write({ ...w, interactionScan: originalScan });
  try {
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'limited'); assert.deepEqual(cursors, [undefined, '1', '2', '3', '4']);
    assert.deepEqual(h.state.likes, ['1:100']); assert.equal(h.state.aiReads, 1);
    await service.stop(); service = new WorkflowService(h.deps); replies.limited = false;
    await retry(service, w.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.equal(cursors.length, 5); assert.equal(h.state.aiReads, 1);
    assert.deepEqual(h.state.likes, ['1:100']); assert.deepEqual(h.state.notifications, ['100']);
    assert.deepEqual(replies.sent, ['100']);
    assert.equal(h.repo.get(w.id)?.interactionScan, null);
    await service.run(w.id);
    assert.deepEqual(cursors.slice(5), [undefined, '1', '2', '3', '4']);
    assert.deepEqual(h.state.likes, ['1:100']); assert.deepEqual(h.state.notifications, ['100']);
    assert.deepEqual(replies.sent, ['100']);
    assert.equal(service.runs()[0]?.completed, 0); assert.equal(service.runs()[0]?.skipped, 1);
  } finally { await service.stop(); h.db.close(); }
});

test('changing a workflow account clears its seen replies and notification cursor while retaining actor-specific likes', async () => {
  const h = fixture();
  const w = h.repo.save({ ...h.input, source: 'notifications' });
  h.repo.markSeen(w.id, '100'); h.repo.saveLikeState('1', '100', 'done');
  h.repo.write({ ...w, interactionScan: { source: 'notifications', actorId: '1', cursor: 'old' } });
  const changed = h.repo.save({ ...w, accountId: h.other.id }, w.id);
  assert.equal(changed.interactionScan, null); assert.equal(h.repo.seen(w.id, '100'), false);
  h.deps.x.notificationsPage = async (identity, cursor) => {
    assert.equal(identity.actorId, '3'); assert.equal(cursor, undefined);
    return { items: [item('100', '2', { type: 'reply', replyToId: '90' })], nextCursor: null };
  };
  const service = new WorkflowService(h.deps);
  try {
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.deepEqual(h.state.likes, ['3:100']);
    assert.equal(h.repo.likeState('1', '100'), 'done'); assert.equal(h.repo.likeState('3', '100'), 'done');
  } finally { await service.stop(); h.db.close(); }
});

test('switching accounts after an unsent quota-limited like cannot reuse the previous actor from its pending record', async () => {
  const h = fixture(), homeActors: string[] = [], originalLike = h.deps.x.like!;
  h.deps.x.home = async identity => { homeActors.push(identity.actorId); return h.state.entries; };
  h.deps.x.like = async (identity, id) => {
    if (identity.actorId === '1') throw new AccountRequestLimitError('Actor', 'like', 1, 1, '2026-12-03T00:00:00Z');
    await originalLike(identity, id);
  };
  const service = new WorkflowService(h.deps), w = h.repo.save(h.input);
  try {
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'limited');
    assert.equal(h.repo.pending(w.id).length, 1); assert.equal(h.repo.pending(w.id)[0]?.accountId, h.actor.id);
    assert.deepEqual(h.state.likes, []); assert.equal(h.repo.likeState('1', '100'), undefined);
    h.repo.save({ ...w, accountId: h.other.id }, w.id);
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.equal(service.runs()[0]?.accountId, h.other.id);
    assert.deepEqual(homeActors, ['1', '3']); assert.deepEqual(h.state.likes, ['3:100']);
    assert.equal(h.repo.records(w.id).find(record => record.accountId === h.other.id)?.status, 'done');
    assert.equal(h.repo.likeState('1', '100'), undefined); assert.equal(h.repo.likeState('3', '100'), 'done');
  } finally { await service.stop(); h.db.close(); }
});

test('own posts and reposts skip only the like action and still execute notifications', async () => {
  const h = fixture();
  h.state.entries = [item('100', '1'), item('101', '2', { authorId: '1' }), item('102', '2', { author: '@ACTOR' }),
    item('103', '2', { type: 'repost' }), item('104')];
  const service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, actions: [{ type: 'like', probability: 100 }, { type: 'notify', content: '' }] });
  try {
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.deepEqual(h.state.likes, ['1:104']);
    assert.deepEqual(h.state.likeReads, ['1:104']); assert.deepEqual(h.state.notifications, ['100', '101', '102', '103', '104']);
    for (const id of ['100', '101', '102', '103'])
      assert.deepEqual(h.repo.records(w.id).find(record => record.post.id === id)?.actions.map(action => action.status), ['skipped', 'done']);
  } finally { await service.stop(); h.db.close(); }
});

test('interaction sources require a fixed account while existing single-user rules may retain random accounts', () => {
  const h = fixture();
  try {
    for (const source of ['home', 'notifications', 'own_replies'] as const) {
      assert.throws(() => validateWorkflow({ ...h.input, source, accountId: RANDOM_WORKFLOW_ACCOUNT }, h.settings), /需要指定账号/);
      assert.equal(validateWorkflow({ ...h.input, source }, h.settings).source, source);
    }
    assert.equal(validateWorkflow({ ...h.input, source: 'user', usernames: ['author'], accountId: RANDOM_WORKFLOW_ACCOUNT }, h.settings).accountId, RANDOM_WORKFLOW_ACCOUNT);
  } finally { h.db.close(); }
});

test('own reply source validates its Post window and defaults to five recent posts', () => {
  const h = fixture(), input = { ...h.input, source: 'own_replies' };
  try {
    assert.equal(validateWorkflow(input, h.settings).ownPostLimit, 5);
    for (const ownPostLimit of [1, 20]) assert.equal(validateWorkflow({ ...input, ownPostLimit }, h.settings).ownPostLimit, ownPostLimit);
    for (const ownPostLimit of [0, -1, 21, 1.5, '5'])
      assert.throws(() => validateWorkflow({ ...input, ownPostLimit }, h.settings), /原帖数量/);
  } finally { h.db.close(); }
});

test('like actions default to 100 percent and validate integer probabilities from one to one hundred', () => {
  const h = fixture();
  try {
    assert.deepEqual(validateWorkflow({ ...h.input, actions: [{ type: 'like' }] }, h.settings).actions, [{ type: 'like', probability: 100 }]);
    for (const probability of [1, 20, 100])
      assert.deepEqual(validateWorkflow({ ...h.input, actions: [{ type: 'like', probability }] }, h.settings).actions, [{ type: 'like', probability }]);
    for (const probability of [0, -1, 101, 1.5, '50'])
      assert.throws(() => validateWorkflow({ ...h.input, actions: [{ type: 'like', probability }] }, h.settings), /点赞概率/);
  } finally { h.db.close(); }
});

test('only explicitly disabled AI filtering accepts an empty condition and the flag must be boolean', () => {
  const h = fixture();
  try {
    for (const source of ['home', 'notifications', 'own_replies', 'user'] as const) {
      const input = { ...h.input, source, usernames: source === 'user' ? ['author'] : [], condition: '' };
      const disabled = validateWorkflow({ ...input, aiFilterEnabled: false }, h.settings);
      assert.equal(disabled.aiFilterEnabled, false); assert.equal(disabled.condition, '');
      assert.throws(() => validateWorkflow(input, h.settings), /判断条件/);
      assert.throws(() => validateWorkflow({ ...input, aiFilterEnabled: true }, h.settings), /判断条件/);
    }
    for (const aiFilterEnabled of ['false', 0, 1, null, {}])
      assert.throws(() => validateWorkflow({ ...h.input, aiFilterEnabled }, h.settings), /AI|筛选/);
    assert.notEqual(validateWorkflow(h.input, h.settings).aiFilterEnabled, false);
  } finally { h.db.close(); }
});

test('AI filtering signatures preserve legacy enabled rules and reject resume after changing the mode', async () => {
  const h = fixture(), replies = replyQuota(h, '100');
  const service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, actions: [fixedReply, { type: 'notify', content: '' }] });
  try {
    assert.equal(workflowConfiguration(w), workflowConfiguration({ ...w, aiFilterEnabled: true }));
    assert.notEqual(workflowConfiguration(w), workflowConfiguration({ ...w, aiFilterEnabled: false }));
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'limited'); assert.equal(service.retryPlan(w.id).analysisComplete, true);
    h.repo.save({ ...h.repo.get(w.id)!, aiFilterEnabled: false }, w.id);
    assert.throws(() => service.retryPlan(w.id), /编排已修改/);
    assert.deepEqual(replies.sent, []); assert.deepEqual(h.state.notifications, []);
  } finally { await service.stop(); h.db.close(); }
});

test('changing AI filtering while a read is in flight prevents execution of the obsolete selection', async () => {
  const h = fixture(), fetched = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  h.deps.x.home = async () => { fetched.resolve(); await release.promise; return h.state.entries; };
  const service = new WorkflowService(h.deps), w = h.repo.save({ ...h.input, aiFilterEnabled: false });
  try {
    const running = service.run(w.id);
    await fetched.promise;
    h.repo.save({ ...w, aiFilterEnabled: true }, w.id);
    release.resolve(); await running;
    assert.equal(service.runs()[0]?.status, 'cancelled'); assert.deepEqual(h.state.likes, []);
    assert.equal(h.repo.seen(w.id, '100'), false); assert.equal(h.state.aiReads, 0);
  } finally { release.resolve(); await service.stop(); h.db.close(); }
});

const alreadyFollowedOrders: Array<{ name: string; actions: WorkflowInput['actions']; statuses: string[] }> = [
  { name: 'follow then like', actions: [{ type: 'follow' }, { type: 'like', probability: 100 }, { type: 'notify', content: '' }], statuses: ['skipped', 'done', 'done'] },
  { name: 'like then follow', actions: [{ type: 'like', probability: 100 }, { type: 'follow' }, { type: 'notify', content: '' }], statuses: ['done', 'skipped', 'done'] },
  { name: 'follow then reply then like', actions: [{ type: 'follow' }, { type: 'reply', mode: 'skill' }, { type: 'like', probability: 100 }, { type: 'notify', content: '' }], statuses: ['skipped', 'skipped', 'done', 'done'] },
];

for (const evidence of ['snapshot', 'tracked'] as const) for (const order of alreadyFollowedOrders)
test(`already followed via ${evidence} skips only follow-linked steps: ${order.name}`, async () => {
  const h = fixture(), followingRepo = new FollowingRepository(h.db);
  const tracked = new FollowingService(followingRepo, h.settings, {
    identity: h.deps.x.identity,
    profile: async () => { throw new Error('known following must not reread Profile'); },
    follow: async () => { throw new Error('known following must not send follow'); },
    unfollow: async () => { throw new Error('unexpected unfollow'); },
  }, async () => { throw new Error('known following must not regenerate a portrait'); });
  if (evidence === 'snapshot') h.state.entries[0]!.following = true;
  else followingRepo.save({ ...followingRepo.create('1', { id: '2', username: 'author', name: 'Author', bio: '', fetchedAt: '' }, 'history'), status: 'following' });
  h.deps.x.follow = tracked.follow.bind(tracked); h.deps.x.followSkipReason = tracked.followSkipReason.bind(tracked);
  h.deps.generateReply = async () => { throw new Error('an existing follow never authorizes a new reply'); };
  const service = new WorkflowService(h.deps), w = h.repo.save({ ...h.input, aiFilterEnabled: false, condition: '', actions: order.actions });
  const originalLike = h.deps.x.like!;
  h.deps.x.like = async (...args) => {
    const checkpoint = h.repo.checkpoint(w.id)!;
    assert.equal(checkpoint.analysisComplete, true); assert.equal(checkpoint.recordIds.length, 1);
    await originalLike(...args);
  };
  try {
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done');
    assert.deepEqual([service.runs()[0]?.scanned, service.runs()[0]?.checked, service.runs()[0]?.completed], [1, 1, 1]);
    assert.deepEqual(h.state.likes, ['1:100']); assert.deepEqual(h.state.notifications, ['100']);
    assert.deepEqual(h.repo.records(w.id)[0]?.actions.map(step => step.status), order.statuses);
    assert.equal(h.repo.records(w.id)[0]?.status, 'done'); assert.equal(h.repo.get(w.id)?.enabled, true);
  } finally { await service.stop(); await tracked.stop(); h.db.close(); }
});

test('a fresh relation result reporting an existing follow allows like and notify but never reply generation', async () => {
  const h = fixture(); let relationCalls = 0;
  h.deps.x.follow = async () => { relationCalls++; return { following: true, followedBy: false, created: false, skipScope: 'follow', skipReason: 'already following' }; };
  h.deps.generateReply = async () => { throw new Error('must not generate a follow-linked reply'); };
  const service = new WorkflowService(h.deps), w = h.repo.save({ ...h.input, actions: alreadyFollowedOrders[2]!.actions });
  try {
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.equal(relationCalls, 1);
    assert.deepEqual(h.state.likes, ['1:100']); assert.deepEqual(h.state.notifications, ['100']);
    assert.deepEqual(h.repo.records(w.id)[0]?.actions.map(step => step.status), ['skipped', 'skipped', 'done', 'done']);
  } finally { await service.stop(); h.db.close(); }
});

for (const skipScope of [undefined, 'record'] as const) test(`an unconfirmed follow skip cannot authorize later actions (scope=${skipScope})`, async () => {
  const h = fixture();
  h.deps.x.follow = async () => ({ following: true, followedBy: false, created: false, skipScope, skipReason: 'unclassified protective skip' });
  const service = new WorkflowService(h.deps), w = h.repo.save({ ...h.input, actions: alreadyFollowedOrders[2]!.actions });
  try {
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.equal(service.runs()[0]?.completed, 0);
    assert.deepEqual(h.state.likes, []); assert.deepEqual(h.state.notifications, []);
    assert.deepEqual(h.repo.records(w.id)[0]?.actions.map(step => step.status), ['skipped', 'skipped', 'skipped', 'skipped']);
  } finally { await service.stop(); h.db.close(); }
});

test('a follow-only workflow remains skipped rather than completed when its sole action is already satisfied', async () => {
  const h = fixture(); h.state.entries[0]!.following = true;
  const service = new WorkflowService(h.deps), w = h.repo.save({ ...h.input, actions: [{ type: 'follow' }] });
  try {
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.equal(service.runs()[0]?.completed, 0);
    assert.equal(service.runs()[0]?.matched, 0); assert.equal(h.repo.records(w.id)[0]?.status, 'skipped');
    assert.deepEqual(h.repo.records(w.id)[0]?.actions.map(step => step.status), ['skipped']);
  } finally { await service.stop(); h.db.close(); }
});

test('reconciling a follow interrupted by shutdown continues the saved like without a second follow or linked reply', async () => {
  const h = fixture(); let followWrites = 0, verifications = 0;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  h.deps.x.follow = async () => {
    followWrites++; entered.resolve();
    await release.promise;
    return { following: true, followedBy: false, created: true };
  };
  h.deps.x.retryFollow = async () => { verifications++; return { following: true, followedBy: false, created: false, skipScope: 'follow' }; };
  h.deps.generateReply = async () => { throw new Error('a verified older follow does not authorize reply generation'); };
  let service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, actions: alreadyFollowedOrders[2]!.actions });
  try {
    const running = service.run(w.id);
    await entered.promise;
    const stopping = service.stop();
    release.resolve();
    await Promise.all([running, stopping]);
    assert.equal(service.runs()[0]?.status, 'cancelled'); assert.equal(h.state.likes.length, 0);
    service = new WorkflowService(h.deps);
    await retry(service, w.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.equal(followWrites, 1); assert.equal(verifications, 1);
    assert.deepEqual(h.state.likes, ['1:100']); assert.deepEqual(h.state.notifications, ['100']);
    assert.equal(h.state.homeReads, 1); assert.equal(h.state.aiReads, 1);
    assert.deepEqual(h.repo.records(w.id)[0]?.actions.map(step => step.status), ['skipped', 'skipped', 'done', 'done']);
  } finally { release.resolve(); await service.stop(); h.db.close(); }
});

test('one new follow among two posts by an author authorizes one reply while both posts receive likes', async () => {
  const h = fixture(); h.state.entries.push(item('101'));
  let follows = 0;
  const replies: string[] = [];
  h.deps.x.follow = async () => { follows++; return { following: true, followedBy: false, created: true }; };
  h.deps.x.reply = async (_identity, id) => { replies.push(id); return '200'; };
  const service = new WorkflowService(h.deps), w = h.repo.save({ ...h.input,
    actions: [{ type: 'follow' }, { type: 'reply', mode: 'text', text: 'Mock reply' }, { type: 'like', probability: 100 }] });
  const originalLike = h.deps.x.like!;
  h.deps.x.like = async (...args) => { assert.equal(h.repo.checkpoint(w.id)?.recordIds.length, 2); await originalLike(...args); };
  try {
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.equal(follows, 1); assert.deepEqual(replies, ['100']);
    assert.deepEqual(h.state.likes, ['1:100', '1:101']); assert.equal(service.runs()[0]?.completed, 2);
    assert.deepEqual(h.repo.records(w.id).find(record => record.post.id === '101')?.actions.map(step => step.status), ['skipped', 'skipped', 'done']);
  } finally { await service.stop(); h.db.close(); }
});

test('existing follows remain actor-specific and concurrent workflows deduplicate likes while later actions continue', async () => {
  const h = fixture(), followers = new Set(['1']);
  const followWrites: string[] = [], replies: string[] = [];
  h.deps.x.followSkipReason = (identity, _userId, _username, continuing) => followers.has(identity.actorId) && !continuing ? '已经关注，跳过后续动作' : null;
  h.deps.x.follow = async identity => { followWrites.push(identity.actorId); followers.add(identity.actorId); return { following: true, followedBy: false, created: true }; };
  h.deps.x.reply = async identity => { replies.push(identity.actorId); return '200'; };
  const service = new WorkflowService(h.deps), input: WorkflowInput = { ...h.input,
    actions: [{ type: 'follow' }, { type: 'reply', mode: 'text', text: 'Mock reply' }, { type: 'like', probability: 100 }, { type: 'notify', content: '' }] };
  const one = h.repo.save(input), duplicate = h.repo.save({ ...input, name: 'Same actor' }), other = h.repo.save({ ...input, accountId: h.other.id, name: 'Other actor' });
  try {
    await Promise.all([service.run(one.id), service.run(duplicate.id), service.run(other.id)]);
    assert.ok(service.runs().every(run => run.status === 'done'));
    assert.deepEqual(followWrites, ['3']); assert.deepEqual(replies, ['3']);
    assert.deepEqual([...h.state.likes].sort(), ['1:100', '3:100']); assert.equal(h.state.notifications.length, 3);
  } finally { await service.stop(); h.db.close(); }
});

for (const reason of ['关注列表记录为已取消关注，不再自动关注或回复', '关注列表记录已删除，不再自动关注或回复', '关注记录待核对，跳过自动关注和回复', '跳过当前账号'])
test(`existing follow snapshot does not override the original protective stop: ${reason}`, async () => {
  const h = fixture(); h.state.entries[0]!.following = true;
  h.deps.x.followSkipReason = () => reason;
  const service = new WorkflowService(h.deps), w = h.repo.save({ ...h.input,
    actions: [{ type: 'like', probability: 100 }, { type: 'follow' }, { type: 'notify', content: '' }] });
  try {
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.deepEqual(h.state.likes, []); assert.deepEqual(h.state.notifications, []);
    assert.equal(h.state.aiReads, 0); assert.equal(service.runs()[0]?.completed, 0);
  } finally { await service.stop(); h.db.close(); }
});

for (const maxPages of [undefined, 2, 5]) test(`home page budget ${maxPages ?? 'omitted'} uses real cursors, deduplicates candidates and starts each round at the top`, async () => {
  const h = fixture(), cursors: (string | undefined)[] = [], count = maxPages ?? 1;
  h.deps.x.homePage = async (identity, cursor) => {
    assert.equal(identity.actorId, '1'); cursors.push(cursor);
    const page = Number(cursor ?? 0);
    return { items: [item(String(100 + page)), item('100'), item('99')], nextCursor: String(page + 1) };
  };
  const service = new WorkflowService(h.deps), w = h.repo.save({ ...h.input, maxPages, aiFilterEnabled: false, condition: '' });
  h.repo.markSeen(w.id, '99');
  const expectedCursors = Array.from({ length: count }, (_, index) => index === 0 ? undefined : String(index));
  const expectedLikes = ['1:100', '1:99', ...Array.from({ length: count - 1 }, (_, index) => `1:${101 + index}`)];
  const originalLike = h.deps.x.like!;
  h.deps.x.like = async (...args) => {
    assert.equal(cursors.length, count * 2); // Complete preview plus the full execution read before any mutation.
    assert.equal(h.repo.checkpoint(w.id)?.recordIds.length, count + 1);
    await originalLike(...args);
  };
  try {
    const preview = await service.preview(w);
    assert.equal(preview.length, count + 1); assert.deepEqual(cursors, expectedCursors);
    assert.equal(h.state.likes.length, 0); assert.equal(h.repo.checkpoint(w.id), undefined);
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'done'); assert.equal(service.runs()[0]?.checked, count + 1);
    assert.equal(service.runs()[0]?.scanned, count + 1); assert.deepEqual(h.state.likes, expectedLikes);
    assert.deepEqual(cursors.slice(count), expectedCursors);
    assert.equal(h.repo.get(w.id)?.interactionScan, null); assert.equal(h.repo.get(w.id)?.postScan, null);
    await service.run(w.id);
    assert.deepEqual(cursors.slice(count * 2), expectedCursors); assert.deepEqual(h.state.likes, expectedLikes);
    assert.equal(service.runs()[0]?.checked, count + 1); assert.equal(h.state.homeReads, 0);
    assert.equal(service.runs()[0]?.completed, 0); assert.equal(service.runs()[0]?.skipped, count + 1);
  } finally { await service.stop(); h.db.close(); }
});

for (const failure of ['network', 'repeated_cursor'] as const) test(`a home second-page ${failure} performs no partial actions and retries from the first page`, async () => {
  const h = fixture(), cursors: (string | undefined)[] = [];
  let failing = true;
  h.deps.x.homePage = async (_identity, cursor) => {
    cursors.push(cursor);
    if (!cursor) return { items: [item('100')], nextCursor: 'next' };
    if (failing && failure === 'network') throw new Error('mock second-page failure');
    return { items: [item('101')], nextCursor: failing ? 'next' : null };
  };
  const service = new WorkflowService(h.deps), w = h.repo.save({ ...h.input, maxPages: 2 });
  try {
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'failed');
    assert.match(service.runs()[0]!.error!, failure === 'network' ? /second-page failure/ : /重复游标/);
    assert.deepEqual(h.state.likes, []); assert.equal(h.state.aiReads, 0);
    assert.equal(h.repo.seen(w.id, '100'), false); assert.equal(h.repo.seen(w.id, '101'), false);
    assert.deepEqual(h.repo.records(w.id), []); assert.equal(h.repo.checkpoint(w.id)?.analysisComplete, false);
    failing = false;
    await retry(service, w.id);
    assert.equal(service.runs()[0]?.status, 'done');
    assert.deepEqual(cursors, [undefined, 'next', undefined, 'next']); assert.deepEqual(h.state.likes, ['1:100', '1:101']);
    await service.run(w.id);
    assert.deepEqual(cursors.slice(4), [undefined, 'next']); assert.deepEqual(h.state.likes, ['1:100', '1:101']);
    assert.equal(h.state.aiReads, 2);
  } finally { await service.stop(); h.db.close(); }
});

test('home action retry reuses the complete saved multi-page queue and does not reread or repeat completed actions', async () => {
  const h = fixture(), cursors: (string | undefined)[] = [];
  const replies = replyQuota(h, '101');
  h.deps.x.homePage = async (_identity, cursor) => {
    cursors.push(cursor);
    return cursor ? { items: [item('100'), item('101')], nextCursor: null } : { items: [item('100')], nextCursor: 'next' };
  };
  let service = new WorkflowService(h.deps);
  const w = h.repo.save({ ...h.input, maxPages: 2, actions: [{ type: 'like', probability: 100 }, fixedReply, { type: 'notify', content: '' }] });
  try {
    await service.run(w.id);
    const original = service.runs()[0]!;
    assert.equal(original.status, 'limited'); assert.deepEqual(h.state.likes, ['1:100', '1:101']);
    assert.deepEqual(h.state.notifications, ['100']); assert.equal(h.repo.checkpoint(w.id)?.recordIds.length, 2);
    await service.stop(); service = new WorkflowService(h.deps); replies.limited = false;
    await retry(service, w.id);
    assert.equal(service.runs()[0]?.id, original.id); assert.equal(service.runs()[0]?.completed, 2);
    assert.deepEqual(cursors, [undefined, 'next']); assert.equal(h.state.aiReads, 1);
    assert.deepEqual(h.state.likes, ['1:100', '1:101']); assert.deepEqual(h.state.notifications, ['100', '101']);
    assert.deepEqual(replies.sent, ['100', '101']);
  } finally { await service.stop(); h.db.close(); }
});

test('requesting multiple home pages fails explicitly when the adapter only supports the legacy single page', async () => {
  const h = fixture(), service = new WorkflowService(h.deps), w = h.repo.save({ ...h.input, maxPages: 2 });
  try {
    await assert.rejects(service.preview(w), /首页读取服务不支持分页/);
    await service.run(w.id);
    assert.equal(service.runs()[0]?.status, 'failed'); assert.match(service.runs()[0]!.error!, /不支持分页/);
    assert.equal(h.state.homeReads, 0); assert.equal(h.state.aiReads, 0); assert.deepEqual(h.state.likes, []);
  } finally { await service.stop(); h.db.close(); }
});

test('all workflow sources validate page budgets and signatures normalize omitted versus explicit defaults', () => {
  const h = fixture();
  try {
    for (const source of ['home', 'notifications', 'own_replies', 'user'] as const) {
      const input = { ...h.input, source, usernames: source === 'user' ? ['author'] : [] };
      const expectedDefault = source === 'home' || source === 'notifications' ? 1 : 5;
      assert.equal(validateWorkflow(input, h.settings).maxPages, expectedDefault);
      assert.equal(workflowConfiguration(input), workflowConfiguration({ ...input, maxPages: expectedDefault }));
      assert.notEqual(workflowConfiguration(input), workflowConfiguration({ ...input, maxPages: expectedDefault === 1 ? 2 : 1 }));
      for (const maxPages of [1, 2, 3, 4, 5]) assert.equal(validateWorkflow({ ...input, maxPages }, h.settings).maxPages, maxPages);
      for (const maxPages of [0, 6, null, '2', 1.5])
        assert.throws(() => validateWorkflow({ ...input, maxPages }, h.settings), /页数/);
    }
  } finally { h.db.close(); }
});

test('changing only the page budget preserves committed interaction cursors, frozen roots and processed IDs', () => {
  const h = fixture();
  try {
    for (const source of ['notifications', 'own_replies'] as const) {
      const w = h.repo.save({ ...h.input, source, maxPages: 1 });
      const interactionScan = { source, actorId: '1', cursor: 'next', ...(source === 'own_replies' ? { postIds: ['90', '89'], postIndex: 1 } : {}) };
      h.repo.write({ ...w, interactionScan }); h.repo.markSeen(w.id, '100');
      // Saving through the API also materializes optional defaults on old records.
      const updated = h.repo.save(validateWorkflow({ ...h.repo.get(w.id)!, maxPages: 2 }, h.settings), w.id);
      assert.deepEqual(updated.interactionScan, interactionScan); assert.equal(h.repo.seen(w.id, '100'), true);
    }
  } finally { h.db.close(); }
});

test('changing only a page budget while a request is in flight cancels old actions and keeps progress uncommitted', async () => {
  const h = fixture(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  h.deps.x.homePage = async () => { entered.resolve(); await release.promise; return { items: [item('100')], nextCursor: null }; };
  const service = new WorkflowService(h.deps), w = h.repo.save({ ...h.input, maxPages: 1 });
  try {
    const running = service.run(w.id); await entered.promise;
    h.repo.save({ ...w, maxPages: 2 }, w.id); release.resolve(); await running;
    assert.equal(service.runs()[0]?.status, 'cancelled'); assert.deepEqual(h.state.likes, []);
    assert.equal(h.state.aiReads, 0); assert.equal(h.repo.seen(w.id, '100'), false);
  } finally { release.resolve(); await service.stop(); h.db.close(); }
});
