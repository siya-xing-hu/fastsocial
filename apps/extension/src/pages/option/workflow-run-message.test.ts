import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkflowRun } from '@fast-social/contracts';
import { workflowRunMessage, workflowRunCounts } from './workflow-run-message.ts';

test('progress shows the current batch and cumulative scan, AI match and completion counts', () => {
  const run: WorkflowRun = { id: 'r', workflowId: 'w', accountName: '执行账号', status: 'running', phase: 'analyze',
    scanned: 20, aiMatched: 0, checked: 0, matched: 0, completed: 0, error: null, startedAt: '', finishedAt: null,
    batch: { index: 1, total: 20, checked: 0, matched: 0, completed: 0 } };
  assert.equal(workflowRunMessage(run), '执行中：第 1 批，扫描了 20 条，AI 命中了 0 条，处理完成了 0 条，已跳过 0 条');
  Object.assign(run, { phase: 'actions', scanned: 40, aiMatched: 6, checked: 40, matched: 3, completed: 2,
    batch: { index: 2, total: 20, checked: 20, matched: 1, completed: 0 } });
  assert.equal(workflowRunMessage(run), '执行中：第 2 批，扫描了 40 条，AI 命中了 6 条，处理完成了 2 条，已跳过 0 条');
  Object.assign(run, { status: 'failed', error: 'Cloudflare 拒绝查询' });
  assert.equal(workflowRunMessage(run), '执行失败：Cloudflare 拒绝查询\n一共扫描了 40 条，AI 命中了 6 条，处理完成了 2 条，已跳过 0 条');
  assert.equal(workflowRunMessage({ ...run, status: 'done', batch: undefined }), '执行完成：一共扫描了 40 条，AI 命中了 6 条，处理完成了 2 条，已跳过 0 条');
  for (const status of ['limited', 'cancelled'] as const)
    assert.ok(workflowRunMessage({ ...run, status }).endsWith('一共扫描了 40 条，AI 命中了 6 条，处理完成了 2 条，已跳过 0 条'));
});

test('fetching, learning and deferred work retain the same compact counter format', () => {
  const run: WorkflowRun = { id: 'r', workflowId: 'w', status: 'running', phase: 'fetch',
    scanned: 0, aiMatched: 0, checked: 0, matched: 0, completed: 0, error: null, startedAt: '', finishedAt: null };
  assert.equal(workflowRunMessage(run), '执行中：第 1 批，扫描了 0 条，AI 命中了 0 条，处理完成了 0 条，已跳过 0 条');
  assert.equal(workflowRunMessage({ ...run, scanned: 20, checked: 20, phase: 'learn', status: 'done' }),
    '执行完成：一共扫描了 20 条，AI 命中了 0 条，处理完成了 0 条，已跳过 0 条');
  assert.ok(workflowRunMessage({ ...run, batch: { index: 0, total: 1, checked: 1, matched: 1, completed: 0 } }).startsWith('执行中：第 1 批'));
  const deferred: WorkflowRun = { ...run, status: 'deferred', phase: 'actions', scanned: 12, aiMatched: 8, checked: 8, matched: 5, completed: 5 };
  const counts = '一共扫描了 12 条，AI 命中了 8 条，处理完成了 5 条，已跳过 0 条';
  assert.equal(workflowRunMessage(deferred), `本次已新关注 5 个，下次定时继续\n${counts}`);
  assert.equal(workflowRunMessage(deferred, false), `本次已新关注 5 个，启用后按计划继续\n${counts}`);
});

test('direct runs and retry summaries describe the queued candidate count without reporting AI matches', () => {
  const run: WorkflowRun = { id: 'r', workflowId: 'w', aiFilterEnabled: false, status: 'running', phase: 'actions',
    scanned: 20, aiMatched: 0, checked: 15, matched: 10, completed: 3, error: null, startedAt: '', finishedAt: null };
  assert.equal(workflowRunCounts(run), '扫描了 20 条，进入动作队列 15 条，处理完成了 3 条，已跳过 0 条');
  assert.equal(workflowRunMessage(run), '执行中：扫描了 20 条，进入动作队列 15 条，处理完成了 3 条，已跳过 0 条');
  assert.equal(workflowRunMessage({ ...run, batch: { index: 2, total: 5, checked: 5, matched: 5, completed: 3 } }), workflowRunMessage(run));
  for (const status of ['running', 'done', 'failed', 'limited', 'cancelled'] as const) {
    const text = workflowRunMessage({ ...run, status });
    assert.ok(text.includes('进入动作队列 15 条'));
    assert.ok(!text.includes('已检查'));
    assert.ok(!text.includes('AI 命中'));
  }
});

test('completed and skipped counts stay separate in direct, AI and retry summaries', () => {
  const run: WorkflowRun = { id: 'r', workflowId: 'w', aiFilterEnabled: false, status: 'done', phase: 'actions',
    scanned: 14, aiMatched: 0, checked: 14, matched: 14, completed: 13, skipped: 1, error: null, startedAt: '', finishedAt: '' };
  const counts = '扫描了 14 条，进入动作队列 14 条，处理完成了 13 条，已跳过 1 条';
  assert.equal(workflowRunCounts(run), counts);
  assert.equal(workflowRunMessage(run), `执行完成：一共${counts}`);
  assert.equal(workflowRunCounts({ ...run, aiFilterEnabled: true, aiMatched: 14 }),
    '扫描了 14 条，AI 命中了 14 条，处理完成了 13 条，已跳过 1 条');
  for (const status of ['running', 'failed', 'limited', 'cancelled'] as const) {
    const text = workflowRunMessage({ ...run, status, error: '模拟错误' });
    assert.ok(text.endsWith(counts));
    if (status !== 'running') assert.ok(text.includes('模拟错误'));
  }
  assert.equal(workflowRunMessage({ ...run, completed: 0, skipped: 14 }),
    '执行完成：一共扫描了 14 条，进入动作队列 14 条，处理完成了 0 条，已跳过 14 条');
});
