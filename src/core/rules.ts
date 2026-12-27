/**
 * Learned sender rules, created from AI/Mark/* teaching labels.
 * Stored one per Script Property (keys stay visible and editable in the
 * Apps Script UI, and no single value hits the 9 KB property limit):
 *   QM_RULE_S:<email>  = <CategoryKey> | Keep
 *   QM_RULE_D:<domain> = Junk
 */
export const KEEP = "Keep";
export const SENDER_PREFIX = "QM_RULE_S:";
export const DOMAIN_PREFIX = "QM_RULE_D:";

export interface Rules {
  senders: Record<string, string>;
  domains: Record<string, string>;
}

/** Shared mailbox providers: blocking the whole domain would block real people. */
export const SHARED_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com",
  "yahoo.com", "yahoo.co.in", "ymail.com", "icloud.com", "me.com", "mac.com", "aol.com",
  "proton.me", "protonmail.com", "zoho.com", "gmx.com", "mail.com", "rediffmail.com",
]);

export function emptyRules(): Rules {
  return { senders: {}, domains: {} };
}

export function rulesFromProperties(all: Record<string, string>): Rules {
  const rules = emptyRules();
  for (const [k, v] of Object.entries(all)) {
    if (k.startsWith(SENDER_PREFIX)) rules.senders[k.slice(SENDER_PREFIX.length)] = v;
    else if (k.startsWith(DOMAIN_PREFIX)) rules.domains[k.slice(DOMAIN_PREFIX.length)] = v;
  }
  return rules;
}

export function domainOf(email: string): string {
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1).toLowerCase() : "";
}

/**
 * The domain to block for a sender: strips common mail subdomains so that
 * mails@sales.clickastro.com blocks clickastro.com. Keeps 2-part public
 * suffixes like co.in / co.uk intact.
 */
export function blockableDomain(email: string): string {
  const parts = domainOf(email).split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const sld = parts[parts.length - 2];
  const twoPartSuffix = sld.length <= 3 && ["co", "com", "net", "org", "gov", "ac", "edu"].includes(sld);
  return parts.slice(twoPartSuffix ? -3 : -2).join(".");
}

export function isKept(rules: Rules, email: string): boolean {
  return rules.senders[email] === KEEP;
}

/** Sender rule first (most specific), then domain rules incl. parent domains. */
export function lookupRule(rules: Rules, email: string): { category: string; source: string } | null {
  const s = rules.senders[email];
  if (s && s !== KEEP) return { category: s, source: `sender ${email}` };
  if (s === KEEP) return null;
  const parts = domainOf(email).split(".");
  for (let i = 0; i < parts.length - 1; i++) {
    const d = parts.slice(i).join(".");
    if (rules.domains[d]) return { category: rules.domains[d], source: `domain ${d}` };
  }
  return null;
}
