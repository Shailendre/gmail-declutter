import { LabelReport, MailProvider } from "../core/provider/MailProvider";
import { ThreadSummary } from "../core/types";
import { parseEmailAddress } from "../core/extract";
import { labelTerm } from "../core/filters";

type Thread = GoogleAppsScript.Gmail.GmailThread;
type Label = GoogleAppsScript.Gmail.GmailLabel;

/** Gmail implementation on GmailApp (+ optional People advanced service). */
export class GmailProvider implements MailProvider {
  private labelCache = new Map<string, Label>();
  private threadCache = new Map<string, Thread>();

  private label(name: string): Label {
    let l = this.labelCache.get(name);
    if (!l) {
      l = GmailApp.getUserLabelByName(name) ?? undefined;
      if (!l) throw new Error(`label "${name}" does not exist (run setup())`);
      this.labelCache.set(name, l);
    }
    return l;
  }

  private thread(id: string): Thread {
    let t = this.threadCache.get(id);
    if (!t) {
      t = GmailApp.getThreadById(id) ?? undefined;
      if (!t) throw new Error(`thread ${id} not found (404)`);
      this.threadCache.set(id, t);
    }
    return t;
  }

  private summarize(t: Thread): ThreadSummary {
    this.threadCache.set(t.getId(), t);
    const messages = t.getMessages();
    const last = messages[messages.length - 1];
    const fromRaw = last.getFrom();
    return {
      id: t.getId(),
      fromEmail: parseEmailAddress(fromRaw),
      fromRaw,
      subject: t.getFirstMessageSubject() || "",
      listUnsubscribe: last.getHeader("List-Unsubscribe") || undefined,
      listId: last.getHeader("List-Id") || undefined,
      // Only a prefix is ever used; avoid pulling huge bodies into memory.
      plainBody: (last.getPlainBody() || "").slice(0, 4000),
      lastMessageDate: new Date(t.getLastMessageDate().getTime()),
      isStarred: t.hasStarredMessages(),
      isImportant: t.isImportant(),
      inInbox: t.isInInbox(),
      labels: t.getLabels().map((l) => l.getName()),
    };
  }

  private search(query: string, limit: number): ThreadSummary[] {
    const out: ThreadSummary[] = [];
    const page = 100;
    for (let start = 0; out.length < limit; start += page) {
      const threads = GmailApp.search(query, start, Math.min(page, limit - out.length));
      for (const t of threads) out.push(this.summarize(t));
      if (threads.length < page) break;
    }
    return out;
  }

  private static q(label: string) {
    return labelTerm(label);
  }

  ensureLabels(names: string[]): LabelReport {
    const report: LabelReport = { created: [], verified: [], failed: [] };
    // Parents first so nested labels render as a tree.
    const all = new Set<string>();
    for (const n of names) {
      const parts = n.split("/");
      for (let i = 1; i <= parts.length; i++) all.add(parts.slice(0, i).join("/"));
    }
    for (const name of Array.from(all).sort((a, b) => a.split("/").length - b.split("/").length)) {
      if (!GmailApp.getUserLabelByName(name)) {
        try {
          GmailApp.createLabel(name);
          if (names.includes(name)) report.created.push(name);
        } catch (e) {
          report.failed.push(`${name}: ${e instanceof Error ? e.message : e}`);
        }
      }
    }
    // Post-creation verification.
    for (const name of names) {
      const l = GmailApp.getUserLabelByName(name);
      if (l) {
        report.verified.push(name);
        this.labelCache.set(name, l);
      } else if (!report.failed.some((f) => f.startsWith(name + ":"))) {
        report.failed.push(`${name}: not found after creation`);
      }
    }
    return report;
  }

  findNewThreads(processedLabel: string, lookbackDays: number, limit: number): ThreadSummary[] {
    return this.search(`in:inbox -label:${GmailProvider.q(processedLabel)} newer_than:${lookbackDays}d`, limit);
  }

  findUpdatedProcessedThreads(processedLabel: string, since: Date, limit: number): ThreadSummary[] {
    const epoch = Math.floor(since.getTime() / 1000);
    return this.search(`in:inbox label:${GmailProvider.q(processedLabel)} after:${epoch}`, limit).filter(
      (t) => t.lastMessageDate.getTime() > since.getTime(),
    );
  }

  findThreadsWithLabel(label: string, limit: number): ThreadSummary[] {
    const l = GmailApp.getUserLabelByName(label);
    if (!l) return [];
    return l.getThreads(0, limit).map((t) => this.summarize(t));
  }

  findThreadsWithLabelOlderThan(label: string, days: number, limit: number): ThreadSummary[] {
    // older_than matches threads with ANY message that old; retention re-checks the newest message.
    return this.search(`label:${GmailProvider.q(label)} older_than:${Math.max(0, Math.floor(days))}d -in:trash -in:spam`, limit);
  }

  findFromSender(target: { email?: string; domain?: string }, orLabel: string, limit: number): ThreadSummary[] {
    const who = target.email ?? target.domain;
    if (!who) return [];
    const scope = `(in:inbox OR label:${GmailProvider.q(orLabel)})`;
    const found = this.search(`from:(${who}) ${scope} -in:trash -in:spam`, limit);
    // Gmail's from: is fuzzy; confirm the match exactly.
    return found.filter((t) =>
      target.email ? t.fromEmail === target.email : t.fromEmail.endsWith("@" + target.domain) || t.fromEmail.endsWith("." + target.domain),
    );
  }

  countThreads(query: string, cap: number): number {
    return GmailApp.search(query, 0, cap).length;
  }

  searchThreads(query: string, limit: number): ThreadSummary[] {
    return this.search(query, limit);
  }

  getThreads(ids: string[]): ThreadSummary[] {
    const out: ThreadSummary[] = [];
    for (const id of ids) {
      const t = GmailApp.getThreadById(id);
      if (t) out.push(this.summarize(t));
    }
    return out;
  }

  searchThreadIds(query: string, limit: number): string[] {
    return GmailApp.search(query, 0, limit).map((t) => {
      this.threadCache.set(t.getId(), t);
      return t.getId();
    });
  }

  loadContactEmails(): Set<string> | null {
    if (typeof People === "undefined" || !People.People) return null;
    try {
      const emails = new Set<string>();
      let pageToken: string | undefined;
      do {
        const res = People.People.Connections!.list("people/me", {
          personFields: "emailAddresses",
          pageSize: 1000,
          pageToken,
        });
        for (const p of res.connections ?? []) {
          for (const e of p.emailAddresses ?? []) if (e.value) emails.add(e.value.toLowerCase());
        }
        pageToken = res.nextPageToken ?? undefined;
      } while (pageToken);
      return emails;
    } catch (e) {
      console.warn(`People API failed: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  }

  hasRepliedTo(email: string): boolean {
    return GmailApp.search(`in:sent to:${email}`, 0, 1).length > 0;
  }

  addLabel(threadId: string, label: string): void {
    this.thread(threadId).addLabel(this.label(label));
  }
  removeLabel(threadId: string, label: string): void {
    this.thread(threadId).removeLabel(this.label(label));
  }
  archive(threadId: string): void {
    this.thread(threadId).moveToArchive();
  }
  moveToInbox(threadId: string): void {
    this.thread(threadId).moveToInbox();
  }
  markUnread(threadId: string): void {
    this.thread(threadId).markUnread();
  }

  trashThread(threadId: string, approvalLabel: string): void {
    // Constitution I: re-read the LIVE thread; never trust cached state for deletion.
    const live = GmailApp.getThreadById(threadId);
    if (!live) throw new Error(`thread ${threadId} not found (404)`);
    const hasApproval = live.getLabels().some((l) => l.getName() === approvalLabel);
    if (!hasApproval) throw new Error(`refusing to trash ${threadId}: "${approvalLabel}" not present`);
    live.removeLabel(this.label(approvalLabel));
    live.moveToTrash();
  }
}
