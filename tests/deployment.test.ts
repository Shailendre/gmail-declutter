import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compileFilters, mergeIntoLock } from "../src/cli/compile";
import { isReady, resolveDeployment } from "../src/config/deployment";
import { lockedQuery, parseCompilerOutput } from "../src/config/filterCompiler";
import { checkGmailQuery } from "../src/config/gmailQuery";
import { buildConfig } from "../src/config/policy";
import { buildSchedule, parseCron } from "../src/config/schedule";
import { buildTarget } from "../src/config/target";
import { buildRequest, verdictSchema } from "../src/core/classifier";
import { runTriage, StateStore } from "../src/core/run";
import { JUNK, llmCategories, NEEDS_REVIEW } from "../src/core/types";
import { FakeProvider, fakeClaude, thread } from "./fakes";
import { configWith, TEST_POLICY } from "./fixtures";

const SCRIPT_ID = "1W8abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ";
const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));

describe("input 1: target.json", () => {
  it("accepts a Script ID and rejects the placeholder or junk", () => {
    expect(buildTarget({ scriptId: SCRIPT_ID }).target?.scriptId).toBe(SCRIPT_ID);
    expect(buildTarget({ scriptId: "PASTE_SCRIPT_ID_HERE" }).problems.join()).toMatch(/placeholder/);
    expect(buildTarget({ scriptId: "abc" }).problems.join()).toMatch(/Script ID/);
    expect(buildTarget({ scriptId: SCRIPT_ID, scriptID: "x" }).problems.join()).toMatch(/scriptID.*not a known setting/);
  });
});

describe("input 3: schedule.json (cron subset)", () => {
  it("daily, several times a day, weekly, hourly and aliases", () => {
    expect(parseCron("0 23 * * *")).toMatchObject({ triggers: [{ kind: "daily", hour: 23, minute: 0 }] });
    expect(parseCron("30 7,19 * * *")).toMatchObject({ triggers: [{ hour: 7, minute: 30 }, { hour: 19, minute: 30 }] });
    const wk = parseCron("0 9 * * MON-FRI");
    expect("triggers" in wk && wk.triggers.map((t: any) => t.weekday)).toEqual([1, 2, 3, 4, 5]);
    expect(parseCron("0 */4 * * *")).toMatchObject({ triggers: [{ kind: "hourly", every: 4 }] });
    expect(parseCron("@daily")).toMatchObject({ triggers: [{ kind: "daily", hour: 0 }] });
    expect(parseCron("0 9 * * 7")).toMatchObject({ triggers: [{ kind: "weekly", weekday: 0 }] });
  });
  it("explains what Apps Script can't do", () => {
    expect(parseCron("0 9 1 * *")).toMatchObject({ error: expect.stringMatching(/day-of-month/) });
    expect(parseCron("0 */5 * * *")).toMatchObject({ error: expect.stringMatching(/1, 2, 4, 6, 8, 12/) });
    expect(parseCron("*/15 * * * *")).toMatchObject({ error: expect.stringMatching(/minute/) });
    expect(parseCron("0 0-23 * * MON-FRI")).toMatchObject({ error: expect.stringMatching(/triggers/) });
    expect(parseCron("0 23 * *")).toMatchObject({ error: expect.stringMatching(/5 fields/) });
    expect(parseCron("15 * * * *")).toMatchObject({ warnings: [expect.stringMatching(/minute is ignored/)] });
  });
  it("validates the time zone and describes the schedule", () => {
    const ok = buildSchedule({ cron: "0 23 * * *", timeZone: "Asia/Kolkata" });
    expect(ok.schedule?.description).toBe("every day at 23:00 (within ~15 min), Asia/Kolkata");
    expect(buildSchedule({ cron: "0 23 * * *", timeZone: "IST" }).problems.join()).toMatch(/IANA/);
    expect(buildSchedule({ cron: "0 23 * * *" }).problems.join()).toMatch(/timeZone must be a string/);
  });
});

describe("input 2: policy.json", () => {
  it("builds the engine config: prefix, reserved categories, engine labels", () => {
    const r = buildConfig({ labelPrefix: "Bots/QM/", labels: [{ name: "Bills", description: "Utility and phone bills." }] });
    expect(r.problems).toEqual([]);
    const c = r.config!;
    expect(c.categories.map((x) => x.label)).toEqual(["Bots/QM/Bills", "Bots/QM/Needs-Review", "Bots/QM/To-Be-Reviewed-Junk"]);
    expect(c.labels).toEqual({
      processed: "Bots/QM/Processed",
      approveDelete: "Bots/QM/Approve-Delete",
      rescue: "Bots/QM/Rescue",
      markPrefix: "Bots/QM/Mark/",
      expiring: "Bots/QM/Expiring-Soon",
    });
    expect(c.categories.find((x) => x.key === JUNK)!.archive).toBe(true);
  });
  it("works with an empty label list (just quarantine + review)", () => {
    expect(buildConfig({ labels: [] }).config!.categories.map((x) => x.key)).toEqual([NEEDS_REVIEW, JUNK]);
  });
  it("reports typos, reserved names, duplicates and missing definitions with paths", () => {
    const r = buildConfig({
      labels: [
        { name: "Receipts", descripton: "typo" },
        { name: "Keep", description: "collides with AI/Mark/Keep" },
        { name: "Bills", description: "Utility bills here." },
        { name: "bills", description: "Duplicate, other case." },
        { name: "Nothing" },
        { name: "Both", filter: "from amazon", gmailQuery: "from:amazon.in" },
        { name: "Bad/Name", description: "has a slash in it" },
      ],
      junk: { threshold: 1.5 },
      allowlist: ["not-an-address"],
      guardrail: {},
    });
    const all = r.problems.join("\n");
    expect(r.config).toBeNull();
    expect(all).toMatch(/labels\[0\] \("Receipts"\)\.descripton is not a known setting/);
    expect(all).toMatch(/"Keep" is reserved/);
    expect(all).toMatch(/"bills" is defined twice/);
    expect(all).toMatch(/labels\[4\] \("Nothing"\) needs at least one of/);
    expect(all).toMatch(/has both "filter" and "gmailQuery"/);
    expect(all).toMatch(/labels\[6\]\.name must be 1-40 characters/);
    expect(all).toMatch(/junk\.threshold must be/);
    expect(all).toMatch(/allowlist\[0\]/);
    expect(all).toMatch(/guardrail is not a known setting/);
  });
  it("filter-only labels are never offered to the model", () => {
    const c = configWith({
      labels: [...TEST_POLICY.labels, { name: "OTP", gmailQuery: 'subject:(OTP OR "verification code")', archive: true }],
    });
    expect(llmCategories(c).map((x) => x.key)).not.toContain("OTP");
    expect((verdictSchema(c).properties.category as any).enum).not.toContain("OTP");
    expect(JSON.parse(buildRequest(c, "k", "x").payload!).system).not.toMatch(/OTP/);
  });
  it("rejects Gmail queries that fight the engine's scope", () => {
    expect(checkGmailQuery("from:(swiggy.in OR zomato.com) subject:(order)")).toBeNull();
    expect(checkGmailQuery("in:anywhere from:x.com")).toMatch(/in:anywhere/);
    expect(checkGmailQuery("from:x.com older_than:1y")).toMatch(/older_than/);
    expect(checkGmailQuery("from:(x.com")).toMatch(/unclosed/);
    expect(checkGmailQuery('subject:"a')).toMatch(/quote/);
  });
});

describe("English filters -> Gmail queries (compiled at deploy time)", () => {
  const policy = {
    labels: [{ name: "Food", description: "Food delivery mail.", filter: "Orders from Swiggy or Zomato" }],
  };
  it("is pending until compiled, then resolved from the lock; stale when the English changes", () => {
    const files = { target: { scriptId: SCRIPT_ID }, policy, schedule: { cron: "0 23 * * *", timeZone: "Etc/UTC" } };
    const before = resolveDeployment("t", files);
    expect(before.pending).toEqual([{ key: "Food", filter: "Orders from Swiggy or Zomato", description: "Food delivery mail." }]);
    expect(isReady(before)).toBe(false);

    const lock = mergeIntoLock(
      before.lock,
      [{ key: "Food", filter: "Orders from Swiggy or Zomato", gmailQuery: "from:(swiggy.in OR zomato.com)", explanation: "x" }],
      "claude-opus-5-5",
      new Set(["Food"]),
    );
    const after = resolveDeployment("t", { ...files, lock });
    expect(isReady(after)).toBe(true);
    const food = after.config!.categories.find((c) => c.key === "Food")!;
    expect(food).toMatchObject({ query: "from:(swiggy.in OR zomato.com)", querySource: "filter" });

    expect(lockedQuery(lock, "Food", "  Orders  from Swiggy or Zomato ")).toBeDefined(); // whitespace-insensitive
    expect(lockedQuery(lock, "Food", "Orders from Swiggy, Zomato or Dunzo")).toBeUndefined();
  });
  it("validates the model's output", () => {
    expect(parseCompilerOutput('{"gmailQuery":"from:x.com","explanation":"ok"}')).toEqual({ gmailQuery: "from:x.com", explanation: "ok" });
    expect(parseCompilerOutput('{"gmailQuery":"","explanation":"cannot"}')).toMatchObject({ error: expect.stringMatching(/cannot/) });
    expect(parseCompilerOutput('{"gmailQuery":"in:anywhere x","explanation":"e"}')).toMatchObject({ error: expect.stringMatching(/in:anywhere/) });
    expect(parseCompilerOutput("nope")).toMatchObject({ error: expect.any(String) });
  });
  it("sends only the rule and label definition, with structured output and refusal fallback", async () => {
    const sent: any[] = [];
    const client = {
      beta: {
        messages: {
          create: async (body: any) => {
            sent.push(body);
            return {
              stop_reason: "end_turn",
              content: [{ type: "text", text: '{"gmailQuery":"from:(swiggy.in OR zomato.com)","explanation":"Swiggy and Zomato domains."}' }],
            };
          },
        },
      },
    } as any;
    const out = await compileFilters([{ key: "Food", filter: "Orders from Swiggy or Zomato" }], "AI/", "claude-opus-5-5", client);
    expect(out[0].gmailQuery).toBe("from:(swiggy.in OR zomato.com)");
    expect(sent[0].output_config.format.type).toBe("json_schema");
    expect(sent[0].fallbacks).toBe("default");
    expect(sent[0].messages[0].content).toContain("<filter_rule>\nOrders from Swiggy or Zomato\n</filter_rule>");
  });
});

describe("policy filters at run time", () => {
  const mem = (): StateStore => {
    const data: Record<string, string> = {};
    return { get: (k) => data[k] ?? null, set: (k, v) => void (data[k] = v), getAll: () => ({ ...data }) };
  };
  const c = configWith({
    labels: [
      { name: "Food", description: "Food delivery.", gmailQuery: "from:(swiggy.in)" },
      ...TEST_POLICY.labels,
      { name: "Shops", gmailQuery: "from:(shop.example)", archive: true },
    ],
  });

  it("labels filter matches without calling the model; guardrails still win; first label wins", () => {
    const p = new FakeProvider();
    p.add(thread({ id: "f1", fromEmail: "orders@swiggy.in" }));
    p.add(thread({ id: "f2", fromEmail: "orders@swiggy.in", isStarred: true }));
    p.add(thread({ id: "s1", fromEmail: "promo@shop.example" }));
    p.add(thread({ id: "x1", fromEmail: "news@other.example" }));
    p.searchResults.set("from:(swiggy.in)", ["f1", "f2", "s1"]); // s1 also matches Food: Food is listed first
    p.searchResults.set("from:(shop.example)", ["s1"]);
    const claude = fakeClaude(() => ({ category: "Newsletters", confidence: 0.9 }));
    const r = runTriage({ provider: p, config: c, dryRun: false, apiKey: "k", http: claude.client, state: mem(), now: () => 0 });

    expect(p.get("f1").labels).toContain("AI/Food");
    expect(p.get("f2").labels).not.toContain("AI/Food"); // starred = protected
    expect(p.get("s1").labels).toContain("AI/Food");
    expect(claude.requests).toHaveLength(1); // only x1 reached the model
    expect(r.counters["filter.Food"]).toBe(2);
    expect(p.searches[0]).toBe("in:inbox newer_than:2d (from:(swiggy.in))");
  });

  it("a failing filter query is reported and the mail falls through to the model", () => {
    const bad = configWith({ labels: [{ name: "Broken", description: "Broken filter.", gmailQuery: "THROW" }] });
    const p = new FakeProvider();
    p.add(thread({ id: "a" }));
    p.searchResults.set("THROW", []);
    const claude = fakeClaude(() => ({ category: NEEDS_REVIEW, confidence: 0.9 }));
    const r = runTriage({ provider: p, config: bad, dryRun: false, apiKey: "k", http: claude.client, state: mem(), now: () => 0 });
    expect(r.errors.join()).toMatch(/policy filter for Broken failed/);
    expect(claude.requests).toHaveLength(1);
  });
});

describe("the shipped example deployment", () => {
  it("is valid apart from the Script ID placeholder and its uncompiled English filter", () => {
    const d = resolveDeployment("example", {
      target: json("deployments/example/target.json"),
      policy: json("deployments/example/policy.json"),
      schedule: json("deployments/example/schedule.json"),
    });
    expect(d.problems).toEqual(["target.json: scriptId is still the placeholder: paste your Apps Script project's Script ID"]);
    expect(d.pending.map((p) => p.key)).toEqual(["Receipts"]);
    expect(d.config!.categories.find((c) => c.key === "Social")!.querySource).toBe("gmailQuery");
    expect(d.schedule!.triggers).toEqual([{ kind: "daily", hour: 23, minute: 0 }]);
  });
});
