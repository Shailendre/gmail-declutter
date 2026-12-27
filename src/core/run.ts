import { planReviewActions } from "./actions";
import { classifyBatch, HttpBatchClient, isFatal } from "./classifier";
import { executeOps, describeOp } from "./executor";
import { buildLlmInput } from "./extract";
import { matchFilters } from "./filters";
import { checkProtection } from "./guardrails";
import { planRetention, SINCE_PREFIX } from "./retention";
import { ensureAndVerifyLabels } from "./labels";
import { Decision, planForCategory, planForError, planForKeep, planForProtected, planForVerdict } from "./policy";
import { isKept, lookupRule, Rules, rulesFromProperties, SENDER_PREFIX, DOMAIN_PREFIX } from "./rules";
import { applyRuleChange, collectTeachItems, markLabels, ruleFor } from "./teach";
import { MailProvider } from "./provider/MailProvider";
import { JUNK, NEEDS_REVIEW, Op, QMConfig, RunReport, ThreadSummary, categoryByKey } from "./types";

export interface StateStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  getAll(): Record<string, string>;
}

export interface RunDeps {
  provider: MailProvider;
  config: QMConfig;
  dryRun: boolean;
  apiKey: string | null;
  http: HttpBatchClient;
  state: StateStore;
  now: () => number;
}

export const STATE_KEYS = {
  lastRunAt: "QM_LAST_RUN_AT",
  totalQuarantined: "QM_TOTAL_QUARANTINED",
  totalRescued: "QM_TOTAL_RESCUED",
  totalTrashed: "QM_TOTAL_TRASHED",
  totalExpired: "QM_TOTAL_EXPIRED",
};

/** List prices (USD per 1M tokens) used only for the logged cost estimate. */
const PRICES: Record<string, { in: number; out: number }> = {
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-opus-5-5": { in: 4, out: 20 },
};

export function makeRunId(nowMs: number, rand: () => number = Math.random): string {
  const stamp = new Date(nowMs).toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `qm-${stamp}-${Math.floor(rand() * 0xffff).toString(16).padStart(4, "0")}`;
}

function inc(counters: Record<string, number>, key: string, by = 1) {
  counters[key] = (counters[key] ?? 0) + by;
}

export function runTriage(deps: RunDeps): RunReport {
  const { provider, config: c, dryRun, state } = deps;
  const started = deps.now();
  const report: RunReport = {
    runId: makeRunId(started),
    dryRun,
    startedAt: new Date(started).toISOString(),
    durationMs: 0,
    counters: {},
    metrics: {},
    warnings: [],
    errors: [],
    decisions: [],
  };
  const counters = report.counters;
  const errorSet = new Set<string>();
  const addError = (msg: string) => {
    if (!errorSet.has(msg)) {
      errorSet.add(msg);
      report.errors.push(msg);
    }
  };
  const outOfTime = () => deps.now() - started > c.timeBudgetMs;

  const apply = (t: ThreadSummary, d: Decision) => {
    const res = executeOps(provider, d.ops, dryRun);
    for (const f of res.failures) addError(`op ${describeOp(f.op)} failed on ${f.op.threadId}: ${f.message}`);
    report.decisions.push({
      threadId: t.id,
      from: t.fromEmail,
      subject: t.subject.slice(0, 80),
      outcome: d.category,
      detail: `${d.why} | ${d.ops.map(describeOp).join(" ") || "no-op"}`,
    });
    inc(counters, `category.${d.category}`);
    if (d.ops.some((o) => o.type === "archive")) inc(counters, "archived");
    return res;
  };

  // 1. Labels: create if missing, then verify (Constitution V).
  const labelReport = ensureAndVerifyLabels(provider, c);
  counters.labelsCreated = labelReport.created.length;
  for (const l of labelReport.failed) addError(`label verification failed: ${l}`);

  // 2. Human-approved actions from the previous review.
  const approved = provider.findThreadsWithLabel(c.labels.approveDelete, 100);
  const rescues = provider.findThreadsWithLabel(c.labels.rescue, 100);
  const actionPlan = planReviewActions(approved, rescues, c);
  const actionRes = executeOps(provider, actionPlan.ops, dryRun);
  for (const f of actionRes.failures) addError(`review action ${describeOp(f.op)} failed on ${f.op.threadId}: ${f.message}`);
  const failedTrash = new Set(actionRes.failures.filter((f) => f.op.type === "trash").map((f) => f.op.threadId));
  counters.trashed = actionPlan.trashed.filter((id) => !failedTrash.has(id)).length;
  counters.rescued = actionPlan.rescued.length;
  for (const id of actionPlan.conflicts) report.warnings.push(`thread ${id} had Rescue and Approve-Delete; rescued`);

  // Guardrail context (shared by teaching sweeps and triage).
  let rules: Rules = rulesFromProperties(state.getAll());
  let contacts: Set<string> | null = null;
  if (c.useContacts) {
    contacts = provider.loadContactEmails();
    if (!contacts) report.warnings.push("contacts unavailable (enable the People advanced service); contact guardrail skipped");
  }
  const repliedCache = new Map<string, boolean>();
  const hasRepliedTo = (email: string) => {
    if (!repliedCache.has(email)) repliedCache.set(email, provider.hasRepliedTo(email));
    return repliedCache.get(email)!;
  };
  const guardCtx = () => ({ contacts, hasRepliedTo, isKept: (e: string) => isKept(rules, e) });
  const handled = new Set<string>();
  const junkLabel = categoryByKey(c, JUNK)!.label;

  // 3. Teaching labels: explicit human corrections -> learned rules + sweep (HITL feedback).
  const marks = markLabels(c);
  const byLabel: Record<string, ThreadSummary[]> = {};
  for (const label of Object.keys(marks)) byLabel[label] = provider.findThreadsWithLabel(label, 100);
  const reviewLabel = categoryByKey(c, NEEDS_REVIEW)!.label;
  for (const item of collectTeachItems(byLabel, c)) {
    const t = item.thread;
    if (item.conflict) report.warnings.push(`thread ${t.id} had several AI/Mark labels; applied the safest`);
    const removeMarks: Op[] = item.markLabelsOnThread.map((label) => ({ type: "removeLabel", threadId: t.id, label }));
    const { change, warning } = ruleFor(item, rules);
    if (warning) report.warnings.push(warning);
    const ruleText = change ? `${change.type} ${change.key} -> ${change.value}` : "no rule";

    // The marked thread itself: the human decided, so guardrails don't block it.
    let d: Decision;
    if (item.mark.kind === "keep") {
      d = planForKeep(t, c, `taught keep (${ruleText})`);
    } else {
      const key = item.mark.kind === "junk-domain" ? JUNK : item.mark.category;
      d = planForCategory(t, key, c, `taught (${ruleText})`);
      if (!categoryByKey(c, key)!.archive) d.ops.push({ type: "moveToInbox", threadId: t.id });
    }
    d.ops.push(...removeMarks);
    const res = apply(t, d);
    handled.add(t.id);
    // A human decision, not an automated quarantine: kept out of the precision metric.
    if (res.failures.length === 0) inc(counters, "taught");

    if (!change) continue;
    rules = applyRuleChange(rules, change);
    inc(counters, "rulesLearned");
    if (!dryRun) state.set((change.type === "sender" ? SENDER_PREFIX : DOMAIN_PREFIX) + change.key, change.value);
    if (change.replaced && change.replaced !== change.value) {
      report.warnings.push(`rule ${change.key}: ${change.replaced} replaced by ${change.value}`);
    }

    // Sweep existing mail still in the Inbox / Needs-Review (not for Keep).
    if (change.value === "Keep") continue;
    const target = change.type === "sender" ? { email: change.key } : { domain: change.key };
    for (const other of provider.findFromSender(target, reviewLabel, c.sweepLimit)) {
      if (handled.has(other.id)) continue;
      handled.add(other.id);
      const reason = checkProtection(other, c, guardCtx());
      if (reason) {
        inc(counters, `sweepSkipped.${reason}`);
        continue;
      }
      const sd = planForCategory(other, change.value, c, `swept by rule ${change.type} ${change.key}`);
      const sres = apply(other, sd);
      inc(counters, "swept");
      if (sd.category === JUNK && !other.labels.includes(junkLabel) && sres.failures.length === 0) {
        inc(counters, "quarantined");
      }
    }
  }

  // 4. Candidate threads.
  const lastRunRaw = state.get(STATE_KEYS.lastRunAt);
  const fresh = provider.findNewThreads(c.labels.processed, c.lookbackDays, c.maxThreadsPerRun);
  const updated = lastRunRaw
    ? provider.findUpdatedProcessedThreads(c.labels.processed, new Date(Number(lastRunRaw)), c.maxThreadsPerRun)
    : [];
  const seen = new Set<string>();
  const candidates = [...fresh, ...updated]
    .filter((t) => !handled.has(t.id) && (seen.has(t.id) ? false : (seen.add(t.id), true)))
    .slice(0, c.maxThreadsPerRun);
  counters.scanned = candidates.length;
  counters.reclassified = updated.filter((t) => fresh.every((f) => f.id !== t.id)).length;

  // 5. Deterministic before probabilistic: guardrails, then learned rules,
  //    then policy filters (Gmail queries), and only then the model.
  const filterHits = matchFilters(provider, c, new Set(candidates.map((t) => t.id)), (key, msg) =>
    addError(`policy filter for ${key} failed (check its gmailQuery / filter): ${msg}`),
  );
  const toClassify: ThreadSummary[] = [];
  for (const t of candidates) {
    if (outOfTime()) break;
    const reason = checkProtection(t, c, guardCtx());
    const rule = reason ? null : lookupRule(rules, t.fromEmail);
    const filterKey = reason || rule ? undefined : filterHits.get(t.id);
    let d: Decision | null = null;
    if (reason) {
      apply(t, planForProtected(t, c, reason));
      inc(counters, `protected.${reason}`);
    } else if (rule && categoryByKey(c, rule.category)) {
      d = planForCategory(t, rule.category, c, `rule: ${rule.source} -> ${rule.category}`);
      inc(counters, `rule.${rule.category}`);
    } else if (filterKey) {
      const src = categoryByKey(c, filterKey)!.querySource === "filter" ? "english filter" : "gmailQuery";
      d = planForCategory(t, filterKey, c, `policy filter (${src}) -> ${filterKey}`);
      inc(counters, `filter.${filterKey}`);
    } else {
      toClassify.push(t);
    }
    if (d) {
      const res = apply(t, d);
      if (d.category === JUNK && !t.labels.includes(junkLabel) && res.failures.length === 0) {
        inc(counters, "quarantined");
      }
    }
  }

  // 6. Classify the rest with Claude in parallel batches, then apply policy.
  let fatal: string | null = null;
  if (!deps.apiKey) {
    fatal = "ANTHROPIC_API_KEY script property is not set";
    addError(fatal);
  }
  let inputTokens = 0;
  let outputTokens = 0;
  for (let i = 0; i < toClassify.length; i += c.llmBatchSize) {
    if (outOfTime()) {
      report.warnings.push(`time budget reached; ${toClassify.length - i} threads deferred to next run`);
      counters.deferred = toClassify.length - i;
      break;
    }
    const batch = toClassify.slice(i, i + c.llmBatchSize);
    if (fatal) {
      for (const t of batch) apply(t, planForError(t, c, fatal));
      inc(counters, "classifierErrors", batch.length);
      continue;
    }
    const results = classifyBatch(c, deps.apiKey!, batch.map((t) => buildLlmInput(t, c.snippetChars)), deps.http);
    batch.forEach((t, j) => {
      const r = results[j];
      if (r.ok) {
        inputTokens += r.inputTokens;
        outputTokens += r.outputTokens;
        const d = planForVerdict(t, r.verdict, c);
        const res = apply(t, d);
        if (d.category === JUNK && !t.labels.includes(junkLabel) && res.failures.length === 0) {
          inc(counters, "quarantined");
        }
      } else {
        const e = r.error;
        const msg = `Claude API ${e.kind}${e.status ? ` (HTTP ${e.status})` : ""}: ${e.message}`;
        addError(msg);
        inc(counters, "classifierErrors");
        apply(t, planForError(t, c, msg));
        if (isFatal(e)) fatal = msg;
      }
    });
  }

  // 7. Opt-in retention (Constitution I, path 2): warn, then trash after the warning period.
  if (outOfTime()) {
    report.warnings.push("time budget reached; retention skipped this run");
  } else {
    const touched = new Set([...handled, ...candidates.map((t) => t.id), ...actionPlan.trashed, ...actionPlan.rescued]);
    const rp = planRetention(provider, c, guardCtx(), {
      now: started,
      since: (key) => {
        const v = state.get(SINCE_PREFIX + key);
        return v === null ? null : Number(v);
      },
      skip: touched,
    });
    const res = executeOps(provider, rp.ops, dryRun);
    for (const f of res.failures) addError(`retention ${describeOp(f.op)} failed on ${f.op.threadId}: ${f.message}`);
    const failedIds = new Set(res.failures.filter((f) => f.op.type === "trash").map((f) => f.op.threadId));
    counters.expired = rp.expired.filter((id) => !failedIds.has(id)).length;
    if (rp.warned.length) counters.expiringWarned = rp.warned.length;
    if (rp.unwarned.length) counters.expiringCleared = rp.unwarned.length;
    for (const [reason, n] of Object.entries(rp.skipped)) counters[`retentionSkipped.${reason}`] = n;
    if (rp.capped) report.warnings.push(`retention cap (${c.retention.maxPerRun}) reached; more will be trashed next run`);
    for (const n of rp.notes) {
      report.decisions.push({ threadId: n.thread.id, from: n.thread.fromEmail, subject: n.thread.subject.slice(0, 80), outcome: n.outcome, detail: n.detail });
    }
    if (!dryRun) for (const [key, at] of Object.entries(rp.newSince)) state.set(SINCE_PREFIX + key, String(at));
  }

  // 8. Observability and metrics.
  counters.staleQuarantine = provider.countThreads(`label:${junkLabel.replace(/\//g, "-")} older_than:${c.staleDays}d`, 500);
  counters.quarantined = counters.quarantined ?? 0;
  report.metrics.inputTokens = inputTokens;
  report.metrics.outputTokens = outputTokens;
  const price = PRICES[c.model];
  if (price) report.metrics.estCostUsd = Number(((inputTokens * price.in + outputTokens * price.out) / 1e6).toFixed(5));
  report.metrics.inboxReductionPct = counters.scanned ? Math.round(((counters.archived ?? 0) / counters.scanned) * 100) : 0;

  const num = (k: string) => Number(state.get(k) ?? "0");
  let totalQ = num(STATE_KEYS.totalQuarantined);
  let totalR = num(STATE_KEYS.totalRescued);
  let totalT = num(STATE_KEYS.totalTrashed);
  let totalE = num(STATE_KEYS.totalExpired);
  if (!dryRun) {
    totalQ += counters.quarantined;
    totalR += counters.rescued;
    totalT += counters.trashed;
    state.set(STATE_KEYS.totalQuarantined, String(totalQ));
    state.set(STATE_KEYS.totalRescued, String(totalR));
    state.set(STATE_KEYS.totalTrashed, String(totalT));
    totalE += counters.expired ?? 0;
    state.set(STATE_KEYS.totalExpired, String(totalE));
    state.set(STATE_KEYS.lastRunAt, String(started));
  }
  report.metrics.totalQuarantined = totalQ;
  report.metrics.totalRescued = totalR;
  report.metrics.totalTrashed = totalT;
  report.metrics.totalExpired = totalE;
  report.metrics.junkPrecisionPct = totalQ ? Math.round((1 - totalR / totalQ) * 1000) / 10 : "n/a";

  report.metrics.learnedRules = Object.keys(rules.senders).length + Object.keys(rules.domains).length;
  report.durationMs = deps.now() - started;
  return report;
}
