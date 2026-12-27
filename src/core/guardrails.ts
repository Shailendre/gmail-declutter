import { QMConfig, ThreadSummary } from "./types";
import { isSystemOwnedLabel } from "./labels";

export interface GuardrailContext {
  /** Null when contacts couldn't be loaded. The check is then skipped. */
  contacts: Set<string> | null;
  hasRepliedTo: (email: string) => boolean;
  /** Sender taught via AI/Mark/Keep. */
  isKept?: (email: string) => boolean;
}

export type ProtectionReason =
  | "starred"
  | "important"
  | "user-label"
  | "allowlist"
  | "learned-keep"
  | "contact"
  | "replied-to";

export function isAllowlisted(email: string, allowlist: string[]): boolean {
  const e = email.toLowerCase();
  const domain = e.includes("@") ? e.slice(e.indexOf("@")) : "";
  return allowlist.some((raw) => {
    const entry = raw.trim().toLowerCase();
    if (!entry) return false;
    if (entry.startsWith("@")) return domain === entry || domain.endsWith("." + entry.slice(1));
    return e === entry;
  });
}

/**
 * Deterministic protection, evaluated BEFORE any LLM call (Constitution II).
 * Cheap checks run first; the replied-to lookup (a Gmail search) runs last.
 */
export function checkProtection(
  t: ThreadSummary,
  c: QMConfig,
  ctx: GuardrailContext,
): ProtectionReason | null {
  if (t.isStarred) return "starred";
  if (c.protectImportant && t.isImportant) return "important";
  if (t.labels.some((l) => !isSystemOwnedLabel(l, c.labelPrefix))) return "user-label";
  if (t.fromEmail && isAllowlisted(t.fromEmail, c.allowlist)) return "allowlist";
  if (t.fromEmail && ctx.isKept?.(t.fromEmail)) return "learned-keep";
  if (c.useContacts && ctx.contacts && ctx.contacts.has(t.fromEmail)) return "contact";
  if (c.useRepliedTo && t.fromEmail && ctx.hasRepliedTo(t.fromEmail)) return "replied-to";
  return null;
}
