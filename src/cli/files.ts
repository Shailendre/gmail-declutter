import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DeploymentFiles } from "../config/deployment";
import { FilterLock, LOCK_FILE } from "../config/filterCompiler";

/** Where deployments live: deployments/<name>/{target,policy,schedule}.json */
export const DEPLOYMENTS_DIR = "deployments";
export const EXAMPLE = "example";
export const FILES = { target: "target.json", policy: "policy.json", schedule: "schedule.json", backfill: "backfill.json" } as const;
export const NAME = /^[a-z0-9][a-z0-9._-]{0,40}$/i;

export class CliError extends Error {}

export function dirOf(name: string): string {
  return join(DEPLOYMENTS_DIR, name);
}

export function listDeployments(): string[] {
  if (!existsSync(DEPLOYMENTS_DIR)) return [];
  return readdirSync(DEPLOYMENTS_DIR)
    .filter((n) => n !== EXAMPLE && statSync(join(DEPLOYMENTS_DIR, n)).isDirectory())
    .sort();
}

/** The named deployment, or the only one there is. */
export function pickName(name: string | undefined): string {
  if (name) {
    if (!existsSync(dirOf(name))) {
      const all = listDeployments();
      throw new CliError(
        `No deployment "${name}" in ${DEPLOYMENTS_DIR}/. ${all.length ? `Existing: ${all.join(", ")}.` : ""} Create one with: npm run new -- ${name}`,
      );
    }
    return name;
  }
  const all = listDeployments();
  if (all.length === 1) return all[0];
  if (all.length === 0) throw new CliError("No deployments yet. Create one with: npm run new -- <name>");
  throw new CliError(`Several deployments (${all.join(", ")}); name one, e.g. npm run deploy -- ${all[0]}`);
}

function readJson(path: string, required: boolean): unknown {
  if (!existsSync(path)) {
    if (required) throw new CliError(`Missing ${path}. Copy it from ${join(DEPLOYMENTS_DIR, EXAMPLE)}/ or run npm run new.`);
    return undefined;
  }
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new CliError(`${path} is not valid JSON: ${(e as Error).message}`);
  }
}

export function readDeployment(name: string): DeploymentFiles {
  const dir = dirOf(name);
  return {
    target: readJson(join(dir, FILES.target), true),
    policy: readJson(join(dir, FILES.policy), true),
    schedule: readJson(join(dir, FILES.schedule), true),
    lock: readJson(join(dir, LOCK_FILE), false),
    backfill: readJson(join(dir, FILES.backfill), false),
  };
}

export function writeJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

export function writeLock(name: string, lock: FilterLock) {
  writeJson(join(dirOf(name), LOCK_FILE), lock);
}
