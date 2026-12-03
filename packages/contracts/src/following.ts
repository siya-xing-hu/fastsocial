import type { SocialAccount } from './account-memory.ts';
import type { SocialPost } from './social.ts';

export interface FollowingEntry {
  id: string;
  actorId: string;
  user: SocialAccount;
  status: 'following' | 'not_following' | 'pending' | 'uncertain';
  followedBy: boolean | null;
  source: 'workflow' | 'manual' | 'history' | 'sync';
  followedAt: string | null;
  /** First local record of an observed relationship, if available. */
  relationshipRecordedAt?: string;
  checkedAt: string | null;
  updatedAt: string;
  error: string | null;
  summary: string;
  summaryEvidence?: SocialPost[];
  summaryStatus: 'none' | 'pending' | 'running' | 'done' | 'failed';
  summaryError: string | null;
  summaryUpdatedAt: string | null;
}

export interface FollowingSyncProgress {
  followingPages: number;
  complete: boolean;
}

export interface FollowingSyncStatus {
  enabled: boolean;
  status: 'idle' | 'running' | 'partial' | 'done' | 'failed';
  lastCompletedAt: string | null;
  nextRunAt: string | null;
  pages: number;
  progress: FollowingSyncProgress | null;
  error: string | null;
}

export type FollowingSyncUser = SocialAccount & { followedBy?: boolean | null };

export interface FollowingSyncPage {
  users: FollowingSyncUser[];
  nextCursor: string | null;
}
export interface XProfileRelationship {
  account: SocialAccount;
  following: boolean;
  followedBy: boolean | null;
}
