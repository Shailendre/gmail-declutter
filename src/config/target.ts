import { Checker } from "./check";

/**
 * target.json: which Apps Script project to push to. Input #1 of the three
 * deployment inputs. The Script ID is in the project's URL
 * (script.google.com/home/projects/<SCRIPT_ID>/edit) or Project Settings.
 */
export interface Target {
  scriptId: string;
}

const SCRIPT_ID = /^[A-Za-z0-9_-]{25,120}$/;

export function buildTarget(raw: unknown, file = "target.json"): { target: Target | null; problems: string[] } {
  const ck = new Checker(file);
  if (!ck.isObject(raw, "")) return { target: null, problems: ck.problems };
  ck.knownKeys(raw, "", ["scriptId"]);
  const id = typeof raw.scriptId === "string" ? raw.scriptId.trim() : raw.scriptId;
  if (typeof id === "string" && /PASTE|YOUR|<|>/i.test(id)) {
    ck.fail("scriptId", "is still the placeholder: paste your Apps Script project's Script ID");
  } else {
    ck.str(id, "scriptId", { pattern: SCRIPT_ID, hint: "doesn't look like a Script ID (Apps Script > Project Settings > IDs)" });
  }
  return ck.problems.length ? { target: null, problems: ck.problems } : { target: { scriptId: id as string }, problems: [] };
}
