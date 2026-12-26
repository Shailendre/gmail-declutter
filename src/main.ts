/**
 * Apps Script entry points. build.mjs exposes these as top-level functions.
 * Script Properties:
 *   ANTHROPIC_API_KEY (required)  - never commit it
 *   DRY_RUN           ("false" to go live; anything else / missing = dry run)
 */
import { formatAlert, formatFatalAlert, shouldAlert } from "./alert";
import { HttpBatchClient } from "./classifier";
import { loadConfig } from "./config";
import { requiredLabels } from "./labels";
import { GmailProvider } from "./provider/GmailProvider";
import { makeRunId, runTriage, STATE_KEYS, StateStore } from "./run";
import { rulesFromProperties } from "./rules";
import { RunReport } from "./types";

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

export function runDaily(): RunReport | null {
  const fallbackId = makeRunId(Date.now());
  try {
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

/** One-time per account: labels, dry-run default, trigger, first dry run. */
export function setup(): void {
  const config = loadConfig();
  const p = props();
  if (p.getProperty("DRY_RUN") === null) p.setProperty("DRY_RUN", "true");
  if (!p.getProperty("ANTHROPIC_API_KEY")) {
    console.warn("ANTHROPIC_API_KEY is not set: Project Settings > Script properties. Classification will fail until it is.");
  }
  const labels = new GmailProvider().ensureLabels(requiredLabels(config));
  console.log(`labels created=${labels.created.length} verified=${labels.verified.length} failed=${labels.failed.join(", ") || "none"}`);

  for (const t of ScriptApp.getProjectTriggers()) {
    if (t.getHandlerFunction() === "runDaily") ScriptApp.deleteTrigger(t);
  }
  ScriptApp.newTrigger("runDaily").timeBased().everyDays(1).atHour(config.triggerHour).create();
  console.log(`daily trigger installed at ~${config.triggerHour}:00 (script time zone)`);

  console.log(`DRY_RUN=${isDryRun()}. Running a first pass now...`);
  runDaily();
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
      triggers: ScriptApp.getProjectTriggers().map((t) => t.getHandlerFunction()),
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
