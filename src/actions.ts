import { categoryByKey } from "./config";
import { JUNK, Op, QMConfig, ThreadSummary } from "./types";

export interface ActionPlan {
  ops: Op[];
  trashed: string[];
  rescued: string[];
  conflicts: string[];
}

/**
 * Plans the human-approved actions found via action labels.
 * This is the ONLY place a `trash` op is created (Constitution I).
 * A thread carrying both Rescue and Approve-Delete is rescued (safety wins).
 */
export function planReviewActions(
  approved: ThreadSummary[],
  rescues: ThreadSummary[],
  c: QMConfig,
): ActionPlan {
  const plan: ActionPlan = { ops: [], trashed: [], rescued: [], conflicts: [] };
  const junkLabel = categoryByKey(c, JUNK)!.label;
  const rescueIds = new Set(rescues.map((t) => t.id));

  for (const t of rescues) {
    plan.rescued.push(t.id);
    plan.ops.push({ type: "moveToInbox", threadId: t.id });
    plan.ops.push({ type: "markUnread", threadId: t.id });
    for (const label of [junkLabel, c.labels.rescue]) {
      if (t.labels.includes(label)) plan.ops.push({ type: "removeLabel", threadId: t.id, label });
    }
    if (t.labels.includes(c.labels.approveDelete)) {
      plan.conflicts.push(t.id);
      plan.ops.push({ type: "removeLabel", threadId: t.id, label: c.labels.approveDelete });
    }
    // AI/Processed is intentionally kept so the thread is not re-classified.
  }

  for (const t of approved) {
    if (rescueIds.has(t.id)) continue; // rescue wins
    if (!t.labels.includes(c.labels.approveDelete)) continue; // defensive: label must be present
    plan.trashed.push(t.id);
    plan.ops.push({ type: "trash", threadId: t.id, approvalLabel: c.labels.approveDelete });
  }
  return plan;
}
