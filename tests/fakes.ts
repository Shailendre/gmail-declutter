import { LabelReport, MailProvider } from "../src/core/provider/MailProvider";
import { ThreadSummary } from "../src/core/types";

export function thread(over: Partial<ThreadSummary> & { id: string }): ThreadSummary {
  return {
    fromEmail: "promo@shop.example",
    fromRaw: "Shop <promo@shop.example>",
    subject: "Big sale",
    plainBody: "50% off everything this weekend only",
    lastMessageDate: new Date("2026-12-26T10:00:00Z"),
    isStarred: false,
    isImportant: false,
    labels: [],
    ...over,
  };
}

/** In-memory Gmail. Tracks inbox/trash state and records every call. */
export class FakeProvider implements MailProvider {
  threads = new Map<string, ThreadSummary & { inInbox: boolean; trashed: boolean; unread: boolean }>();
  labelsExisting = new Set<string>();
  contacts: Set<string> | null = new Set();
  sentTo = new Set<string>();
  calls: string[] = [];
  updatedProcessed: string[] = [];
  /** Fake Gmail search: query substring -> matching thread ids. */
  searchResults = new Map<string, string[]>();
  /** Clock used for Gmail's older_than in the fake. */
  nowMs = Date.parse("2026-12-27T18:00:00Z");
  searches: string[] = [];

  add(t: ThreadSummary, inInbox = true) {
    this.threads.set(t.id, { ...t, labels: [...t.labels], inInbox, trashed: false, unread: false });
  }
  get(id: string) {
    return this.threads.get(id)!;
  }

  ensureLabels(names: string[]): LabelReport {
    const created = names.filter((n) => !this.labelsExisting.has(n));
    created.forEach((n) => this.labelsExisting.add(n));
    return { created, verified: [...names], failed: [] };
  }
  findNewThreads(processed: string, _days: number, limit: number) {
    return [...this.threads.values()]
      .filter((t) => t.inInbox && !t.trashed && !t.labels.includes(processed))
      .slice(0, limit)
      .map((t) => ({ ...t, labels: [...t.labels] }));
  }
  findUpdatedProcessedThreads(_p: string, _since: Date, limit: number) {
    return this.updatedProcessed.slice(0, limit).map((id) => ({ ...this.get(id), labels: [...this.get(id).labels] }));
  }
  findThreadsWithLabel(label: string, limit: number) {
    return [...this.threads.values()]
      .filter((t) => !t.trashed && t.labels.includes(label))
      .slice(0, limit)
      .map((t) => ({ ...t, labels: [...t.labels] }));
  }
  findThreadsWithLabelOlderThan(label: string, days: number, limit: number) {
    return [...this.threads.values()]
      .filter((t) => !t.trashed && t.labels.includes(label) && this.nowMs - t.lastMessageDate.getTime() >= days * 86_400_000)
      .slice(0, limit)
      .map((t) => ({ ...t, labels: [...t.labels] }));
  }
  findFromSender(target: { email?: string; domain?: string }, orLabel: string, limit: number) {
    return [...this.threads.values()]
      .filter((t) => !t.trashed && (t.inInbox || t.labels.includes(orLabel)))
      .filter((t) =>
        target.email ? t.fromEmail === target.email : t.fromEmail.endsWith("@" + target.domain) || t.fromEmail.endsWith("." + target.domain),
      )
      .slice(0, limit)
      .map((t) => ({ ...t, labels: [...t.labels] }));
  }
  countThreads() {
    return 0;
  }
  /** Understands the backfill query: in:inbox -label:<processed> after:<epoch> before:<epoch>. */
  searchThreads(query: string, limit: number) {
    this.searches.push(query);
    const after = Number(/after:(\d+)/.exec(query)?.[1] ?? 0) * 1000;
    const before = Number(/before:(\d+)/.exec(query)?.[1] ?? 9e12) * 1000;
    const excluded = /-label:(\S+)/.exec(query)?.[1];
    return [...this.threads.values()]
      .filter((t) => !t.trashed && (!query.includes("in:inbox") || t.inInbox))
      .filter((t) => !excluded || !t.labels.some((l) => l.replace(/[\/ ]/g, "-") === excluded))
      .filter((t) => t.lastMessageDate.getTime() >= after && t.lastMessageDate.getTime() < before)
      .sort((a, b) => b.lastMessageDate.getTime() - a.lastMessageDate.getTime())
      .slice(0, limit)
      .map((t) => ({ ...t, labels: [...t.labels] }));
  }
  getThreads(ids: string[]) {
    return ids.filter((id) => this.threads.has(id) && !this.get(id).trashed).map((id) => ({ ...this.get(id), labels: [...this.get(id).labels] }));
  }
  searchThreadIds(query: string, limit: number) {
    this.searches.push(query);
    for (const [needle, ids] of this.searchResults) {
      if (needle === "THROW" && query.includes("THROW")) throw new Error("Invalid search query");
      if (query.includes(needle)) return ids.filter((id) => this.threads.get(id)?.inInbox).slice(0, limit);
    }
    return [];
  }
  loadContactEmails() {
    return this.contacts;
  }
  hasRepliedTo(email: string) {
    this.calls.push(`hasRepliedTo:${email}`);
    return this.sentTo.has(email);
  }
  addLabel(id: string, label: string) {
    this.calls.push(`addLabel:${id}:${label}`);
    const t = this.get(id);
    if (!t.labels.includes(label)) t.labels.push(label);
  }
  removeLabel(id: string, label: string) {
    this.calls.push(`removeLabel:${id}:${label}`);
    const t = this.get(id);
    t.labels = t.labels.filter((l) => l !== label);
  }
  archive(id: string) {
    this.calls.push(`archive:${id}`);
    this.get(id).inInbox = false;
  }
  moveToInbox(id: string) {
    this.calls.push(`moveToInbox:${id}`);
    this.get(id).inInbox = true;
  }
  markUnread(id: string) {
    this.calls.push(`markUnread:${id}`);
    this.get(id).unread = true;
  }
  trashThread(id: string, approvalLabel: string) {
    this.calls.push(`trash:${id}`);
    const t = this.get(id);
    if (!t.labels.includes(approvalLabel)) throw new Error("refusing to trash without approval");
    t.labels = t.labels.filter((l) => l !== approvalLabel);
    t.trashed = true;
    t.inInbox = false;
  }
}

/** Builds a fake Claude HTTP client answering from a sender -> verdict map. */
export function fakeClaude(
  answer: (emailText: string) => { category: string; confidence: number } | { status: number; body?: string },
) {
  const requests: any[] = [];
  const client = (reqs: { payload?: string }[]) =>
    reqs.map((r) => {
      const body = JSON.parse(r.payload!);
      requests.push(body);
      const a = answer(body.messages[0].content);
      if ("status" in a) return { status: a.status, body: a.body ?? '{"error":{"message":"nope"}}' };
      return {
        status: 200,
        body: JSON.stringify({
          stop_reason: "end_turn",
          content: [{ type: "text", text: JSON.stringify({ ...a, reason: "test" }) }],
          usage: { input_tokens: 500, output_tokens: 100 },
        }),
      };
    });
  return { client, requests };
}

/**
 * Fake Anthropic API: sync Messages plus the Message Batches lifecycle.
 * Set `status` to "in_progress" / "ended" to drive polling.
 */
export function fakeAnthropic(answer: (emailText: string) => { category: string; confidence: number }) {
  const state = {
    status: "in_progress",
    batches: new Map<string, any[]>(),
    calls: [] as string[],
    syncRequests: 0,
  };
  const msg = (content: string) => ({
    stop_reason: "end_turn",
    content: [{ type: "text", text: JSON.stringify({ ...answer(content), reason: "test" }) }],
    usage: { input_tokens: 500, output_tokens: 100 },
  });
  const client = (reqs: Array<{ url: string; method: string; payload?: string }>) =>
    reqs.map((r) => {
      state.calls.push(`${r.method.toUpperCase()} ${r.url.replace("https://api.anthropic.com", "")}`);
      if (r.url.endsWith("/v1/messages")) {
        state.syncRequests++;
        return { status: 200, body: JSON.stringify(msg(JSON.parse(r.payload!).messages[0].content)) };
      }
      if (r.url.endsWith("/v1/messages/batches") && r.method === "post") {
        const id = `msgbatch_${state.batches.size + 1}`;
        state.batches.set(id, JSON.parse(r.payload!).requests);
        return { status: 200, body: JSON.stringify({ id, processing_status: "in_progress", results_url: null }) };
      }
      const m = /batches\/([^/]+)(\/results)?$/.exec(r.url);
      if (m && state.batches.has(m[1])) {
        if (m[2]) {
          const lines = state.batches.get(m[1])!.map((q) =>
            JSON.stringify({ custom_id: q.custom_id, result: { type: "succeeded", message: msg(q.params.messages[0].content) } }),
          );
          return { status: 200, body: lines.join("\n") };
        }
        const ended = state.status === "ended";
        return {
          status: 200,
          body: JSON.stringify({ id: m[1], processing_status: state.status, results_url: ended ? `https://api.anthropic.com/v1/messages/batches/${m[1]}/results` : null }),
        };
      }
      return { status: 404, body: '{"error":{"message":"not found"}}' };
    });
  return { client, state };
}
