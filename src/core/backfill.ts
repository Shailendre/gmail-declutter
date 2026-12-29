import { batchCreateRequest, batchResultsRequest, batchRetrieveRequest, parseBatch, parseBatchResults, customIdFor } from "./batches";
import { classifyBatch, HttpBatchClient, isFatal } from "./classifier";
import { buildLlmInput } from "./extract";
import { labelTerm, matchFilters } from "./filters";
import { ensureAndVerifyLabels } from "./labels";
import { applyResult, createPipeline, newReport, PipelineCtx, routeDeterministic } from "./pipeline";
import { checkProtection } from "./guardrails";
import { planForError, planForProtected } from "./policy";
import { MailProvider } from "./provider/MailProvider";
import { StateStore } from "./run";
import { BATCH_DISCOUNT, costPerThreadUsd, tokenCostUsd } from "./cost";
import { QMConfig, RunReport, ThreadSummary } from "./types";

/**
 * Backfill: the realtime pipeline applied to OLD Inbox mail, a fixed date range
 * walked newest -> oldest in chunks on its own schedule. Only threads still in
 * the Inbox without the processed label are touched. Never trashes; guardrails,
 * learned rules and filters run first exactly as in realtime.
 */
export interface BackfillConfig {
  /** Inclusive start / exclusive end, as written in backfill.json (YYYY-MM-DD). */
  after: string;
  before: string;
  /** Epoch seconds of local midnight of after / before in the deployment time zone. */
  afterEpoch: number;
  beforeEpoch: number;
  chunkDays: number;
  maxThreadsPerRun: number;
  llm: "batch" | "sync";
  /** Threads classified (synchronously) in a dry-run preview. */
  previewSize: number;
  timeBudgetMs: number;
}

export const BF_KEYS = {
  range: "QM_BF_RANGE",
  cursor: "QM_BF_CURSOR",
  pending: "QM_BF_PENDING",
  failed: "QM_BF_FAILED",
  done: "QM_BF_DONE",
  totalProcessed: "QM_BF_TOTAL",
};

/** A batch is abandoned (threads marked for review) after this long. */
const BATCH_TIMEOUT_MS = 26 * 3600_000;
const DAY_S = 86_400;

interface Pending {
  id: string;
  threadIds: string[];
  submittedAt: number;
}

export interface BackfillDeps {
  provider: MailProvider;
  config: QMConfig;
  backfill: BackfillConfig;
  dryRun: boolean;
  apiKey: string | null;
  http: HttpBatchClient;
  state: StateStore;
  now: () => number;
}

export interface BackfillReport extends RunReport {
  done: boolean;
}

export function backfillQuery(c: QMConfig, lo: number, hi: number): string {
  return `in:inbox -label:${labelTerm(c.labels.processed)} after:${lo} before:${hi}`;
}

const day = (epochS: number) => new Date(epochS * 1000).toISOString().slice(0, 10);

export function runBackfillStep(deps: BackfillDeps): BackfillReport {
  const { provider, config: c, backfill: b, dryRun, state } = deps;
  const started = deps.now();
  const report = newReport(started, dryRun, "bf") as BackfillReport;
  report.done = false;
  const ctx = createPipeline(provider, c, dryRun, state, report);
  const outOfTime = () => deps.now() - started > b.timeBudgetMs;
  const live = !dryRun;
  // In dry run nothing is persisted: state writes go to a scratch copy.
  const scratch: Record<string, string> = {};
  const get = (k: string) => (k in scratch ? scratch[k] : state.get(k));
  const set = (k: string, v: string) => (live ? state.set(k, v) : void (scratch[k] = v));

  // A changed range (new backfill.json) restarts from its newest end.
  const fp = `${b.after}..${b.before}`;
  if (get(BF_KEYS.range) !== fp) {
    set(BF_KEYS.range, fp);
    set(BF_KEYS.cursor, String(b.beforeEpoch));
    set(BF_KEYS.pending, "");
    set(BF_KEYS.failed, "[]");
    set(BF_KEYS.done, "");
    report.warnings.push(`backfill range ${b.after} to ${b.before}: starting from ${b.before}`);
  }
  let cursor = Number(get(BF_KEYS.cursor) ?? b.beforeEpoch);
  const metrics = () => {
    report.metrics.range = fp;
    report.metrics.cursor = day(Math.max(cursor, b.afterEpoch));
    report.metrics.progressPct = Math.round(((b.beforeEpoch - Math.max(cursor, b.afterEpoch)) / Math.max(1, b.beforeEpoch - b.afterEpoch)) * 100);
    report.durationMs = deps.now() - started;
  };
  if (get(BF_KEYS.done) === "1") {
    report.done = true;
    metrics();
    return report;
  }

  for (const l of ensureAndVerifyLabels(provider, c).failed) ctx.addError(`label verification failed: ${l}`);
  if (!deps.apiKey) ctx.addError("ANTHROPIC_API_KEY script property is not set");
  const failed = new Set<string>(JSON.parse(get(BF_KEYS.failed) || "[]"));
  let inTok = 0;
  let outTok = 0;
  let processedThisRun = 0;

  /** Re-reads threads before applying late results: they may have changed since submission. */
  const stillEligible = (t: ThreadSummary) => t.inInbox !== false && !t.labels.includes(c.labels.processed);

  // --- Dry run: classify a small sample synchronously, change nothing. ---
  if (dryRun) {
    const lo = Math.max(b.afterEpoch, cursor - b.chunkDays * DAY_S);
    const sample = provider.searchThreads(backfillQuery(c, b.afterEpoch, cursor), b.previewSize);
    report.counters.previewed = sample.length;
    report.counters.remainingEstimate = provider.countThreads(backfillQuery(c, b.afterEpoch, cursor), 500);
    const hits = filterHitsFor(ctx, sample, b.afterEpoch, cursor);
    const rest = routeDeterministic(ctx, sample, hits, outOfTime);
    // Cost projection from the sample: only threads that reach Claude cost money.
    const perThread = costPerThreadUsd(c.model, b.llm === "batch" ? BATCH_DISCOUNT : 1);
    if (sample.length && perThread !== null) {
      const share = rest.length / sample.length;
      report.metrics.claudeSharePct = Math.round(share * 100);
      report.metrics.estCostPer1000ThreadsUsd = Number((1000 * share * perThread).toFixed(3));
    }
    if (rest.length && deps.apiKey) {
      const results = classifyBatch(c, deps.apiKey, rest.map((t) => buildLlmInput(t, c.snippetChars)), deps.http);
      rest.forEach((t, i) => applyResult(ctx, t, results[i]));
    }
    report.warnings.push(
      `dry run: previewed ${sample.length} of ~${report.counters.remainingEstimate}${report.counters.remainingEstimate === 500 ? "+" : ""} threads (first chunk ${day(lo)} to ${day(cursor)}); nothing changed`,
    );
    metrics();
    return report;
  }

  // --- 1. Collect a submitted batch, if any. ---
  const pendingRaw = get(BF_KEYS.pending);
  if (pendingRaw && deps.apiKey) {
    const pending: Pending = JSON.parse(pendingRaw);
    const [statusRes] = deps.http([batchRetrieveRequest(deps.apiKey, pending.id)]);
    const st = parseBatch(statusRes);
    const abandon = (why: string) => {
      ctx.addError(`backfill batch ${pending.id} ${why}; ${pending.threadIds.length} threads sent to review`);
      for (const t of provider.getThreads(pending.threadIds)) {
        failed.add(t.id);
        if (stillEligible(t)) ctx.apply(t, planForError(t, c, `batch ${why}`));
      }
      set(BF_KEYS.pending, "");
    };
    if (!st.ok) {
      if (st.error.status === 404) abandon("not found");
      else ctx.addError(`backfill batch status: ${st.error.kind} ${st.error.message}`);
      if (st.ok === false && isFatal(st.error)) {
        persist();
        metrics();
        return report;
      }
    } else if (st.status !== "ended") {
      if (started - pending.submittedAt > BATCH_TIMEOUT_MS) abandon("timed out");
      else {
        report.counters.waitingForBatch = pending.threadIds.length;
        report.warnings.push(`batch ${pending.id} still ${st.status}; results will be applied on a later run`);
        persist();
        metrics();
        return report;
      }
    } else {
      const [res] = deps.http([batchResultsRequest(deps.apiKey, st.resultsUrl ?? `${batchRetrieveRequest(deps.apiKey, pending.id).url}/results`)]);
      if (res.status !== 200) {
        ctx.addError(`backfill batch results HTTP ${res.status}`);
      } else {
        const results = parseBatchResults(res.body, c);
        const threads = provider.getThreads(pending.threadIds);
        for (const t of threads) {
          if (!stillEligible(t)) {
            ctx.inc("skipped.changed");
            continue;
          }
          const reason = checkProtection(t, c, ctx.guard()); // may have changed since submission
          if (reason) {
            ctx.apply(t, planForProtected(t, c, reason));
            ctx.inc(`protected.${reason}`);
            continue;
          }
          const r = results.get(customIdFor(t.id)) ?? { ok: false as const, error: { kind: "invalid_output" as const, message: "missing from batch results" } };
          if (r.ok) {
            inTok += r.inputTokens;
            outTok += r.outputTokens;
            processedThisRun++;
          }
          if (!applyResult(ctx, t, r)) failed.add(t.id);
        }
        report.counters.batchApplied = threads.length;
        set(BF_KEYS.pending, "");
      }
    }
  }

  // --- 2. Walk chunks newest -> oldest until the run's budget is used. ---
  // Batch mode gathers threads across chunks into ONE batch (tracked as pending,
  // so the cursor may move past them). Sync mode finishes each chunk before moving on.
  let budget = b.maxThreadsPerRun;
  const queued: ThreadSummary[] = [];
  const queuedIds = new Set<string>();
  const cursorAtStart = cursor;
  let stop = false;
  for (let guard = 0; guard < 200 && budget > 0 && !stop && !outOfTime() && !get(BF_KEYS.pending); guard++) {
    if (cursor <= b.afterEpoch) break;
    const lo = Math.max(b.afterEpoch, cursor - b.chunkDays * DAY_S);
    const found = provider.searchThreads(backfillQuery(c, lo, cursor), Math.min(500, budget + failed.size + queuedIds.size));
    const fresh = found.filter((t) => !failed.has(t.id) && !queuedIds.has(t.id)).slice(0, budget);
    if (fresh.length === 0) {
      cursor = lo; // chunk finished (or only queued / failed threads left in it)
      if (b.llm === "sync") failed.clear();
      ctx.inc("chunksCompleted");
      continue;
    }
    ctx.inc("scanned", fresh.length);
    budget -= fresh.length;
    const hits = filterHitsFor(ctx, fresh, lo, cursor);
    const toClassify = routeDeterministic(ctx, fresh, hits, outOfTime);
    processedThisRun += fresh.length - toClassify.length;
    if (!toClassify.length) continue;
    if (!deps.apiKey) {
      for (const t of toClassify) failed.add(t.id);
      break;
    }
    if (b.llm === "batch") {
      for (const t of toClassify) {
        queued.push(t);
        queuedIds.add(t.id);
      }
      continue;
    }
    // Synchronous mode: same parallel calls as realtime.
    for (let i = 0; i < toClassify.length && !stop; i += c.llmBatchSize) {
      if (outOfTime()) {
        stop = true;
        break;
      }
      const part = toClassify.slice(i, i + c.llmBatchSize);
      const results = classifyBatch(c, deps.apiKey, part.map((t) => buildLlmInput(t, c.snippetChars)), deps.http);
      part.forEach((t, j) => {
        const r = results[j];
        if (r.ok) {
          inTok += r.inputTokens;
          outTok += r.outputTokens;
          processedThisRun++;
        } else if (isFatal(r.error)) stop = true;
        if (!applyResult(ctx, t, r)) failed.add(t.id);
      });
    }
  }

  if (queued.length && deps.apiKey) {
    const [res] = deps.http([
      batchCreateRequest(c, deps.apiKey, queued.map((t) => ({ threadId: t.id, emailText: buildLlmInput(t, c.snippetChars) }))),
    ]);
    const st = parseBatch(res);
    if (st.ok) {
      set(BF_KEYS.pending, JSON.stringify({ id: st.id, threadIds: queued.map((t) => t.id), submittedAt: started } satisfies Pending));
      report.counters.batchSubmitted = queued.length;
    } else {
      ctx.addError(`backfill batch submit: ${st.error.kind}${st.error.status ? ` (HTTP ${st.error.status})` : ""} ${st.error.message}`);
      if (isFatal(st.error)) {
        cursor = cursorAtStart; // nothing lost: these chunks are searched again next run
      } else {
        for (const t of queued) {
          failed.add(t.id);
          ctx.apply(t, planForError(t, c, "batch submit failed"));
        }
      }
    }
  }
  if (cursor <= b.afterEpoch && !get(BF_KEYS.pending)) {
    set(BF_KEYS.done, "1");
    report.done = true;
  }

  persist();
  report.metrics.inputTokens = inTok;
  report.metrics.outputTokens = outTok;
  const cost = tokenCostUsd(c.model, inTok, outTok, b.llm === "batch" ? BATCH_DISCOUNT : 1);
  if (cost !== null) report.metrics.estCostUsd = Number(cost.toFixed(5));
  const total = Number(state.get(BF_KEYS.totalProcessed) ?? "0") + processedThisRun;
  state.set(BF_KEYS.totalProcessed, String(total));
  report.metrics.totalProcessed = total;
  metrics();
  return report;

  function persist() {
    set(BF_KEYS.cursor, String(cursor));
    set(BF_KEYS.failed, JSON.stringify(Array.from(failed).slice(-500)));
  }
}

/** Policy filters scoped to the chunk's dates instead of the realtime lookback. */
function filterHitsFor(ctx: PipelineCtx, threads: ThreadSummary[], lo: number, hi: number): Map<string, string> {
  return matchFilters(
    ctx.provider,
    ctx.c,
    new Set(threads.map((t) => t.id)),
    (key, msg) => ctx.addError(`policy filter for ${key} failed: ${msg}`),
    (q) => `in:inbox after:${lo} before:${hi} (${q})`,
  );
}
