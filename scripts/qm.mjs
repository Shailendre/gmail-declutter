// Launcher for the TypeScript CLI in src/cli (no extra runtime needed: esbuild
// is already a dev dependency). Usage: npm run qm -- help
import { build } from "esbuild";
import { pathToFileURL } from "node:url";

const out = "node_modules/.cache/quarantinemail/cli.mjs";
await build({
  entryPoints: ["src/cli/index.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node18",
  packages: "external",
  outfile: out,
  logLevel: "warning",
});
const { main } = await import(pathToFileURL(out).href);
process.exitCode = await main(process.argv.slice(2));
