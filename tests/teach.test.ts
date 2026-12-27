import { describe, expect, it } from "vitest";
import { TEST_CONFIG } from "./fixtures";
import { blockableDomain, lookupRule } from "../src/core/rules";
import { runTriage, StateStore } from "../src/core/run";
import { FakeProvider, fakeClaude, thread } from "./fakes";

const ASTRO = "mails@sales.clickastro.com";

function memState(init: Record<string, string> = {}): StateStore & { data: Record<string, string> } {
  const data = { ...init };
  return { data, get: (k) => data[k] ?? null, set: (k, v) => void (data[k] = v), getAll: () => ({ ...data }) };
}

function world() {
  const p = new FakeProvider();
  // The email from the question: landed in Needs-Review at 0.80.
  p.add(thread({ id: "rahu", fromEmail: ASTRO, subject: "Rahu Ketu Predictions", labels: ["AI/Needs-Review", "AI/Processed"] }));
  p.add(thread({ id: "astro-old", fromEmail: ASTRO, subject: "Your 2027 horoscope" })); // older, still in inbox
  p.add(thread({ id: "astro-other", fromEmail: "offers@news.clickastro.com", subject: "Kundli offer" }));
  p.add(thread({ id: "astro-filed", fromEmail: ASTRO, subject: "filed by me" }), false); // archived by user
  p.add(thread({ id: "astro-starred", fromEmail: ASTRO, subject: "keep this", isStarred: true }));
  const claude = fakeClaude(() => ({ category: "Needs-Review", confidence: 0.5 }));
  return { p, claude };
}

const deps = (p: FakeProvider, http: any, state: StateStore, dryRun = false) => ({
  provider: p, config: TEST_CONFIG, dryRun, apiKey: "k", http, state, now: () => Date.parse("2026-12-27T17:30:00Z"),
});

describe("rules helpers", () => {
  it("picks the registrable domain", () => {
    expect(blockableDomain(ASTRO)).toBe("clickastro.com");
    expect(blockableDomain("a@mail.shop.co.in")).toBe("shop.co.in");
    expect(blockableDomain("a@x.com")).toBe("x.com");
  });
  it("sender rules beat domain rules; Keep disables both", () => {
    const rules = { senders: { "a@x.com": "Promotions", "k@x.com": "Keep" }, domains: { "x.com": "Junk" } };
    expect(lookupRule(rules, "a@x.com")?.category).toBe("Promotions");
    expect(lookupRule(rules, "b@mail.x.com")?.category).toBe("Junk");
    expect(lookupRule(rules, "k@x.com")).toBeNull();
  });
});

describe("AI/Mark/Junk (sender)", () => {
  it("quarantines the marked mail, learns the rule, sweeps inbox mail from that sender", () => {
    const { p, claude } = world();
    const state = memState();
    p.addLabel("rahu", "AI/Mark/Junk");
    const report = runTriage(deps(p, claude.client, state));

    const rahu = p.get("rahu");
    expect(rahu.labels.sort()).toEqual(["AI/Processed", "AI/To-Be-Reviewed-Junk"]);
    expect(rahu.inInbox).toBe(false);
    expect(state.data["QM_RULE_S:" + ASTRO]).toBe("Junk");

    expect(p.get("astro-old").labels).toContain("AI/To-Be-Reviewed-Junk"); // swept
    expect(p.get("astro-filed").labels).toEqual([]); // archived by user: untouched
    expect(p.get("astro-starred").labels).not.toContain("AI/To-Be-Reviewed-Junk"); // guardrail wins
    expect(p.get("astro-other").labels).not.toContain("AI/To-Be-Reviewed-Junk"); // different sender
    expect(report.counters.swept).toBe(1);
    expect(report.counters.rulesLearned).toBe(1);
    expect(p.calls.some((c) => c.startsWith("trash"))).toBe(false);
  });

  it("future mail from the sender is quarantined without calling Claude", () => {
    const { p, claude } = world();
    const state = memState({ ["QM_RULE_S:" + ASTRO]: "Junk" });
    const p2 = new FakeProvider();
    p2.add(thread({ id: "new", fromEmail: ASTRO, subject: "Shani predictions" }));
    const report = runTriage(deps(p2, claude.client, state));
    expect(p2.get("new").labels).toContain("AI/To-Be-Reviewed-Junk");
    expect(claude.requests).toHaveLength(0);
    expect(report.counters["rule.Junk"]).toBe(1);
    void p;
  });
});

describe("AI/Mark/Junk-Domain", () => {
  it("blocks the whole domain incl. other senders and subdomains", () => {
    const { p, claude } = world();
    const state = memState();
    p.addLabel("rahu", "AI/Mark/Junk-Domain");
    runTriage(deps(p, claude.client, state));
    expect(state.data["QM_RULE_D:clickastro.com"]).toBe("Junk");
    expect(p.get("astro-other").labels).toContain("AI/To-Be-Reviewed-Junk");
  });

  it("refuses to block shared mail domains; blocks only the sender", () => {
    const p = new FakeProvider();
    p.add(thread({ id: "g", fromEmail: "spammer123@gmail.com", labels: ["AI/Mark/Junk-Domain"] }));
    p.add(thread({ id: "friend", fromEmail: "friend@gmail.com" }));
    const state = memState();
    const report = runTriage(deps(p, fakeClaude(() => ({ category: "Needs-Review", confidence: 0.5 })).client, state));
    expect(state.data["QM_RULE_D:gmail.com"]).toBeUndefined();
    expect(state.data["QM_RULE_S:spammer123@gmail.com"]).toBe("Junk");
    expect(p.get("friend").labels).not.toContain("AI/To-Be-Reviewed-Junk");
    expect(report.warnings.join()).toMatch(/shared mail provider/);
  });
});

describe("AI/Mark/Keep and AI/Mark/<Category>", () => {
  it("Keep restores to inbox and protects future mail, even under a domain block", () => {
    const p = new FakeProvider();
    p.add(thread({ id: "q", fromEmail: "astrologer@clickastro.com", labels: ["AI/To-Be-Reviewed-Junk", "AI/Processed", "AI/Mark/Keep"] }), false);
    const state = memState({ "QM_RULE_D:clickastro.com": "Junk" });
    const claude = fakeClaude(() => ({ category: "Junk", confidence: 0.99 }));
    runTriage(deps(p, claude.client, state));
    expect(p.get("q").inInbox).toBe(true);
    expect(p.get("q").labels).toEqual(["AI/Processed"]);
    expect(state.data["QM_RULE_S:astrologer@clickastro.com"]).toBe("Keep");

    p.add(thread({ id: "next", fromEmail: "astrologer@clickastro.com", subject: "reply" }));
    const r2 = runTriage(deps(p, claude.client, state));
    expect(p.get("next").labels).toEqual(["AI/Processed"]);
    expect(r2.counters["protected.learned-keep"]).toBe(1);
    expect(claude.requests).toHaveLength(0);
  });

  it("Mark/Promotions re-files the thread and its sender's inbox mail", () => {
    const { p, claude } = world();
    const state = memState();
    p.addLabel("rahu", "AI/Mark/Promotions");
    runTriage(deps(p, claude.client, state));
    expect(p.get("rahu").labels.sort()).toEqual(["AI/Processed", "AI/Promotions"]);
    expect(p.get("rahu").inInbox).toBe(false); // Promotions archives
    expect(p.get("astro-old").labels).toContain("AI/Promotions");
    expect(state.data["QM_RULE_S:" + ASTRO]).toBe("Promotions");
  });

  it("re-filing into a non-archived category moves quarantined mail back to the inbox", () => {
    const p = new FakeProvider();
    p.add(thread({ id: "r", fromEmail: "orders@shop.example", labels: ["AI/To-Be-Reviewed-Junk", "AI/Processed", "AI/Mark/Receipts"] }), false);
    runTriage(deps(p, fakeClaude(() => ({ category: "Junk", confidence: 1 })).client, memState()));
    expect(p.get("r").inInbox).toBe(true);
    expect(p.get("r").labels.sort()).toEqual(["AI/Processed", "AI/Receipts"]);
  });

  it("Keep wins when a thread carries several marks", () => {
    const p = new FakeProvider();
    p.add(thread({ id: "m", fromEmail: "x@y.example", labels: ["AI/Mark/Junk", "AI/Mark/Keep"] }));
    const state = memState();
    const report = runTriage(deps(p, fakeClaude(() => ({ category: "Junk", confidence: 1 })).client, state));
    expect(state.data["QM_RULE_S:x@y.example"]).toBe("Keep");
    expect(p.get("m").labels).toEqual(["AI/Processed"]);
    expect(report.warnings.join()).toMatch(/several AI\/Mark labels/);
  });
});

describe("teaching in dry run", () => {
  it("changes nothing and stores no rules", () => {
    const { p, claude } = world();
    p.addLabel("rahu", "AI/Mark/Junk");
    p.calls = [];
    const state = memState();
    const report = runTriage(deps(p, claude.client, state, true));
    expect(p.calls.filter((c) => !c.startsWith("hasRepliedTo"))).toEqual([]);
    expect(Object.keys(state.data)).toEqual([]);
    expect(report.counters.rulesLearned).toBe(1); // reported as "would learn"
  });
});
