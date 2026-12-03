import { workflowPageLimit, type WorkflowAction, type WorkflowInput, type WorkflowRecord } from '@fast-social/contracts';

export const workflowSourceLabels: Record<WorkflowInput['source'], string> = {
  user: '指定用户', home: '账号首页', notifications: '我的通知', own_replies: '我的 Post 收到的 Reply',
};
export const workflowActionLabels: Record<WorkflowAction['type'], string> = {
  follow: '关注作者', like: '点赞', reply: '回复 Post', notify: '发送通知',
};

export function workflowActionDescription(action: WorkflowAction): string {
  return action.type === 'like' ? `点赞（${action.probability}%）` : workflowActionLabels[action.type];
}

export function workflowEffectDescription(workflow: WorkflowInput, accountName: string): string {
  const source = workflow.source === 'user' ? `@${workflow.usernames[0]} 的 Post`
    : workflow.source === 'home' ? '该账号首页的 Post'
    : workflow.source === 'notifications' ? '该账号的通知，筛选别人直接回复该账号的 Reply'
    : `该账号最近 ${workflow.ownPostLimit ?? 5} 条原帖收到的直接 Reply`;
  const selection = workflow.aiFilterEnabled === false ? '跳过 AI 筛选，对符合执行规则的内容直接执行' : '调用 AI 判断命中后执行';
  const pages = `每轮从最新首屏开始，最多抓取 ${workflowPageLimit(workflow)} 页${workflow.source === 'own_replies' ? '评论（所选原帖合计），原帖列表另读取 1 页' : ''}`;
  const aiActions = [
    workflow.actions.some(action => action.type === 'reply' && action.mode !== 'text') ? '回复动作会调用 AI 生成文案。' : '',
    workflow.actions.some(action => action.type === 'follow') ? '新关注后的画像更新可能调用 AI。' : '',
  ].filter(Boolean).join('');
  return `使用「${accountName}」读取${source}，${pages}，${selection}：${workflow.actions.map(workflowActionDescription).join(' → ') || '无动作'}。${aiActions}是否继续？`;
}

/** Likes can be verified by reading their state; replies and notifications need manual verification. */
export function uncertainManualActions(records: WorkflowRecord[]): string[] {
  return records.flatMap(record => record.actions
    .filter(action => action.status === 'uncertain' && (action.type === 'reply' || action.type === 'notify'))
    .map(action => `${workflowActionLabels[action.type]} @${record.post.author}（Post ${record.post.id}）`));
}
