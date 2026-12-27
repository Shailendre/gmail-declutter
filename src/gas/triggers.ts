import type { TriggerSpec } from "../config/schedule";

/**
 * Two independent trigger sets in one script:
 *   realtime  runScheduled  from schedule.json
 *   backfill  runBackfill   from backfill.json (removed when the range is done)
 */
export const HANDLER = "runScheduled";
export const BACKFILL_HANDLER = "runBackfill";
/** Handlers from earlier versions, removed on realtime sync. */
const LEGACY_HANDLERS = ["runDaily"];
const FINGERPRINT = { [HANDLER]: "QM_SCHEDULE", [BACKFILL_HANDLER]: "QM_BF_SCHEDULE" } as const;

type Handler = typeof HANDLER | typeof BACKFILL_HANDLER;
interface TriggerSet {
  timeZone: string;
  triggers: TriggerSpec[];
}

const WEEKDAYS = () => [
  ScriptApp.WeekDay.SUNDAY,
  ScriptApp.WeekDay.MONDAY,
  ScriptApp.WeekDay.TUESDAY,
  ScriptApp.WeekDay.WEDNESDAY,
  ScriptApp.WeekDay.THURSDAY,
  ScriptApp.WeekDay.FRIDAY,
  ScriptApp.WeekDay.SATURDAY,
];

function install(handler: Handler, spec: TriggerSpec) {
  const b = ScriptApp.newTrigger(handler).timeBased();
  if (spec.kind === "hourly") b.everyHours(spec.every).create();
  else if (spec.kind === "daily") b.everyDays(1).atHour(spec.hour).nearMinute(spec.minute).create();
  else b.onWeekDay(WEEKDAYS()[spec.weekday]).atHour(spec.hour).nearMinute(spec.minute).create();
}

export function fingerprint(s: TriggerSet): string {
  return JSON.stringify({ tz: s.timeZone, t: s.triggers });
}

export function removeTriggers(handler: Handler): number {
  let n = 0;
  for (const t of ScriptApp.getProjectTriggers()) {
    const h = t.getHandlerFunction();
    if (h === handler || (handler === HANDLER && LEGACY_HANDLERS.includes(h))) {
      ScriptApp.deleteTrigger(t);
      n++;
    }
  }
  PropertiesService.getScriptProperties().deleteProperty(FINGERPRINT[handler]);
  return n;
}

/** Replaces one profile's triggers with the ones its file asks for. */
export function installTriggers(s: TriggerSet, handler: Handler = HANDLER): void {
  removeTriggers(handler);
  s.triggers.forEach((spec) => install(handler, spec));
  PropertiesService.getScriptProperties().setProperty(FINGERPRINT[handler], fingerprint(s));
}

export function hasTriggers(handler: Handler): boolean {
  return ScriptApp.getProjectTriggers().some((t) => t.getHandlerFunction() === handler);
}

/**
 * After a redeploy with a changed file, the old trigger still fires once; that
 * run notices the change and installs the new triggers. Returns true if it did.
 */
export function syncTriggersIfChanged(s: TriggerSet, handler: Handler = HANDLER): boolean {
  const stored = PropertiesService.getScriptProperties().getProperty(FINGERPRINT[handler]);
  if (stored === fingerprint(s)) return false;
  installTriggers(s, handler);
  return true;
}

/**
 * Realtime and backfill never run at the same time (they share labels and
 * learned rules). Returns the ms spent waiting, or null if the lock wasn't free.
 */
export function withScriptLock<T>(waitMs: number, fn: (waitedMs: number) => T): T | null {
  const lock = LockService.getScriptLock();
  const t0 = Date.now();
  if (!lock.tryLock(waitMs)) return null;
  try {
    return fn(Date.now() - t0);
  } finally {
    lock.releaseLock();
  }
}
