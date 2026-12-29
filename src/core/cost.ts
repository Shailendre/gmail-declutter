/**
 * Cost model, used for the per-run `estCostUsd` metric and for the estimates
 * `npm run validate` prints. Only threads Claude classifies cost money: guardrail
 * hits, learned rules, policy filters, labelling, archiving, review actions,
 * teaching and retention are Gmail operations and cost nothing.
 */

/** List prices, USD per 1M tokens (Anthropic first-party API). */
export const PRICES: Record<string, { in: number; out: number }> = {
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-opus-5-5": { in: 4, out: 20 },
};

/** Typical tokens for one classified thread: prompt + headers + 500-char snippet in; verdict (incl. low-effort thinking) out. */
export const TOKENS_PER_THREAD = { in: 600, out: 300 };

/** The Message Batches API bills at half price. */
export const BATCH_DISCOUNT = 0.5;

export function tokenCostUsd(model: string, inputTokens: number, outputTokens: number, discount = 1): number | null {
  const p = PRICES[model];
  if (!p) return null;
  return ((inputTokens * p.in + outputTokens * p.out) / 1e6) * discount;
}

/** Estimated cost of one thread Claude classifies (null for a model without a known price). */
export function costPerThreadUsd(model: string, discount = 1): number | null {
  return tokenCostUsd(model, TOKENS_PER_THREAD.in, TOKENS_PER_THREAD.out, discount);
}

export function usd(n: number): string {
  if (n === 0) return "$0";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}
