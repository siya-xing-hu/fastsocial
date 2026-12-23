import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { openDatabase } from '../db/database.ts';
import { SettingsRepository } from '../repositories/settings-repository.ts';
import { FollowingRepository } from './repository.ts';
import { FollowingService } from './service.ts';
import { registerFollowingRoutes } from './routes.ts';
import type { OutreachIdentity } from '../outreach/types.ts';
import { AccountRequestLimitError } from '../configuration/request-limits.ts';
import { ValidationError } from '../http/validation.ts';
import type { SocialAccount } from '@fast-social/contracts';
import { FOLLOWING_SYNC_INTERVAL_MS, type FollowingPageReader } from './sync.ts';

function fixture(failSummary = false) {
  const db = openDatabase(':memory:'), settings = new SettingsRepository(db);
  const a=settings.configuration.saveAccount({name:'EN',username:'actor_a',cookie:'auth_token=a; ct0=a; twid=u%3D1'});
  const b=settings.configuration.saveAccount({name:'CN',username:'actor_b',cookie:'auth_token=b; ct0=b; twid=u%3D2'});
  const state=new Map<string,boolean>(), calls:string[]=[];
  let failFollow=false;
  const x={identity:(id:string)=>({cookieId:id,actorId:settings.configuration.accounts().find(a=>a.id===id)!.actorId}),
    async profile(identity:OutreachIdentity,username:string,expected?:string){assert.ok(!expected || expected==='9');return {account:{id:'9',username:username.replace(/^@/,''),name:'Target',bio:'Builds tools',fetchedAt:new Date().toISOString()},following:state.get(identity.actorId)??false,followedBy:false};},
    async follow(identity:OutreachIdentity){calls.push('follow:'+identity.actorId);state.set(identity.actorId,true);if(failFollow)throw new Error('connection lost');return {following:true,followedBy:false};},
    async unfollow(identity:OutreachIdentity){calls.push('unfollow:'+identity.actorId);state.set(identity.actorId,false);return {following:false,followedBy:false};},
  };
  const repo=new FollowingRepository(db), service=new FollowingService(repo,settings,x,async()=>{if(failSummary)throw new Error('AI unavailable');return { summary: '主题：开源工具\n近况：发布了新的效率工具', summaryEvidence: [] };});
  return {db,settings,a,b,state,calls,x,repo,service,fail:()=>{failFollow=true;}};
}
test('a deferred portrait does not overwrite a manual update completed before the workflow finishes', async () => {
  const f = fixture();
  try {
    await f.service.deferPortraits(async () => {
      await f.service.follow(f.x.identity(f.a.id), '9', 'target');
      const entry = f.service.list(f.a.id)[0]!;
      assert.equal(entry.summaryStatus, 'pending');
      f.repo.save({ ...entry, summaryStatus: 'done', summary: '手动更新的画像' });
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.service.list(f.a.id)[0]?.summary, '手动更新的画像');
  } finally { await f.service.stop(); f.db.close(); }
});
test('manual and workflow follows are deduplicated per actor; search and unfollow stay in the selected account',async()=>{
  const f=fixture();
  try {
    await Promise.all([f.service.add(f.a.id,'target'),f.service.add(f.a.id,'target')]);
    await f.service.follow(f.x.identity(f.b.id),'9','target');
    assert.deepEqual(f.calls,['follow:1','follow:2']);
    const one=f.service.list(f.a.id)[0]!,two=f.service.list(f.b.id)[0]!;
    assert.notEqual(one.id,two.id);assert.equal(f.service.list(f.a.id).length,1);
    await assert.rejects(f.service.unfollow(f.b.id,one.id),/当前账号/);
    await f.service.unfollow(f.a.id,one.id);
    assert.equal(f.service.list(f.a.id)[0]?.status,'not_following');assert.equal(f.service.list(f.b.id)[0]?.status,'following');
    await f.service.unfollow(f.a.id,one.id);assert.equal(f.calls.filter(c=>c==='unfollow:1').length,1);
    // Wait for the serial portrait queue without starting any new work.
    for(let i=0;i<30 && f.service.list(f.b.id)[0]?.summaryStatus!=='done';i++)await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.service.list(f.b.id,'开源')[0]?.id,two.id);assert.deepEqual(f.service.list(f.a.id,'absent'),[]);
    assert.equal(f.service.list(f.a.id)[0]?.status,'not_following');
  }finally{await f.service.stop();f.db.close();}
});
test('a portrait failure preserves confirmed follows; an uncertain mutation is resolved by reading, never resent',async()=>{
  const f=fixture(true);
  try {
    f.fail();await assert.rejects(f.service.add(f.a.id,'target'),/connection lost/);
    const uncertain=f.service.list(f.a.id)[0]!;assert.equal(uncertain.status,'uncertain');
    const confirmed=await f.service.refresh(f.a.id,uncertain.id);assert.equal(confirmed.status,'following');
    f.service.enqueue(f.a.id,confirmed.id);
    for(let i=0;i<30 && f.service.list(f.a.id)[0]?.summaryStatus!=='failed';i++)await new Promise(resolve=>setImmediate(resolve));
    const after=f.service.list(f.a.id)[0]!;assert.equal(after.status,'following');assert.equal(after.summaryStatus,'failed');assert.match(after.summaryError!,/AI unavailable/);
    assert.deepEqual(f.calls,['follow:1']);
    const other=await f.service.add(f.a.id,'target');assert.equal(other.id,confirmed.id);assert.deepEqual(f.calls,['follow:1']);
  }finally{await f.service.stop();f.db.close();}
});
test('following endpoints isolate accounts, validate usernames and expose no cookies',async()=>{
  const f=fixture(),app=Fastify();registerFollowingRoutes(app,f.service);
  try {
    assert.equal((await app.inject({method:'POST',url:`/api/accounts/${f.a.id}/following`,payload:{username:'invalid/name'}})).statusCode,500);
    const added=await app.inject({method:'POST',url:`/api/accounts/${f.a.id}/following`,payload:{username:'target'}});
    assert.equal(added.statusCode,200);assert.ok(!added.body.includes('auth_token'));
    assert.equal((await app.inject(`/api/accounts/${f.b.id}/following`)).json().data.length,0);
    const before=f.calls.length;
    assert.equal((await app.inject({method:'POST',url:`/api/accounts/${f.b.id}/following/${added.json().data.id}/unfollow`})).statusCode,500);
    assert.equal(f.calls.length,before);
  }finally{await app.close();await f.service.stop();f.db.close();}
});
test('history is imported once and interrupted writes recover as uncertain without losing summaries',()=>{
  const f=fixture();
  try {
    f.db.prepare("DELETE FROM settings WHERE key='following_history_v1'").run();
    f.db.prepare('INSERT INTO workflows VALUES (?,?)').run('w',JSON.stringify({id:'w'}));
    f.db.prepare('INSERT INTO workflow_records VALUES (?,?,?)').run('r','w',JSON.stringify({id:'r',accountId:f.a.id,createdAt:'2026-01-01',post:{author:'target'},actions:[{type:'follow',status:'done',result:'已关注'}]}));
    const repo=new FollowingRepository(f.db),row=repo.list('1')[0]!;
    assert.equal(row.source,'history');assert.equal(row.status,'uncertain');assert.equal(row.user.id,'');
    repo.save({...row,status:'pending',summary:'保留画像',summaryStatus:'running'});
    const restarted=new FollowingRepository(f.db);assert.equal(restarted.list('1').length,1);
    assert.equal(restarted.list('1')[0]?.status,'uncertain');assert.equal(restarted.list('1')[0]?.summary,'保留画像');assert.equal(restarted.list('1')[0]?.summaryStatus,'pending');
  }finally{f.db.close();}
});
test('a reassigned username cannot overwrite a different target identity',()=>{
  const f=fixture();
  try {
    const user={id:'9',username:'target',name:'Original',bio:'',fetchedAt:''};
    const first=f.repo.create('1',user,'manual');f.repo.save(first);
    assert.equal(f.repo.find('1',{id:'10',username:'target'}),undefined);
    const second=f.repo.create('1',{...user,id:'10'},'manual');f.repo.save(second);
    assert.equal(f.repo.list('1').length,2);assert.equal(f.repo.find('1',{id:'9',username:'newhandle'})?.id,first.id);
  } finally {f.db.close();}
});

test('automatic follow skips existing relations and manual opt-outs across restarts, with actor isolation', async () => {
  const f = fixture();
  try {
    const user = (await f.x.profile(f.x.identity(f.a.id), 'target')).account;
    f.repo.save({ ...f.repo.create('1', user, 'manual'), status: 'not_following' });
    const restarted = new FollowingRepository(f.db);
    const service = new FollowingService(restarted, f.settings, f.x, async () => ({ summary: 'summary', summaryEvidence: [] }));
    const original = f.x.profile;
    let reads = 0;
    f.x.profile = async (...args) => { reads++; return original(...args); };
    try {
      const skipped = await service.follow(f.x.identity(f.a.id), '9', 'target');
      assert.equal(skipped.created, false); assert.match(skipped.skipReason!, /已取消关注/);
      assert.equal(skipped.skipScope, 'record');
      assert.equal(reads, 0); assert.deepEqual(f.calls, []);
      const [first, second] = await Promise.all([
        service.follow(f.x.identity(f.b.id), '9', 'target'), service.follow(f.x.identity(f.b.id), '9', 'target'),
      ]);
      assert.equal(first.created, true); assert.equal(second.created, false);
      assert.equal(second.skipScope, 'follow');
      assert.deepEqual(f.calls, ['follow:2']);
      // Only an explicit manual add can override the opt-out.
      await service.add(f.a.id, 'target');
      assert.equal(service.list(f.a.id)[0]?.status, 'following');
      assert.deepEqual(f.calls, ['follow:2', 'follow:1']);
    } finally { await service.stop(); }
  } finally { await f.service.stop(); f.db.close(); }
});

test('a fresh Profile catches an untracked existing follow without a write or portrait request', async () => {
  const f = fixture(); f.state.set('1', true);
  try {
    const result = await f.service.follow(f.x.identity(f.a.id), '9', 'target');
    assert.equal(result.created, false); assert.equal(result.following, true);
    assert.equal(result.skipScope, 'follow');
    assert.deepEqual(f.calls, []); assert.deepEqual(f.service.list(f.a.id), []);
  } finally { await f.service.stop(); f.db.close(); }
});

for (const protection of ['opt_out', 'deleted'] as const) test(`a following status never weakens ${protection} protection to a follow-only skip`, async () => {
  const f = fixture();
  const user = { id: '9', username: 'target', name: 'Target', bio: '', fetchedAt: '' };
  const row = f.repo.save({ ...f.repo.create('1', user, 'sync'), status: 'following', automationOptOut: protection === 'opt_out' });
  if (protection === 'deleted') {
    f.repo.deleteRecord(row);
    f.repo.save(row); // A stale relationship observation cannot override the deletion marker.
  }
  f.x.profile = async () => { throw new Error('protected records must not read Profile'); };
  try {
    const identity = f.x.identity(f.a.id);
    assert.match(f.service.followSkipReason(identity, '9', 'target', true)!, protection === 'opt_out' ? /已取消关注/ : /已删除/);
    const result = await f.service.follow(identity, '9', 'target');
    assert.equal(result.created, false); assert.equal(result.skipScope, 'record'); assert.deepEqual(f.calls, []);
  } finally { await f.service.stop(); f.db.close(); }
});

test('an unsent quota-limited first follow cannot create a false manual opt-out', async () => {
  const f = fixture(), original = f.x.follow;
  f.x.follow = async () => { throw new AccountRequestLimitError('test', 'follow', 1, 1, '2099-01-01'); };
  try {
    await assert.rejects(f.service.follow(f.x.identity(f.a.id), '9', 'target'), AccountRequestLimitError);
    assert.deepEqual(f.service.list(f.a.id), []);
    f.x.follow = original;
    assert.equal((await f.service.follow(f.x.identity(f.a.id), '9', 'target')).created, true);
    assert.deepEqual(f.calls, ['follow:1']);
  } finally { await f.service.stop(); f.db.close(); }
});


test('manual following portrait saves are local, actor-scoped and preserve sources without a length cap', async () => {
  const f = fixture(), app = Fastify(); registerFollowingRoutes(app, f.service);
  try {
    const user = (await f.x.profile(f.x.identity(f.a.id), 'target')).account;
    const evidence = [{id: '100', platform: 'x' as const, author: 'target', text: 'Source post', type: 'post' as const, createdAt: '2026-10-13T00:00:00Z', url: 'https://x.com/target/status/100'}];
    const row = f.repo.save({...f.repo.create('1', user, 'manual'), summaryStatus: 'done', summary: 'Old portrait', summaryEvidence: evidence});
    f.x.profile = async () => { throw new Error('Must not fetch profile for a local edit'); };
    const text = Array.from({length: 8}, (_, i) => `第 ${i} 段：${'开发工具。'.repeat(20)}`).join('\n\n');
    const url = `/api/accounts/${f.a.id}/following/${row.id}/summary`;
    assert.equal((await app.inject({method: 'PUT', url, payload: {text: 123}})).statusCode, 500);
    assert.equal((await app.inject({method: 'PUT', url: `/api/accounts/${f.b.id}/following/${row.id}/summary`, payload: {text}})).statusCode, 500);
    const saved = await app.inject({method: 'PUT', url, payload: {text}});
    assert.equal(saved.statusCode, 200); assert.equal(saved.json().data.summary, text);
    assert.deepEqual(saved.json().data.summaryEvidence, evidence);
    assert.equal(new FollowingRepository(f.db).get('1', row.id)?.summary, text);
    const cleared = f.service.editSummary(f.a.id, row.id, '');
    assert.equal(cleared.summary, ''); assert.deepEqual(cleared.summaryEvidence, evidence);
    for (const status of ['pending', 'running'] as const) {
      f.repo.save({...cleared, summaryStatus: status});
      assert.throws(() => f.service.editSummary(f.a.id, row.id, text), /正在更新/);
      assert.equal(f.repo.get('1', row.id)?.summary, '');
    }
    assert.deepEqual(f.calls, []);
  } finally { await app.close(); await f.service.stop(); f.db.close(); }
});

test('following AI portraits persist cited posts and a failed refresh retains both text and evidence', async () => {
  const f = fixture();
  let fail = false;
  const evidence = [{id: '100', platform: 'x' as const, author: 'target', text: 'Source', type: 'post' as const, createdAt: '', url: 'https://x.com/target/status/100'}];
  const service = new FollowingService(f.repo, f.settings, f.x, async () => {
    if (fail) throw new Error('AI unavailable');
    return {summary: '长画像'.repeat(200), summaryEvidence: evidence};
  });
  try {
    const entry = await service.add(f.a.id, 'target');
    for (let i = 0; i < 30 && service.list(f.a.id)[0]?.summaryStatus !== 'done'; i++) await new Promise(resolve => setImmediate(resolve));
    const saved = service.list(f.a.id)[0]!;
    assert.equal(saved.summary, '长画像'.repeat(200)); assert.deepEqual(saved.summaryEvidence, evidence);
    fail = true; service.enqueue(f.a.id, entry.id, {manual: true});
    for (let i = 0; i < 30 && service.list(f.a.id)[0]?.summaryStatus !== 'failed'; i++) await new Promise(resolve => setImmediate(resolve));
    const after = service.list(f.a.id)[0]!;
    assert.equal(after.summaryStatus, 'failed'); assert.equal(after.summary, saved.summary); assert.deepEqual(after.summaryEvidence, evidence);
  } finally { await service.stop(); await f.service.stop(); f.db.close(); }
});

const syncUser = (id: string, username = `user_${id}`): SocialAccount => ({
  id, username, name: username, bio: '', fetchedAt: '2026-11-16T00:00:00.000Z',
});
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

async function waitForSync(service: FollowingService, accountId: string) {
  for (let i = 0; i < 40; i++) {
    const status = service.syncStatus(accountId);
    if (status.status !== 'running') return status;
    await settle();
  }
  assert.fail('同步未结束');
}

function createSyncService(f: ReturnType<typeof fixture>, fetchPage: FollowingPageReader, now: () => number, repo = f.repo) {
  return new FollowingService(repo, f.settings, f.x, async () => {
    assert.fail('同步不应生成画像');
  }, fetchPage, now);
}

test('scheduled following sync is opt-in, totals five pages per batch and resumes after restart', async () => {
  const f = fixture();
  let now = Date.parse('2026-11-16T00:00:00Z');
  const reads: string[] = [];
  const target = syncUser('9', 'target');
  f.repo.save({ ...f.repo.create('1', target, 'manual'), status: 'following', summaryStatus: 'done', summary: '保留画像' });
  f.x.profile = async () => assert.fail('同步不应逐用户查 Profile');
  const fetchPage: FollowingPageReader = async (accountId, actorId, cursor) => {
    assert.equal(accountId, f.a.id);
    assert.equal(actorId, '1');
    reads.push(cursor ?? '');
    switch (cursor) {
      case undefined: return { users: [{ ...target, followedBy: true, blueVerified: true }], nextCursor: 'following-page-2' };
      case 'following-page-2': return { users: [{ ...syncUser('11'), followedBy: true, blueVerified: true }], nextCursor: 'following-page-3' };
      case 'following-page-3': return { users: [syncUser('12')], nextCursor: 'following-page-4' };
      case 'following-page-4': return { users: [syncUser('13')], nextCursor: 'following-page-5' };
      case 'following-page-5': return { users: [target, { ...syncUser('11'), followedBy: false, blueVerified: false }], nextCursor: 'following-page-6' };
      case 'following-page-6': return { users: [{ ...syncUser('14'), followedBy: true }], nextCursor: null };
      default: assert.fail(`未预期的关注游标：${cursor}`);
    }
  };
  const service = createSyncService(f, fetchPage, () => now);
  try {
    assert.deepEqual(service.syncStatus(f.a.id), { enabled: false, status: 'idle', pages: 0, lastCompletedAt: null, nextRunAt: null, progress: null, error: null });
    const configured = service.configureSync(f.a.id, true);
    assert.equal(configured.nextRunAt, new Date(now + FOLLOWING_SYNC_INTERVAL_MS).toISOString());
    service.start();
    await settle();
    assert.equal(reads.length, 0);
    const queued = service.syncNow(f.a.id);
    assert.equal(queued.status, 'running');
    assert.deepEqual(queued.progress, { complete: false, followingPages: 0 });
    assert.equal(service.syncNow(f.a.id).status, 'running');
    const partial = await waitForSync(service, f.a.id);
    assert.equal(partial.status, 'partial');
    assert.equal(partial.pages, 5);
    assert.deepEqual(partial.progress, { complete: false, followingPages: 5 });
    assert.equal(partial.lastCompletedAt, null);
    assert.deepEqual(reads, ['', 'following-page-2', 'following-page-3', 'following-page-4', 'following-page-5']);
    assert.deepEqual(service.list(f.a.id).map(row => row.user.id), ['9']);
    assert.equal(service.list(f.a.id)[0]?.followedBy, null);
  } finally {
    await service.stop();
  }

  const key = 'following_sync_v1:1';
  const checkpoint = f.repo.readSetting<{ scan: Record<string, unknown> }>(key)!;
  delete checkpoint.scan.followingPages;
  delete checkpoint.scan.complete;
  checkpoint.scan.direction = 'following';
  checkpoint.scan.pageCount = 5;
  f.repo.writeSetting(key, checkpoint);

  now += FOLLOWING_SYNC_INTERVAL_MS;
  const restartedRepo = new FollowingRepository(f.db);
  const countLegacyPages = restartedRepo.followingPageCount.bind(restartedRepo);
  let legacyReads = 0;
  restartedRepo.followingPageCount = (scanId) => { legacyReads++; return countLegacyPages(scanId); };
  const restarted = createSyncService(f, fetchPage, () => now, restartedRepo);
  try {
    assert.deepEqual(restarted.syncStatus(f.a.id).progress, { complete: false, followingPages: 5 });
    assert.deepEqual(restarted.syncStatus(f.a.id).progress, { complete: false, followingPages: 5 });
    assert.equal(legacyReads, 1);
    assert.equal(f.repo.readSetting<{ scan: Record<string, unknown> }>(key)?.scan.followingPages, undefined);
    restarted.start();
    const done = await waitForSync(restarted, f.a.id);
    assert.equal(reads.at(-1), 'following-page-6');
    assert.equal(reads.length, 6);
    assert.equal(done.status, 'done');
    assert.equal(done.lastCompletedAt, new Date(now).toISOString());
    assert.equal(done.pages, 1);
    assert.deepEqual(done.progress, { complete: true, followingPages: 6 });
    assert.equal(legacyReads, 1);
    assert.equal(done.nextRunAt, new Date(now + FOLLOWING_SYNC_INTERVAL_MS).toISOString());
    const rows = new Map(restarted.list(f.a.id).map(row => [row.user.id, row]));
    assert.equal(rows.size, 5);
    assert.equal(rows.get('9')?.summary, '保留画像');
    assert.equal(rows.get('9')?.followedBy, true);
    assert.equal(rows.get('9')?.user.blueVerified, true);
    assert.equal(rows.get('11')?.followedBy, false);
    assert.equal(rows.get('11')?.user.blueVerified, false);
    assert.equal(rows.get('11')?.followedAt, null);
    assert.equal(rows.get('12')?.followedBy, null);
    assert.equal(rows.get('14')?.status, 'following');
    assert.equal(rows.get('14')?.followedBy, true);
    assert.equal(rows.get('14')?.summaryStatus, 'none');
    assert.match(restarted.followSkipReason(f.x.identity(f.a.id), '14', 'user_14')!, /已经关注/);
    assert.deepEqual(restarted.list(f.b.id), []);
    assert.deepEqual(f.calls, []);
  } finally { await restarted.stop(); await f.service.stop(); f.db.close(); }
});

test('manual sync continues the next five-page batch immediately with the schedule off, including old saved checkpoints', async () => {
  const f = fixture();
  const now = Date.parse('2026-11-16T00:00:00Z');
  const reads: string[] = [];
  const service = createSyncService(f, async (_, __, cursor) => {
    reads.push(cursor ?? '');
    const page = reads.length;
    return { users: [syncUser(String(10 + page))], nextCursor: page === 11 ? null : `following-${page + 1}` };
  }, () => now);
  try {
    service.syncNow(f.a.id);
    assert.equal((await waitForSync(service, f.a.id)).pages, 5);
    assert.deepEqual(service.list(f.a.id), []);

    // A saved pre-upgrade partial batch carries the old regular cooldown, not a real throttle.
    const key = 'following_sync_v1:1';
    const oldState = f.repo.readSetting<Record<string, unknown>>(key)!;
    delete oldState.retryNotBefore;
    f.repo.writeSetting(key, { ...oldState, cooldownUntil: now + FOLLOWING_SYNC_INTERVAL_MS });

    assert.equal(service.syncStatus(f.a.id).nextRunAt, null);
    assert.equal(service.syncNow(f.a.id).status, 'running');
    assert.equal(service.syncNow(f.a.id).status, 'running');
    const partial = await waitForSync(service, f.a.id);
    assert.equal(partial.status, 'partial');
    assert.equal(partial.pages, 5);
    assert.equal(reads[5], 'following-6');
    assert.equal(reads.length, 10);
    assert.deepEqual(service.list(f.a.id), []);

    service.syncNow(f.a.id);
    const done = await waitForSync(service, f.a.id);
    assert.equal(done.status, 'done');
    assert.equal(done.pages, 1);
    assert.deepEqual(done.progress, { complete: true, followingPages: 11 });
    assert.equal(done.enabled, false);
    assert.equal(done.nextRunAt, null);
    assert.equal(reads[10], 'following-11');
    assert.equal(service.list(f.a.id).length, 11);
    const restarted = createSyncService(f, async () => assert.fail('读取完成状态时不应请求 X'), () => now, new FollowingRepository(f.db));
    try {
      assert.deepEqual(restarted.syncStatus(f.a.id), done);
      const legacyDone = f.repo.readSetting<Record<string, unknown>>(key)!;
      delete legacyDone.completedProgress;
      f.repo.writeSetting(key, legacyDone);
      assert.equal(restarted.syncStatus(f.a.id).progress, null);
      assert.equal(restarted.syncStatus(f.a.id).lastCompletedAt, done.lastCompletedAt);
    } finally { await restarted.stop(); }
  } finally { await service.stop(); await f.service.stop(); f.db.close(); }
});

test('an old Followers checkpoint publishes the saved Following list without requesting an inbound page', async () => {
  const f = fixture();
  const key = 'following_sync_v1:1';
  const scanId = 'legacy-following-scan';
  const cookie = f.settings.getX().cookies.find(row => row.id === f.a.id)!.cookie!;
  const credential = createHash('sha256').update(f.a.id).update('\0').update(cookie).digest('hex');
  const target = syncUser('9', 'target');
  f.repo.save({ ...f.repo.create('1', target, 'manual'), status: 'following', followedBy: true, summaryStatus: 'done', summary: '保留画像' });
  f.repo.writeSetting(`following_sync_page_v1:${scanId}:0000000001`, { direction: 'following', users: [target, syncUser('10')] });
  f.repo.writeSetting(`following_sync_page_v1:${scanId}:0000000002`, { direction: 'followers', users: [syncUser('15')] });
  const legacy = {
    accountId: f.a.id, enabled: false, status: 'failed', lastCompletedAt: null, scheduledAt: null, retryNotBefore: 0,
    pages: 1, error: 'X 网页请求 Followers 失败（404）', revision: 1, completedProgress: null,
    scan: { id: scanId, credential, direction: 'followers', cursor: 'inbound-cursor', visited: ['inbound-cursor'], pageCount: 2, followingPages: 1, followersPages: 1, changedTargets: [] },
  };
  const now = Date.parse('2026-11-16T00:00:00Z');
  const service = createSyncService(f, async () => assert.fail('已读完的旧 Following 不应再请求上游'), () => now);
  try {
    const limited = { ...legacy, retryNotBefore: now + 5_000, error: 'X 关注关系读取已限流，暂停本次同步' };
    f.repo.writeSetting(key, limited);
    assert.equal(service.syncStatus(f.a.id).status, 'failed');
    assert.equal(service.syncStatus(f.a.id).error, limited.error);
    assert.throws(() => service.syncNow(f.a.id), /X 限流或账号读取额度/);

    f.repo.writeSetting(key, legacy);
    const restored = service.syncStatus(f.a.id);
    assert.deepEqual(restored.progress, { complete: true, followingPages: 1 });
    assert.equal(restored.status, 'partial');
    assert.equal(restored.error, null);
    assert.deepEqual(f.repo.readSetting(key), legacy);
    service.syncNow(f.a.id);
    const result = await waitForSync(service, f.a.id);
    assert.equal(result.status, 'done');
    assert.equal(result.pages, 0);
    assert.deepEqual(result.progress, { complete: true, followingPages: 1 });
    const rows = new Map(service.list(f.a.id).map(row => [row.user.id, row]));
    assert.deepEqual([...rows.keys()].sort(), ['10', '9']);
    assert.equal(rows.get('9')?.followedBy, true);
    assert.equal(rows.get('9')?.summary, '保留画像');
    assert.equal(rows.get('10')?.followedBy, null);
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM settings WHERE key GLOB ?').get(`following_sync_page_v1:${scanId}:*`)?.n, 0);
  } finally { await service.stop(); await f.service.stop(); f.db.close(); }
});

test('Following uses typed inbound evidence, preserves known flags only for still-followed users, and never infers inbound removal', async () => {
  const f = fixture();
  function remember(id: string, status: 'following' | 'not_following', followedBy: boolean) {
    return f.repo.save({ ...f.repo.create('1', { ...syncUser(id), blueVerified: true }, 'sync'), status, followedBy, summaryStatus: 'done', summary: `画像 ${id}` });
  }
  remember('21', 'following', true);
  remember('22', 'following', true);
  remember('23', 'following', false);
  remember('24', 'following', true);
  remember('25', 'not_following', true);
  f.repo.save({ ...f.repo.create('2', syncUser('21'), 'sync'), status: 'following', followedBy: false, summaryStatus: 'none' });
  const service = createSyncService(f, async () => ({
    nextCursor: null,
    users: [
      syncUser('21'),
      { ...syncUser('22'), followedBy: false, blueVerified: false },
      { ...syncUser('23'), followedBy: true },
      { ...syncUser('25'), followedBy: null },
      syncUser('26'),
    ],
  }), Date.now);
  try {
    service.syncNow(f.a.id);
    assert.equal((await waitForSync(service, f.a.id)).status, 'done');
    const rows = new Map(service.list(f.a.id).map(row => [row.user.id, row]));
    assert.deepEqual([...rows.values()].map(({ user, status, followedBy }) => [user.id, status, followedBy]).sort(), [
      ['21', 'following', true], ['22', 'following', false], ['23', 'following', true],
      ['24', 'not_following', true], ['25', 'following', null], ['26', 'following', null],
    ]);
    assert.equal(rows.get('24')?.summary, '画像 24');
    assert.equal(rows.get('21')?.user.blueVerified, true);
    assert.equal(rows.get('22')?.user.blueVerified, false);
    assert.equal(rows.get('26')?.user.blueVerified, undefined);
    assert.ok(!Object.hasOwn(rows.get('23')!.user, 'followedBy'));
    assert.equal(service.list(f.b.id)[0]?.followedBy, false);
    assert.equal(service.followSkipReason(f.x.identity(f.a.id), '24', 'user_24'), null);
  } finally { await service.stop(); await f.service.stop(); f.db.close(); }
});

test('individual profile and portrait refreshes preserve a known blue badge when omitted and accept explicit changes', async () => {
  const f = fixture();
  f.state.set('1', true);
  const target = { ...syncUser('9', 'target'), blueVerified: true };
  const saved = f.repo.save({ ...f.repo.create('1', target, 'sync'), status: 'following', summaryStatus: 'none' });
  const originalProfile = f.x.profile;
  let verification: boolean | undefined;
  f.x.profile = async (...args) => {
    const profile = await originalProfile(...args);
    return { ...profile, account: { ...profile.account, ...(verification === undefined ? {} : { blueVerified: verification }) } };
  };
  const generatePortrait = async () => {
    f.service.enqueue(f.a.id, saved.id);
    for (let i = 0; i < 20; i++) {
      const row = f.repo.get('1', saved.id)!;
      if (row.summaryStatus === 'done') return row;
      await settle();
    }
    assert.fail('画像更新未完成');
  };
  try {
    assert.equal((await f.service.refresh(f.a.id, saved.id)).user.blueVerified, true);
    assert.equal((await generatePortrait()).user.blueVerified, true);
    verification = false;
    assert.equal((await generatePortrait()).user.blueVerified, false);
    verification = undefined;
    assert.equal((await f.service.refresh(f.a.id, saved.id)).user.blueVerified, false);
  } finally { await f.service.stop(); f.db.close(); }
});

test('following sync records the first local relationship time without moving it on a later scan or restart', async () => {
  const f = fixture();
  const original = '2026-11-10T00:00:00.000Z', priorFollow = '2026-11-09T00:00:00.000Z';
  const newlySynced = syncUser('11');
  const legacy = f.repo.save({ ...f.repo.create('1', syncUser('12'), 'sync'), status: 'following', updatedAt: original });
  const manual = f.repo.save({ ...f.repo.create('1', syncUser('13'), 'manual'), status: 'following', followedAt: priorFollow });
  const pending = f.repo.save({ ...f.repo.create('1', syncUser('14'), 'manual'), status: 'pending', followedBy: true });
  let now = Date.parse('2026-11-16T00:00:00Z');
  const firstSync = new Date(now).toISOString();
  let users = [newlySynced, legacy.user, manual.user, pending.user];
  const service = createSyncService(f, async () => ({ users, nextCursor: null }), () => now);
  try {
    service.syncNow(f.a.id);
    assert.equal((await waitForSync(service, f.a.id)).status, 'done');
    assert.equal(f.repo.find('1', newlySynced)?.relationshipRecordedAt, firstSync);
    assert.equal(f.repo.get('1', legacy.id)?.relationshipRecordedAt, original);
    assert.equal(f.repo.get('1', manual.id)?.relationshipRecordedAt, priorFollow);
    assert.equal(f.repo.get('1', pending.id)?.relationshipRecordedAt, undefined);

    now += FOLLOWING_SYNC_INTERVAL_MS;
    users = [legacy.user];
    service.syncNow(f.a.id);
    assert.equal((await waitForSync(service, f.a.id)).status, 'done');
    const restarted = new FollowingRepository(f.db);
    assert.equal(restarted.find('1', newlySynced)?.status, 'not_following');
    assert.equal(restarted.find('1', newlySynced)?.relationshipRecordedAt, firstSync);
    assert.equal(restarted.get('1', legacy.id)?.relationshipRecordedAt, original);
    assert.equal(restarted.get('1', pending.id)?.relationshipRecordedAt, undefined);
  } finally { await service.stop(); await f.service.stop(); f.db.close(); }
});

test('a manual check timestamps confirmed inbound relationships and preserves the original date for a lost legacy relation', async () => {
  const f = fixture();
  const target = syncUser('9', 'target');
  const original = '2026-11-10T00:00:00.000Z';
  const legacy = f.repo.save({ ...f.repo.create('1', target, 'sync'), status: 'following', updatedAt: original, summaryStatus: 'done' });
  const unknown = f.repo.save({ ...f.repo.create('2', target, 'manual'), status: 'not_following', summaryStatus: 'done' });
  const originalProfile = f.x.profile;
  let inbound: boolean | null = null;
  const profile = async (...args: Parameters<typeof originalProfile>) => ({ ...await originalProfile(...args), followedBy: inbound });
  const service = new FollowingService(f.repo, f.settings, { ...f.x, profile }, async () => assert.fail('核对关系不应生成画像'));
  try {
    const unchecked = await service.refresh(f.b.id, unknown.id);
    assert.equal(unchecked.relationshipRecordedAt, undefined);
    inbound = false;
    assert.equal((await service.refresh(f.b.id, unknown.id)).relationshipRecordedAt, undefined);
    const lost = await service.refresh(f.a.id, legacy.id);
    assert.equal(lost.status, 'not_following');
    assert.equal(lost.followedBy, false);
    assert.notEqual(lost.updatedAt, original);
    assert.equal(lost.relationshipRecordedAt, original);

    inbound = true;
    const confirmed = await service.refresh(f.b.id, unknown.id);
    assert.equal(confirmed.followedAt, null);
    assert.equal(confirmed.relationshipRecordedAt, confirmed.checkedAt);
    assert.ok(confirmed.relationshipRecordedAt);
    const edited = service.editSummary(f.b.id, unknown.id, '本地编辑');
    assert.equal(edited.relationshipRecordedAt, confirmed.relationshipRecordedAt);
  } finally { await service.stop(); await f.service.stop(); f.db.close(); }
});

test('rate-limit resets path and invalid cursors preserve the published following list', async () => {
  const f = fixture();
  let now = Date.parse('2026-11-16T00:00:00Z');
  const reset = now + 2 * FOLLOWING_SYNC_INTERVAL_MS;
  const target = syncUser('9', 'target');
  f.repo.save({ ...f.repo.create('1', target, 'manual'), status: 'following', summaryStatus: 'done' });
  let reads = 0;
  const service = createSyncService(f, async (_, __, cursor) => {
    reads++;
    if (reads === 2) {
      assert.equal(cursor, 'page-2');
      throw Object.assign(new Error('测试额度拒绝'), { status: 429, retryAt: reset });
    }
    assert.equal(cursor, reads === 3 ? 'page-2' : undefined);
    return { users: [], nextCursor: 'page-2' };
  }, () => now);
  try {
    service.syncNow(f.a.id);
    const blocked = await waitForSync(service, f.a.id);
    assert.equal(blocked.status, 'failed');
    assert.deepEqual(blocked.progress, { complete: false, followingPages: 1 });
    assert.equal(blocked.nextRunAt, null);
    assert.equal(reads, 2);
    now += FOLLOWING_SYNC_INTERVAL_MS;
    assert.throws(() => service.syncNow(f.a.id), /X 限流或账号读取额度.*北京时间/);
    assert.equal(reads, 2);
    now = reset;
    service.syncNow(f.a.id);
    const badCursor = await waitForSync(service, f.a.id);
    assert.equal(badCursor.status, 'failed');
    assert.equal(badCursor.progress, null);
    assert.match(badCursor.error!, /重复.*游标/);
    assert.equal(badCursor.lastCompletedAt, null);
    assert.equal(service.list(f.a.id)[0]?.status, 'following');
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'following_sync_page_v1:%'").get()?.n, 0);
    assert.equal(reads, 3);
  } finally { await service.stop(); await f.service.stop(); f.db.close(); }
});

test('a persisted local quota reset and automatic schedule stay independent', async () => {
  const f = fixture();
  let now = Date.parse('2026-11-16T15:45:00Z');
  const reset = Date.parse('2026-11-16T16:00:00Z');
  let reads = 0;
  const service = createSyncService(f, async () => {
    if (++reads === 1) throw new AccountRequestLimitError('test', 'profile', 10, 10, new Date(reset).toISOString());
    return { users: [], nextCursor: null };
  }, () => now);
  try {
    service.configureSync(f.a.id, true);
    service.syncNow(f.a.id);
    const blocked = await waitForSync(service, f.a.id);
    assert.equal(blocked.status, 'failed');
    assert.match(blocked.error!, /每日额度已用尽/);
    assert.equal(blocked.nextRunAt, new Date(now + FOLLOWING_SYNC_INTERVAL_MS).toISOString());
    assert.throws(() => service.syncNow(f.a.id), /北京时间.*00:00:00/);
    assert.equal(reads, 1);

    now = reset;
    service.syncNow(f.a.id);
    const done = await waitForSync(service, f.a.id);
    assert.equal(done.status, 'done');
    assert.equal(done.nextRunAt, new Date(reset + FOLLOWING_SYNC_INTERVAL_MS).toISOString());
    assert.equal(reads, 2);
  } finally { await service.stop(); await f.service.stop(); f.db.close(); }
});

test('rate-limit backoff saved by the old release still blocks manual starts until expiry', async () => {
  const f = fixture();
  let now = Date.parse('2026-11-16T00:00:00Z');
  const reset = now + 2 * FOLLOWING_SYNC_INTERVAL_MS;
  let reads = 0;
  const service = createSyncService(f, async () => {
    reads++;
    return { users: [], nextCursor: null };
  }, () => now);
  try {
    f.repo.writeSetting('following_sync_v1:1', {
      accountId: f.a.id, enabled: false, status: 'failed', lastCompletedAt: null, scheduledAt: null, cooldownUntil: reset,
      pages: 0, error: 'X 关注关系读取已限流，暂停本次同步', revision: 1, scan: null,
    });
    assert.equal(service.syncStatus(f.a.id).nextRunAt, null);
    assert.throws(() => service.syncNow(f.a.id), /X 限流或账号读取额度/);
    assert.equal(reads, 0);
    now = reset;
    service.syncNow(f.a.id);
    assert.equal((await waitForSync(service, f.a.id)).status, 'done');
    assert.equal(reads, 1);
  } finally { await service.stop(); await f.service.stop(); f.db.close(); }
});

test('sync started during manual unfollow merges other records without restoring the manual relationship', async () => {
  const f = fixture();
  f.state.set('1', true);
  const target = syncUser('9', 'target');
  const existing = f.repo.save({ ...f.repo.create('1', target, 'manual'), status: 'following', summaryStatus: 'done' });
  const originalUnfollow = f.x.unfollow;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  f.x.unfollow = async identity => {
    await barrier;
    return originalUnfollow(identity);
  };
  const service = createSyncService(f, async () => ({
    users: [{ ...target, followedBy: true }, syncUser('11'), { ...syncUser('12'), followedBy: true }],
    nextCursor: null,
  }), Date.now);
  try {
    const operation = service.unfollow(f.a.id, existing.id);
    await settle();
    assert.equal(service.list(f.a.id)[0]?.status, 'pending');
    service.syncNow(f.a.id);
    await settle();
    assert.equal(service.syncStatus(f.a.id).pages, 1);
    assert.equal(service.syncStatus(f.a.id).status, 'running');
    assert.deepEqual(service.syncStatus(f.a.id).progress, { complete: true, followingPages: 1 });
    release();
    assert.equal((await operation).status, 'not_following');
    assert.equal((await waitForSync(service, f.a.id)).status, 'done');
    const rows = new Map(service.list(f.a.id).map(row => [row.user.id, row]));
    assert.equal(rows.get('9')?.status, 'not_following');
    assert.equal(rows.get('11')?.status, 'following');
    assert.equal(rows.get('12')?.followedBy, true);
    assert.match(service.followSkipReason(f.x.identity(f.a.id), '9', 'target')!, /已取消关注/);
    assert.deepEqual(f.calls, ['unfollow:1']);
  } finally { release(); await service.stop(); await f.service.stop(); f.db.close(); }
});

test('delete is local and actor-scoped; scan and automation cannot resurrect it before manual add', async () => {
  const f = fixture();
  const target = syncUser('9', 'target');
  const row = f.repo.save({ ...f.repo.create('1', target, 'manual'), status: 'following', summaryStatus: 'done', summary: '已删除画像' });
  const other = f.repo.save({ ...f.repo.create('2', target, 'manual'), status: 'following', summaryStatus: 'done' });
  const service = new FollowingService(f.repo, f.settings, f.x, async () => ({ summary: '', summaryEvidence: [] }),
    async () => ({ users: [target], nextCursor: null }));
  const app = Fastify();
  registerFollowingRoutes(app, service);
  try {
    assert.equal((await app.inject({ method: 'DELETE', url: `/api/accounts/${f.b.id}/following/${row.id}` })).statusCode, 500);
    const deleted = await app.inject({ method: 'DELETE', url: `/api/accounts/${f.a.id}/following/${row.id}` });
    assert.deepEqual(deleted.json(), { ok: true, data: { deleted: true } });
    assert.equal(f.repo.get('1', row.id), undefined);
    assert.equal(f.repo.get('2', other.id)?.id, other.id);
    assert.deepEqual(f.calls, []);
    const path = `/api/accounts/${f.a.id}/following/sync`;
    assert.equal((await app.inject({ method: 'PUT', url: path, payload: { enabled: 'true' } })).statusCode, 500);
    assert.equal((await app.inject({ method: 'POST', url: path })).statusCode, 200);
    assert.equal((await waitForSync(service, f.a.id)).status, 'done');
    assert.deepEqual(service.list(f.a.id), []);
    assert.match(service.followSkipReason(f.x.identity(f.a.id), '9', 'target')!, /已删除/);
    const skipped = await service.follow(f.x.identity(f.a.id), '9', 'target');
    assert.equal(skipped.created, false); assert.equal(skipped.skipScope, 'record');
    f.state.set('1', true);
    const restored = await service.add(f.a.id, 'target', '9');
    assert.notEqual(restored.id, row.id);
    assert.equal(service.list(f.a.id)[0]?.id, restored.id);
    assert.equal(restored.summary, '');
    assert.deepEqual(f.calls, []);
  } finally { await app.close(); await service.stop(); await f.service.stop(); f.db.close(); }
});

test('rotating the selected account cookie discards its staged snapshot without touching another account', async () => {
  const f = fixture();
  const original = syncUser('9', 'target'), outdated = syncUser('15'), fresh = syncUser('16');
  f.repo.save({ ...f.repo.create('1', original, 'manual'), status: 'following', summaryStatus: 'done' });
  f.repo.save({ ...f.repo.create('2', original, 'manual'), status: 'following', summaryStatus: 'done' });
  let now = 0, reads = 0, release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const service = createSyncService(f, async (accountId, actorId, cursor) => {
    assert.equal(accountId, f.a.id);
    assert.equal(actorId, '1');
    reads++;
    if (reads === 1) return { users: [outdated], nextCursor: 'old-cursor' };
    if (reads === 2) {
      assert.equal(cursor, 'old-cursor');
      await barrier;
      return { users: [], nextCursor: null };
    }
    assert.equal(cursor, undefined);
    return { users: [fresh], nextCursor: null };
  }, () => now);
  try {
    service.syncNow(f.a.id);
    await settle();
    assert.equal(reads, 2);
    f.settings.configuration.saveAccount({ name: 'EN', username: 'actor_a', cookie: 'auth_token=rotated; ct0=rotated; twid=u%3D1' }, f.a.id);
    release();
    const failed = await waitForSync(service, f.a.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error!, /凭证已更新/);
    assert.equal(service.list(f.a.id)[0]?.status, 'following');

    now += FOLLOWING_SYNC_INTERVAL_MS;
    service.syncNow(f.a.id);
    assert.equal((await waitForSync(service, f.a.id)).status, 'done');
    assert.ok(service.list(f.a.id).some(row => row.user.id === fresh.id));
    assert.ok(!service.list(f.a.id).some(row => row.user.id === outdated.id));
    assert.equal(service.followSkipReason(f.x.identity(f.a.id), '9', 'target'), null);
    assert.equal(service.list(f.b.id)[0]?.status, 'following');
    assert.equal(reads, 3);
  } finally { release(); await service.stop(); await f.service.stop(); f.db.close(); }
});

test('disabling an enabled plan leaves the in-flight page unpublished and stops further reads', async () => {
  const f = fixture();
  let release!: () => void, pages = 0;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const service = createSyncService(f, async () => {
    pages++;
    await barrier;
    return { users: [syncUser('9', 'target')], nextCursor: null };
  }, Date.now);
  try {
    service.configureSync(f.a.id, true);
    service.syncNow(f.a.id);
    await settle();
    assert.equal(pages, 1);
    assert.equal(service.configureSync(f.a.id, false).enabled, false);
    release();
    await settle();
    assert.equal(service.syncStatus(f.a.id).status, 'idle');
    assert.equal(pages, 1);
    assert.deepEqual(service.list(f.a.id), []);
  } finally { release(); await service.stop(); await f.service.stop(); f.db.close(); }
});

test('a portrait already generating cannot recreate a deleted record', async () => {
  const f = fixture();
  const target = syncUser('9', 'target');
  const row = f.repo.save({ ...f.repo.create('1', target, 'manual'), status: 'following', summaryStatus: 'done' });
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const service = new FollowingService(f.repo, f.settings, f.x, async () => {
    await barrier;
    return { summary: '应丢弃的晚到内容', summaryEvidence: [] };
  });
  try {
    service.enqueue(f.a.id, row.id);
    await settle();
    assert.equal(service.list(f.a.id)[0]?.summaryStatus, 'running');
    await service.deleteRecord(f.a.id, row.id);
    release();
    await settle();
    assert.equal(f.repo.get('1', row.id), undefined);
    assert.deepEqual(service.list(f.a.id), []);
  } finally { release(); await service.stop(); await f.service.stop(); f.db.close(); }
});


test('from-start sync replaces partial pages atomically and preserves published data and actor settings', async () => {
  const f = fixture();
  let now = Date.parse('2026-12-03T00:00:00Z'), phase: 'old' | 'fresh' = 'old';
  const reads: Array<{ phase: string; cursor: string | undefined }> = [];
  const target = syncUser('9', 'target'), optedOut = syncUser('8'), deleted = syncUser('7');
  const published = f.repo.save({ ...f.repo.create('1', target, 'manual'), status: 'following', summaryStatus: 'done', summary: '保留画像' });
  f.repo.save({ ...f.repo.create('1', optedOut, 'manual'), status: 'not_following', automationOptOut: true });
  f.repo.deleteRecord(f.repo.save({ ...f.repo.create('1', deleted, 'manual'), status: 'following' }));
  const other = f.repo.save({ ...f.repo.create('2', target, 'manual'), status: 'following', summary: '另一账号画像' });
  const service = createSyncService(f, async (_, actorId, cursor) => {
    assert.equal(actorId, '1');
    reads.push({ phase, cursor });
    const page = cursor ? Number(cursor.split('-').at(-1)) : 1;
    return { users: phase === 'old' ? [syncUser(String(100 + page))] : [target, optedOut, deleted, syncUser(String(200 + page))],
      nextCursor: phase === 'fresh' && page === 6 ? null : `${phase}-${page + 1}` };
  }, () => now);
  const key = 'following_sync_v1:1';
  try {
    service.configureSync(f.a.id, true);
    service.syncNow(f.a.id);
    assert.equal((await waitForSync(service, f.a.id)).status, 'partial');
    const old = f.repo.readSetting<{ scan: { id: string }; lastCompletedAt: string | null }>(key)!;
    old.lastCompletedAt = '2026-12-02T00:00:00.000Z';
    f.repo.writeSetting(key, old);
    const before = service.list(f.a.id);
    assert.equal(f.repo.followingPageCount(old.scan.id), 5);
    now += 60_000; phase = 'fresh';
    const started = service.syncNow(f.a.id, true);
    assert.equal(started.enabled, true); assert.equal(started.lastCompletedAt, old.lastCompletedAt);
    assert.deepEqual(started.progress, { complete: false, followingPages: 0 });
    assert.equal(f.repo.followingPageCount(old.scan.id), 0);
    assert.notEqual(f.repo.readSetting<{ scan: { id: string } }>(key)!.scan.id, old.scan.id);
    assert.deepEqual(service.list(f.a.id), before);
    const partial = await waitForSync(service, f.a.id);
    assert.equal(partial.pages, 5); assert.equal(partial.status, 'partial');
    assert.deepEqual(partial.progress, { complete: false, followingPages: 5 });
    assert.equal(partial.lastCompletedAt, old.lastCompletedAt);
    assert.deepEqual(reads.filter(row => row.phase === 'fresh').map(row => row.cursor), [undefined, 'fresh-2', 'fresh-3', 'fresh-4', 'fresh-5']);
    assert.deepEqual(service.list(f.a.id), before);
    service.syncNow(f.a.id);
    assert.equal((await waitForSync(service, f.a.id)).status, 'done');
    assert.equal(reads.at(-1)?.cursor, 'fresh-6');
    assert.ok(service.list(f.a.id).every(row => Number(row.user.id) < 100 || Number(row.user.id) > 200));
    assert.equal(f.repo.get('1', published.id)?.summary, '保留画像');
    assert.equal(f.repo.find('1', optedOut)?.automationOptOut, true);
    assert.equal(f.repo.isDeleted('1', deleted), true); assert.equal(f.repo.find('1', deleted), undefined);
    assert.deepEqual(f.repo.get('2', other.id), other);
    assert.deepEqual(f.calls, []);
  } finally { await service.stop(); await f.service.stop(); f.db.close(); }
});

test('from-start sync refuses running batches without changing their scan or adding requests', async () => {
  const f = fixture(); let release!: () => void, reads = 0;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const service = createSyncService(f, async () => { reads++; await barrier; return { users: [], nextCursor: null }; }, Date.now);
  try {
    service.syncNow(f.a.id);
    await settle();
    const saved = f.repo.readSetting('following_sync_v1:1');
    assert.throws(() => service.syncNow(f.a.id, true), error => error instanceof ValidationError && /正在运行/.test(error.message));
    assert.deepEqual(f.repo.readSetting('following_sync_v1:1'), saved);
    assert.equal(service.syncNow(f.a.id).status, 'running'); assert.equal(reads, 1);
    release(); assert.equal((await waitForSync(service, f.a.id)).status, 'done');
  } finally { release(); await service.stop(); await f.service.stop(); f.db.close(); }
});

for (const refusal of ['throttle', 'quota', 'credential'] as const) test(`from-start ${refusal} rejection preserves the partial scan and staged pages`, async () => {
  const f = fixture(); let reads = 0;
  const now = Date.parse('2026-12-03T00:00:00Z');
  const service = createSyncService(f, async () => ({ users: [syncUser(String(100 + ++reads))], nextCursor: `page-${reads + 1}` }), () => now);
  const key = 'following_sync_v1:1';
  try {
    service.syncNow(f.a.id); assert.equal((await waitForSync(service, f.a.id)).status, 'partial');
    const state = f.repo.readSetting<{ retryNotBefore: number; scan: { id: string } }>(key)!;
    if (refusal === 'throttle') { state.retryNotBefore = now + 60_000; f.repo.writeSetting(key, state); }
    if (refusal === 'quota') f.settings.configuration.requestLimits.save(f.a.id, { ...f.settings.configuration.requestLimits.limits(f.a.id), profile: 0 });
    if (refusal === 'credential') f.settings.updateXCookieStatus(f.a.id, 'auth_token=a; ct0=a; twid=u%3D1', 'invalid', 'Mock invalid credential');
    const saved = f.repo.readSetting(key);
    const pages = f.db.prepare('SELECT key,value FROM settings WHERE key GLOB ? ORDER BY key').all(`following_sync_page_v1:${state.scan.id}:*`);
    assert.throws(() => service.syncNow(f.a.id, true), refusal === 'throttle' ? /X 限流或账号读取额度/ : refusal === 'quota' ? /已禁止/ : /Cookie 或账号身份已变化/);
    assert.deepEqual(f.repo.readSetting(key), saved);
    assert.deepEqual(f.db.prepare('SELECT key,value FROM settings WHERE key GLOB ? ORDER BY key').all(`following_sync_page_v1:${state.scan.id}:*`), pages);
    assert.equal(reads, 5); assert.equal(f.settings.configuration.requestLimits.view(f.a.id).used.profile, 0);
  } finally { await service.stop(); await f.service.stop(); f.db.close(); }
});

test('from-start replacement rolls back old staged pages if saving the new scan fails', async () => {
  const f = fixture(); let reads = 0;
  const service = createSyncService(f, async () => ({ users: [syncUser(String(100 + ++reads))], nextCursor: `page-${reads + 1}` }), Date.now);
  const key = 'following_sync_v1:1';
  try {
    service.syncNow(f.a.id); assert.equal((await waitForSync(service, f.a.id)).status, 'partial');
    const before = f.repo.readSetting<{ scan: { id: string } }>(key)!;
    const save = f.repo.writeSetting.bind(f.repo);
    f.repo.writeSetting = (name, value) => { if (name === key) throw new Error('Mock persistence failure'); save(name, value); };
    try { assert.throws(() => service.syncNow(f.a.id, true), /Mock persistence failure/); }
    finally { f.repo.writeSetting = save; }
    assert.deepEqual(f.repo.readSetting(key), before); assert.equal(f.repo.followingPageCount(before.scan.id), 5);
    assert.equal(reads, 5);
  } finally { await service.stop(); await f.service.stop(); f.db.close(); }
});

test('sync route validates fromStart and keeps bodyless or false requests in continuation mode', async () => {
  const f = fixture(), app = Fastify(), calls: Array<{ accountId: string; fromStart: boolean }> = [];
  const service = createSyncService(f, async () => ({ users: [], nextCursor: null }), Date.now);
  service.syncNow = (accountId, fromStart = false) => { calls.push({ accountId, fromStart }); return service.syncStatus(accountId); };
  app.setErrorHandler((error, _request, reply) => reply.code(error instanceof ValidationError ? 400 : 500)
    .send({ message: error instanceof Error ? error.message : String(error) }));
  registerFollowingRoutes(app, service);
  const url = `/api/accounts/${f.a.id}/following/sync`;
  try {
    assert.equal((await app.inject({ method: 'POST', url })).statusCode, 200);
    for (const payload of [{}, { fromStart: false }, { fromStart: true }])
      assert.equal((await app.inject({ method: 'POST', url, payload })).statusCode, 200);
    assert.deepEqual(calls, [false, false, false, true].map(fromStart => ({ accountId: f.a.id, fromStart })));
    for (const value of [null, [], 'true', 1, { fromStart: 'true' }, { fromStart: 1 }, { fromStart: null }, { typo: true }]) {
      const response = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json' }, payload: JSON.stringify(value) });
      assert.equal(response.statusCode, 400, JSON.stringify(value));
      assert.match(response.json().message, /从头执行参数/);
    }
    assert.equal(calls.length, 4);
  } finally { await app.close(); await service.stop(); await f.service.stop(); f.db.close(); }
});
