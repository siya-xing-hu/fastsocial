import type { SocialPost } from "./social.ts";
export const RANDOM_WORKFLOW_ACCOUNT = "random";
export const MAX_WORKFLOW_PAGES = 5;
export const MAX_WORKFLOW_FOLLOWS = 5;
export type WorkflowAction =
  | { type: "follow" }
  | { type: "like"; probability: number }
  | { type: "reply"; mode: "text"; text: string }
  | { type: "reply"; mode: "skill"; elements?: string; /** Legacy fields retained for existing rules. */ instructions?: string; input?: string; targetLanguage?: string }
  | {
      type: "reply";
      mode: "prompt";
      promptId: string;
      input: string;
      targetLanguage: string;
    }
  | { type: "notify"; content: string };
export interface WorkflowInput {
  name: string;
  accountId: string;
  source: "user" | "home" | "notifications" | "own_replies";
  ownPostLimit?: number;
  /** Maximum target-content pages read per run; preparation reads are separate. */
  maxPages?: number;
  usernames: string[];
  /** Omitted by existing workflows: AI filtering stays enabled. */
  aiFilterEnabled?: boolean;
  condition: string;
  intervalMinutes: number;
  enabled: boolean;
  actions: WorkflowAction[];
}
export interface Workflow extends WorkflowInput {
  id: string;
  createdAt: string;
  lastCheckedAt: string | null;
  lastError: string | null;
  lastSeenPostId?: string | null;
  /** Continue a capped Post scan before advancing its committed high-water mark. */
  postScan?: { cursor: string; newestPostId: string | null; accountId: string } | null;
  interactionScan?: {
    source: 'notifications' | 'own_replies';
    actorId: string;
    cursor?: string;
    postIds?: string[];
    postIndex?: number;
  } | null;
  retryAt?: string | null;
  /** Remember whether an action failure paused an enabled schedule. */
  resumeEnabledAfterFailure?: boolean;
}
export interface WorkflowRecord {
  id: string;
  workflowId: string;
  runId?: string;
  accountId?: string;
  accountName?: string;
  /** Persist ownership after successful actions remove their resume state. */
  actorId?: string;
  post: SocialPost;
  reason: string;
  status: "running" | "done" | "failed" | "uncertain" | "pending" | "skipped";
  resume?: { configuration: string; userId: string; following: boolean | null; actorId?: string };
  actions: Array<{
    type: WorkflowAction["type"];
    status: "pending" | "running" | "done" | "failed" | "uncertain" | "skipped";
    result?: string;
    newlyFollowed?: boolean;
    /** A skipped send may have reached the destination. Preserve its replay guard across rounds. */
    outcomeUncertain?: boolean;
    /** Retain the exact draft for an explicitly confirmed manual resend. */
    replyText?: string;
  }>;
  createdAt: string;
}
export interface WorkflowRetryPlan {
  configuration: string;
  analysisComplete: boolean;
  run?: WorkflowRun;
  revision?: number;
  records: WorkflowRecord[];
  restoreEnabled: boolean;
}
export interface WorkflowRetryInput {
  configuration: string;
  runId?: string;
  revision?: number;
  recordIds: string[];
  confirmUncertain: boolean;
  restoreEnabled: boolean;
}
export function workflowPageLimit(w: Pick<WorkflowInput, 'source' | 'maxPages'>): number {
  return w.maxPages ?? (w.source === 'home' || w.source === 'notifications' ? 1 : MAX_WORKFLOW_PAGES);
}
export function workflowConfiguration(w: WorkflowInput): string {
  const fields: unknown[] = [w.accountId, w.source, w.usernames, w.condition, w.actions];
  if (w.source === 'own_replies') fields.push(w.ownPostLimit ?? 5);
  // Keep existing AI-enabled checkpoints compatible with an explicit true value.
  if (w.aiFilterEnabled === false) fields.push({ aiFilterEnabled: false });
  // Explicit defaults keep the signatures of existing configurations and queues.
  if (workflowPageLimit(w) !== workflowPageLimit({ source: w.source })) fields.push({ maxPages: workflowPageLimit(w) });
  return JSON.stringify(fields);
}
export interface WorkflowPreview {
  post: SocialPost;
  matched: boolean;
  reason: string;
}
export interface WorkflowRun {
  id: string;
  workflowId: string;
  accountId?: string;
  accountName?: string;
  /** Filtering mode captured for this run, independent of later workflow edits. */
  aiFilterEnabled?: boolean;
  status: "running" | "done" | "failed" | "cancelled" | "limited" | "deferred";
  phase?: "fetch" | "analyze" | "learn" | "review" | "actions";
  batch?: { index: number; total: number; checked: number; matched: number; completed: number };
  /** Unique posts inspected this run, including posts excluded before AI evaluation. */
  scanned: number;
  /** Validated AI matches, independent of whether an action was eligible or successful. */
  aiMatched: number;
  checked: number;
  /** Action-qualified matches: requires a confirmed new follow in follow workflows. */
  matched: number;
  completed: number;
  /** Queued posts whose actions were all skipped, or stopped by an eligibility rule. */
  skipped?: number;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export function replyElements(action: Extract<WorkflowAction, { mode: "skill" }>): string {
  return action.elements ?? [action.instructions, action.input].filter(Boolean).join("\n\n");
}
