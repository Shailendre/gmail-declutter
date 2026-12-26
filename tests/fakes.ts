import { LabelReport, MailProvider } from "../src/provider/MailProvider";
import { ThreadSummary } from "../src/types";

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
  const client = (reqs: { payload: string }[]) =>
    reqs.map((r) => {
      const body = JSON.parse(r.payload);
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
