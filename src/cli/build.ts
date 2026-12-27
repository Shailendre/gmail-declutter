import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ResolvedDeployment } from "../config/deployment";
import { ENTRY_POINTS } from "../gas/entryPoints";
import { writeJson } from "./files";

export function distDir(name: string) {
  return join("dist", name);
}

/**
 * Bundles the engine into dist/<name>/ for one deployment:
 *   Code.js          engine + this deployment's policy and schedule baked in
 *   appsscript.json  manifest template + schedule.json's time zone
 *   .clasp.json      target.json's scriptId
 */
export async function buildBundle(d: ResolvedDeployment): Promise<string> {
  if (!d.config || !d.schedule || !d.scriptId) throw new Error("deployment is not valid; run validate");
  const out = distDir(d.name);
  mkdirSync(out, { recursive: true });
  // Apps Script only sees top-level function declarations, so expose stubs.
  const footer = ENTRY_POINTS.map((n) => `function ${n}() { return __QM.${n}(); }`).join("\n");
  await build({
    entryPoints: ["src/gas/main.ts"],
    bundle: true,
    format: "iife",
    globalName: "__QM",
    target: "es2019",
    outfile: join(out, "Code.js"),
    define: {
      __QM_CONFIG__: JSON.stringify(d.config),
      __QM_SCHEDULE__: JSON.stringify(d.schedule),
      __QM_BACKFILL__: JSON.stringify(d.backfill),
    },
    footer: { js: footer },
    logLevel: "warning",
  });
  const manifest = JSON.parse(readFileSync("src/gas/appsscript.json", "utf8"));
  writeFileSync(join(out, "appsscript.json"), JSON.stringify({ timeZone: d.schedule.timeZone, ...manifest }, null, 2) + "\n");
  writeJson(join(out, ".clasp.json"), { scriptId: d.scriptId, rootDir: "." });
  return out;
}
