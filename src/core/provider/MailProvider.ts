import { ThreadSummary } from "../types";

export interface LabelReport {
  created: string[];
  verified: string[];
  failed: string[];
}

/**
 * Mail backend abstraction. Gmail today; Outlook/IMAP could implement it later.
 * Mutations are deliberately narrow. There is no "delete" and no "purge".
 */
export interface MailProvider {
  /** Create missing labels, then re-read and verify each one exists. */
  ensureLabels(names: string[]): LabelReport;

  /** Inbox threads newer than lookbackDays without the processed label, newest first. */
  findNewThreads(processedLabel: string, lookbackDays: number, limit: number): ThreadSummary[];
  /** Processed inbox threads whose last message arrived after `since`. */
  findUpdatedProcessedThreads(processedLabel: string, since: Date, limit: number): ThreadSummary[];
  findThreadsWithLabel(label: string, limit: number): ThreadSummary[];
  /**
   * Threads with `label` that may be at least `days` old (Gmail's older_than, so
   * callers must still check lastMessageDate), oldest first where possible.
   */
  findThreadsWithLabelOlderThan(label: string, days: number, limit: number): ThreadSummary[];
  countThreads(query: string, cap: number): number;
  /** Thread ids matching a Gmail search query (policy filters). */
  searchThreadIds(query: string, limit: number): string[];
  /** Thread summaries matching a Gmail search query (backfill chunks). */
  searchThreads(query: string, limit: number): ThreadSummary[];
  /** Fresh summaries for known thread ids; missing threads are left out. */
  getThreads(ids: string[]): ThreadSummary[];
  /**
   * Threads from a sender (exact address) or a domain (incl. subdomains) that are
   * still in the Inbox or carry `orLabel`. Used to sweep existing mail when a rule is learned.
   */
  findFromSender(target: { email?: string; domain?: string }, orLabel: string, limit: number): ThreadSummary[];

  /** Null means the contacts source is unavailable (e.g. People API not enabled). */
  loadContactEmails(): Set<string> | null;
  hasRepliedTo(email: string): boolean;

  addLabel(threadId: string, label: string): void;
  removeLabel(threadId: string, label: string): void;
  archive(threadId: string): void;
  moveToInbox(threadId: string): void;
  markUnread(threadId: string): void;
  /**
   * Move to Trash (recoverable for 30 days). Implementations MUST re-read the live
   * thread and throw if `approvalLabel` is not on it (Constitution I).
   */
  trashThread(threadId: string, approvalLabel: string): void;
}
