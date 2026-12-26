# Tasks: QuarantineMail v1.1

`[P]` means the task can run in parallel with the others in its phase. `[x]` means done.

## Phase 1 – Setup
- [x] T001 Scaffold: `package.json`, `tsconfig.json`, esbuild `scripts/build.mjs`, `appsscript.json`, `.gitignore`
- [x] T002 Multi-account deploy script `scripts/deploy.mjs` and `accounts/example/account.json`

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
- [ ] T028 Manual: run `npm run deploy -- <account>` and `setup()`, then confirm the trigger under Apps Script → Triggers

## Phase 7 – Docs
- [x] T021 `README.md`: pitch, pipeline diagram, per-account setup
- [x] T029 Specs updated for v1.1: spec (US8, FR-009–FR-019, SC-5, edge cases), plan (run order, modules, risks, test map), constitution amended to 1.1.0, README daily use
