# Tasks: QuarantineMail v1.4

`[P]` means the task can run in parallel with the others in its phase. `[x]` means done.

## Phase 1 – Setup
- [x] T001 Scaffold: `package.json`, `tsconfig.json`, esbuild build, `appsscript.json`, `.gitignore`
- [x] T002 Multi-account deploy (v1.1 `accounts/`; replaced by `deployments/` in T030)

## Phase 2 – Foundations
- [x] T003 [P] `src/types.ts`, plus `src/config.ts` (defaults, merge, validate)
- [x] T004 [P] `src/provider/MailProvider.ts` interface
- [x] T005 `src/labels.ts` ensure and verify

## Phase 3 – Core pipeline (US1, US2, US5)
- [x] T006 [P] `src/guardrails.ts`
- [x] T007 [P] `src/extract.ts`
- [x] T008 [P] `src/classifier.ts` (request, parse, batch, error kinds)
- [x] T009 `src/policy.ts`

## Phase 4 – Review loop (US3, US4)
- [x] T010 `src/actions.ts` (approve and rescue plans, conflict rule)
- [x] T011 `src/executor.ts` (dry-run aware)

## Phase 5 – Orchestration and ops (US6, US7)
- [x] T012 `src/run.ts` (run ID, time budget, circuit breaker, counters, metrics)
- [x] T013 `src/alert.ts`
- [x] T014 `src/provider/GmailProvider.ts`
- [x] T015 `src/main.ts` entry points (`runDaily`, `setup`, `goLive`, `goDry`, `status`, `listRules`)

## Phase 6 – Verification
- [x] T016 [P] Unit tests: guardrails, extract, classifier parsing, policy, actions
- [x] T017 Integration test: run plus executor against a fake provider, including the **trash-only-on-approval** invariant and dry run
- [ ] T018 Manual: run `clasp push` to a test account with `DRY_RUN` on, then check the log
- [ ] T019 Manual: go live on seeded mail, then check the approve, rescue, and quarantine flows
- [ ] T020 Manual: use a bad API key, then check the alert email

## Phase 6b – Teach by correcting (US8)
- [x] T022 `src/rules.ts` and `src/teach.ts`; `planForCategory` and `planForKeep` in policy
- [x] T023 Teach step, sweep, and learned-rule routing in `run.ts`; `listRules()` entry point
- [x] T024 Tests: `tests/teach.test.ts` (the Clickastro scenario, domain block, shared-domain refusal, Keep, re-filing, dry run)
- [ ] T025 Manual: add `AI/Mark/Junk-Domain` to the real Clickastro Needs-Review email, then check the next run's sweep, the decision log and `listRules()`
- [ ] T026 Manual: add `AI/Mark/Keep` to a quarantined email, then check that the next mail from that sender stays in the inbox (`protected.learned-keep`)

## Phase 6c – Schedule
- [x] T027 Daily trigger at 11 PM IST: `timeZone: Asia/Kolkata` in `appsscript.json`, `triggerHour: 23` as the default and in the account config
- [ ] T028 Manual: run `npm run deploy -- <name>` and `setup()`, then confirm the trigger under Apps Script → Triggers

## Phase 6d – Deployable by anyone (US9, US10)
- [x] T030 Restructure `src/` into `core/` (engine), `config/` (contract), `gas/` (Apps Script), `cli/` (tooling). Remove `accounts/`, `scripts/build.mjs`, `scripts/deploy.mjs`
- [x] T031 `src/config`: `target.ts`, `policy.ts` (`buildConfig`: prefix, reserved categories, defaults, path-aware errors), `schedule.ts` (cron subset, time zone), `deployment.ts`, `check.ts`
- [x] T032 Engine changes: `labelPrefix`, optional `description` (filter-only labels), `llmCategories`, `searchThreadIds`, `core/filters.ts`, and the filter stage in `run.ts` (guardrails → rules → filters → LLM)
- [x] T033 English filters: `config/filterCompiler.ts`, `config/gmailQuery.ts`, `cli/compile.ts` (SDK, structured output, refusal fallback), `filters.lock.json`
- [x] T034 Apps Script: build-injected `__QM_CONFIG__` and `__QM_SCHEDULE__`, `gas/triggers.ts` (install and sync from schedule), `runScheduled`, `previewFilters`, manifest time zone from schedule
- [x] T035 CLI: `scripts/qm.mjs` launcher; `new`, `validate`, `compile`, `build`, `deploy`, `list`; npm scripts
- [x] T036 `deployments/example/` (three files), `schema/*.schema.json`, `.gitignore` for `deployments/*`; migrated the local v1.1 account (same scriptId, 23:00 Asia/Kolkata, same labels, no filters)
- [x] T037 Tests: `tests/deployment.test.ts`, plus fixtures so engine tests don't depend on `deployments/`
- [ ] T038 Manual: `npm run deploy -- <name>`, then run `setup()` and check the trigger list matches `validate`'s schedule
- [ ] T039 Manual: add an English `filter` to a label, deploy (with `ant auth login` or `ANTHROPIC_API_KEY`), review `filters.lock.json`, run `previewFilters()`, then check `filter.<Label>` counters in a dry run
- [ ] T040 Manual: change `schedule.json` (e.g. `30 7,19 * * *`), redeploy without running `setup()`, then confirm the next scheduled run logs "schedule changed" and the triggers update
- [ ] T041 Manual (fresh-eyes check for SC-6): someone else follows the README quickstart on a new Gmail account without editing `src/`

## Phase 6e – Retention (US11)
- [x] T043 Constitution 1.3.0: retention as trash path 2 (own commit)
- [x] T044 `core/retention.ts` (`planRetention`), run step 7, `trash` op `reason`, `inInbox` on summaries, `findThreadsWithLabelOlderThan`, `Expiring-Soon` label
- [x] T045 Policy: `trashAfterDays` on labels and junk, `retention.{warnDays,maxPerRun}`, validation, schema, CLI summary, `status()`
- [x] T046 Tests: `tests/retention.test.ts`
- [ ] T047 Manual: set `"trashAfterDays"` on Promotions in a dry run and check the `expiringWarned` decisions; go live and check `AI/Expiring-Soon` appears; after `warnDays`, check Trash and `totalExpired`

## Phase 6f – Backfill (US12)
- [x] T049 Constitution 1.4.0 (own commit)
- [x] T050 `core/pipeline.ts`: realtime refactored onto the shared pipeline (no behaviour change; all earlier tests pass)
- [x] T051 `core/batches.ts` and `core/backfill.ts` (cursor, chunks, batch lifecycle, preview, reset, done)
- [x] T052 `config/backfill.ts`, optional `backfill.json` in deployments, schema, example, CLI validate/build, trigger budget
- [x] T053 Apps Script: per-handler triggers, script lock, `runBackfill`, `setupBackfill`, `backfillGoLive/GoDry/Status`, `stopBackfill`, `resetBackfill`
- [x] T054 Tests: `tests/backfill.test.ts` and the Batches API fake
- [ ] T055 Manual: add `backfill.json`, deploy, run `setupBackfill()` and review the preview; `backfillGoLive()`; after the first runs, check `backfillStatus()` (pending batch, then the cursor moving) and the labelled and archived old mail
- [ ] T056 Manual: let realtime and backfill fire in the same hour and confirm one waits for the other (log)

## Phase 7 – Docs
- [x] T021 `README.md`: pitch, pipeline diagram, per-account setup
- [x] T029 Specs updated for v1.1: spec (US8, FR-009–FR-019, SC-5, edge cases), plan (run order, modules, risks, test map), constitution amended to 1.1.0, README daily use
- [x] T058 Cost model `core/cost.ts`; cost shown by `validate`, `setup()` and the `setupBackfill()` preview; README sections "Running a backfill", "Does backfill disturb the daily run?" and "Cost: what you pay for" with worked examples; spec FR-042, SC-4 and SC-8; plan cost table; schema hints
- [x] T057 Specs updated for v1.4: spec (US12, FR-037–FR-041, SC-8, edge cases), plan (backfill flow, modules, cost, risks, tests), README backfill section
- [x] T048 Specs updated for v1.3: spec (US11, FR-031–FR-036, SC-1), plan (run order, modules, risks, tests), README retention section
- [x] T042 Specs updated for v1.2: constitution 1.2.0 (II, IV, new VII), spec (US9, US10, FR-021–FR-030, SC-6, SC-7), plan (layering, modules, compliance, test map), README quickstart for anyone
