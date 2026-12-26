// Builds with an account's config and pushes it with clasp.
// Usage: npm run deploy -- <accountName>
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { buildBundle } from "./build.mjs";

const name = process.argv[2];
if (!name) {
  console.error("Usage: npm run deploy -- <accountName>  (see accounts/example/account.json)");
  process.exit(1);
}
const account = JSON.parse(readFileSync(`accounts/${name}/account.json`, "utf8"));
if (!account.scriptId || account.scriptId.startsWith("PASTE")) {
  console.error(`accounts/${name}/account.json has no scriptId`);
  process.exit(1);
}
await buildBundle(name);
writeFileSync("dist/.clasp.json", JSON.stringify({ scriptId: account.scriptId, rootDir: "." }, null, 2));
// Each account is a different Google login: `npx clasp login` as that account first.
execFileSync("npx", ["clasp", "push", "--force"], { cwd: "dist", stdio: "inherit" });
console.log(`Pushed to ${name}. In the Apps Script editor run setup() once.`);
