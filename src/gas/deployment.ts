import { validateConfig } from "../config/policy";
import type { BackfillProfile } from "../config/backfill";
import type { Schedule } from "../config/schedule";
import { QMConfig } from "../core/types";

/**
 * Injected by the build (scripts/qm.mjs build <name>) from the deployment's
 * policy.json + filters.lock.json and schedule.json. Nothing account-specific
 * is ever written in src/.
 */
declare const __QM_CONFIG__: QMConfig | undefined;
declare const __QM_SCHEDULE__: Schedule | undefined;
declare const __QM_BACKFILL__: BackfillProfile | null | undefined;

export function loadConfig(): QMConfig {
  if (typeof __QM_CONFIG__ === "undefined") {
    throw new Error("No policy baked into this bundle. Build with: npm run deploy -- <deployment>");
  }
  const problems = validateConfig(__QM_CONFIG__);
  if (problems.length) throw new Error(`Invalid config: ${problems.join("; ")}`);
  return __QM_CONFIG__;
}

export function loadSchedule(): Schedule {
  if (typeof __QM_SCHEDULE__ === "undefined") {
    throw new Error("No schedule baked into this bundle. Build with: npm run deploy -- <deployment>");
  }
  return __QM_SCHEDULE__;
}

/** The backfill profile, or null when the deployment has no backfill.json. */
export function loadBackfill(): BackfillProfile | null {
  return typeof __QM_BACKFILL__ === "undefined" ? null : __QM_BACKFILL__;
}
