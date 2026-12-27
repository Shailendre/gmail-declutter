import { describe, expect, it } from "vitest";
import { buildConfig } from "../src/config/policy";
import { SINCE_PREFIX } from "../src/core/retention";
import { runTriage, StateStore, STATE_KEYS } from "../src/core/run";
import { FakeProvider, fakeClaude, thread } from "./fakes";
import { configWith, TEST_POLICY } from "./fixtures";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-27T18:00:00Z");
const PROMO = "AI/Promotions";
const WARN = "AI/Expiring-Soon";
const JUNK = "AI/To-Be-Reviewed-Junk";

/** Promotions trash after 30 days (warn 3 days before); everything else as usual. */
const c = configWith({
  labels: TEST_POLICY.labels.map((l) => (l.name === "Promotions" ? { ...l, trashAfterDays: 30 } : l)),
  junk: { trashAfterDays: 14 },
  retention: { warnDays: 3, maxPerRun: 100 },
});

function mem(init: Record<string, string> = {}): StateStore & { data: Record<string, string> } {
  const data = { ...init };
  return { data, get: (k) => data[k] ?? null, set: (k, v) => void (data[k] = v), getAll: () => ({ ...data }) };
}
/** Retention switched on long enough ago that the warning period is over. */
const established = () => mem({ [SINCE_PREFIX + "Promotions"]: String(NOW - 10 * DAY), [SINCE_PREFIX + "Junk"]: String(NOW - 10 * DAY) });

function filed(id: string, ageDays: number, extra: Partial<Parameters<typeof thread>[0]> = {}, label = PROMO) {
  return thread({ id, lastMessageDate: new Date(NOW - ageDays * DAY), labels: [label, "AI/Processed"], ...extra });
}
function run(p: FakeProvider, state: StateStore, opts: { dryRun?: boolean; config?: typeof c } = {}) {
  p.nowMs = NOW;
  const claude = fakeClaude(() => ({ category: "Needs-Review", confidence: 0.9 }));
  return runTriage({ provider: p, config: opts.config ?? c, dryRun: opts.dryRun ?? false, apiKey: "k", http: claude.client, state, now: () => NOW });
}

describe("retention (opt-in trashAfterDays)", () => {
  it("is off unless configured: old filed mail is never touched", () => {
    const plain = configWith({});
    const p = new FakeProvider();
    p.add(filed("old", 400), false);
    const r = run(p, mem(), { config: plain });
    expect(p.get("old").trashed).toBe(false);
    expect(p.get("old").labels).not.toContain(WARN);
    expect(p.labelsExisting.has(WARN)).toBe(false);
    expect(r.counters.expired).toBe(0);
  });

  it("warns first, then trashes on a later run once the newest message is old enough", () => {
    const p = new FakeProvider();
    p.add(filed("near", 28), false); // inside the 3-day warning window
    p.add(filed("young", 10), false);
    const state = established();
    const r1 = run(p, state);
    expect(p.get("near").labels).toContain(WARN);
    expect(p.get("near").trashed).toBe(false);
    expect(p.get("young").labels).not.toContain(WARN);
    expect(r1.counters.expiringWarned).toBe(1);

    p.get("near").lastMessageDate = new Date(NOW - 31 * DAY); // time passes
    const r2 = run(p, state);
    expect(p.get("near").trashed).toBe(true);
    expect(r2.counters.expired).toBe(1);
    expect(state.data[STATE_KEYS.totalExpired]).toBe("1");
    expect(r2.decisions.find((d) => d.threadId === "near")?.outcome).toBe("expired");
  });

  it("never trashes without the warning label, even if long overdue", () => {
    const p = new FakeProvider();
    p.add(filed("overdue", 90), false);
    run(p, established());
    expect(p.get("overdue").trashed).toBe(false);
    expect(p.get("overdue").labels).toContain(WARN);
  });

  it("gives a backlog the full warning period when retention is first switched on", () => {
    const p = new FakeProvider();
    p.add(filed("backlog", 90, { labels: [PROMO, "AI/Processed", WARN] }), false);
    const state = mem(); // first time this label has retention
    run(p, state);
    expect(p.get("backlog").trashed).toBe(false);
    expect(state.data[SINCE_PREFIX + "Promotions"]).toBe(String(NOW));
    // 3 days later the warning period is over.
    state.set(SINCE_PREFIX + "Promotions", String(NOW - 3 * DAY));
    run(p, state);
    expect(p.get("backlog").trashed).toBe(true);
  });

  it("re-checks guardrails at trash time and removes the warning from saved threads", () => {
    const p = new FakeProvider();
    p.add(filed("starred", 40, { isStarred: true, labels: [PROMO, "AI/Processed", WARN] }), false);
    p.add(filed("mine", 40, { labels: [PROMO, "AI/Processed", WARN, "Family"] }), false);
    p.add(filed("pulled", 40, { labels: [PROMO, "AI/Processed", WARN] }), true); // back in Inbox
    const r = run(p, established());
    for (const id of ["starred", "mine", "pulled"]) {
      expect(p.get(id).trashed).toBe(false);
      expect(p.get(id).labels).not.toContain(WARN);
    }
    expect(r.counters["retentionSkipped.starred"]).toBe(1);
    expect(r.counters["retentionSkipped.user-label"]).toBe(1);
    expect(r.counters["retentionSkipped.back-in-inbox"]).toBe(1);
  });

  it("a new message resets the clock and clears the warning", () => {
    const p = new FakeProvider();
    p.add(filed("replied", 1, { labels: [PROMO, "AI/Processed", WARN] }), false);
    const r = run(p, established());
    expect(p.get("replied").trashed).toBe(false);
    expect(p.get("replied").labels).not.toContain(WARN);
    expect(r.counters.expiringCleared).toBe(1);
  });

  it("works for quarantine (junk.trashAfterDays)", () => {
    const p = new FakeProvider();
    p.add(filed("q", 20, { labels: [JUNK, "AI/Processed", WARN] }, JUNK), false);
    run(p, established());
    expect(p.get("q").trashed).toBe(true);
  });

  it("dry run trashes nothing, adds no warning and stores no start date", () => {
    const p = new FakeProvider();
    p.add(filed("a", 40, { labels: [PROMO, "AI/Processed", WARN] }), false);
    p.add(filed("b", 29), false);
    const state = mem();
    const r = run(p, state, { dryRun: true });
    expect(p.calls.filter((x) => x.startsWith("trash") || x.startsWith("addLabel"))).toEqual([]);
    expect(state.data[SINCE_PREFIX + "Promotions"]).toBeUndefined();
    expect(r.counters.expiringWarned).toBe(1); // b would be warned
    expect(r.counters.expired).toBe(0); // a: first run, warning period not over yet
  });

  it("caps trashing per run", () => {
    const capped = configWith({
      labels: TEST_POLICY.labels.map((l) => (l.name === "Promotions" ? { ...l, trashAfterDays: 30 } : l)),
      retention: { warnDays: 3, maxPerRun: 2 },
    });
    const p = new FakeProvider();
    for (const id of ["a", "b", "c", "d"]) p.add(filed(id, 40, { labels: [PROMO, "AI/Processed", WARN] }), false);
    const r = run(p, established(), { config: capped });
    expect([...p.threads.values()].filter((t) => t.trashed)).toHaveLength(2);
    expect(r.warnings.join()).toMatch(/retention cap \(2\)/);
    expect([...p.threads.values()].filter((t) => !t.trashed).every((t) => t.labels.includes(WARN))).toBe(true);
  });

  it("INVARIANT: every trash call carries Approve-Delete or Expiring-Soon on the live thread", () => {
    const p = new FakeProvider();
    p.add(filed("approved", 2, { labels: [PROMO, "AI/Processed", "AI/Approve-Delete"] }), false);
    p.add(filed("expired", 40, { labels: [PROMO, "AI/Processed", WARN] }), false);
    p.add(filed("plain", 40), false);
    p.add(filed("receipt", 400, {}, "AI/Receipts"), false); // label without retention
    run(p, established());
    expect([...p.threads.values()].filter((t) => t.trashed).map((t) => t.id).sort()).toEqual(["approved", "expired"]);
  });
});

describe("retention policy validation", () => {
  it("needs room for the warning, rejects it on review, and reserves Expiring-Soon", () => {
    const r = buildConfig({
      labels: [
        { name: "Promotions", description: "Marketing mail here.", trashAfterDays: 2 },
        { name: "Expiring-Soon", description: "Collides with the warning label." },
      ],
      review: { trashAfterDays: 10 },
      retention: { warnDays: 3 },
    });
    const all = r.problems.join("\n");
    expect(all).toMatch(/trashAfterDays must be more than retention\.warnDays \(3\)/);
    expect(all).toMatch(/review\.trashAfterDays is not a known setting/);
    expect(all).toMatch(/"Expiring-Soon" is reserved/);
  });
  it("defaults: warn 3 days, at most 100 per run", () => {
    const r = buildConfig({ labels: [{ name: "Social", description: "Social network mail.", trashAfterDays: 60 }] });
    expect(r.config!.retention).toEqual({ warnDays: 3, maxPerRun: 100 });
    expect(r.config!.categories.find((x) => x.key === "Social")!.trashAfterDays).toBe(60);
  });
});
