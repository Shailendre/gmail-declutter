import { JUNK, NEEDS_REVIEW, QMConfig } from "./types";

/** Injected at build time from accounts/<name>/account.json ("config" key). */
declare const __ACCOUNT_CONFIG__: Partial<QMConfig> | undefined;

export const DEFAULT_CONFIG: QMConfig = {
  model: "claude-haiku-5-5",
  effort: "low",
  maxTokens: 2048,
  junkThreshold: 0.85,
  minCategoryConfidence: 0.6,
  categories: [
    { key: "Receipts", label: "AI/Receipts", archive: false,
      description: "Purchase receipts, invoices, order/shipping/delivery confirmations, bills, bank or tax documents." },
    { key: "Newsletters", label: "AI/Newsletters", archive: true,
      description: "Editorial newsletters and digests the user subscribed to (content, not sales)." },
    { key: "Alerts", label: "AI/Alerts", archive: false,
      description: "Account, security, service-status or calendar notifications that may need attention." },
    { key: "Promotions", label: "AI/Promotions", archive: true,
      description: "Marketing from companies the user has a relationship with: sales, offers, product announcements." },
    { key: "Social", label: "AI/Social", archive: true,
      description: "Notifications from social networks, forums and community platforms." },
    { key: NEEDS_REVIEW, label: "AI/Needs-Review", archive: false,
      description: "Anything personal, ambiguous, or that does not clearly fit another category." },
    { key: JUNK, label: "AI/To-Be-Reviewed-Junk", archive: true,
      description: "Unwanted bulk mail: spammy ads, cold sales outreach, unknown mailing lists, scams or phishing-looking mail." },
  ],
  allowlist: [],
  sweepLimit: 200,
  lookbackDays: 2,
  maxThreadsPerRun: 200,
  timeBudgetMs: 4.5 * 60 * 1000,
  llmBatchSize: 10,
  snippetChars: 500,
  staleDays: 30,
  useContacts: true,
  useRepliedTo: true,
  protectImportant: true,
  triggerHour: 23,
  labels: {
    processed: "AI/Processed",
    approveDelete: "AI/Approve-Delete",
    rescue: "AI/Rescue",
    markPrefix: "AI/Mark/",
  },
};

export function mergeConfig(base: QMConfig, overrides: Partial<QMConfig> = {}): QMConfig {
  return {
    ...base,
    ...overrides,
    labels: { ...base.labels, ...(overrides.labels ?? {}) },
    categories: overrides.categories ?? base.categories,
  };
}

/** Returns a list of problems; empty means valid. */
export function validateConfig(c: QMConfig): string[] {
  const problems: string[] = [];
  const keys = c.categories.map((x) => x.key);
  for (const required of [JUNK, NEEDS_REVIEW]) {
    if (!keys.includes(required)) problems.push(`categories must include "${required}"`);
  }
  if (new Set(keys).size !== keys.length) problems.push("category keys must be unique");
  const junk = c.categories.find((x) => x.key === JUNK);
  if (junk && !junk.archive) problems.push("Junk category must have archive: true");
  for (const cat of c.categories) {
    if (!cat.label.startsWith("AI/")) problems.push(`label "${cat.label}" must start with "AI/"`);
  }
  if (!c.labels.markPrefix.endsWith("/")) problems.push('labels.markPrefix must end with "/"');
  for (const l of Object.values(c.labels)) {
    if (!l.startsWith("AI/")) problems.push(`label "${l}" must start with "AI/"`);
  }
  if (c.junkThreshold <= 0 || c.junkThreshold > 1) problems.push("junkThreshold must be in (0, 1]");
  if (c.minCategoryConfidence < 0 || c.minCategoryConfidence > 1) problems.push("minCategoryConfidence must be in [0, 1]");
  if (c.triggerHour < 0 || c.triggerHour > 23) problems.push("triggerHour must be 0-23");
  return problems;
}

export function loadConfig(): QMConfig {
  const overrides = typeof __ACCOUNT_CONFIG__ !== "undefined" ? __ACCOUNT_CONFIG__ : {};
  const config = mergeConfig(DEFAULT_CONFIG, overrides);
  const problems = validateConfig(config);
  if (problems.length) throw new Error(`Invalid config: ${problems.join("; ")}`);
  return config;
}

export function categoryByKey(c: QMConfig, key: string) {
  return c.categories.find((x) => x.key === key);
}
