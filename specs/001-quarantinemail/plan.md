# Implementation Plan: QuarantineMail v1.4

**Spec**: [spec.md](./spec.md) | **Constitution**: [constitution.md](../../.specify/memory/constitution.md) | **Updated**: 2026-12-27

## Design goal for v1.2
Separate **what a person configures** from **what the engine does**. A deployment is three inputs, and the engine is identical for everyone:

```
            what a person edits                       what nobody edits
deployments/<name>/                                   src/core/   (engine, pure)
  target.json    1. scriptId          ─┐              src/config/ (contract: validate + resolve)
  policy.json    2. labels + meaning  ─┼─ validate ─► src/gas/    (Apps Script adapter)
  schedule.json  3. cron + time zone  ─┤   + compile  src/cli/    (new / validate / compile / build / deploy)
  backfill.json  4. optional: cron + date range ─┘
  filters.lock.json  (generated from English filters)
                         │
                         ▼
dist/<name>/  Code.js (engine + baked policy & schedule) · appsscript.json (time zone) · .clasp.json (scriptId)
                         │  clasp push
                         ▼
             the person's Apps Script project → setup() → clock triggers
```

## Technical context
- **Language:** TypeScript. esbuild produces one `Code.js` (IIFE, entry points exposed as top-level functions) for the Apps Script V8 runtime. The CLI is TypeScript too, bundled on the fly by `scripts/qm.mjs` with the same esbuild. No other runtime is needed.
- **Deploy:** `npm run deploy -- <name>` → validate → compile any pending English filters → bundle into `dist/<name>/` → `clasp push`. Per account: one folder, one clasp login.
- **Schedule:** `schedule.json` cron subset → `TriggerSpec[]` (daily, weekly or hourly) at build time. At run time, `setup()` installs them and `runScheduled()` re-syncs them whenever the baked fingerprint changes after a redeploy. The time zone is written into the manifest.
- **LLM at run time:** the Claude Messages API over raw HTTP (`UrlFetchApp.fetchAll`), with structured output whose category `enum` lists only labels that have a description. Apps Script has no SDK.
- **LLM at deploy time:** the filter compiler uses the official `@anthropic-ai/sdk` (credentials from `ant auth login` or `ANTHROPIC_API_KEY`), `claude-opus-5-5` at effort `low`, `output_config.format` `json_schema`, and the server-side refusal fallback. Only label name, description and filter text are sent.
- **Gmail:** `GmailApp` for threads, labels and filter searches. The People advanced service is optional and reads Contacts.
- **Tests:** Vitest on pure modules and a fake in-memory `MailProvider`. The fake search maps query substrings to thread ids.
- **State:** Script Properties.

  | Key | Purpose |
  |---|---|
  | `ANTHROPIC_API_KEY` | Secret, set by hand. Never in a deployment file |
  | `DRY_RUN` | `"false"` means live |
  | `QM_LAST_RUN_AT`, `QM_TOTAL_*` | Run state and cumulative metrics |
  | `QM_RULE_S:<email>`, `QM_RULE_D:<domain>` | Learned rules, one per property |
  | `QM_SCHEDULE` | Fingerprint of the installed triggers, used to detect a new schedule after a redeploy |
  | `BACKFILL_DRY_RUN`, `QM_BF_*`, `QM_BF_SCHEDULE` | Backfill switch, progress (range, cursor, pending batch, failed ids, done, total) and trigger fingerprint |
  | `QM_RETENTION_SINCE:<label>`, `QM_TOTAL_EXPIRED` | When retention was first seen for a label (for the backlog warning period) · cumulative retention trashes |

## Architecture: run order
```
runScheduled()
 0. sync triggers if schedule.json changed in the last deploy
 1. labels.ensure → verify                          (all <prefix>* incl. <prefix>Mark/*)
 2. review actions   Approve-Delete → trash        ← ONLY trash path
                     Rescue → inbox + unread
 3. teach            <prefix>Mark/* → handle marked thread → learn rule → sweep (guardrails apply)
 4. candidates       new inbox threads + processed threads with new mail (minus 2–3)
 5. per thread, deterministic before probabilistic:
       guardrails     ─ protected → Processed only
       learned rule   ─ hit → category
       policy filter  ─ Gmail query hit (first label in policy order) → category
       else           → extract → Claude (batched) → policy
 6. executor         applies Op[] (skipped in DRY_RUN)
 7. retention        labels with trashAfterDays (opt-in):            ← 2nd trash path
                       age ≥ days−warn            → +Expiring-Soon
                       age ≥ days ∧ warned ∧ warn period over ∧ guardrails ok ∧ not back in Inbox
                                                  → trash (live re-check of Expiring-Soon), capped
                       stale warnings             → removed
 8. report           counters (incl. filter.<Label>, expired), metrics → log; alert if errors
```

## Architecture: backfill run (independent profile, same pipeline)
```
runBackfill()   (own triggers from backfill.json; skips if realtime holds the script lock)
 0. range changed? → reset cursor to `before`
    DRY RUN → classify a previewSize sample synchronously, log, store nothing, stop
 1. pending batch?  GET /v1/messages/batches/{id}
                     in progress → wait (stop)    ended → GET results (.jsonl)
                     → re-read threads → skip changed / re-check guardrails → apply verdicts
 2. walk chunks newest → oldest: in:inbox -label:Processed after:lo before:hi
       pipeline.routeDeterministic (guardrails → rules → filters scoped to the chunk)
       batch: gather the rest across chunks → one POST /v1/messages/batches
       sync:  classify per chunk with fetchAll; don't leave a chunk unfinished
 3. cursor ≤ after and nothing pending → done → triggers removed
```
Realtime's `runScheduled()` takes the same lock (waiting up to about 4 min and shortening its own budget) and removes backfill triggers if `backfill.json` was deleted.

## Modules
### `src/core/`: the engine (no personal values, no Apps Script globals)
| File | What it does |
|---|---|
| `types.ts` | `QMConfig`, `CategoryDef` (optional `description`, optional `query`), `ThreadSummary`, `Op`, `RunReport`, `categoryByKey`, `llmCategories` |
| `provider/MailProvider.ts` | Interface: reads, `searchThreadIds` for filters, narrow mutations; trash needs the approval label |
| `labels.ts` | Required labels; `isSystemOwnedLabel(name, prefix)` |
| `guardrails.ts` | `checkProtection` (user-label check uses `labelPrefix`) |
| `filters.ts` | `scopedFilterQuery` (`in:inbox newer_than:Nd (q)`), `matchFilters` (first label wins, errors reported) |
| `extract.ts` · `classifier.ts` | Minimal LLM input; request and parse, offering only `llmCategories` |
| `policy.ts` · `actions.ts` | Verdict, rule and filter → `Op[]` (never trash) · approvals and rescues (**trash path 1**) |
| `pipeline.ts` | Shared per-thread pipeline: `createPipeline`, `routeDeterministic`, `applyResult`, `applyCounted`, `newReport` |
| `backfill.ts` · `batches.ts` | `runBackfillStep` (cursor, chunks, pending batch, preview) · Message Batches create / retrieve / results parsing |
| `retention.ts` | `planRetention`: warn, trash and unwarn for labels with `trashAfterDays` (**trash path 2**) |
| `rules.ts` · `teach.ts` | Learned rules · teaching labels |
| `executor.ts` · `run.ts` · `alert.ts` | Apply ops · orchestration · error email |

### `src/config/`: the deployment contract (pure; used by both CLI and runtime)
| File | What it does |
|---|---|
| `target.ts` | `buildTarget`: Script ID format, placeholder detection |
| `policy.ts` | `PolicyFile` → `QMConfig` (`buildConfig`): prefix, user labels, reserved Junk and Needs-Review, engine labels, defaults (`ENGINE_DEFAULTS`); `validateConfig` invariants |
| `schedule.ts` | `parseCron` (subset → `TriggerSpec[]` and description), `buildSchedule`, `isValidTimeZone` |
| `gmailQuery.ts` | `checkGmailQuery`: balanced, single-line, no scope or time operators |
| `filterCompiler.ts` | Prompt, schema, output parsing; `filters.lock.json` format; `lockedQuery` (whitespace-insensitive match) |
| `backfill.ts` | `buildBackfill` (dates → local-midnight epochs via `zonedMidnightEpoch`, cron, limits, overlap warning) |
| `deployment.ts` | `resolveDeployment(files)` → config, schedule, scriptId, pending filters, problems; `isReady` |
| `check.ts` | Path-aware validation helper (unknown-key detection) |

### `src/gas/`: Apps Script adapter
| File | What it does |
|---|---|
| `main.ts` | `runScheduled` (and legacy `runDaily`), `setup`, `goLive`, `goDry`, `status`, `listRules`, `previewFilters` |
| `deployment.ts` | Reads the build-injected `__QM_CONFIG__` and `__QM_SCHEDULE__`, then re-validates |
| `triggers.ts` | Per-handler `installTriggers`, `removeTriggers`, `syncTriggersIfChanged` (fingerprints `QM_SCHEDULE` and `QM_BF_SCHEDULE`), `withScriptLock` |
| `GmailProvider.ts` | GmailApp/People implementation, including `searchThreadIds` |
| `entryPoints.ts` · `appsscript.json` | Exposed function names · manifest template (time zone added at build) |

### `src/cli/`: deployment tooling (Node)
| File | What it does |
|---|---|
| `index.ts` | `new` (interactive or flags), `validate` (readable summary and problems), `compile [--force]`, `build`, `deploy` (clasp login check, push, next steps), `list` |
| `compile.ts` | `compileFilters` (SDK call, credential help), `mergeIntoLock` (prunes removed labels) |
| `build.ts` | Bundles to `dist/<name>/` with the policy and schedule defines, manifest time zone, and `.clasp.json` |
| `files.ts` | Deployment folder I/O, default-name picking, friendly JSON errors |

Also: `schema/*.schema.json` (editor autocomplete) and `deployments/example/` (the template `npm run new` copies).

## Compliance with the constitution
- **I.** `Op.trash` is created only in `actions.planReviewActions` (approval) and `retention.planRetention` (configured retention, after a warning). Both carry the label the provider must find on the live thread. Filters and rules go through `planForCategory`, which can't trash. `GmailProvider.trashThread` re-checks the live label. Config can't change this.
- **II.** Order in `run.ts` step 5: guardrails → learned rules → filters → LLM. Tested: a starred filter match stays untouched, and a learned rule beats a filter.
- **III.** Unchanged. A failing filter search is an error, and its mail falls through to the model.
- **IV.** Run time: `extract` only. Deploy time: the compiler sends only label name, description and filter text, never email. Filter hits send nothing at run time.
- **V.** Validation names file and field. Filter failures are run errors. The deploy output prints every compiled query, and `previewFilters()` shows what matches.
- **VI.** Unchanged. `npm run new` and `setup()` keep dry run on.
- **VII.** The engine has no personal values. Reserved categories, Junk archiving and guardrail order are owned by `buildConfig` and `validateConfig` (re-checked at run time). Every file is validated before build. Compiled queries are reviewable in `filters.lock.json` and translated again only when the English changes or `--force` is used.

## Cost estimate
The cost model lives in `core/cost.ts`: list prices on file, plus about 600 input and 300 output tokens per classified thread. It drives `estCostUsd` and the estimates printed by `validate`, `setup()` and `setupBackfill()`.

| | Per classified thread (Haiku 5.5) | Worked example |
|---|---|---|
| Realtime | ~$0.0002 | 100 mails a day: 30 protected and 10 matched by filters or rules are free, 60 go to Claude, so about $0.013 a day, ≈ **$0.38/month** |
| Backfill, batch | ~$0.0001 | 12,000 old threads, 30% free: 8,400 × $0.0001 ≈ **$0.88 total** (about 8 days at 300 × 5 runs a day) |
| Backfill, sync | ~$0.0002 | Same backlog: ≈ $1.76 |
| Filter compile | ~$0.01 per filter (Opus 5.5) | Once per change of the English text |

How often triggers fire doesn't change cost; how many threads reach Claude does. Dry runs cost the same per thread as live runs.

- **Run time:** about $0.0002 per thread Claude classifies (Haiku 5.5, low effort), so about 100 threads a day costs **about $0.60 a month**. Filter hits, rule hits and protected threads cost nothing, so more filters means a lower bill.
- **Backfill:** Message Batches at 50%, so about $0.0001 per thread, and roughly $1 for a year of ~10k Inbox threads. Deterministic hits cost nothing.
- **Deploy time:** one Opus 5.5 call per *changed* English filter, a few hundred tokens each. That's cents, paid once.

## Risks
| Risk | Mitigation |
|---|---|
| A translated query is too broad or too narrow | Printed at deploy, saved for review, `previewFilters()`, dry run, guardrails first, corrections beat filters; switch to `gmailQuery` if needed |
| The model invents a wrong sending domain | The filter matches less, and that mail falls through to the classifier; documented |
| People typo their JSON | Unknown-key detection, JSON Schemas, validation before every build |
| Schedule change not applied | The trigger fingerprint is checked every run, and `setup()` applies it immediately |
| Backfill floods labels or quotas | Inbox-only, `maxThreadsPerRun`, chunking, its own dry-run preview, never overlaps realtime, removes itself when done |
| Batch results arrive late or fail | Re-read and guardrails re-checked before applying. A 26 h timeout moves threads to Needs-Review. A fatal submit error doesn't move the cursor |
| Retention trashes something wanted | Opt-in per label, a warning label one run ahead, a backlog wait, guardrails re-checked, a reply resets the clock, skipped if back in Inbox, per-run cap, Trash keeps it 30 days, dry run shows it first |
| A config that would weaken safety | Not expressible: reserved categories and invariants are owned by the engine and re-validated at run time |
| Receipts classified by the LLM | Threshold, Needs-Review fallback, approval before trash, `AI/Mark/Receipts`, or a Receipts filter |
| Domain blocks, Gmail quotas, Script Properties limits | As in v1.1: shared-domain refusal, `maxThreadsPerRun`, `sweepLimit`, time budget, one property per rule |

## Test map
| Test file | Covers |
|---|---|
| `tests/units.test.ts` | config invariants, guardrails, extract, classifier parsing and errors, policy (no-trash invariant), review actions |
| `tests/run.test.ts` | end-to-end run: triage, dry run, trash only on approval, rescue, circuit breaker, missing key, re-classification, time budget |
| `tests/teach.test.ts` | rules and teaching (Clickastro scenario, domain block, Keep, re-filing, dry run) |
| `tests/backfill.test.ts` | config (time-zone dates, errors, overlap warning, optional file), batch lifecycle (deterministic now, one batch, wait, apply), full range to done, guardrail re-check on late results, dry-run preview, range reset, auth error keeps cursor, sync mode with per-run cap |
| `tests/retention.test.ts` | off by default, warn then trash, no trash without a warning, backlog wait, guardrails at trash time, reply resets, junk retention, dry run, per-run cap, trash invariant, validation |
| `tests/deployment.test.ts` | target, cron subset and time zones, policy building and error messages, filter-only labels kept out of the model, Gmail-query checks, English filter lock lifecycle, compiler request shape (fake client), filter stage precedence and failure at run time, shipped example validity |
