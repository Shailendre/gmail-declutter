import { describe, expect, it } from "vitest";
import { buildBackfill, zonedMidnightEpoch } from "../src/config/backfill";
import { resolveDeployment } from "../src/config/deployment";
import { BF_KEYS, runBackfillStep } from "../src/core/backfill";
import { StateStore } from "../src/core/run";
import { costPerThreadUsd, tokenCostUsd } from "../src/core/cost";
import { FakeProvider, fakeAnthropic, thread } from "./fakes";
import { TEST_CONFIG } from "./fixtures";

const NOW = Date.parse("2026-12-27T08:00:00Z");
const at = (d: string) => new Date(`${d}T10:00:00Z`);

function mem(init: Record<string, string> = {}): StateStore & { data: Record<string, string> } {
  const data = { ...init };
  return { data, get: (k) => data[k] ?? null, set: (k, v) => void (data[k] = v), getAll: () => ({ ...data }) };
}

function profile(over: Record<string, unknown> = {}) {
  const r = buildBackfill(
    { cron: "0 */2 * * *", after: "2026-01-01", before: "2026-12-01", chunkDays: 30, ...over },
    "Etc/UTC",
    { today: "2026-12-27" },
  );
  if (!r.backfill) throw new Error(r.problems.join("\n"));
  return r.backfill;
}

function mailbox() {
  const p = new FakeProvider();
  p.add(thread({ id: "nov", lastMessageDate: at("2026-11-20") }));
  p.add(thread({ id: "oct", lastMessageDate: at("2026-10-05"), fromEmail: "deals@spam.example", subject: "spam" }));
  p.add(thread({ id: "jun", lastMessageDate: at("2026-06-15") }));
  p.add(thread({ id: "feb", lastMessageDate: at("2026-02-01") }));
  p.add(thread({ id: "starred", lastMessageDate: at("2026-09-01"), isStarred: true }));
  p.add(thread({ id: "ruled", lastMessageDate: at("2026-08-01"), fromEmail: "x@blocked.example" }));
  p.add(thread({ id: "done-already", lastMessageDate: at("2026-07-01"), labels: ["AI/Processed"] }));
  p.add(thread({ id: "archived", lastMessageDate: at("2026-05-01") }), false); // not in Inbox
  p.add(thread({ id: "too-old", lastMessageDate: at("2025-12-15") }));
  p.add(thread({ id: "recent", lastMessageDate: at("2026-12-25") })); // realtime's job
  return p;
}
const answer = (text: string) => (text.includes("spam") ? { category: "Junk", confidence: 0.95 } : { category: "Promotions", confidence: 0.9 });
const rules = () => ({ "QM_RULE_D:blocked.example": "Junk" });

function step(p: FakeProvider, state: StateStore, api: ReturnType<typeof fakeAnthropic>, b = profile(), dryRun = false, now = NOW) {
  return runBackfillStep({ provider: p, config: TEST_CONFIG, backfill: b, dryRun, apiKey: "k", http: api.client as any, state, now: () => now });
}

describe("backfill.json", () => {
  it("reads dates as local midnight in the deployment time zone", () => {
    expect(zonedMidnightEpoch("2026-01-01", "Asia/Kolkata")).toBe(Date.UTC(2025, 11, 31, 18, 30) / 1000);
    expect(zonedMidnightEpoch("2026-07-01", "America/New_York")).toBe(Date.UTC(2026, 6, 1, 4) / 1000);
    const b = profile();
    expect(b).toMatchObject({ llm: "batch", maxThreadsPerRun: 300, previewSize: 25, timeZone: "Etc/UTC", triggers: [{ kind: "hourly", every: 2 }] });
  });
  it("explains bad input", () => {
    const r = buildBackfill(
      { cron: "0 0-23 * * *", after: "2026-02-30", before: "2026-01-01", llm: "cheap", chunk: 5 },
      "Etc/UTC",
    );
    const all = r.problems.join("\n");
    expect(all).toMatch(/cron needs 24 triggers|this needs 24 triggers/);
    expect(all).toMatch(/after "2026-02-30" must be a real date/);
    expect(all).toMatch(/llm "batch"/);
    expect(all).toMatch(/chunk is not a known setting/);
    expect(buildBackfill({ cron: "@daily", after: "2026-05-01", before: "2026-04-01" }, "Etc/UTC").problems.join()).toMatch(/earlier than before/);
  });
  it("warns when the range reaches into realtime's window, and is optional in a deployment", () => {
    const r = buildBackfill({ cron: "@hourly", after: "2026-01-01", before: "2026-12-27" }, "Etc/UTC", { today: "2026-12-27", lookbackDays: 2 });
    expect(r.warnings.join()).toMatch(/overlaps realtime/);
    const files = {
      target: { scriptId: "1W8abcdefghijklmnopqrstuvwxyz0123456789ABCD" },
      policy: { labels: [] },
      schedule: { cron: "0 23 * * *", timeZone: "Asia/Kolkata" },
    };
    expect(resolveDeployment("t", files).backfill).toBeNull();
    const withBf = resolveDeployment("t", { ...files, backfill: { cron: "0 */2 * * *", after: "2025-12-27", before: "2026-12-24" } });
    expect(withBf.problems).toEqual([]);
    expect(withBf.backfill!.afterEpoch).toBe(zonedMidnightEpoch("2025-12-27", "Asia/Kolkata"));
  });
});

describe("backfill run (Message Batches, the default)", () => {
  it("files deterministic mail at once, submits the rest as a batch, applies results on a later run", () => {
    const p = mailbox();
    const state = mem(rules());
    const api = fakeAnthropic(answer);

    const r1 = step(p, state, api);
    expect(p.get("starred").labels).toEqual(["AI/Processed"]); // protected: guardrails first
    expect(p.get("ruled").labels).toContain("AI/To-Be-Reviewed-Junk"); // learned rule, no Claude
    expect(r1.counters.batchSubmitted).toBe(4); // nov, oct, jun, feb gathered across chunks into one batch
    expect(api.state.syncRequests).toBe(0);
    expect(p.get("nov").labels).toEqual([]); // waiting for results
    expect(JSON.parse(state.data[BF_KEYS.pending]).threadIds.sort()).toEqual(["feb", "jun", "nov", "oct"]);
    expect(r1.done).toBe(false); // not done while results are outstanding

    const r2 = step(p, state, api); // batch still running
    expect(r2.counters.waitingForBatch).toBe(4);
    expect(p.get("nov").labels).toEqual([]);

    api.state.status = "ended";
    step(p, state, api);
    expect(p.get("nov").labels).toEqual(expect.arrayContaining(["AI/Promotions", "AI/Processed"]));
    expect(p.get("nov").inInbox).toBe(false); // Promotions archives, same as realtime
    expect(p.get("oct").labels).toContain("AI/To-Be-Reviewed-Junk");
    expect(api.state.batches.size).toBe(1);
  });

  it("an auth error on submit loses nothing: the same chunks are searched again", () => {
    const p = mailbox();
    const state = mem(rules());
    const api = fakeAnthropic(answer);
    const failing = (reqs: any[]) => reqs.map(() => ({ status: 401, body: '{"error":{"message":"invalid x-api-key"}}' }));
    const r = runBackfillStep({ provider: p, config: TEST_CONFIG, backfill: profile(), dryRun: false, apiKey: "bad", http: failing as any, state, now: () => NOW });
    expect(r.errors.join()).toMatch(/auth/);
    expect(state.data[BF_KEYS.cursor]).toBe(String(profile().beforeEpoch));
    expect(p.get("nov").labels).toEqual([]);
    api.state.status = "ended";
    step(p, state, api);
    expect(api.state.batches.size).toBe(1);
  });

  it("walks the whole range to the end, then reports done; never touches mail outside it", () => {
    const p = mailbox();
    const state = mem(rules());
    const api = fakeAnthropic(answer);
    api.state.status = "ended";
    let last;
    for (let i = 0; i < 20 && !(last = step(p, state, api)).done; i++);
    expect(last!.done).toBe(true);
    expect(state.data[BF_KEYS.done]).toBe("1");
    for (const id of ["nov", "oct", "jun", "feb"]) expect(p.get(id).labels).toContain("AI/Processed");
    for (const id of ["archived", "too-old", "recent"]) expect(p.get(id).labels).toEqual([]);
    expect(p.get("done-already").labels).toEqual(["AI/Processed"]);
    expect([...p.threads.values()].some((t) => t.trashed)).toBe(false);
    expect(step(p, state, api).done).toBe(true); // stays done
  });

  it("re-checks guardrails and eligibility when late results arrive", () => {
    const p = mailbox();
    const state = mem(rules());
    const api = fakeAnthropic(answer);
    step(p, state, api);
    p.get("nov").isStarred = true; // starred while the batch was running
    p.get("oct").inInbox = false; // archived by hand meanwhile
    api.state.status = "ended";
    const r = step(p, state, api);
    expect(p.get("nov").labels).toEqual(["AI/Processed"]);
    expect(p.get("oct").labels).toEqual([]);
    expect(r.counters["skipped.changed"]).toBe(1);
  });

  it("dry run previews a sample with immediate calls and stores nothing", () => {
    const p = mailbox();
    const state = mem(rules());
    const api = fakeAnthropic(answer);
    const r = step(p, state, api, profile({ previewSize: 3 }), true);
    expect(r.counters.previewed).toBe(3);
    expect(api.state.batches.size).toBe(0);
    expect(p.calls.filter((c) => !c.startsWith("hasRepliedTo"))).toEqual([]);
    expect(Object.keys(state.data).filter((k) => k.startsWith("QM_BF_"))).toEqual([]);
    expect(r.decisions.length).toBe(3);
    expect(r.metrics.claudeSharePct).toBeGreaterThan(0);
    expect(Number(r.metrics.estCostPer1000ThreadsUsd)).toBeGreaterThan(0);
  });

  it("a changed range starts over from its newest end", () => {
    const p = mailbox();
    const state = mem(rules());
    const api = fakeAnthropic(answer);
    api.state.status = "ended";
    for (let i = 0; i < 20 && !step(p, state, api).done; i++);
    const r = step(p, state, api, profile({ after: "2025-12-01" }));
    expect(r.done).toBe(false);
    expect(r.warnings.join()).toMatch(/starting from 2026-12-01/);
  });
});

describe("backfill run (sync mode)", () => {
  it("classifies straight away and respects maxThreadsPerRun", () => {
    const p = mailbox();
    const state = mem(rules());
    const api = fakeAnthropic(answer);
    const r = step(p, state, api, profile({ llm: "sync", maxThreadsPerRun: 10, chunkDays: 90 }));
    expect(api.state.batches.size).toBe(0);
    expect(r.counters.scanned).toBeLessThanOrEqual(10);
    expect(p.get("feb").labels).toContain("AI/Promotions");
    expect(r.done).toBe(true);
    expect(Number(r.metrics.estCostUsd)).toBeGreaterThan(0);
  });
});

describe("cost model", () => {
  it("prices one classified thread; batches are half; unknown models have no estimate", () => {
    expect(costPerThreadUsd("claude-haiku-5-5")).toBeCloseTo(0.00021, 6); // 600 in x $0.10/M + 300 out x $0.50/M
    expect(costPerThreadUsd("claude-haiku-5-5", 0.5)).toBeCloseTo(0.000105, 6);
    expect(costPerThreadUsd("claude-sonnet-5-5")).toBeCloseTo(0.0042, 6);
    expect(tokenCostUsd("some-other-model", 1, 1)).toBeNull();
  });
});
