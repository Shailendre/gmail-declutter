/**
 * Apps Script entry points. The build exposes ENTRY_POINTS as top-level functions.
 * Policy and schedule are baked in at build time (see ./deployment.ts).
 * Script Properties (set by hand, never in the repo):
 *   ANTHROPIC_API_KEY (required)
 *   DRY_RUN           ("false" to go live; anything else / missing = dry run)
 */
import { formatAlert, formatFatalAlert, shouldAlert } from "../core/alert";
import { HttpBatchClient } from "../core/classifier";
import { scopedFilterQuery } from "../core/filters";
import { requiredLabels } from "../core/labels";
import { makeRunId, runTriage, STATE_KEYS, StateStore } from "../core/run";
import { rulesFromProperties } from "../core/rules";
import { RunReport } from "../core/types";
import { loadConfig, loadSchedule } from "./deployment";
import { GmailProvider } from "./GmailProvider";
import { HANDLER, installTriggers, syncTriggersIfChanged } from "./triggers";


const props = () => PropertiesService.getScriptProperties();

const state: StateStore = {
  get: (k) => props().getProperty(k),
  set: (k, v) => {
    props().setProperty(k, v);
  },
  getAll: () => props().getProperties(),
};

const http: HttpBatchClient = (reqs) =>
  UrlFetchApp.fetchAll(
    reqs.map((r) => ({
      url: r.url,
      method: r.method,
      headers: r.headers,
      payload: r.payload,
      muteHttpExceptions: true,
    })),
  ).map((res) => ({ status: res.getResponseCode(), body: res.getContentText() }));

function isDryRun(): boolean {
  return props().getProperty("DRY_RUN") !== "false";
}

function owner(): string {
  return Session.getEffectiveUser().getEmail();
}

function logReport(report: RunReport) {
  const { decisions, ...summary } = report;
  console.log(JSON.stringify(summary));
  for (const d of decisions) console.log(`[${report.runId}] ${d.outcome.padEnd(12)} ${d.from} | ${d.subject} | ${d.detail}`);
}

/** Called by the clock triggers installed from schedule.json. */
export function runScheduled(): RunReport | null {
  const fallbackId = makeRunId(Date.now());
  try {
    if (syncTriggersIfChanged(loadSchedule())) {
      console.log(`schedule changed in the last deploy; triggers now: ${loadSchedule().description}`);
    }
    const report = runTriage({
      provider: new GmailProvider(),
      config: loadConfig(),
      dryRun: isDryRun(),
      apiKey: props().getProperty("ANTHROPIC_API_KEY"),
      http,
      state,
      now: () => Date.now(),
    });
    logReport(report);
    if (shouldAlert(report)) {
      const { subject, body } = formatAlert(report);
      MailApp.sendEmail(owner(), subject, body);
    }
    return report;
  } catch (e) {
    console.error(String(e));
    const { subject, body } = formatFatalAlert(fallbackId, e);
    try {
      MailApp.sendEmail(owner(), subject, body);
    } catch (mailErr) {
      console.error("could not send alert", mailErr);
    }
    throw e;
  }
}

/** Kept so triggers installed by v1.1 keep working until the next sync. */
export function runDaily(): RunReport | null {
  return runScheduled();
}

/** One-time per deployment: labels, dry-run default, triggers, first dry run. */
export function setup(): void {
  const config = loadConfig();
  const schedule = loadSchedule();
  const p = props();
  if (p.getProperty("DRY_RUN") === null) p.setProperty("DRY_RUN", "true");
  if (!p.getProperty("ANTHROPIC_API_KEY")) {
    console.warn("ANTHROPIC_API_KEY is not set: Project Settings > Script properties. Classification will fail until it is.");
  }
  const labels = new GmailProvider().ensureLabels(requiredLabels(config));
  console.log(`labels created=${labels.created.length} verified=${labels.verified.length} failed=${labels.failed.join(", ") || "none"}`);

  installTriggers(schedule);
  console.log(`triggers installed (${schedule.triggers.length}): ${schedule.description} [cron "${schedule.cron}"]`);
  const filters = config.categories.filter((c) => c.query);
  if (filters.length) console.log(`${filters.length} policy filter(s). Run previewFilters() to see what they match.`);

  console.log(`DRY_RUN=${isDryRun()}. Running a first pass now...`);
  runScheduled();
  console.log("Review the log above. When happy, run goLive().");
}

export function goLive(): void {
  props().setProperty("DRY_RUN", "false");
  console.log("DRY_RUN=false. The next run will label, archive and act on review labels.");
}

export function goDry(): void {
  props().setProperty("DRY_RUN", "true");
  console.log("DRY_RUN=true. Runs will only log.");
}

export function status(): void {
  const p = props();
  console.log(
    JSON.stringify({
      dryRun: isDryRun(),
      apiKeySet: !!p.getProperty("ANTHROPIC_API_KEY"),
      lastRunAt: p.getProperty(STATE_KEYS.lastRunAt) ? new Date(Number(p.getProperty(STATE_KEYS.lastRunAt))).toISOString() : null,
      totalQuarantined: p.getProperty(STATE_KEYS.totalQuarantined) ?? "0",
      totalRescued: p.getProperty(STATE_KEYS.totalRescued) ?? "0",
      totalTrashed: p.getProperty(STATE_KEYS.totalTrashed) ?? "0",
      learnedRules: (() => {
        const r = rulesFromProperties(p.getProperties());
        return Object.keys(r.senders).length + Object.keys(r.domains).length;
      })(),
      schedule: loadSchedule().description,
      retention: loadConfig()
        .categories.filter((x) => x.trashAfterDays)
        .map((x) => `${x.label}: trash after ${x.trashAfterDays}d`),
      totalExpired: p.getProperty(STATE_KEYS.totalExpired) ?? "0",
      triggers: ScriptApp.getProjectTriggers()
        .filter((t) => t.getHandlerFunction() === HANDLER)
        .map((t) => `${t.getHandlerFunction()} (${t.getEventType()})`),
    }),
  );
}

/**
 * Lists learned rules. To delete one, open Project Settings > Script properties
 * and remove its QM_RULE_S:<email> / QM_RULE_D:<domain> entry (or teach the
 * opposite with an AI/Mark label).
 */
export function listRules(): void {
  const r = rulesFromProperties(props().getProperties());
  const lines = [
    ...Object.entries(r.domains).map(([d, v]) => `domain  ${d.padEnd(40)} -> ${v}`),
    ...Object.entries(r.senders).map(([e, v]) => `sender  ${e.padEnd(40)} -> ${v}`),
  ];
  console.log(lines.length ? lines.sort().join("\n") : "No learned rules yet. Use AI/Mark/* labels in Gmail.");
}

/**
 * Shows what each policy filter (gmailQuery or compiled English filter) matches
 * in the last 30 days of Inbox mail. Changes nothing. Use it after a deploy to
 * check that a translated query does what the English said.
 */
export function previewFilters(): void {
  const c = loadConfig();
  const filters = c.categories.filter((x) => x.query);
  if (!filters.length) {
    console.log("No policy filters. Add \"filter\" or \"gmailQuery\" to a label in policy.json.");
    return;
  }
  for (const cat of filters) {
    const q = scopedFilterQuery(cat.query!, { ...c, lookbackDays: 30 });
    const threads = GmailApp.search(q, 0, 50);
    console.log(`${cat.label} [${cat.querySource}] ${threads.length}${threads.length === 50 ? "+" : ""} match(es)\n  query: ${q}`);
    for (const t of threads.slice(0, 8)) {
      const m = t.getMessages()[t.getMessageCount() - 1];
      console.log(`  - ${m.getFrom()} | ${t.getFirstMessageSubject()}`);
    }
  }
}
