/**
 * One label the engine can file mail under. Built from the deployment's
 * policy.json by src/config; the core never hard-codes any of these.
 */
export interface CategoryDef {
  /** Stable key; the value the model returns, e.g. "Receipts". */
  key: string;
  /** Full Gmail label name, e.g. "AI/Receipts". */
  label: string;
  /** Definition shown to the model. Absent = filter-only label the model never picks. */
  description?: string;
  /** Archive (remove from Inbox) after labelling. */
  archive: boolean;
  /** Deterministic Gmail search query, matched before the model is asked. */
  query?: string;
  /** Where `query` came from: written by hand, or compiled from an English filter. */
  querySource?: "gmailQuery" | "filter";
  /** Opt-in retention: trash after this many days without a new message (Constitution I, path 2). */
  trashAfterDays?: number;
}

export interface QMConfig {
  /** Every label the engine owns starts with this, e.g. "AI/". */
  labelPrefix: string;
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
  retention: {
    /** Days a thread carries the Expiring-Soon label before it may be trashed. */
    warnDays: number;
    /** Most threads trashed by retention in one run. */
    maxPerRun: number;
  };
  labels: {
    processed: string;
    approveDelete: string;
    rescue: string;
    /** Teaching labels live under this prefix, e.g. "AI/Mark/Junk". */
    markPrefix: string;
    /** Warning shown before retention trashes a thread. */
    expiring: string;
  };
}

/** Reserved category keys. Their label names are configurable; the keys are not. */
export const JUNK = "Junk";
export const NEEDS_REVIEW = "Needs-Review";

export function categoryByKey(c: QMConfig, key: string): CategoryDef | undefined {
  return c.categories.find((x) => x.key === key);
}

/** Categories the model may choose from (those with a description). */
export function llmCategories(c: QMConfig): CategoryDef[] {
  return c.categories.filter((x) => !!x.description);
}

/** Categories with opt-in retention. */
export function retentionCategories(c: QMConfig): CategoryDef[] {
  return c.categories.filter((x) => !!x.trashAfterDays);
}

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
  /** Thread is in the Inbox (unknown = treated as not in Inbox). */
  inInbox?: boolean;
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

/**
 * Thread mutations. `trash` may only be produced by actions.planReviewActions
 * (approval) and retention.planRetention (configured retention). The provider
 * re-checks `approvalLabel` on the live thread before trashing.
 */
export type Op =
  | { type: "addLabel"; threadId: string; label: string }
  | { type: "removeLabel"; threadId: string; label: string }
  | { type: "archive"; threadId: string }
  | { type: "moveToInbox"; threadId: string }
  | { type: "markUnread"; threadId: string }
  | { type: "trash"; threadId: string; approvalLabel: string; reason: "approved" | "expired" };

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
