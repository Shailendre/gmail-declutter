import { ExecResult, describeOp, executeOps } from "./executor";
import { checkProtection, GuardrailContext } from "./guardrails";
import { Decision, planForCategory, planForError, planForProtected, planForVerdict } from "./policy";
import { MailProvider } from "./provider/MailProvider";
import { isKept, lookupRule, Rules, rulesFromProperties } from "./rules";
import { categoryByKey, ClassifyResult, JUNK, QMConfig, RunReport, ThreadSummary } from "./types";

/**
 * The per-thread pipeline shared by the realtime run and the backfill run, so
 * both file mail exactly the same way:
 *   guardrails -> learned rules -> policy filters -> (caller asks Claude) -> verdict
 */

export interface StateReader {
  getAll(): Record<string, string>;
}

export interface PipelineCtx {
  provider: MailProvider;
  c: QMConfig;
  dryRun: boolean;
  report: RunReport;
  rules: Rules;
  junkLabel: string;
  inc(key: string, by?: number): void;
  addError(msg: string): void;
  apply(t: ThreadSummary, d: Decision): ExecResult;
  guard(): GuardrailContext;
}

export function makeRunId(nowMs: number, rand: () => number = Math.random): string {
  const stamp = new Date(nowMs).toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `qm-${stamp}-${Math.floor(rand() * 0xffff).toString(16).padStart(4, "0")}`;
}

export function newReport(started: number, dryRun: boolean, prefix = "qm"): RunReport {
  return {
    runId: makeRunId(started).replace(/^qm/, prefix),
    dryRun,
    startedAt: new Date(started).toISOString(),
    durationMs: 0,
    counters: {},
    metrics: {},
    warnings: [],
    errors: [],
    decisions: [],
  };
}

export function createPipeline(
  provider: MailProvider,
  c: QMConfig,
  dryRun: boolean,
  state: StateReader,
  report: RunReport,
): PipelineCtx {
  const counters = report.counters;
  const errorSet = new Set<string>();
  let contacts: Set<string> | null | undefined;
  const repliedCache = new Map<string, boolean>();

  const ctx: PipelineCtx = {
    provider,
    c,
    dryRun,
    report,
    rules: rulesFromProperties(state.getAll()),
    junkLabel: categoryByKey(c, JUNK)!.label,
    inc(key, by = 1) {
      counters[key] = (counters[key] ?? 0) + by;
    },
    addError(msg) {
      if (errorSet.has(msg)) return;
      errorSet.add(msg);
      report.errors.push(msg);
    },
    apply(t, d) {
      const res = executeOps(provider, d.ops, dryRun);
      for (const f of res.failures) ctx.addError(`op ${describeOp(f.op)} failed on ${f.op.threadId}: ${f.message}`);
      report.decisions.push({
        threadId: t.id,
        from: t.fromEmail,
        subject: t.subject.slice(0, 80),
        outcome: d.category,
        detail: `${d.why} | ${d.ops.map(describeOp).join(" ") || "no-op"}`,
      });
      ctx.inc(`category.${d.category}`);
      if (d.ops.some((o) => o.type === "archive")) ctx.inc("archived");
      return res;
    },
    guard() {
      if (contacts === undefined) {
        contacts = null;
        if (c.useContacts) {
          contacts = provider.loadContactEmails();
          if (!contacts) report.warnings.push("contacts unavailable (enable the People advanced service); contact guardrail skipped");
        }
      }
      return {
        contacts,
        hasRepliedTo: (email: string) => {
          if (!repliedCache.has(email)) repliedCache.set(email, provider.hasRepliedTo(email));
          return repliedCache.get(email)!;
        },
        isKept: (e: string) => isKept(ctx.rules, e),
      };
    },
  };
  return ctx;
}

/** Applies a decision and counts it as an automatic quarantine when it newly quarantines. */
export function applyCounted(ctx: PipelineCtx, t: ThreadSummary, d: Decision): ExecResult {
  const res = ctx.apply(t, d);
  if (d.category === JUNK && !t.labels.includes(ctx.junkLabel) && res.failures.length === 0) ctx.inc("quarantined");
  return res;
}

/**
 * Deterministic before probabilistic (Constitution II). Files every thread a
 * guardrail, learned rule or policy filter decides, and returns the rest for Claude.
 */
export function routeDeterministic(
  ctx: PipelineCtx,
  threads: ThreadSummary[],
  filterHits: Map<string, string>,
  outOfTime: () => boolean,
): ThreadSummary[] {
  const { c } = ctx;
  const toClassify: ThreadSummary[] = [];
  for (const t of threads) {
    if (outOfTime()) break;
    const reason = checkProtection(t, c, ctx.guard());
    const rule = reason ? null : lookupRule(ctx.rules, t.fromEmail);
    const filterKey = reason || rule ? undefined : filterHits.get(t.id);
    if (reason) {
      ctx.apply(t, planForProtected(t, c, reason));
      ctx.inc(`protected.${reason}`);
    } else if (rule && categoryByKey(c, rule.category)) {
      applyCounted(ctx, t, planForCategory(t, rule.category, c, `rule: ${rule.source} -> ${rule.category}`));
      ctx.inc(`rule.${rule.category}`);
    } else if (filterKey) {
      const src = categoryByKey(c, filterKey)!.querySource === "filter" ? "english filter" : "gmailQuery";
      applyCounted(ctx, t, planForCategory(t, filterKey, c, `policy filter (${src}) -> ${filterKey}`));
      ctx.inc(`filter.${filterKey}`);
    } else {
      toClassify.push(t);
    }
  }
  return toClassify;
}

/** Applies one classifier result. Returns false when it was an error (thread left for retry/review). */
export function applyResult(ctx: PipelineCtx, t: ThreadSummary, r: ClassifyResult): boolean {
  if (r.ok) {
    applyCounted(ctx, t, planForVerdict(t, r.verdict, ctx.c));
    return true;
  }
  const e = r.error;
  const msg = `Claude API ${e.kind}${e.status ? ` (HTTP ${e.status})` : ""}: ${e.message}`;
  ctx.addError(msg);
  ctx.inc("classifierErrors");
  ctx.apply(t, planForError(t, ctx.c, msg));
  return false;
}
