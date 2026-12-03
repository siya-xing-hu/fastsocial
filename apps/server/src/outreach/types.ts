import type { SocialPost } from '@fast-social/contracts';

export interface OutreachPost {
  post: SocialPost;
  userId: string;
  name: string;
  following: boolean | null;
  followedBy: boolean | null;
}
export interface OutreachIdentity { cookieId: string; actorId: string }
export interface OutreachPage { items: OutreachPost[]; nextCursor: string | null }
export interface OutreachRelationship { following: boolean; followedBy: boolean }
export interface OutreachFollowResult {
  following: boolean;
  followedBy: boolean | null;
  /** False when the tracked service skipped a write; raw adapters perform a write. */
  created?: boolean;
  skipReason?: string;
  /** Only an explicitly step-scoped skip permits the workflow's other actions. */
  skipScope?: 'follow' | 'record';
}
export interface OutreachAdapter {
  identity(cookieId: string): OutreachIdentity;
  home(identity: OutreachIdentity, seenPostIds: string[]): Promise<OutreachPost[]>;
  homePage?(identity: OutreachIdentity, cursor?: string): Promise<OutreachPage>;
  notificationsPage?(identity: OutreachIdentity, cursor?: string): Promise<OutreachPage>;
  ownPosts?(identity: OutreachIdentity): Promise<SocialPost[]>;
  repliesPage?(identity: OutreachIdentity, postId: string, cursor?: string): Promise<OutreachPage>;
  like?(identity: OutreachIdentity, postId: string): Promise<void>;
  likeState?(identity: OutreachIdentity, postId: string): Promise<boolean>;
  follow(identity: OutreachIdentity, userId: string, username?: string): Promise<OutreachFollowResult>;
  retryFollow?(identity: OutreachIdentity, userId: string, username: string): Promise<OutreachFollowResult>;
  /** Allow existing follows when checking whether unrelated actions may continue. */
  followSkipReason?(identity: OutreachIdentity, userId: string, username: string, allowAlreadyFollowing?: boolean): string | null;
  reply(identity: OutreachIdentity, postId: string, text: string): Promise<string>;
  relationship(identity: OutreachIdentity, userId: string, username?: string): Promise<OutreachRelationship>;
}
export interface OutreachDecision { postId: string; status: 'match' | 'no_match' | 'uncertain'; reason: string }
export interface OutreachClassifier { classify(posts: OutreachPost[], prompt: string): Promise<OutreachDecision[]> }
