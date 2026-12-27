import { apiHeaders, buildRequestBody, errorForStatus, HttpRequest, HttpResponse, parseResponse } from "./classifier";
import { ClassifierError, ClassifyResult, QMConfig } from "./types";

/**
 * Message Batches API (50% of the normal price, results within 24h, usually
 * within an hour). Backfill submits a chunk as one batch and applies the
 * results on a later run. Same minimal email input as realtime (Constitution IV).
 */
export const BATCHES_URL = "https://api.anthropic.com/v1/messages/batches";

export function customIdFor(threadId: string): string {
  return `t_${threadId.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64);
}

export function batchCreateRequest(c: QMConfig, apiKey: string, items: Array<{ threadId: string; emailText: string }>): HttpRequest {
  return {
    url: BATCHES_URL,
    method: "post",
    headers: apiHeaders(apiKey),
    payload: JSON.stringify({
      requests: items.map((i) => ({ custom_id: customIdFor(i.threadId), params: buildRequestBody(c, i.emailText) })),
    }),
  };
}

export function batchRetrieveRequest(apiKey: string, id: string): HttpRequest {
  return { url: `${BATCHES_URL}/${encodeURIComponent(id)}`, method: "get", headers: apiHeaders(apiKey) };
}

export function batchResultsRequest(apiKey: string, url: string): HttpRequest {
  return { url, method: "get", headers: apiHeaders(apiKey) };
}

export type BatchStatus =
  | { ok: true; id: string; status: string; resultsUrl: string | null }
  | { ok: false; error: ClassifierError };

export function parseBatch(res: HttpResponse): BatchStatus {
  if (res.status !== 200) return { ok: false, error: errorForStatus(res.status, res.body) };
  try {
    const b = JSON.parse(res.body);
    if (typeof b?.id !== "string" || typeof b?.processing_status !== "string") throw new Error("shape");
    return { ok: true, id: b.id, status: b.processing_status, resultsUrl: b.results_url ?? null };
  } catch {
    return { ok: false, error: { kind: "invalid_output", status: 200, message: "batch response is not a batch object" } };
  }
}

/** Parses the results .jsonl into custom_id -> result (same validation as realtime). */
export function parseBatchResults(body: string, c: QMConfig): Map<string, ClassifyResult> {
  const out = new Map<string, ClassifyResult>();
  for (const line of body.split("\n")) {
    if (!line.trim()) continue;
    let row: any;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const id = row?.custom_id;
    const r = row?.result;
    if (typeof id !== "string" || !r) continue;
    if (r.type === "succeeded") {
      out.set(id, parseResponse({ status: 200, body: JSON.stringify(r.message) }, c));
    } else {
      const message = r.type === "errored" ? (r.error?.error?.message ?? r.error?.error?.type ?? "errored") : r.type;
      out.set(id, { ok: false, error: { kind: r.type === "errored" ? "server" : "invalid_output", message: `batch ${r.type}: ${message}` } });
    }
  }
  return out;
}
