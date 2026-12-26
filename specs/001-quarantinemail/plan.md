# Implementation Plan: QuarantineMail v1.1

**Spec**: [spec.md](./spec.md) | **Constitution**: [constitution.md](../../.specify/memory/constitution.md) | **Updated**: 2026-12-27

## Technical context
- **Language:** TypeScript, bundled by esbuild into one `Code.js` for the Apps Script V8 runtime. `scripts/build.mjs` exposes the entry points as top-level functions.
- **Deploy:** `npm run deploy -- <account>` runs `clasp push`. Each account lives in `accounts/<name>/account.json`, which holds the `scriptId` and any config overrides. Those overrides are baked in at build time.
- **Schedule:** a time-based trigger runs daily at `triggerHour` (23) in the `appsscript.json` time zone (`Asia/Kolkata`).
- **Tests:** Vitest on the pure modules, plus a fake in-memory `MailProvider` (`tests/fakes.ts`).
- **LLM:** the Claude Messages API, called over raw HTTP with `UrlFetchApp.fetchAll`. Apps Script has no SDK. Output uses `output_config.format` (`json_schema`, with the category `enum`).
- **Gmail:** `GmailApp` for threads and labels. The People advanced service is optional and reads Contacts.
- **State:** Script Properties.

  | Key | Purpose |
  |---|---|
  | `ANTHROPIC_API_KEY` | Secret, set by hand |
  | `DRY_RUN` | `"false"` means live |
  | `QM_LAST_RUN_AT`, `QM_TOTAL_*` | Run state and cumulative metrics |
  | `QM_RULE_S:<email>`, `QM_RULE_D:<domain>` | Learned rules, one per property, readable and deletable in the UI |

## Architecture: run order
```
runDaily()
 1. labels.ensure → verify                          (all AI/* incl. AI/Mark/*)
 2. review actions   Approve-Delete → trash        ← ONLY trash path
                     Rescue → inbox + unread
 3. teach            AI/Mark/* → resolve safest mark
                     → handle the marked thread (human decision)
                     → learn rule (persist unless DRY_RUN)
                     → sweep sender/domain mail in Inbox|Needs-Review
                       (guardrails apply to swept mail)
 4. candidates       new inbox threads + processed threads with new mail
                     (minus threads handled in steps 2–3)
 5. per thread       guardrails ─ protected → AI/Processed only
                     learned rule ─ hit → category, no LLM call
                     else → extract → Claude (batched) → policy
 6. executor         applies Op[] (skipped in DRY_RUN)
 7. report           counters, metrics, warnings, errors → log; alert if errors
```

## Modules (`src/`)
| File | What it does | Pure? |
|---|---|---|
| `types.ts` | Shared types (`ThreadSummary`, `Op`, `Verdict`, `QMConfig`, `RunReport`) | yes |
| `config.ts` | Default config, merging in account overrides, validation | yes |
| `provider/MailProvider.ts` | The interface: reads (including `findFromSender` for sweeps) plus *narrow* mutations. Its trash method needs the approval label | yes |
| `provider/GmailProvider.ts` | The GmailApp/People implementation. Sweep searches are re-checked against the exact sender or domain | no |
| `labels.ts` | Required label names (including teaching labels), plus ensure-and-verify | partly |
| `guardrails.ts` | `checkProtection(thread, ctx)` → reason or null. Includes `learned-keep` | yes |
| `extract.ts` | Builds the minimal LLM input (headers plus a snippet) | yes |
| `classifier.ts` | `buildRequest`, `parseResponse`, and `classifyBatch` (HTTP injected) | yes, except the HTTP |
| `policy.ts` | `planForVerdict`, `planForCategory`, `planForKeep`, `planForProtected`, `planForError` → `Op[]` (never trash) | yes |
| `actions.ts` | `planReviewActions` → `Op[]` for approvals and rescues (**the only source of `trash`**) | yes |
| `rules.ts` | Rule storage format, `lookupRule`, `isKept`, `blockableDomain`, `SHARED_DOMAINS` | yes |
| `teach.ts` | `markLabels`, `collectTeachItems` (safest mark wins), `ruleFor` (shared-domain fallback), `applyRuleChange` | yes |
| `executor.ts` | Applies `Op[]` through the provider, or logs them in dry run | yes (provider injected) |
| `run.ts` | Orchestration: run ID, teach and sweep, rule routing, time budget, circuit breaker, counters and metrics | yes (deps injected) |
| `alert.ts` | Formats the error email | yes |
| `main.ts` | Apps Script entry points: `runDaily`, `setup`, `goLive`, `goDry`, `status`, `listRules` | no |

## Compliance with the constitution
- **I. No silent data loss.**
  - `Op.trash` is created only in `actions.planReviewActions`.
  - `GmailProvider.trashThread` re-reads the live thread and refuses if `AI/Approve-Delete` is missing.
  - Learned rules and teaching only go through `planForCategory` and `planForKeep`, which can't produce trash.
  - Tests cover the invariant for verdicts, review actions and teaching.
- **II. Guardrails before the model.**
  - Guardrails run before learned rules, and both run before `extract` and the classifier.
  - Learned Keep is a guardrail. Swept mail is checked by guardrails.
  - The one exception is the thread the owner explicitly marked, which is that owner's own decision.
- **III. When unsure, leave it for review.** `policy` maps low confidence, unknown categories, and errors to Needs-Review. When the classifier errors, the thread isn't marked Processed.
- **IV. Send the LLM as little as possible.** `extract` limits the input to the fixed header set and `snippetChars`. Rule hits send nothing at all.
- **V. Failures are visible.** `run` returns a structured `RunReport`, including the rule and sweep counters. `main` logs it and sends the alert when `errors.length > 0`.
- **VI. Dry run comes first.** In dry run, the executor makes no thread changes and `run` persists no rules, counters or `lastRunAt`.

## Cost estimate
For each thread Claude classifies, Haiku 5.5 at low effort uses about 600 input tokens and up to about 300 output tokens. That's roughly $0.0002 per thread, so about 100 threads a day comes to **about $0.60 a month**. Rule hits and protected threads cost nothing, so cost goes **down** as the owner teaches more. Each run logs its token usage and `estCostUsd`.

## Risks
| Risk | Mitigation |
|---|---|
| Receipts are classified by the LLM | The threshold, the fallback to Needs-Review, approval before trash, and `AI/Mark/Receipts` to fix a sender for good |
| A domain block catches mail the owner wants | Shared domains are refused. Guardrails beat rules. Rules only quarantine. `AI/Mark/Keep` overrides for a single sender. The rule can be deleted in Script Properties |
| Platform or "via" senders shared by many companies | Documented: teach those with `AI/Mark/Junk` (sender), not by domain |
| People API not enabled | The contact check is skipped, with a warning and no alert |
| Gmail quota on large inboxes or big sweeps | `maxThreadsPerRun`, `sweepLimit` and the time budget |
| Script Properties limits | One property per rule, about 500 KB in total, which is roughly thousands of rules |

## Test map
| Test file | Covers |
|---|---|
| `tests/units.test.ts` | config, guardrails, extract, classifier parsing and errors, policy (including the no-trash invariant), review actions |
| `tests/run.test.ts` | end-to-end run on the fake provider: triage, dry run, trash only on approval, rescue, auth circuit breaker, missing key, re-classification, time budget |
| `tests/teach.test.ts` | rule helpers, Mark/Junk (the Clickastro scenario), sweep scope and guardrails, rule hits without Claude, Junk-Domain, shared-domain refusal, Keep overriding a domain, re-filing, safest mark wins, dry-run teaching |
