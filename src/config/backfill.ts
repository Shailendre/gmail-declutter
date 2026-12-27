import type { BackfillConfig } from "../core/backfill";
import { Checker } from "./check";
import { parseCron, TriggerSpec } from "./schedule";

/**
 * backfill.json (optional 4th input): classify OLD Inbox mail in a fixed date
 * range on its own schedule, separate from the realtime schedule.json.
 *
 *   { "cron": "0 *\/2 * * *", "after": "2025-12-27", "before": "2026-12-24" }
 *
 * `after` is inclusive and `before` exclusive, both read in schedule.json's time zone.
 */
export interface BackfillProfile extends BackfillConfig {
  cron: string;
  timeZone: string;
  triggers: TriggerSpec[];
  description: string;
}

/** Backfill gets fewer triggers so realtime + backfill stay under Apps Script's 20. */
export const MAX_BACKFILL_TRIGGERS = 6;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Epoch seconds of 00:00 on `date` in time zone `tz`. */
export function zonedMidnightEpoch(date: string, tz: string): number {
  const [y, m, d] = date.split("-").map(Number);
  const utcGuess = Date.UTC(y, m - 1, d);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(utcGuess));
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((utcGuess - (asUtc - utcGuess)) / 1000);
}

function realDate(s: string): boolean {
  if (!DATE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function buildBackfill(
  raw: unknown,
  timeZone: string,
  opts: { today?: string; lookbackDays?: number } = {},
  file = "backfill.json",
): { backfill: BackfillProfile | null; problems: string[]; warnings: string[] } {
  const ck = new Checker(file);
  const warnings: string[] = [];
  if (!ck.isObject(raw, "")) return { backfill: null, problems: ck.problems, warnings };
  ck.knownKeys(raw, "", ["cron", "after", "before", "chunkDays", "maxThreadsPerRun", "llm", "previewSize", "timeBudgetSeconds"]);
  const r = raw as Record<string, any>;

  let parsed: ReturnType<typeof parseCron> | null = null;
  if (ck.str(r.cron, "cron", { min: 1 })) {
    parsed = parseCron(r.cron);
    if ("error" in parsed) ck.fail("cron", parsed.error);
    else if (parsed.triggers.length > MAX_BACKFILL_TRIGGERS) {
      ck.fail("cron", `needs ${parsed.triggers.length} triggers; backfill may use at most ${MAX_BACKFILL_TRIGGERS}`);
    } else warnings.push(...parsed.warnings.map((w) => `${file}: ${w}`));
  }
  const dates: Record<string, string> = {};
  for (const k of ["after", "before"]) {
    if (ck.str(r[k], k)) {
      if (!realDate(r[k].trim())) ck.fail(k, `"${r[k]}" must be a real date written YYYY-MM-DD`);
      else dates[k] = r[k].trim();
    }
  }
  if (dates.after && dates.before) {
    if (dates.after >= dates.before) ck.fail("after", `must be earlier than before (${dates.before})`);
    const span = (Date.parse(dates.before) - Date.parse(dates.after)) / 86_400_000;
    if (span > 3660) ck.fail("before", "the range can cover at most 10 years");
    const today = opts.today ?? new Date().toISOString().slice(0, 10);
    if (dates.before > today) warnings.push(`${file}: before (${dates.before}) is in the future; recent mail is realtime's job`);
    const lb = opts.lookbackDays ?? 2;
    const realtimeStart = new Date(Date.parse(today) - lb * 86_400_000).toISOString().slice(0, 10);
    if (dates.before > realtimeStart) {
      warnings.push(`${file}: overlaps realtime's last ${lb} days; harmless (each thread is processed once) but unnecessary`);
    }
  }
  if (r.chunkDays !== undefined) ck.num(r.chunkDays, "chunkDays", 1, 90, { integer: true });
  if (r.maxThreadsPerRun !== undefined) ck.num(r.maxThreadsPerRun, "maxThreadsPerRun", 10, 1000, { integer: true });
  if (r.previewSize !== undefined) ck.num(r.previewSize, "previewSize", 1, 100, { integer: true });
  if (r.timeBudgetSeconds !== undefined) ck.num(r.timeBudgetSeconds, "timeBudgetSeconds", 30, 240, { integer: true });
  if (r.llm !== undefined && !["batch", "sync"].includes(r.llm)) {
    ck.fail("llm", '"batch" (Message Batches API, half price, results on a later run) or "sync" (immediate)');
  }
  if (ck.problems.length || !parsed || "error" in parsed) return { backfill: null, problems: ck.problems, warnings };

  const llm: "batch" | "sync" = r.llm ?? "batch";
  return {
    backfill: {
      cron: r.cron.trim(),
      timeZone,
      triggers: parsed.triggers,
      description: `${parsed.description}, ${timeZone}`,
      after: dates.after,
      before: dates.before,
      afterEpoch: zonedMidnightEpoch(dates.after, timeZone),
      beforeEpoch: zonedMidnightEpoch(dates.before, timeZone),
      chunkDays: r.chunkDays ?? 7,
      maxThreadsPerRun: r.maxThreadsPerRun ?? 300,
      llm,
      previewSize: r.previewSize ?? 25,
      timeBudgetMs: (r.timeBudgetSeconds ?? 180) * 1000,
    },
    problems: [],
    warnings,
  };
}
