import { ThreadSummary } from "./types";

/** Pulls the bare address out of `"Name" <a@b.com>` or `a@b.com`. */
export function parseEmailAddress(fromHeader: string): string {
  const angle = fromHeader.match(/<([^>]+)>/);
  const candidate = (angle ? angle[1] : fromHeader).trim();
  const plain = candidate.match(/[^\s<>"']+@[^\s<>"']+/);
  return (plain ? plain[0] : candidate).toLowerCase();
}

export function compactText(body: string, maxChars: number): string {
  const collapsed = body
    .replace(/\r/g, "")
    .replace(/^>.*$/gm, "") // quoted replies
    .replace(/https?:\/\/\S+/g, "[link]")
    .replace(/\s+/g, " ")
    .trim();
  return collapsed.length > maxChars ? collapsed.slice(0, maxChars) + "…" : collapsed;
}

/**
 * The ONLY thread content that leaves Google (Constitution IV):
 * From, Subject, List-Unsubscribe presence, List-Id, and a short plain-text snippet.
 */
export function buildLlmInput(t: ThreadSummary, snippetChars: number): string {
  const lines = [
    `From: ${t.fromRaw}`,
    `Subject: ${t.subject}`,
    `Has-List-Unsubscribe: ${t.listUnsubscribe ? "yes" : "no"}`,
  ];
  if (t.listId) lines.push(`List-Id: ${t.listId}`);
  lines.push(`Snippet: ${compactText(t.plainBody, snippetChars)}`);
  return lines.join("\n");
}
