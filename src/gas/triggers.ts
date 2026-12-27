import type { Schedule, TriggerSpec } from "../config/schedule";

/** The function every clock trigger calls. */
export const HANDLER = "runScheduled";
/** Handlers from earlier versions, removed on sync. */
const LEGACY_HANDLERS = ["runDaily"];
const FINGERPRINT_KEY = "QM_SCHEDULE";

const WEEKDAYS = () => [
  ScriptApp.WeekDay.SUNDAY,
  ScriptApp.WeekDay.MONDAY,
  ScriptApp.WeekDay.TUESDAY,
  ScriptApp.WeekDay.WEDNESDAY,
  ScriptApp.WeekDay.THURSDAY,
  ScriptApp.WeekDay.FRIDAY,
  ScriptApp.WeekDay.SATURDAY,
];

function install(spec: TriggerSpec) {
  const b = ScriptApp.newTrigger(HANDLER).timeBased();
  if (spec.kind === "hourly") b.everyHours(spec.every).create();
  else if (spec.kind === "daily") b.everyDays(1).atHour(spec.hour).nearMinute(spec.minute).create();
  else b.onWeekDay(WEEKDAYS()[spec.weekday]).atHour(spec.hour).nearMinute(spec.minute).create();
}

export function fingerprint(s: Schedule): string {
  return JSON.stringify({ tz: s.timeZone, t: s.triggers });
}

/** Replaces this project's triage triggers with the ones schedule.json asks for. */
export function installTriggers(s: Schedule): void {
  for (const t of ScriptApp.getProjectTriggers()) {
    const h = t.getHandlerFunction();
    if (h === HANDLER || LEGACY_HANDLERS.includes(h)) ScriptApp.deleteTrigger(t);
  }
  s.triggers.forEach(install);
  PropertiesService.getScriptProperties().setProperty(FINGERPRINT_KEY, fingerprint(s));
}

/**
 * After a redeploy with a new schedule.json, the old trigger still fires once;
 * that run notices the change and installs the new triggers. Returns true if it did.
 */
export function syncTriggersIfChanged(s: Schedule): boolean {
  const stored = PropertiesService.getScriptProperties().getProperty(FINGERPRINT_KEY);
  if (stored === fingerprint(s)) return false;
  installTriggers(s);
  return true;
}
