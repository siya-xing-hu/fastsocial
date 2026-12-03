export type SocialPlatform = "x";

export interface SocialPost {
  id: string;
  platform: SocialPlatform;
  author: string;
  text: string;
  createdAt: string;
  url: string;
  quotedText?: string;
  replyToId?: string;
  authorId?: string;
  replyToUserId?: string;
  conversationId?: string;
  liked?: boolean;
  quotedPostId?: string;
  type: "post" | "reply" | "repost";
}
