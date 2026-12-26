// Bundles src/ into dist/Code.js for Apps Script.
// Usage: node scripts/build.mjs [accountName]
// Account overrides from accounts/<name>/account.json are baked in as __ACCOUNT_CONFIG__.
import { build } from "esbuild";
import { copyFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";

const ENTRY_POINTS = ["runDaily", "setup", "goLive", "goDry", "status", "listRules"];

export async function buildBundle(accountName) {
  let overrides = {};
  if (accountName) {
    const path = `accounts/${accountName}/account.json`;
    if (!existsSync(path)) throw new Error(`Missing ${path}`);
    overrides = JSON.parse(readFileSync(path, "utf8")).config ?? {};
  }
  mkdirSync("dist", { recursive: true });
  // Apps Script only sees top-level function declarations, so expose stubs.
  const footer = ENTRY_POINTS.map((n) => `function ${n}() { return __QM.${n}(); }`).join("\n");
  await build({
    entryPoints: ["src/main.ts"],
    bundle: true,
    format: "iife",
    globalName: "__QM",
    target: "es2019",
    outfile: "dist/Code.js",
    define: { __ACCOUNT_CONFIG__: JSON.stringify(overrides) },
    footer: { js: footer },
    logLevel: "info",
  });
  copyFileSync("appsscript.json", "dist/appsscript.json");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await buildBundle(process.argv[2]);
}
