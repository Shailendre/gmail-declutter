import { categoryByKey } from "./config";
import { JUNK, NEEDS_REVIEW, Op, QMConfig, ThreadSummary, Verdict } from "./types";

/**
 * Pure mapping from a classification to thread operations.
 * Invariant: never returns a `trash` op (Constitution I).
 */

export interface Decision {
  category: string;
  ops: Op[];
  /** Short human-readable reason for the log. */
  why: string;
}

/** Removes previous AI category labels (for re-classified threads). */
function clearCategoryLabels(t: ThreadSummary, c: QMConfig, keep: string): Op[] {
  const categoryLabels = new Set(c.categories.map((x) => x.label));
  return t.labels
    .filter((l) => categoryLabels.has(l) && l !== keep)
    .map((label) => ({ type: "removeLabel", threadId: t.id, label }) as Op);
}

export function resolveCategory(v: Verdict, c: QMConfig): { key: string; why: string } {
  if (!categoryByKey(c, v.category)) return { key: NEEDS_REVIEW, why: `unknown category "${v.category}"` };
  if (v.category === JUNK) {
    return v.confidence >= c.junkThreshold
      ? { key: JUNK, why: `junk ${v.confidence.toFixed(2)} >= ${c.junkThreshold}` }
      : { key: NEEDS_REVIEW, why: `junk ${v.confidence.toFixed(2)} < ${c.junkThreshold}` };
  }
  if (v.category !== NEEDS_REVIEW && v.confidence < c.minCategoryConfidence) {
    return { key: NEEDS_REVIEW, why: `${v.category} ${v.confidence.toFixed(2)} < ${c.minCategoryConfidence}` };
  }
  return { key: v.category, why: `${v.category} ${v.confidence.toFixed(2)}` };
}

export function planForVerdict(t: ThreadSummary, v: Verdict, c: QMConfig): Decision {
  const { key, why } = resolveCategory(v, c);
  return planForCategory(t, key, c, why);
}

/** File a thread under a category (used by verdicts, learned rules and teaching labels). */
export function planForCategory(t: ThreadSummary, key: string, c: QMConfig, why: string): Decision {
  const cat = categoryByKey(c, key) ?? categoryByKey(c, NEEDS_REVIEW)!;
  const ops: Op[] = [...clearCategoryLabels(t, c, cat.label)];
  if (!t.labels.includes(cat.label)) ops.push({ type: "addLabel", threadId: t.id, label: cat.label });
  if (cat.archive) ops.push({ type: "archive", threadId: t.id });
  if (!t.labels.includes(c.labels.processed)) {
    ops.push({ type: "addLabel", threadId: t.id, label: c.labels.processed });
  }
  return { category: cat.key, ops, why };
}

/** AI/Mark/Keep: back to the Inbox, without junk / review / category labels. */
export function planForKeep(t: ThreadSummary, c: QMConfig, why: string): Decision {
  const ops: Op[] = [...clearCategoryLabels(t, c, ""), { type: "moveToInbox", threadId: t.id }];
  if (!t.labels.includes(c.labels.processed)) {
    ops.push({ type: "addLabel", threadId: t.id, label: c.labels.processed });
  }
  return { category: "kept", ops, why };
}

/** Protected threads are only marked processed; nothing else changes. */
export function planForProtected(t: ThreadSummary, c: QMConfig, reason: string): Decision {
  const ops: Op[] = t.labels.includes(c.labels.processed)
    ? []
    : [{ type: "addLabel", threadId: t.id, label: c.labels.processed }];
  return { category: "protected", ops, why: `protected: ${reason}` };
}

/**
 * Classifier failed: label Needs-Review so it's visible, but do NOT mark processed,
 * so the next run retries it (Constitution III).
 */
export function planForError(t: ThreadSummary, c: QMConfig, message: string): Decision {
  const review = categoryByKey(c, NEEDS_REVIEW)!;
  const ops: Op[] = t.labels.includes(review.label)
    ? []
    : [{ type: "addLabel", threadId: t.id, label: review.label }];
  return { category: NEEDS_REVIEW, ops, why: `classifier error: ${message}` };
}
