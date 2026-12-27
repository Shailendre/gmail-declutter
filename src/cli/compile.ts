import Anthropic from "@anthropic-ai/sdk";
import {
  compilerSchema,
  compilerSystemPrompt,
  compilerUserMessage,
  FilterLock,
  parseCompilerOutput,
} from "../config/filterCompiler";
import { UnresolvedFilter } from "../config/policy";
import { CliError } from "./files";

/** Models that accept the server-side refusal fallback (`fallbacks: "default"`). */
const FALLBACK_MODELS = new Set(["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2", "claude-fable-5-1"]);

export interface CompiledFilter {
  key: string;
  filter: string;
  gmailQuery: string;
  explanation: string;
}

const CREDENTIALS_HELP = [
  "English filters are translated by Claude at deploy time and need API credentials on this machine:",
  "  ant auth login                      # browser sign-in, or",
  "  export ANTHROPIC_API_KEY=sk-ant-... # the same key you put in Script Properties",
  'Or replace "filter" with a hand-written "gmailQuery" in policy.json.',
].join("\n");

/**
 * Translates English filters to Gmail search queries, one request per filter.
 * Sends only the label name, its definition and the filter text: never email.
 */
export async function compileFilters(
  filters: UnresolvedFilter[],
  prefix: string,
  model: string,
  client: Pick<Anthropic, "beta"> = new Anthropic(),
): Promise<CompiledFilter[]> {
  const out: CompiledFilter[] = [];
  for (const f of filters) {
    let res: Anthropic.Beta.Messages.BetaMessage;
    try {
      res = await client.beta.messages.create({
        model,
        max_tokens: 2048,
        ...(FALLBACK_MODELS.has(model)
          ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }
          : {}),
        output_config: { effort: "low", format: { type: "json_schema", schema: compilerSchema } },
        system: compilerSystemPrompt(),
        messages: [{ role: "user", content: compilerUserMessage(prefix + f.key, f.filter, f.description) }],
      });
    } catch (e) {
      if (e instanceof Anthropic.CredentialsError || e instanceof Anthropic.AuthenticationError) {
        throw new CliError(`${(e as Error).message}\n\n${CREDENTIALS_HELP}`);
      }
      throw new CliError(`Compiling the filter for "${f.key}" failed: ${(e as Error).message}`);
    }
    if (res.stop_reason === "refusal") throw new CliError(`Claude declined to translate the filter for "${f.key}". Write a gmailQuery instead.`);
    if (res.stop_reason === "max_tokens") throw new CliError(`The translation for "${f.key}" was cut off; try a shorter filter.`);
    const text = res.content.find((b) => b.type === "text");
    const parsed = parseCompilerOutput(text && text.type === "text" ? text.text : "");
    if ("error" in parsed) throw new CliError(`Filter for "${f.key}": ${parsed.error}`);
    out.push({ key: f.key, filter: f.filter, ...parsed });
  }
  return out;
}

/** Writes compiled filters into the lock, dropping entries for labels that no longer exist. */
export function mergeIntoLock(lock: FilterLock, compiled: CompiledFilter[], model: string, keepKeys: Set<string>, now = new Date()): FilterLock {
  const filters: FilterLock["filters"] = {};
  for (const [k, v] of Object.entries(lock.filters)) if (keepKeys.has(k)) filters[k] = v;
  for (const c of compiled) {
    filters[c.key] = { filter: c.filter, gmailQuery: c.gmailQuery, explanation: c.explanation, model, compiledAt: now.toISOString() };
  }
  return { version: 1, filters };
}
