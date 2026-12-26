import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, mergeConfig, validateConfig } from "../src/config";
import { checkProtection, isAllowlisted } from "../src/guardrails";
import { buildLlmInput, compactText, parseEmailAddress } from "../src/extract";
import { buildRequest, parseResponse } from "../src/classifier";
import { planForError, planForProtected, planForVerdict, resolveCategory } from "../src/policy";
import { planReviewActions } from "../src/actions";
import { thread } from "./fakes";

const c = DEFAULT_CONFIG;
const noCtx = { contacts: new Set<string>(), hasRepliedTo: () => false };

describe("config", () => {
  it("defaults are valid", () => expect(validateConfig(c)).toEqual([]));
  it("rejects missing Junk / Needs-Review and non-AI labels", () => {
    const bad = mergeConfig(c, { categories: [{ key: "X", label: "X", description: "", archive: false }] });
    const problems = validateConfig(bad);
    expect(problems.join()).toMatch(/Junk/);
    expect(problems.join()).toMatch(/Needs-Review/);
    expect(problems.join()).toMatch(/must start with "AI\/"/);
  });
  it("merges labels shallowly", () => {
    expect(mergeConfig(c, { labels: { rescue: "AI/Save" } as any }).labels.processed).toBe("AI/Processed");
  });
});

describe("guardrails", () => {
  it("allowlist matches exact address and domain/subdomains", () => {
    expect(isAllowlisted("a@bank.com", ["@bank.com"])).toBe(true);
    expect(isAllowlisted("a@mail.bank.com", ["@bank.com"])).toBe(true);
    expect(isAllowlisted("a@notbank.com", ["@bank.com"])).toBe(false);
    expect(isAllowlisted("Boss@Work.com", ["boss@work.com"])).toBe(true);
  });
  it("protects starred, important, user-labelled, contacts, replied-to", () => {
    expect(checkProtection(thread({ id: "1", isStarred: true }), c, noCtx)).toBe("starred");
    expect(checkProtection(thread({ id: "1", isImportant: true }), c, noCtx)).toBe("important");
    expect(checkProtection(thread({ id: "1", labels: ["Taxes/2026"] }), c, noCtx)).toBe("user-label");
    expect(checkProtection(thread({ id: "1" }), c, { contacts: new Set(["promo@shop.example"]), hasRepliedTo: () => false })).toBe("contact");
    expect(checkProtection(thread({ id: "1" }), c, { contacts: null, hasRepliedTo: () => true })).toBe("replied-to");
  });
  it("AI/* labels do not count as user labels", () => {
    expect(checkProtection(thread({ id: "1", labels: ["AI/Processed", "AI/Newsletters"] }), c, noCtx)).toBeNull();
  });
  it("important protection can be turned off", () => {
    expect(checkProtection(thread({ id: "1", isImportant: true }), { ...c, protectImportant: false }, noCtx)).toBeNull();
  });
});

describe("extract", () => {
  it("parses addresses", () => {
    expect(parseEmailAddress('"Shop" <Promo@Shop.Example>')).toBe("promo@shop.example");
    expect(parseEmailAddress("a@b.co")).toBe("a@b.co");
  });
  it("compacts, strips links and quotes, truncates", () => {
    const out = compactText("Hi\n> quoted\nsee https://x.y/z  now " + "a".repeat(600), 50);
    expect(out).not.toMatch(/quoted|https/);
    expect(out.length).toBe(51);
  });
  it("only sends the allowed fields", () => {
    const text = buildLlmInput(thread({ id: "1", listUnsubscribe: "<mailto:x>", listId: "list.shop" }), 500);
    expect(text.split("\n").map((l) => l.split(":")[0])).toEqual(["From", "Subject", "Has-List-Unsubscribe", "List-Id", "Snippet"]);
  });
});

describe("classifier", () => {
  it("builds a structured-output request with the category enum", () => {
    const req = buildRequest(c, "k", "email");
    const body = JSON.parse(req.payload);
    expect(req.headers["x-api-key"]).toBe("k");
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body.output_config.format.type).toBe("json_schema");
    expect(body.output_config.format.schema.properties.category.enum).toContain("Junk");
    expect(body.messages[0].content).toContain("<email>");
  });
  const ok = (text: string, extra = {}) => ({
    status: 200,
    body: JSON.stringify({ stop_reason: "end_turn", content: [{ type: "text", text }], usage: {}, ...extra }),
  });
  it("parses a valid verdict and clamps confidence", () => {
    const r = parseResponse(ok('{"category":"Junk","confidence":1.4,"reason":"x"}'), c);
    expect(r.ok && r.verdict.confidence).toBe(1);
  });
  it("maps HTTP statuses to error kinds", () => {
    const kind = (status: number) => {
      const r = parseResponse({ status, body: "{}" }, c);
      return r.ok ? null : r.error.kind;
    };
    expect([401, 403, 404, 400, 429, 500, 529].map(kind)).toEqual([
      "auth", "auth", "not_found", "bad_request", "rate_limited", "server", "server",
    ]);
  });
  it("treats refusal, truncation, bad JSON and unknown categories as errors", () => {
    expect(parseResponse(ok("{}", { stop_reason: "refusal" }), c).ok).toBe(false);
    expect(parseResponse(ok("{}", { stop_reason: "max_tokens" }), c).ok).toBe(false);
    expect(parseResponse(ok("not json"), c).ok).toBe(false);
    expect(parseResponse(ok('{"category":"Spam","confidence":0.9,"reason":""}'), c).ok).toBe(false);
  });
});

describe("policy", () => {
  const t = thread({ id: "t1" });
  it("quarantines confident junk and archives it", () => {
    const d = planForVerdict(t, { category: "Junk", confidence: 0.9, reason: "" }, c);
    expect(d.category).toBe("Junk");
    expect(d.ops).toContainEqual({ type: "addLabel", threadId: "t1", label: "AI/To-Be-Reviewed-Junk" });
    expect(d.ops).toContainEqual({ type: "archive", threadId: "t1" });
    expect(d.ops).toContainEqual({ type: "addLabel", threadId: "t1", label: "AI/Processed" });
  });
  it("low-confidence junk goes to Needs-Review and stays in inbox", () => {
    const d = planForVerdict(t, { category: "Junk", confidence: 0.84, reason: "" }, c);
    expect(d.category).toBe("Needs-Review");
    expect(d.ops.some((o) => o.type === "archive")).toBe(false);
  });
  it("low-confidence category goes to Needs-Review", () => {
    expect(resolveCategory({ category: "Promotions", confidence: 0.5, reason: "" }, c).key).toBe("Needs-Review");
  });
  it("respects per-category archive flag", () => {
    expect(planForVerdict(t, { category: "Receipts", confidence: 0.95, reason: "" }, c).ops.some((o) => o.type === "archive")).toBe(false);
    expect(planForVerdict(t, { category: "Newsletters", confidence: 0.95, reason: "" }, c).ops.some((o) => o.type === "archive")).toBe(true);
  });
  it("removes previous category labels on re-classification", () => {
    const old = thread({ id: "t2", labels: ["AI/Processed", "AI/Newsletters"] });
    const d = planForVerdict(old, { category: "Receipts", confidence: 0.95, reason: "" }, c);
    expect(d.ops).toContainEqual({ type: "removeLabel", threadId: "t2", label: "AI/Newsletters" });
    expect(d.ops).not.toContainEqual({ type: "addLabel", threadId: "t2", label: "AI/Processed" });
  });
  it("errors label Needs-Review but do not mark processed (retry next run)", () => {
    const d = planForError(t, c, "boom");
    expect(d.ops).toEqual([{ type: "addLabel", threadId: "t1", label: "AI/Needs-Review" }]);
  });
  it("protected threads only get AI/Processed", () => {
    expect(planForProtected(t, c, "starred").ops).toEqual([{ type: "addLabel", threadId: "t1", label: "AI/Processed" }]);
  });
  it("INVARIANT: no verdict ever yields a trash op", () => {
    for (const cat of c.categories.map((x) => x.key).concat("Bogus")) {
      for (const confidence of [0, 0.5, 0.85, 1]) {
        const d = planForVerdict(t, { category: cat, confidence, reason: "" }, c);
        expect(d.ops.some((o) => o.type === "trash")).toBe(false);
      }
    }
  });
});

describe("review actions", () => {
  it("trashes only threads carrying Approve-Delete", () => {
    const a = thread({ id: "a", labels: ["AI/To-Be-Reviewed-Junk", "AI/Approve-Delete"] });
    const sneaky = thread({ id: "s", labels: ["AI/To-Be-Reviewed-Junk"] });
    const plan = planReviewActions([a, sneaky], [], c);
    expect(plan.ops.filter((o) => o.type === "trash").map((o) => o.threadId)).toEqual(["a"]);
  });
  it("rescue restores to inbox, marks unread, keeps AI/Processed", () => {
    const r = thread({ id: "r", labels: ["AI/To-Be-Reviewed-Junk", "AI/Rescue", "AI/Processed"] });
    const plan = planReviewActions([], [r], c);
    expect(plan.ops).toEqual([
      { type: "moveToInbox", threadId: "r" },
      { type: "markUnread", threadId: "r" },
      { type: "removeLabel", threadId: "r", label: "AI/To-Be-Reviewed-Junk" },
      { type: "removeLabel", threadId: "r", label: "AI/Rescue" },
    ]);
  });
  it("rescue wins over approve-delete", () => {
    const both = thread({ id: "b", labels: ["AI/Rescue", "AI/Approve-Delete"] });
    const plan = planReviewActions([both], [both], c);
    expect(plan.ops.some((o) => o.type === "trash")).toBe(false);
    expect(plan.conflicts).toEqual(["b"]);
  });
});
