/**
 * Sanity checks for Gmail search queries in policy filters. Gmail search can't
 * change anything, so this is about catching mistakes, not attacks: the engine
 * always wraps a query as `in:inbox newer_than:Nd (<query>)`.
 */
export function checkGmailQuery(q: string): string | null {
  const query = q.trim();
  if (!query) return "is empty";
  if (query.length > 800) return "is longer than 800 characters";
  if (/[\r\n]/.test(query)) return "must be a single line";
  let depth = 0;
  let inQuote = false;
  for (const ch of query) {
    if (ch === '"') inQuote = !inQuote;
    else if (!inQuote && ch === "(") depth++;
    else if (!inQuote && ch === ")" && --depth < 0) return "has a ')' without a matching '('";
  }
  if (inQuote) return "has an unclosed quote";
  if (depth !== 0) return "has an unclosed '('";
  // Scope is the engine's job; these would fight the in:inbox / lookback wrapper.
  const scoped = query.match(/(^|[\s(])-?(in:(anywhere|trash|spam|inbox)|is:(trash|spam)|newer_than:|older_than:|after:|before:)/i);
  if (scoped) {
    return `must not use "${scoped[2]}": the engine already limits filters to recent Inbox mail`;
  }
  return null;
}
