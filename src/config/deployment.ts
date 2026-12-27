import { QMConfig } from "../core/types";
import { FilterLock, LOCK_FILE, lockedQuery, parseLock } from "./filterCompiler";
import { buildConfig, UnresolvedFilter } from "./policy";
import { BackfillProfile, buildBackfill } from "./backfill";
import { buildSchedule, Schedule } from "./schedule";
import { buildTarget } from "./target";

/**
 * A deployment = the three inputs a person provides, nothing else:
 *   target.json    which Apps Script project (scriptId)
 *   policy.json    labels and their definitions / filters
 *   schedule.json  cron + time zone
 * plus filters.lock.json, generated from policy.json's English filters, and an
 * optional backfill.json: a second, independent schedule over a fixed date range.
 * Everything else lives in the engine (src/core) and is the same for everyone.
 */
export interface DeploymentFiles {
  target: unknown;
  policy: unknown;
  schedule: unknown;
  lock?: unknown;
  backfill?: unknown;
}

export interface ResolvedDeployment {
  name: string;
  scriptId: string | null;
  config: QMConfig | null;
  schedule: Schedule | null;
  /** Null when there's no backfill.json. */
  backfill: BackfillProfile | null;
  lock: FilterLock;
  compilerModel: string;
  /** English filters that still need compiling before a build. */
  pending: UnresolvedFilter[];
  problems: string[];
  warnings: string[];
}

export function resolveDeployment(name: string, files: DeploymentFiles): ResolvedDeployment {
  const problems: string[] = [];
  const warnings: string[] = [];
  const t = buildTarget(files.target);
  const s = buildSchedule(files.schedule);
  const { lock, problem } = parseLock(files.lock);
  if (problem) problems.push(problem);
  const p = buildConfig(files.policy, (key, filter) => lockedQuery(lock, key, filter));
  problems.push(...t.problems, ...p.problems, ...s.problems);
  if (s.schedule) warnings.push(...s.schedule.warnings);
  let backfill: BackfillProfile | null = null;
  if (files.backfill !== undefined) {
    const tz = s.schedule?.timeZone ?? "Etc/UTC";
    const bf = buildBackfill(files.backfill, tz, { lookbackDays: p.config?.lookbackDays });
    problems.push(...bf.problems);
    warnings.push(...bf.warnings);
    backfill = bf.backfill;
    if (backfill && s.schedule && backfill.triggers.length + s.schedule.triggers.length > 18) {
      problems.push("schedule.json + backfill.json need more than 18 triggers together; Apps Script allows 20 per script");
    }
  }
  const known = new Set(p.config?.categories.map((c) => c.key) ?? []);
  for (const key of Object.keys(lock.filters)) {
    if (p.config && !known.has(key)) warnings.push(`${LOCK_FILE} has an entry for "${key}", which is no longer in policy.json`);
  }
  return {
    name,
    scriptId: t.target?.scriptId ?? null,
    config: p.config,
    schedule: s.schedule,
    backfill,
    lock,
    compilerModel: p.compilerModel,
    pending: p.unresolved,
    problems,
    warnings,
  };
}

/** True when the deployment can be built and pushed as-is. */
export function isReady(d: ResolvedDeployment): boolean {
  return d.problems.length === 0 && d.pending.length === 0 && !!d.config && !!d.schedule && !!d.scriptId;
}
