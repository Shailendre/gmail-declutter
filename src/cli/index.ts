/**
 * QuarantineMail deployment CLI. Run through npm scripts (scripts/qm.mjs):
 *   npm run new      -- <name> [--script-id ID] [--cron "0 23 * * *"] [--tz Asia/Kolkata]
 *   npm run validate -- [name]
 *   npm run compile  -- [name] [--force]
 *   npm run build    -- [name]
 *   npm run deploy   -- [name]
 *   npm run qm       -- list
 * A deployment is three files a person edits (target, policy, schedule) in
 * deployments/<name>/. The engine in src/core never changes per person.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { isReady, resolveDeployment, ResolvedDeployment } from "../config/deployment";
import { buildConfig } from "../config/policy";
import { buildSchedule, isValidTimeZone } from "../config/schedule";
import { buildTarget } from "../config/target";
import { BATCH_DISCOUNT, costPerThreadUsd, usd } from "../core/cost";
import { buildBundle, distDir } from "./build";
import { compileFilters, mergeIntoLock } from "./compile";
import { CliError, dirOf, EXAMPLE, FILES, listDeployments, NAME, pickName, readDeployment, writeJson, writeLock } from "./files";

type Flags = Record<string, string | boolean>;

function parseArgs(argv: string[]): { pos: string[]; flags: Flags } {
  const pos: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      pos.push(a);
      continue;
    }
    const [k, v] = a.slice(2).split("=", 2);
    if (v !== undefined) flags[k] = v;
    else if (argv[i + 1] && !argv[i + 1].startsWith("--")) flags[k] = argv[++i];
    else flags[k] = true;
  }
  return { pos, flags };
}

const log = (s = "") => console.log(s);
const bullet = (xs: string[]) => xs.map((x) => `  - ${x}`).join("\n");

function load(name: string): ResolvedDeployment {
  return resolveDeployment(name, readDeployment(name));
}

/** Human-readable summary of a deployment's three inputs. */
function describe(d: ResolvedDeployment) {
  log(`Deployment "${d.name}"  (${dirOf(d.name)}/)`);
  log(`  1. target    ${d.scriptId ? `scriptId ${d.scriptId.slice(0, 6)}…${d.scriptId.slice(-4)}` : "(invalid)"}`);
  const schedule = () =>
    log(`  3. schedule  ${d.schedule ? `${d.schedule.description}  [${d.schedule.triggers.length} trigger(s)]` : "(invalid)"}`);
  if (!d.config) {
    log("  2. policy    (invalid)");
    schedule();
    return;
  }
  const c = d.config;
  log(`  2. policy    ${c.categories.length} labels under "${c.labelPrefix}", model ${c.model}, junk threshold ${c.junkThreshold}`);
  const pending = new Set(d.pending.map((p) => p.key));
  for (const cat of c.categories) {
    const how = [
      cat.description ? "model" : null,
      cat.query ? (cat.querySource === "filter" ? "english filter" : "gmailQuery") : pending.has(cat.key) ? "english filter (NOT COMPILED)" : null,
    ]
      .filter(Boolean)
      .join(" + ");
    const keep = cat.trashAfterDays ? `, trash after ${cat.trashAfterDays}d` : "";
    log(`     ${cat.label.padEnd(28)} ${how.padEnd(34)} ${cat.archive ? "archive" : "keep in inbox"}${keep}`);
    if (cat.query) log(`       query: ${cat.query}`);
  }
  if (c.allowlist.length) log(`     allowlist: ${c.allowlist.join(", ")}`);
  if (c.categories.some((x) => x.trashAfterDays)) {
    log(`     retention: warns with ${c.labels.expiring} ${c.retention.warnDays}d before trashing, at most ${c.retention.maxPerRun} per run`);
  }
  schedule();
  const per = costPerThreadUsd(c.model);
  log(
    per === null
      ? `     cost:     no price on file for ${c.model}; see the run log's token counts`
      : `     cost:     ~${usd(per)} per thread Claude classifies (${c.model}); e.g. 50 a day = about ${usd(per * 50 * 30)}/month. Protected mail, learned rules and filters are free`,
  );
  const b = d.backfill;
  if (b) {
    log(`  4. backfill  ${b.after} to ${b.before} (before is exclusive), ${b.chunkDays}-day chunks, up to ${b.maxThreadsPerRun} threads/run, ${b.llm === "batch" ? "Message Batches (half price)" : "sync calls"}`);
    log(`               runs ${b.description}  [${b.triggers.length} trigger(s)]`);
    const bper = costPerThreadUsd(c.model, b.llm === "batch" ? BATCH_DISCOUNT : 1);
    if (bper !== null) {
      log(`     cost:     ~${usd(bper)} per thread Claude classifies; e.g. 10,000 old threads = about ${usd(bper * 10_000)} (setupBackfill() prints an estimate from your own mail)`);
    }
  }
}

function report(d: ResolvedDeployment): boolean {
  describe(d);
  if (d.warnings.length) log(`\nWarnings:\n${bullet(d.warnings)}`);
  if (d.problems.length) {
    log(`\nFix these and run validate again:\n${bullet(d.problems)}`);
    return false;
  }
  if (d.pending.length) {
    log(`\n${d.pending.length} English filter(s) need translating to Gmail queries: npm run compile -- ${d.name}`);
    log("(build and deploy do this for you if Claude API credentials are set up.)");
  } else log("\nValid. Ready to deploy.");
  return true;
}

async function compile(name: string, force: boolean): Promise<ResolvedDeployment> {
  let d = load(name);
  if (d.problems.length || !d.config) {
    report(d);
    throw new CliError("Fix the problems above first.");
  }
  const todo = force ? buildConfig(readDeployment(name).policy).unresolved : d.pending;
  if (!todo.length) {
    log("All English filters are already compiled (use --force to redo them).");
    return d;
  }
  log(`Translating ${todo.length} English filter(s) with ${d.compilerModel}...`);
  const compiled = await compileFilters(todo, d.config.labelPrefix, d.compilerModel);
  const keys = new Set(d.config.categories.map((c) => c.key));
  writeLock(name, mergeIntoLock(d.lock, compiled, d.compilerModel, keys));
  for (const c of compiled) {
    log(`\n  ${d.config.labelPrefix}${c.key}\n    english: ${c.filter}\n    query:   ${c.gmailQuery}\n    note:    ${c.explanation}`);
  }
  log(`\nSaved to ${join(dirOf(name), "filters.lock.json")}. Review the queries; after deploying, run previewFilters() in Apps Script to see what they match.`);
  d = load(name);
  return d;
}

async function buildCmd(name: string): Promise<ResolvedDeployment> {
  let d = load(name);
  if (d.problems.length) {
    report(d);
    throw new CliError("Not built.");
  }
  if (d.pending.length) d = await compile(name, false);
  if (!isReady(d)) {
    report(d);
    throw new CliError("Not built.");
  }
  const out = await buildBundle(d);
  log(`Built ${out}/  (${d.schedule!.description})`);
  return d;
}

function claspLoggedIn(): boolean {
  return existsSync(join(homedir(), ".clasprc.json"));
}

async function deploy(name: string) {
  const d = await buildCmd(name);
  if (!claspLoggedIn()) {
    throw new CliError("clasp is not logged in. Run: npx clasp login   (as the Google account that owns this script)");
  }
  try {
    execFileSync("npx", ["clasp", "push", "--force"], { cwd: distDir(name), stdio: "inherit" });
  } catch {
    throw new CliError(
      [
        "clasp push failed. Common causes:",
        "  - Apps Script API is off: turn it on at https://script.google.com/home/usersettings",
        "  - clasp is logged in as a different Google account: npx clasp logout && npx clasp login",
        "  - the scriptId in target.json is wrong",
      ].join("\n"),
    );
  }
  log(`
Pushed "${name}". Next, in https://script.google.com/d/${d.scriptId}/edit :
  1. First time only: Project Settings > Script properties > add ANTHROPIC_API_KEY.
  2. Run setup(): authorizes, creates labels, installs triggers (${d.schedule!.description}), does a dry run.
     After later deploys, setup() is optional: policy changes apply on the next run, and a new
     schedule is picked up by the next scheduled run (or run setup() to apply it now).
  ${d.backfill ? `Backfill (${d.backfill.after} to ${d.backfill.before}): run setupBackfill() once for a dry-run preview, then backfillGoLive().
  ` : ""}3. Check the log${d.config!.categories.some((c) => c.query) ? ", run previewFilters() to check your filters" : ""}, then run goLive().`);
}

async function ask(rl: ReturnType<typeof createInterface> | null, q: string, def: string): Promise<string> {
  if (!rl) return def;
  const a = (await rl.question(`${q}${def ? ` [${def}]` : ""}: `)).trim();
  return a || def;
}

async function newDeployment(nameArg: string | undefined, flags: Flags) {
  const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  try {
    const name = nameArg ?? (await ask(rl, "Deployment name (e.g. personal, work)", ""));
    if (!NAME.test(name) || name === EXAMPLE) throw new CliError(`Pick a name of letters, digits, . _ - (not "${EXAMPLE}").`);
    const dir = dirOf(name);
    if (existsSync(dir)) throw new CliError(`${dir}/ already exists. Edit its files, or pick another name.`);

    const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "Etc/UTC";
    log("Three inputs. The Script ID is in your Apps Script project's URL or Project Settings.");
    const scriptId = String(flags["script-id"] ?? (await ask(rl, "1. Script ID", "PASTE_SCRIPT_ID_HERE")));
    const cron = String(flags.cron ?? (await ask(rl, '3. Schedule as cron (e.g. "0 23 * * *" = 11 PM daily)', "0 23 * * *")));
    const timeZone = String(flags.tz ?? (await ask(rl, "   Time zone", localTz)));

    const schedule = { $schema: "../../schema/schedule.schema.json", cron, timeZone };
    const sched = buildSchedule(schedule);
    if (sched.problems.length) throw new CliError(sched.problems.join("\n"));
    if (!isValidTimeZone(timeZone)) throw new CliError(`Unknown time zone ${timeZone}`);

    mkdirSync(dir, { recursive: true });
    writeJson(join(dir, FILES.target), { $schema: "../../schema/target.schema.json", scriptId });
    writeJson(join(dir, FILES.schedule), schedule);
    cpSync(join(dirOf(EXAMPLE), FILES.policy), join(dir, FILES.policy));
    log(`\nCreated ${dir}/
  ${FILES.target}    ${buildTarget({ scriptId }).problems.length ? "add your Script ID" : "ok"}
  ${FILES.policy}    2. your labels: copied from the example. Edit names, descriptions and filters.
  ${FILES.schedule}  ${sched.schedule!.description}
Then: npm run validate -- ${name}   and   npm run deploy -- ${name}`);
  } finally {
    rl?.close();
  }
}

const HELP = `QuarantineMail deployments: three inputs per deployment, in deployments/<name>/
  target.json    1. which Apps Script project   {"scriptId": "..."}
  policy.json    2. your labels and definitions (model descriptions, English filters, Gmail queries)
  schedule.json  3. when it runs                {"cron": "0 23 * * *", "timeZone": "Asia/Kolkata"}
  backfill.json  4. optional: old Inbox mail    {"cron": "0 */2 * * *", "after": "2025-12-27", "before": "2026-12-24"}

  npm run new      -- <name> [--script-id ID] [--cron EXPR] [--tz ZONE]
  npm run validate -- [name]            check all three files, show what will run
  npm run compile  -- [name] [--force]  translate English filters to Gmail queries
  npm run build    -- [name]            bundle into dist/<name>/
  npm run deploy   -- [name]            build and push with clasp
  npm run qm       -- list`;

export async function main(argv: string[]): Promise<number> {
  const { pos, flags } = parseArgs(argv);
  const [cmd, name] = pos;
  try {
    switch (cmd) {
      case "new":
        await newDeployment(name, flags);
        return 0;
      case "validate":
        return report(load(pickName(name))) ? 0 : 1;
      case "compile":
        await compile(pickName(name), flags.force === true);
        return 0;
      case "build":
        await buildCmd(pickName(name));
        return 0;
      case "deploy":
        await deploy(pickName(name));
        return 0;
      case "list": {
        const all = listDeployments();
        log(all.length ? all.join("\n") : "No deployments. npm run new -- <name>");
        return 0;
      }
      default:
        log(HELP);
        return cmd && cmd !== "help" ? 1 : 0;
    }
  } catch (e) {
    if (e instanceof CliError) {
      console.error(`\n${e.message}`);
      return 1;
    }
    throw e;
  }
}
