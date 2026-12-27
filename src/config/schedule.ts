import { Checker } from "./check";

/**
 * schedule.json: when the triage runs. Input #3 of the three deployment inputs.
 *
 *   { "cron": "0 23 * * *", "timeZone": "Asia/Kolkata" }
 *
 * Apps Script has no real cron, only clock triggers, so this accepts the subset of
 * cron those triggers can express:
 *   "M H * * *"          every day at H:M          (H may be a list: "0 9,18 * * *")
 *   "M H * * D"          on weekdays D at H:M      (D: 0-7 or SUN-SAT, lists/ranges: "MON-FRI")
 *   "M * * * *"          every hour
 *   "M *\/N * * *"       every N hours, N in 1, 2, 4, 6, 8, 12
 *   "@daily" "@hourly" "@weekly"
 * Day-of-month and month must be "*". Google fires clock triggers within about
 * 15 minutes of the requested minute; hourly triggers ignore the minute.
 */

export type TriggerSpec =
  | { kind: "daily"; hour: number; minute: number }
  | { kind: "weekly"; weekday: number; hour: number; minute: number }
  | { kind: "hourly"; every: number };

export interface Schedule {
  cron: string;
  timeZone: string;
  triggers: TriggerSpec[];
  description: string;
  warnings: string[];
}

/** Apps Script allows 20 triggers per user per script; leave headroom. */
export const MAX_TRIGGERS = 12;
const EVERY_HOURS = [1, 2, 4, 6, 8, 12];
const DAYS = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const ALIASES: Record<string, string> = {
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
  "@weekly": "0 0 * * 0",
};

function parseList(field: string, min: number, max: number, names?: string[]): number[] | string {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    const range = part.split("-");
    if (range.length > 2 || !part) return `"${field}" is not a number, list (1,3) or range (1-5)`;
    const vals: number[] = [];
    for (const r of range) {
      const up = r.toUpperCase();
      const idx = names ? names.indexOf(up) : -1;
      const n = idx >= 0 ? idx : /^\d+$/.test(r) ? Number(r) : NaN;
      if (!Number.isInteger(n) || n < min || n > max) return `"${r}" is outside ${min}-${max}`;
      vals.push(n);
    }
    const [a, b = a] = vals;
    if (b < a) return `range "${part}" goes backwards`;
    for (let i = a; i <= b; i++) out.add(i);
  }
  return Array.from(out).sort((x, y) => x - y);
}

const pad = (n: number) => String(n).padStart(2, "0");

export function parseCron(expr: string): { triggers: TriggerSpec[]; description: string; warnings: string[] } | { error: string } {
  const raw = expr.trim().replace(/\s+/g, " ");
  const cron = ALIASES[raw.toLowerCase()] ?? raw;
  const f = cron.split(" ");
  if (f.length !== 5) return { error: `"${expr}" must have 5 fields: minute hour day-of-month month day-of-week` };
  const [min, hour, dom, mon, dow] = f;
  if (dom !== "*" || mon !== "*") {
    return { error: "day-of-month and month must be * (Apps Script clock triggers can't express them)" };
  }
  const warnings: string[] = [];

  if (!/^\d+$/.test(min) || Number(min) > 59) return { error: `minute "${min}" must be a single number 0-59` };
  const minute = Number(min);

  const every = hour === "*" ? 1 : /^\*\/\d+$/.test(hour) ? Number(hour.slice(2)) : null;
  if (every !== null) {
    if (!EVERY_HOURS.includes(every)) return { error: `every ${every} hours isn't possible; use one of ${EVERY_HOURS.join(", ")}` };
    if (dow !== "*") return { error: "hourly schedules can't be limited to weekdays; use specific hours instead" };
    if (minute !== 0) warnings.push("hourly triggers can't pick a minute; the minute is ignored");
    return { triggers: [{ kind: "hourly", every }], description: every === 1 ? "every hour" : `every ${every} hours`, warnings };
  }

  const hours = parseList(hour, 0, 23);
  if (typeof hours === "string") return { error: `hour ${hours}` };
  let triggers: TriggerSpec[];
  let when: string;
  const times = hours.map((h) => `${pad(h)}:${pad(minute)}`).join(", ");
  if (dow === "*") {
    triggers = hours.map((h) => ({ kind: "daily" as const, hour: h, minute }));
    when = `every day at ${times}`;
  } else {
    const days = parseList(dow, 0, 7, DAYS);
    if (typeof days === "string") return { error: `day-of-week ${days}` };
    const uniq = Array.from(new Set(days.map((d) => d % 7))).sort();
    triggers = uniq.flatMap((d) => hours.map((h) => ({ kind: "weekly" as const, weekday: d, hour: h, minute })));
    when = `${uniq.map((d) => DAYS[d][0] + DAYS[d].slice(1).toLowerCase()).join(", ")} at ${times}`;
  }
  if (triggers.length > MAX_TRIGGERS) {
    return { error: `this needs ${triggers.length} triggers; Apps Script allows about ${MAX_TRIGGERS} here. Use fewer hours or days` };
  }
  return { triggers, description: `${when} (within ~15 min)`, warnings };
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return /\//.test(tz) || tz === "UTC" || tz === "Etc/UTC";
  } catch {
    return false;
  }
}

export function buildSchedule(raw: unknown, file = "schedule.json"): { schedule: Schedule | null; problems: string[] } {
  const ck = new Checker(file);
  if (!ck.isObject(raw, "")) return { schedule: null, problems: ck.problems };
  ck.knownKeys(raw, "", ["cron", "timeZone"]);
  const okCron = ck.str(raw.cron, "cron", { min: 1 });
  const okTz = ck.str(raw.timeZone, "timeZone", { min: 1 });
  if (okTz && !isValidTimeZone((raw.timeZone as string).trim())) {
    ck.fail("timeZone", `"${raw.timeZone}" is not an IANA time zone like "Asia/Kolkata", "Europe/London" or "America/New_York"`);
  }
  let parsed: ReturnType<typeof parseCron> | null = null;
  if (okCron) {
    parsed = parseCron(raw.cron as string);
    if ("error" in parsed) ck.fail("cron", parsed.error);
  }
  if (ck.problems.length || !parsed || "error" in parsed) return { schedule: null, problems: ck.problems };
  const timeZone = (raw.timeZone as string).trim();
  return {
    schedule: {
      cron: (raw.cron as string).trim(),
      timeZone,
      triggers: parsed.triggers,
      description: `${parsed.description}, ${timeZone}`,
      warnings: parsed.warnings,
    },
    problems: [],
  };
}
