import { QMConfig } from "./types";

/**
 * Deterministic policy filters: Gmail search queries attached to labels in
 * policy.json, either written by hand (gmailQuery) or translated from plain
 * English at deploy time (filter). At run time they are plain Gmail searches:
 * no model call, no cost, same answer every time.
 */

/** Restricts a policy query to the mail a run may touch. */
export function scopedFilterQuery(query: string, c: QMConfig): string {
  return `in:inbox newer_than:${c.lookbackDays}d (${query})`;
}

export interface FilterSearch {
  searchThreadIds(query: string, limit: number): string[];
}

/**
 * Maps thread id -> category key for every candidate a filter matches.
 * Policy order decides ties: the first label listed in policy.json wins.
 */
export function matchFilters(
  provider: FilterSearch,
  c: QMConfig,
  candidateIds: Set<string>,
  onError: (key: string, message: string) => void,
): Map<string, string> {
  const hits = new Map<string, string>();
  if (candidateIds.size === 0) return hits;
  for (const cat of c.categories) {
    if (!cat.query) continue;
    let ids: string[];
    try {
      ids = provider.searchThreadIds(scopedFilterQuery(cat.query, c), c.maxThreadsPerRun);
    } catch (e) {
      onError(cat.key, e instanceof Error ? e.message : String(e));
      continue;
    }
    for (const id of ids) if (candidateIds.has(id) && !hits.has(id)) hits.set(id, cat.key);
  }
  return hits;
}
