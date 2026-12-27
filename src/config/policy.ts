import { CategoryDef, JUNK, NEEDS_REVIEW, QMConfig } from "../core/types";
import { Checker } from "./check";
import { checkGmailQuery } from "./gmailQuery";

/**
 * policy.json: the labels a deployment uses and how mail gets into them.
 * This is input #2 of the three deployment inputs (target, policy, schedule).
 *
 * A label can be reached three ways, all optional, at least one required:
 *   description  plain-English definition the model reads (probabilistic)
 *   filter       plain-English rule, translated ONCE at deploy time into a
 *                Gmail search query (deterministic and free at run time)
 *   gmailQuery   a Gmail search query you write yourself (deterministic)
 * Optional `trashAfterDays` turns on retention for that label (warn first, then trash).
 */
export interface LabelSpec {
  name: string;
  description?: string;
  filter?: string;
  gmailQuery?: string;
  archive?: boolean;
  trashAfterDays?: number;
}

export interface PolicyFile {
  labelPrefix?: string;
  labels: LabelSpec[];
  junk?: { label?: string; description?: string; threshold?: number; filter?: string; gmailQuery?: string; trashAfterDays?: number };
  retention?: { warnDays?: number; maxPerRun?: number };
  review?: { label?: string; description?: string };
  allowlist?: string[];
  guardrails?: { contacts?: boolean; repliedTo?: boolean; important?: boolean };
  classifier?: {
    model?: string;
    effort?: "low" | "medium" | "high";
    maxTokens?: number;
    minConfidence?: number;
    snippetChars?: number;
    batchSize?: number;
  };
  filterCompiler?: { model?: string };
  limits?: {
    lookbackDays?: number;
    maxThreadsPerRun?: number;
    sweepLimit?: number;
    staleDays?: number;
    timeBudgetSeconds?: number;
  };
}

export const DEFAULT_PREFIX = "AI/";
export const DEFAULT_COMPILER_MODEL = "claude-opus-5-5";

/** Engine tunables. Owned by the core; a policy may override, never has to. */
export const ENGINE_DEFAULTS = {
  model: "claude-haiku-5-5",
  effort: "low" as const,
  maxTokens: 2048,
  minCategoryConfidence: 0.6,
  junkThreshold: 0.85,
  snippetChars: 500,
  llmBatchSize: 10,
  lookbackDays: 2,
  maxThreadsPerRun: 200,
  sweepLimit: 200,
  staleDays: 30,
  timeBudgetMs: 270_000,
  useContacts: true,
  useRepliedTo: true,
  protectImportant: true,
  retentionWarnDays: 3,
  retentionMaxPerRun: 100,
};

/** The two safety categories every deployment has. Names and wording are configurable. */
export const RESERVED_DEFAULTS = {
  junk: {
    label: "To-Be-Reviewed-Junk",
    description:
      "Unwanted bulk mail: spammy ads, cold sales outreach, unknown mailing lists, scams or phishing-looking mail.",
  },
  review: {
    label: "Needs-Review",
    description: "Anything personal, ambiguous, or that does not clearly fit another category.",
  },
};

/** Label names under the prefix that the engine itself uses. */
const ENGINE_NAMES = ["Processed", "Approve-Delete", "Rescue", "Mark", "Expiring-Soon"];
/** Mark labels the engine creates besides one per category (AI/Mark/<name>). */
const MARK_NAMES = ["Keep", "Junk-Domain"];

const NAME = /^[A-Za-z0-9][A-Za-z0-9 &._-]{0,39}$/;
const NAME_HINT = "must be 1-40 characters: letters, digits, space, & . _ - (no '/')";
const PREFIX = /^[A-Za-z0-9][A-Za-z0-9 _-]*(\/[A-Za-z0-9][A-Za-z0-9 _-]*)*\/$/;
const ALLOW_ENTRY = /^(@[a-z0-9.-]+\.[a-z]{2,}|[^@\s]+@[a-z0-9.-]+\.[a-z]{2,})$/i;

export interface UnresolvedFilter {
  key: string;
  filter: string;
  description?: string;
}

export interface PolicyResult {
  config: QMConfig | null;
  problems: string[];
  /** English filters with no matching compiled query yet (run `npm run compile`). */
  unresolved: UnresolvedFilter[];
  /** Compiler model to use for English filters. */
  compilerModel: string;
}

/**
 * Validates a parsed policy.json and turns it into the engine's QMConfig.
 * `resolveFilter` returns the compiled Gmail query for an English filter, if any.
 */
export function buildConfig(
  raw: unknown,
  resolveFilter: (key: string, filter: string) => string | undefined = () => undefined,
  file = "policy.json",
): PolicyResult {
  const ck = new Checker(file);
  const unresolved: UnresolvedFilter[] = [];
  const fail = (): PolicyResult => ({ config: null, problems: ck.problems, unresolved, compilerModel: DEFAULT_COMPILER_MODEL });
  if (!ck.isObject(raw, "")) return fail();
  const p = raw as Record<string, any>;
  ck.knownKeys(p, "", [
    "labelPrefix", "labels", "junk", "review", "allowlist", "guardrails", "classifier", "filterCompiler", "limits", "retention",
  ]);

  const prefix: string = p.labelPrefix ?? DEFAULT_PREFIX;
  ck.str(prefix, "labelPrefix", { pattern: PREFIX, hint: 'must look like "AI/" or "Bots/Mail/" (ending with "/")' });

  const section = (key: string, allowed: string[]): Record<string, any> => {
    if (p[key] === undefined) return {};
    if (!ck.isObject(p[key], key)) return {};
    ck.knownKeys(p[key], key, allowed);
    return p[key];
  };
  const junk = section("junk", ["label", "description", "threshold", "filter", "gmailQuery", "trashAfterDays"]);
  const ret = section("retention", ["warnDays", "maxPerRun"]);
  const warnDays: number = ret.warnDays ?? ENGINE_DEFAULTS.retentionWarnDays;
  if (ret.warnDays !== undefined) ck.num(ret.warnDays, "retention.warnDays", 1, 30, { integer: true });
  if (ret.maxPerRun !== undefined) ck.num(ret.maxPerRun, "retention.maxPerRun", 1, 500, { integer: true });
  /** Validates an optional trashAfterDays (must leave room for the warning period). */
  const retention = (v: unknown, path: string): number | undefined => {
    if (v === undefined) return undefined;
    if (!ck.num(v, path, 1, 3650, { integer: true })) return undefined;
    if (typeof warnDays === "number" && (v as number) <= warnDays) {
      ck.fail(path, `must be more than retention.warnDays (${warnDays}) so there is time to warn you first`);
      return undefined;
    }
    return v as number;
  };
  const review = section("review", ["label", "description"]);
  const guard = section("guardrails", ["contacts", "repliedTo", "important"]);
  const cls = section("classifier", ["model", "effort", "maxTokens", "minConfidence", "snippetChars", "batchSize"]);
  const comp = section("filterCompiler", ["model"]);
  const lim = section("limits", ["lookbackDays", "maxThreadsPerRun", "sweepLimit", "staleDays", "timeBudgetSeconds"]);

  const junkName: string = junk.label ?? RESERVED_DEFAULTS.junk.label;
  const reviewName: string = review.label ?? RESERVED_DEFAULTS.review.label;
  ck.str(junkName, "junk.label", { pattern: NAME, hint: NAME_HINT });
  ck.str(reviewName, "review.label", { pattern: NAME, hint: NAME_HINT });
  if (junk.description !== undefined) ck.str(junk.description, "junk.description", { min: 10, max: 600 });
  if (review.description !== undefined) ck.str(review.description, "review.description", { min: 10, max: 600 });

  /** Validates the optional filter / gmailQuery pair and resolves it to a query. */
  const ruleQuery = (o: Record<string, any>, path: string, key: string, description?: string) => {
    if (o.filter !== undefined && o.gmailQuery !== undefined) {
      ck.fail(path, 'has both "filter" and "gmailQuery": use one (filter is English, gmailQuery is Gmail syntax)');
      return {};
    }
    if (o.gmailQuery !== undefined && ck.str(o.gmailQuery, `${path}.gmailQuery`)) {
      const err = checkGmailQuery(o.gmailQuery);
      if (err) ck.fail(`${path}.gmailQuery`, err);
      return { query: o.gmailQuery.trim(), querySource: "gmailQuery" as const };
    }
    if (o.filter !== undefined && ck.str(o.filter, `${path}.filter`, { min: 5, max: 400 })) {
      const filter = o.filter.trim();
      const q = resolveFilter(key, filter);
      if (q === undefined) {
        unresolved.push({ key, filter, description });
        return {};
      }
      return { query: q, querySource: "filter" as const };
    }
    return {};
  };

  // User labels.
  const categories: CategoryDef[] = [];
  const reserved = new Set(
    [JUNK, NEEDS_REVIEW, junkName, reviewName, ...ENGINE_NAMES, ...MARK_NAMES].map((x) => String(x).toLowerCase()),
  );
  const seen = new Set<string>();
  if (!Array.isArray(p.labels)) {
    ck.fail("labels", "must be a list of label definitions (it can be empty: [])");
  } else {
    if (p.labels.length > 30) ck.fail("labels", "can have at most 30 entries");
    p.labels.forEach((l: unknown, i: number) => {
      const path = `labels[${i}]`;
      if (!ck.isObject(l, path)) return;
      const at = typeof l.name === "string" ? `${path} ("${l.name}")` : path;
      ck.knownKeys(l, at, ["name", "description", "filter", "gmailQuery", "archive", "trashAfterDays"]);
      if (!ck.str(l.name, `${path}.name`, { pattern: NAME, hint: NAME_HINT })) return;
      const name = (l.name as string).trim();
      if (reserved.has(name.toLowerCase())) {
        ck.fail(`${at}.name`, `"${name}" is reserved by the engine; pick another name`);
        return;
      }
      if (seen.has(name.toLowerCase())) {
        ck.fail(`${at}.name`, `"${name}" is defined twice`);
        return;
      }
      seen.add(name.toLowerCase());
      if (l.description !== undefined) ck.str(l.description, `${at}.description`, { min: 10, max: 600 });
      if (l.archive !== undefined) ck.bool(l.archive, `${at}.archive`);
      if (l.description === undefined && l.filter === undefined && l.gmailQuery === undefined) {
        ck.fail(at, 'needs at least one of "description" (for the model), "filter" (English rule) or "gmailQuery"');
      }
      const description = typeof l.description === "string" ? l.description.trim() : undefined;
      categories.push({
        key: name,
        label: prefix + name,
        description,
        archive: l.archive === true,
        ...ruleQuery(l, at, name, description),
        ...(l.trashAfterDays !== undefined ? { trashAfterDays: retention(l.trashAfterDays, `${at}.trashAfterDays`) } : {}),
      });
    });
  }

  // Reserved categories, always last in the model's list.
  const reviewDesc = (review.description ?? RESERVED_DEFAULTS.review.description).trim();
  const junkDesc = (junk.description ?? RESERVED_DEFAULTS.junk.description).trim();
  categories.push({ key: NEEDS_REVIEW, label: prefix + reviewName, description: reviewDesc, archive: false });
  categories.push({
    key: JUNK,
    label: prefix + junkName,
    description: junkDesc,
    archive: true,
    ...ruleQuery(junk, "junk", JUNK, junkDesc),
    ...(junk.trashAfterDays !== undefined ? { trashAfterDays: retention(junk.trashAfterDays, "junk.trashAfterDays") } : {}),
  });
  if (junkName.toLowerCase() === reviewName.toLowerCase()) ck.fail("junk.label", "must differ from review.label");

  // Allowlist and guardrails.
  const allowlist: string[] = [];
  if (p.allowlist !== undefined) {
    if (!Array.isArray(p.allowlist)) ck.fail("allowlist", 'must be a list like ["@mybank.com", "boss@work.com"]');
    else
      p.allowlist.forEach((e: unknown, i: number) => {
        if (ck.str(e, `allowlist[${i}]`, { pattern: ALLOW_ENTRY, hint: 'must be an address ("a@b.com") or a domain ("@b.com")' })) {
          allowlist.push((e as string).trim().toLowerCase());
        }
      });
  }
  for (const k of ["contacts", "repliedTo", "important"]) if (guard[k] !== undefined) ck.bool(guard[k], `guardrails.${k}`);

  // Classifier, compiler, limits.
  if (cls.model !== undefined) ck.str(cls.model, "classifier.model", { min: 3, max: 100 });
  if (cls.effort !== undefined && !["low", "medium", "high"].includes(cls.effort)) {
    ck.fail("classifier.effort", 'must be "low", "medium" or "high"');
  }
  if (cls.maxTokens !== undefined) ck.num(cls.maxTokens, "classifier.maxTokens", 256, 16000, { integer: true });
  if (cls.minConfidence !== undefined) ck.num(cls.minConfidence, "classifier.minConfidence", 0, 1);
  if (cls.snippetChars !== undefined) ck.num(cls.snippetChars, "classifier.snippetChars", 0, 4000, { integer: true });
  if (cls.batchSize !== undefined) ck.num(cls.batchSize, "classifier.batchSize", 1, 50, { integer: true });
  if (junk.threshold !== undefined) ck.num(junk.threshold, "junk.threshold", 0, 1, { minExclusive: true });
  if (comp.model !== undefined) ck.str(comp.model, "filterCompiler.model", { min: 3, max: 100 });
  if (lim.lookbackDays !== undefined) ck.num(lim.lookbackDays, "limits.lookbackDays", 1, 30, { integer: true });
  if (lim.maxThreadsPerRun !== undefined) ck.num(lim.maxThreadsPerRun, "limits.maxThreadsPerRun", 1, 500, { integer: true });
  if (lim.sweepLimit !== undefined) ck.num(lim.sweepLimit, "limits.sweepLimit", 0, 500, { integer: true });
  if (lim.staleDays !== undefined) ck.num(lim.staleDays, "limits.staleDays", 1, 365, { integer: true });
  if (lim.timeBudgetSeconds !== undefined) ck.num(lim.timeBudgetSeconds, "limits.timeBudgetSeconds", 30, 330, { integer: true });

  if (ck.problems.length) return fail();

  const d = ENGINE_DEFAULTS;
  const config: QMConfig = {
    labelPrefix: prefix,
    model: cls.model ?? d.model,
    effort: cls.effort ?? d.effort,
    maxTokens: cls.maxTokens ?? d.maxTokens,
    junkThreshold: junk.threshold ?? d.junkThreshold,
    minCategoryConfidence: cls.minConfidence ?? d.minCategoryConfidence,
    categories,
    sweepLimit: lim.sweepLimit ?? d.sweepLimit,
    allowlist,
    lookbackDays: lim.lookbackDays ?? d.lookbackDays,
    maxThreadsPerRun: lim.maxThreadsPerRun ?? d.maxThreadsPerRun,
    timeBudgetMs: lim.timeBudgetSeconds ? lim.timeBudgetSeconds * 1000 : d.timeBudgetMs,
    llmBatchSize: cls.batchSize ?? d.llmBatchSize,
    snippetChars: cls.snippetChars ?? d.snippetChars,
    staleDays: lim.staleDays ?? d.staleDays,
    useContacts: guard.contacts ?? d.useContacts,
    useRepliedTo: guard.repliedTo ?? d.useRepliedTo,
    protectImportant: guard.important ?? d.protectImportant,
    retention: { warnDays, maxPerRun: ret.maxPerRun ?? d.retentionMaxPerRun },
    labels: {
      processed: `${prefix}Processed`,
      approveDelete: `${prefix}Approve-Delete`,
      rescue: `${prefix}Rescue`,
      markPrefix: `${prefix}Mark/`,
      expiring: `${prefix}Expiring-Soon`,
    },
  };
  const invariants = validateConfig(config);
  return {
    config: invariants.length ? null : config,
    problems: invariants.map((x) => `${file}: ${x}`),
    unresolved,
    compilerModel: comp.model ?? DEFAULT_COMPILER_MODEL,
  };
}

/**
 * Engine invariants on a built config. Checked at build time and again at run
 * time in Apps Script, so a hand-edited bundle can't break the safety rules.
 */
export function validateConfig(c: QMConfig): string[] {
  const problems: string[] = [];
  const keys = c.categories.map((x) => x.key);
  for (const required of [JUNK, NEEDS_REVIEW]) {
    if (!keys.includes(required)) problems.push(`categories must include "${required}"`);
  }
  if (new Set(keys).size !== keys.length) problems.push("category keys must be unique");
  const labels = c.categories.map((x) => x.label.toLowerCase());
  if (new Set(labels).size !== labels.length) problems.push("category labels must be unique");
  const junk = c.categories.find((x) => x.key === JUNK);
  if (junk && !junk.archive) problems.push("Junk category must have archive: true");
  for (const k of [JUNK, NEEDS_REVIEW]) {
    if (!c.categories.find((x) => x.key === k)?.description) problems.push(`${k} needs a description`);
  }
  const review = c.categories.find((x) => x.key === NEEDS_REVIEW);
  if (review?.query) problems.push("the review label cannot have a filter");
  if (review?.trashAfterDays) problems.push("the review label cannot have retention");
  if (!(c.retention.warnDays >= 1)) problems.push("retention.warnDays must be at least 1");
  if (!(c.retention.maxPerRun >= 1)) problems.push("retention.maxPerRun must be at least 1");
  for (const cat of c.categories) {
    if (cat.trashAfterDays !== undefined && !(cat.trashAfterDays > c.retention.warnDays)) {
      problems.push(`${cat.key}: trashAfterDays must be more than retention.warnDays`);
    }
  }
  if (!c.labelPrefix.endsWith("/")) problems.push('labelPrefix must end with "/"');
  for (const cat of c.categories) {
    if (!cat.label.startsWith(c.labelPrefix)) problems.push(`label "${cat.label}" must start with "${c.labelPrefix}"`);
  }
  if (!c.labels.markPrefix.endsWith("/")) problems.push('labels.markPrefix must end with "/"');
  for (const l of Object.values(c.labels)) {
    if (!l.startsWith(c.labelPrefix)) problems.push(`label "${l}" must start with "${c.labelPrefix}"`);
  }
  if (c.junkThreshold <= 0 || c.junkThreshold > 1) problems.push("junkThreshold must be in (0, 1]");
  if (c.minCategoryConfidence < 0 || c.minCategoryConfidence > 1) problems.push("minCategoryConfidence must be in [0, 1]");
  return problems;
}
