import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config";
import { runTriage, StateStore, STATE_KEYS } from "../src/run";
import { FakeProvider, fakeClaude, thread } from "./fakes";

function memState(init: Record<string, string> = {}): StateStore & { data: Record<string, string> } {
  const data = { ...init };
  return { data, get: (k) => data[k] ?? null, set: (k, v) => void (data[k] = v), getAll: () => ({ ...data }) };
}

function setup() {
  const p = new FakeProvider();
  p.add(thread({ id: "junk", fromEmail: "spam@x.example", subject: "WIN" }));
  p.add(thread({ id: "unsure", fromEmail: "maybe@x.example", subject: "hmm" }));
  p.add(thread({ id: "receipt", fromEmail: "orders@store.example", subject: "Your order" }));
  p.add(thread({ id: "friend", fromEmail: "friend@mail.example", subject: "dinner?" }));
  p.add(thread({ id: "starred", fromEmail: "spam@x.example", isStarred: true }));
  p.sentTo.add("friend@mail.example");
  const claude = fakeClaude((text) => {
    if (text.includes("WIN")) return { category: "Junk", confidence: 0.95 };
    if (text.includes("hmm")) return { category: "Junk", confidence: 0.6 };
    if (text.includes("Your order")) return { category: "Receipts", confidence: 0.97 };
    return { category: "Needs-Review", confidence: 0.5 };
  });
  return { p, claude };
}

const base = (p: FakeProvider, http: any, state = memState(), dryRun = false) => ({
  provider: p,
  config: DEFAULT_CONFIG,
  dryRun,
  apiKey: "test-key",
  http,
  state,
  now: () => Date.parse("2026-12-27T18:00:00Z"),
});

describe("runTriage", () => {
  it("classifies, quarantines, protects, and never sends protected mail to the LLM", () => {
    const { p, claude } = setup();
    const report = runTriage(base(p, claude.client));

    expect(p.get("junk").labels).toContain("AI/To-Be-Reviewed-Junk");
    expect(p.get("junk").inInbox).toBe(false);
    expect(p.get("unsure").labels).toContain("AI/Needs-Review");
    expect(p.get("unsure").inInbox).toBe(true);
    expect(p.get("receipt").labels).toContain("AI/Receipts");
    expect(p.get("receipt").inInbox).toBe(true);
    for (const id of ["friend", "starred"]) {
      expect(p.get(id).labels).toEqual(["AI/Processed"]);
      expect(p.get(id).inInbox).toBe(true);
    }
    const sent = claude.requests.map((r) => r.messages[0].content).join("\n");
    expect(sent).not.toMatch(/dinner\?|friend@mail/);
    expect(claude.requests).toHaveLength(3);

    expect(report.counters.quarantined).toBe(1);
    expect(report.counters["protected.replied-to"]).toBe(1);
    expect(report.counters["protected.starred"]).toBe(1);
    expect(report.errors).toEqual([]);
    expect(p.calls.some((c) => c.startsWith("trash"))).toBe(false);
  });

  it("dry run changes nothing and does not advance state", () => {
    const { p, claude } = setup();
    const state = memState();
    const report = runTriage(base(p, claude.client, state, true));
    const mutations = p.calls.filter((c) => !c.startsWith("hasRepliedTo"));
    expect(mutations).toEqual([]);
    expect(report.decisions.length).toBe(5);
    expect(state.data[STATE_KEYS.lastRunAt]).toBeUndefined();
  });

  it("INVARIANT: trash happens only for Approve-Delete threads", () => {
    const { p, claude } = setup();
    runTriage(base(p, claude.client)); // first pass quarantines 'junk'
    expect([...p.threads.values()].some((t) => t.trashed)).toBe(false);

    p.addLabel("junk", "AI/Approve-Delete"); // user approves
    p.calls = [];
    const report = runTriage(base(p, claude.client));
    expect(p.get("junk").trashed).toBe(true);
    expect(report.counters.trashed).toBe(1);
    expect(p.calls.filter((c) => c.startsWith("trash"))).toEqual(["trash:junk"]);
    expect([...p.threads.values()].filter((t) => t.trashed).map((t) => t.id)).toEqual(["junk"]);
  });

  it("rescue restores, marks unread, keeps processed and is counted for precision", () => {
    const { p, claude } = setup();
    const state = memState();
    runTriage(base(p, claude.client, state));
    p.addLabel("junk", "AI/Rescue");
    const report = runTriage(base(p, claude.client, state));
    const t = p.get("junk");
    expect(t.inInbox).toBe(true);
    expect(t.unread).toBe(true);
    expect(t.labels).toEqual(["AI/Processed"]);
    expect(report.metrics.totalQuarantined).toBe(1);
    expect(report.metrics.totalRescued).toBe(1);
    expect(report.metrics.junkPrecisionPct).toBe(0);
  });

  it("auth errors: Needs-Review, not processed, one error, circuit breaker stops calls", () => {
    const { p } = setup();
    const claude = fakeClaude(() => ({ status: 401 }));
    const report = runTriage({ ...base(p, claude.client), config: { ...DEFAULT_CONFIG, llmBatchSize: 1 } });
    expect(claude.requests).toHaveLength(1); // stopped after the first fatal error
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toMatch(/auth \(HTTP 401\)/);
    for (const id of ["junk", "unsure", "receipt"]) {
      expect(p.get(id).labels).toEqual(["AI/Needs-Review"]);
      expect(p.get(id).inInbox).toBe(true);
    }
  });

  it("missing API key is reported and nothing is junked", () => {
    const { p, claude } = setup();
    const report = runTriage({ ...base(p, claude.client), apiKey: null });
    expect(report.errors[0]).toMatch(/ANTHROPIC_API_KEY/);
    expect(claude.requests).toHaveLength(0);
    expect(p.get("junk").labels).not.toContain("AI/To-Be-Reviewed-Junk");
  });

  it("re-classifies processed threads that got a new message", () => {
    const { p, claude } = setup();
    const state = memState();
    runTriage(base(p, claude.client, state));
    p.get("receipt").subject = "WIN big";
    p.updatedProcessed = ["receipt"];
    const report = runTriage(base(p, claude.client, state));
    expect(report.counters.reclassified).toBe(1);
    expect(p.get("receipt").labels).toContain("AI/To-Be-Reviewed-Junk");
    expect(p.get("receipt").labels).not.toContain("AI/Receipts");
  });

  it("stops at the time budget and defers the rest", () => {
    const { p, claude } = setup();
    let t = 0;
    const report = runTriage({
      ...base(p, claude.client),
      config: { ...DEFAULT_CONFIG, llmBatchSize: 1, timeBudgetMs: 1000 },
      now: () => (t += 300),
    });
    expect(report.counters.deferred).toBeGreaterThan(0);
  });
});
