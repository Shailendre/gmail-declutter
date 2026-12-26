export interface CategoryDef {
  /** Value the model returns, e.g. "Receipts". */
  key: string;
  /** Full Gmail label name, e.g. "AI/Receipts". */
  label: string;
  /** Definition shown to the model. */
  description: string;
  /** Archive (remove from Inbox) after labelling. */
  archive: boolean;
}

export interface QMConfig {
  model: string;
  effort: "low" | "medium" | "high";
  maxTokens: number;
  junkThreshold: number;
  minCategoryConfidence: number;
  categories: CategoryDef[];
  /** Max threads swept into a category when a sender/domain rule is learned. */
  sweepLimit: number;
  /** Exact addresses ("a@b.com") or domains ("@b.com"). */
  allowlist: string[];
  lookbackDays: number;
  maxThreadsPerRun: number;
  timeBudgetMs: number;
  llmBatchSize: number;
  snippetChars: number;
  staleDays: number;
  useContacts: boolean;
  useRepliedTo: boolean;
  /** Gmail auto-marks many promos Important; turn off if too much is protected. */
  protectImportant: boolean;
  triggerHour: number;
  labels: {
    processed: string;
    approveDelete: string;
    rescue: string;
    /** Teaching labels live under this prefix, e.g. "AI/Mark/Junk". */
    markPrefix: string;
  };
}

export const JUNK = "Junk";
export const NEEDS_REVIEW = "Needs-Review";

export interface ThreadSummary {
  id: string;
  /** Lower-cased sender address. */
  fromEmail: string;
  fromRaw: string;
  subject: string;
  listUnsubscribe?: string;
  listId?: string;
  plainBody: string;
  lastMessageDate: Date;
  isStarred: boolean;
  isImportant: boolean;
  /** All user-visible label names on the thread (Gmail system labels excluded). */
  labels: string[];
}

export interface Verdict {
  category: string;
  confidence: number;
  reason: string;
}

export type ClassifierErrorKind =
  | "auth" // 401/403
  | "not_found" // 404 (bad model id)
  | "bad_request" // 400
  | "rate_limited" // 429
  | "server" // 5xx / 529
  | "network"
  | "refusal"
  | "truncated"
  | "invalid_output";

export interface ClassifierError {
  kind: ClassifierErrorKind;
  status?: number;
  message: string;
}

export type ClassifyResult =
  | { ok: true; verdict: Verdict; inputTokens: number; outputTokens: number }
  | { ok: false; error: ClassifierError };

/** Thread mutations. `trash` may only be produced by actions.planApprovals. */
export type Op =
  | { type: "addLabel"; threadId: string; label: string }
  | { type: "removeLabel"; threadId: string; label: string }
  | { type: "archive"; threadId: string }
  | { type: "moveToInbox"; threadId: string }
  | { type: "markUnread"; threadId: string }
  | { type: "trash"; threadId: string; approvalLabel: string };

export interface RunReport {
  runId: string;
  dryRun: boolean;
  startedAt: string;
  durationMs: number;
  counters: Record<string, number>;
  metrics: Record<string, number | string>;
  warnings: string[];
  errors: string[];
  decisions: Array<{ threadId: string; from: string; subject: string; outcome: string; detail?: string }>;
}
