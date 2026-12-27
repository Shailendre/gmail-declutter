import { checkProtection, GuardrailContext } from "./guardrails";
import { Op, QMConfig, retentionCategories, ThreadSummary } from "./types";

/**
 * Opt-in retention (Constitution I, path 2). For each label with trashAfterDays:
 *   age >= days - warnDays  -> add Expiring-Soon (visible warning)
 *   age >= days AND warned in an earlier run AND warn period elapsed since
 *   retention was switched on for this label -> trash
 * Age is measured from the NEWEST message, so a reply resets the clock.
 * Guardrails are re-checked here; archived labels pulled back into the Inbox are skipped.
 * To save a thread: star it, give it one of your own labels, or use Mark/Keep or Rescue.
 */

const DAY = 86_400_000;

export interface RetentionSource {
  findThreadsWithLabelOlderThan(label: string, days: number, limit: number): ThreadSummary[];
  findThreadsWithLabel(label: string, limit: number): ThreadSummary[];
}

export interface RetentionPlan {
  ops: Op[];
  warned: string[];
  expired: string[];
  unwarned: string[];
  skipped: Record<string, number>;
  /** Retention start times to persist (key -> epoch ms) for labels seen for the first time. */
  newSince: Record<string, number>;
  /** Per-thread log lines. */
  notes: Array<{ thread: ThreadSummary; outcome: string; detail: string }>;
  capped: boolean;
}

export const SINCE_PREFIX = "QM_RETENTION_SINCE:";

export function warnWindow(days: number, c: QMConfig): number {
  return Math.min(c.retention.warnDays, days - 1);
}

export function planRetention(
  src: RetentionSource,
  c: QMConfig,
  ctx: GuardrailContext,
  opts: { now: number; since: (key: string) => number | null; skip: Set<string> },
): RetentionPlan {
  const plan: RetentionPlan = { ops: [], warned: [], expired: [], unwarned: [], skipped: {}, newSince: {}, notes: [], capped: false };
  const cats = retentionCategories(c);
  const warnLabel = c.labels.expiring;
  const limit = Math.max(c.retention.maxPerRun * 3, 100);
  const stillWarned = new Set<string>();
  let complete = true;
  // Skipped threads are not added to stillWarned, so any warning on them is removed below.
  const skip = (t: ThreadSummary, reason: string) => {
    plan.skipped[reason] = (plan.skipped[reason] ?? 0) + 1;
    if (t.labels.includes(warnLabel)) plan.notes.push({ thread: t, outcome: "kept", detail: `retention skipped: ${reason}` });
  };

  for (const cat of cats) {
    const days = cat.trashAfterDays!;
    const warn = warnWindow(days, c);
    let since = opts.since(cat.key);
    if (since === null) {
      since = opts.now;
      plan.newSince[cat.key] = opts.now;
    }
    const warnPeriodOver = opts.now - since >= warn * DAY;
    const threads = src.findThreadsWithLabelOlderThan(cat.label, days - warn, limit);
    if (threads.length >= limit) complete = false;

    for (const t of threads) {
      if (opts.skip.has(t.id) || !t.labels.includes(cat.label)) continue;
      const age = (opts.now - t.lastMessageDate.getTime()) / DAY;
      if (age < days - warn) continue; // a newer message arrived: clock reset
      if (cat.archive && t.inInbox) {
        skip(t, "back-in-inbox");
        continue;
      }
      const reason = checkProtection(t, c, ctx);
      if (reason) {
        skip(t, reason);
        continue;
      }
      const warned = t.labels.includes(warnLabel);
      if (age >= days && warned && warnPeriodOver) {
        if (plan.expired.length >= c.retention.maxPerRun) {
          plan.capped = true;
          stillWarned.add(t.id);
          continue;
        }
        plan.expired.push(t.id);
        plan.ops.push({ type: "trash", threadId: t.id, approvalLabel: warnLabel, reason: "expired" });
        plan.notes.push({ thread: t, outcome: "expired", detail: `${cat.label} older than ${days}d -> Trash` });
        continue;
      }
      stillWarned.add(t.id);
      if (!warned) {
        plan.warned.push(t.id);
        plan.ops.push({ type: "addLabel", threadId: t.id, label: warnLabel });
        const inDays = Math.max(0, Math.ceil(Math.max(days - age, warnPeriodOver ? 0 : warn - (opts.now - since) / DAY)));
        plan.notes.push({ thread: t, outcome: "expiring", detail: `+${warnLabel}: ${cat.label} will be trashed in ~${inDays}d` });
      }
    }
  }

  // Remove stale warnings (saved, re-filed, rescued, replied to, retention turned off).
  // Only when every candidate list was complete, so a cut-off list never unwarns a thread wrongly.
  if (complete) {
    for (const t of src.findThreadsWithLabel(warnLabel, 500)) {
      if (stillWarned.has(t.id) || plan.expired.includes(t.id) || opts.skip.has(t.id)) continue;
      plan.unwarned.push(t.id);
      plan.ops.push({ type: "removeLabel", threadId: t.id, label: warnLabel });
    }
  }
  return plan;
}
