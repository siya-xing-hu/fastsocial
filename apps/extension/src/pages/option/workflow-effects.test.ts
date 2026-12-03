import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkflowInput, WorkflowRecord } from '@fast-social/contracts';
import { uncertainManualActions, workflowEffectDescription } from './workflow-effects.ts';

const workflow: WorkflowInput = {
  name: '点赞', accountId: 'actor', source: 'notifications', usernames: [], condition: '所有回复',
  intervalMinutes: 15, enabled: false, actions: [{ type: 'like', probability: 20 }, { type: 'notify', content: '' }],
};

test('confirmation describes account-specific reply sources and the probability without a target username', () => {
  const notification = workflowEffectDescription(workflow, '测试账号');
  assert.ok(notification.includes('「测试账号」'));
  assert.ok(notification.includes('通知，筛选别人直接回复该账号的 Reply'));
  assert.ok(notification.includes('调用 AI'));
  assert.ok(notification.includes('点赞（20%） → 发送通知'));
  assert.ok(!notification.includes('undefined'));
  const comments = workflowEffectDescription({ ...workflow, source: 'own_replies', ownPostLimit: 8 }, '另一个账号');
  assert.ok(comments.includes('「另一个账号」读取该账号最近 8 条原帖收到的直接 Reply'));
  assert.ok(workflowEffectDescription({ ...workflow, source: 'own_replies' }, '账号').includes('最近 5 条原帖'));
  assert.ok(workflowEffectDescription({ ...workflow, source: 'home' }, '账号').includes('该账号首页的 Post'));
  assert.ok(workflowEffectDescription({ ...workflow, source: 'user', usernames: ['someone'] }, '账号').includes('@someone 的 Post'));
});

test('uncertain likes are checked by the server rather than asking the user to confirm an unsent mutation', () => {
  const record: WorkflowRecord = {
    id: 'record', workflowId: 'workflow', createdAt: '', reason: '', status: 'uncertain',
    post: { platform: 'x', id: '100', author: 'writer', text: '', createdAt: '', url: '', type: 'reply' },
    actions: [
      { type: 'like', status: 'uncertain' }, { type: 'follow', status: 'uncertain' },
      { type: 'reply', status: 'uncertain' }, { type: 'notify', status: 'uncertain' },
      { type: 'reply', status: 'done' },
    ],
  };
  assert.deepEqual(uncertainManualActions([record]), ['回复 Post @writer（Post 100）', '发送通知 @writer（Post 100）']);
  assert.deepEqual(uncertainManualActions([{ ...record, actions: [{ type: 'like', status: 'uncertain' }] }]), []);
});

test('direct execution confirmation distinguishes AI filtering from AI reply and portrait actions', () => {
  const direct = { ...workflow, aiFilterEnabled: false, condition: '' };
  const text = workflowEffectDescription(direct, '账号');
  assert.ok(text.includes('跳过 AI 筛选'));
  assert.ok(text.includes('直接执行：点赞（20%）'));
  assert.ok(!text.includes('调用 AI 判断'));
  assert.ok(!text.includes('未处理'));
  const reply = workflowEffectDescription({ ...direct, actions: [{ type: 'reply', mode: 'skill' }] }, '账号');
  assert.ok(reply.includes('跳过 AI 筛选'));
  assert.ok(reply.includes('回复动作会调用 AI 生成文案'));
  const fixed = workflowEffectDescription({ ...direct, actions: [{ type: 'reply', mode: 'text', text: 'hello' }] }, '账号');
  assert.ok(!fixed.includes('调用 AI'));
  const following = workflowEffectDescription({ ...direct, actions: [{ type: 'follow' }] }, '账号');
  assert.ok(following.includes('新关注后的画像更新可能调用 AI'));
  assert.ok(workflowEffectDescription({ ...workflow, aiFilterEnabled: true }, '账号').includes('调用 AI 判断'));
  assert.ok(workflowEffectDescription(workflow, '账号').includes('调用 AI 判断'));
});

test('confirmation uses source defaults and the configured page budget for every source', () => {
  for (const [source, expected] of [['home', 1], ['notifications', 1], ['user', 5], ['own_replies', 5]] as const) {
    assert.ok(workflowEffectDescription({ ...workflow, source }, '账号').includes(`每轮从最新首屏开始，最多抓取 ${expected} 页`));
    assert.ok(workflowEffectDescription({ ...workflow, source, maxPages: 3 }, '账号').includes('每轮从最新首屏开始，最多抓取 3 页'));
  }
  const comments = workflowEffectDescription({ ...workflow, source: 'own_replies', ownPostLimit: 8, maxPages: 2 }, '账号');
  assert.ok(comments.includes('最近 8 条原帖'));
  assert.ok(comments.includes('每轮从最新首屏开始，最多抓取 2 页'));
  assert.ok(comments.includes('评论（所选原帖合计），原帖列表另读取 1 页'));
});
