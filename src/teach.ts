import { JUNK, NEEDS_REVIEW, QMConfig, ThreadSummary } from "./types";
import { blockableDomain, KEEP, Rules, SHARED_DOMAINS } from "./rules";

/**
 * Teaching labels (human feedback). Each one is an explicit human decision about
 * one thread, plus a rule for that sender going forward.
 *   AI/Mark/Junk         sender -> Junk      (quarantine, never trash)
 *   AI/Mark/Junk-Domain  domain -> Junk
 *   AI/Mark/Keep         sender -> allowlist (restore to Inbox)
 *   AI/Mark/<Category>   sender -> Category  (re-file)
 */
export type MarkKind =
  | { kind: "keep" }
  | { kind: "junk-domain" }
  | { kind: "category"; category: string }; // includes Junk

export function markLabels(c: QMConfig): Record<string, MarkKind> {
  const p = c.labels.markPrefix;
  const map: Record<string, MarkKind> = {
    [`${p}Keep`]: { kind: "keep" },
    [`${p}Junk-Domain`]: { kind: "junk-domain" },
  };
  for (const cat of c.categories) {
    if (cat.key === NEEDS_REVIEW) continue;
    map[`${p}${cat.key}`] = { kind: "category", category: cat.key };
  }
  return map;
}

/** Keep beats re-filing beats domain block beats sender junk (safety first). */
function priority(m: MarkKind): number {
  if (m.kind === "keep") return 0;
  if (m.kind === "category" && m.category !== JUNK) return 1;
  if (m.kind === "junk-domain") return 2;
  return 3;
}

export interface TeachItem {
  thread: ThreadSummary;
  mark: MarkKind;
  /** All AI/Mark/* labels on the thread (all get removed). */
  markLabelsOnThread: string[];
  conflict: boolean;
}

/** Groups marked threads, resolving threads with several marks by priority. */
export function collectTeachItems(byLabel: Record<string, ThreadSummary[]>, c: QMConfig): TeachItem[] {
  const kinds = markLabels(c);
  const perThread = new Map<string, { thread: ThreadSummary; marks: Array<[string, MarkKind]> }>();
  for (const [label, threads] of Object.entries(byLabel)) {
    const mark = kinds[label];
    if (!mark) continue;
    for (const t of threads) {
      const entry = perThread.get(t.id) ?? { thread: t, marks: [] };
      entry.marks.push([label, mark]);
      perThread.set(t.id, entry);
    }
  }
  return Array.from(perThread.values()).map(({ thread, marks }) => {
    const sorted = [...marks].sort((a, b) => priority(a[1]) - priority(b[1]));
    return { thread, mark: sorted[0][1], markLabelsOnThread: marks.map((m) => m[0]), conflict: marks.length > 1 };
  });
}

export interface RuleChange {
  type: "sender" | "domain";
  key: string;
  value: string;
  replaced?: string;
}

/** Works out the rule a teaching item creates. Returns a warning instead when unsafe. */
export function ruleFor(item: TeachItem, rules: Rules): { change?: RuleChange; warning?: string } {
  const email = item.thread.fromEmail;
  if (!email || !email.includes("@")) return { warning: `thread ${item.thread.id}: no sender address; no rule learned` };
  const m = item.mark;
  if (m.kind === "junk-domain") {
    const domain = blockableDomain(email);
    if (SHARED_DOMAINS.has(domain)) {
      return {
        change: { type: "sender", key: email, value: JUNK, replaced: rules.senders[email] },
        warning: `${domain} is a shared mail provider; blocked only the sender ${email}`,
      };
    }
    return { change: { type: "domain", key: domain, value: JUNK, replaced: rules.domains[domain] } };
  }
  const value = m.kind === "keep" ? KEEP : m.category;
  return { change: { type: "sender", key: email, value, replaced: rules.senders[email] } };
}

export function applyRuleChange(rules: Rules, ch: RuleChange): Rules {
  const next: Rules = { senders: { ...rules.senders }, domains: { ...rules.domains } };
  if (ch.type === "sender") next.senders[ch.key] = ch.value;
  else next.domains[ch.key] = ch.value;
  return next;
}
