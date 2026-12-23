import { MAX_WORKFLOW_FOLLOWS, type WorkflowRun } from '@fast-social/contracts';

export function workflowRunCounts(run: WorkflowRun): string {
  const selected = run.aiFilterEnabled === false ? `进入动作队列 ${run.checked} 条` : `AI 命中了 ${run.aiMatched} 条`;
  return `扫描了 ${run.scanned} 条，${selected}，处理完成了 ${run.completed} 条，已跳过 ${run.skipped ?? 0} 条`;
}

export function workflowRunMessage(run: WorkflowRun, workflowEnabled = true): string {
  const counts = workflowRunCounts(run);
  if (run.status === 'running') {
    return run.aiFilterEnabled === false ? `执行中：${counts}` : `执行中：第 ${Math.max(1, run.batch?.index ?? 1)} 批，${counts}`;
  }
  if (run.status === 'deferred') {
    const next = workflowEnabled ? '下次定时继续' : '启用后按计划继续';
    return `本次已新关注 ${MAX_WORKFLOW_FOLLOWS} 个，${next}\n一共${counts}`;
  }
  if (run.status === 'failed' || run.status === 'limited' || run.status === 'cancelled') {
    const state = { failed: '执行失败', limited: '账号请求受限', cancelled: '本次执行已停止' }[run.status];
    return `${state}：${run.error ?? ''}\n一共${counts}`;
  }
  return `执行完成：一共${counts}`;
}
