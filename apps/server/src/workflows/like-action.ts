import type { SocialPost } from '@fast-social/contracts';
import type { OutreachAdapter, OutreachIdentity } from '../outreach/types.ts';
import { getXAccountFailure, XAccountIdentityError } from '../adapters/x/errors.ts';
import { XRequestQueueClosedError } from '../adapters/x/request-queue.ts';
import type { WorkflowRepository } from './repository.ts';

/** Shared by all workflows. Durable claims survive a crash between X and record updates. */
export class WorkflowLikes {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly repo: WorkflowRepository;
  private readonly x: OutreachAdapter;
  constructor(repo: WorkflowRepository, x: OutreachAdapter) { this.repo = repo; this.x = x; }

  async execute(identity: OutreachIdentity, post: SocialPost, retry: boolean, ensureCurrent: () => void): Promise<{ skipped: boolean; message: string }> {
    const key = `${identity.actorId}:${post.id}`;
    const previous = this.locks.get(key) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(async () => {
      ensureCurrent();
      if (this.x.identity(identity.cookieId).actorId !== identity.actorId) throw new XAccountIdentityError('执行账号的 X 身份已变化');
      const state = this.repo.likeState(identity.actorId, post.id);
      if (state === 'done') return { skipped: true, message: '本账号已完成点赞，跳过重复动作' };
      if (state && !retry) return { skipped: true, message: '此帖有结果待核对的点赞，未重复发送' };
      if (!this.x.like || !this.x.likeState) throw new Error('点赞服务不可用');
      // A positive snapshot suffices for a new action. Negative or uncertain state needs a fresh read.
      const liked = !state && post.liked === true ? true : await this.x.likeState(identity, post.id);
      ensureCurrent();
      if (liked) {
        this.repo.saveLikeState(identity.actorId, post.id, 'done');
        return { skipped: true, message: 'X 已确认点赞，未重复发送' };
      }
      this.repo.saveLikeState(identity.actorId, post.id, 'pending');
      try {
        await this.x.like(identity, post.id);
        this.repo.saveLikeState(identity.actorId, post.id, 'done');
        return { skipped: false, message: '已点赞' };
      } catch (error) {
        const accountFailure = getXAccountFailure(error);
        const blocked = error instanceof XRequestQueueClosedError || (accountFailure && !accountFailure.writeResultUncertain);
        this.repo.saveLikeState(identity.actorId, post.id, blocked ? null : 'uncertain');
        throw error;
      }
    });
    this.locks.set(key, work);
    try { return await work; }
    finally { if (this.locks.get(key) === work) this.locks.delete(key); }
  }
}
