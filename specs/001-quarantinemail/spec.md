# Feature Spec: QuarantineMail v1.4

**Branch**: `001-quarantinemail` | **Status**: Clarified, implemented, pending manual verification | **Updated**: 2026-12-27

| Version | Date | Change |
|---|---|---|
| 1.0 | 2026-12-27 | Daily triage, quarantine, approve and rescue, guardrails, dry run, error alerts |
| 1.1 | 2026-12-27 | **Teach by correcting** (US8): `AI/Mark/*` labels learn sender and domain rules and sweep existing mail. Schedule set to **11 PM IST** |
| 1.2 | 2026-12-27 | **Deployable by anyone** (US9): a deployment is three inputs (target, policy, schedule) kept apart from the engine and validated before pushing. **English filters** (US10): translated to Gmail queries at deploy time and run deterministically. The schedule becomes a cron subset with a time zone |
| 1.3 | 2026-12-27 | **Retention** (US11): opt-in `trashAfterDays` per label (and for quarantine), so filed mail clears itself after a set period. There's a visible `AI/Expiring-Soon` warning first, guardrails are re-checked, and a reply resets the clock |
| 1.4 | 2026-12-27 | **Backfill** (US12): an optional fourth input `backfill.json` with its own cron and an absolute date range. It applies the same pipeline to old Inbox mail in chunks, using the Message Batches API (half price) by default |

## Intent
A human-in-the-loop AI triage tool for the owner's own Gmail accounts:
- It sorts incoming mail into real Gmail labels.
- It quarantines likely junk for review.
- It **learns from the owner's corrections**, so a decision made once applies to that sender's mail from then on.
- It never deletes anything without the owner's explicit sign-off: either approving it, or writing a retention rule for a label and then seeing a warning before anything goes.
- **Anyone can run it on their own Gmail** by cloning the repo and supplying three inputs: which Apps Script project, which labels (and what they mean), and when to run. No code changes are needed.

It is built as a **portfolio/demo piece** that shows a safe, observable pattern for AI agents working on personal data.

## Scope
- **In scope:**
  - Gmail only, behind a provider interface
  - Google Apps Script
  - one deployment per Gmail account; any number of accounts, any number of people (each runs their own copy)
  - three deployment inputs per account: `target.json`, `policy.json`, `schedule.json`
  - scheduled batches from a cron subset (default: daily at 23:00 in the deployment's time zone)
  - teaching labels that learn sender and domain rules
  - plain-English filters translated to Gmail queries at deploy time
  - opt-in retention per label: warn, then trash after N days
  - backfill: old Inbox mail in a fixed date range, on its own schedule, in bulk
- **Out of scope:**
  - Outlook and IMAP
  - a multi-tenant SaaS, or a hosted service that compiles filters
  - real Gmail server-side filters (Settings API). Filters stay inside the run so guardrails apply first
  - cron features Apps Script can't express (day-of-month, month, minute-level intervals)
  - a web dashboard
  - a Google Sheet log
  - a routine digest email
  - backfilling mail you already archived or filed (backfill is Inbox-only)
  - `AI/Rescue` teaching anything (use `AI/Mark/Keep` instead)
  - sending correction examples to the LLM as few-shot examples
  - an `AI/Unblock` label (rules are removed by deleting their Script Property, or by teaching the opposite)
  - rules that expire

## User stories

### US1 – Scheduled triage (P1)
As the owner, I want a scheduled run to label my new inbox threads by category, so my inbox gets smaller without effort.
- **Given** new inbox threads without `AI/Processed`, **when** a scheduled run fires, **then** each one is classified, labelled `AI/<Category>`, and marked `AI/Processed`. It is archived if its category has `archive: true`.

### US2 – Quarantine (P1)
- **Given** the verdict is `Junk` with confidence ≥ `junkThreshold` (default 0.85), **then** the thread gets `AI/To-Be-Reviewed-Junk` and is archived.
- **Given** the verdict is `Junk` with lower confidence, **then** the thread gets `AI/Needs-Review` and stays in the inbox.

### US3 – Approve delete (P1)
- **Given** I apply `AI/Approve-Delete` to a thread, **when** the next run fires, **then** the thread is moved to Trash, the action is logged, and the approval label is removed.
- Apart from configured retention (US11), nothing else in the system can trash a thread, including learned rules, filters and the classifier.

### US4 – Rescue (P1)
- **Given** I apply `AI/Rescue`, **when** the next run fires, **then** the thread:
  - moves back to the inbox
  - is marked **unread**
  - loses the junk and rescue labels
  - keeps `AI/Processed`, so it isn't classified again unless a new message arrives
- The rescue is counted as a false positive.
- If a thread has both `AI/Rescue` and `AI/Approve-Delete`, **rescue wins** and the conflict is logged.
- Rescue is a one-off and **learns nothing**. To stop future quarantine of that sender, use `AI/Mark/Keep` (US8).

### US5 – Protection (P1)
A thread is protected (never quarantined, never sent to the LLM, only marked `AI/Processed`) if any of these is true:
- The sender is in my Google Contacts. This uses the People API advanced service and is optional.
- I have previously sent mail to the sender.
- The thread is starred, or marked Important (`guardrails.important` in `policy.json`, on by default).
- The sender's email address or `@domain` is on the allowlist in `policy.json`.
- The sender was **taught Keep** through `AI/Mark/Keep` (US8).
- The thread carries any user-created label (anything outside the `labelPrefix`, `AI/` by default).

Protection beats learned rules and policy filters. A blocked domain or a matching filter never touches a protected thread.

### US6 – Safe setup (P2)
Running `setup()` on a new account:
1. creates and verifies all labels, including the `AI/Mark/*` teaching labels
2. confirms `DRY_RUN` is on
3. checks that the API key exists
4. installs the clock triggers described by `schedule.json`, replacing any it installed before
5. runs one dry run

Going live means running `goLive()`, which sets the Script Property `DRY_RUN=false`. Running `setup()` again is safe. After a redeploy, label changes apply on the next run by themselves, and a changed schedule is picked up by the next scheduled run (or immediately by running `setup()`).

### US7 – Error alert (P2)
- **Given** a run hits any error (API status error, label verification failure, failed operation, or an unhandled exception), **then** exactly one email goes to the account owner listing the run ID and the errors.
- There is no email when a run succeeds. Warnings (such as a refused shared-domain block, or contacts being unavailable) are logged but don't send an email.

### US8 – Teach by correcting (P1) *(v1.1)*
As the owner, when the AI files an email wrongly, I want to correct it once in Gmail and have that correction apply to the sender's existing and future mail, so I never have to fix the same sender twice.

**Teaching labels** (all under `AI/Mark/`). Add one to any email, wherever it is:

| Label | Effect on the marked email | Rule learned | Sweep existing mail? |
|---|---|---|---|
| `AI/Mark/Junk` | Quarantined (`AI/To-Be-Reviewed-Junk`, archived) | Sender → Junk | Yes |
| `AI/Mark/Junk-Domain` | Quarantined | Registrable domain → Junk (e.g. `mails@sales.clickastro.com` blocks `clickastro.com` and its subdomains) | Yes |
| `AI/Mark/Keep` | Back to the inbox; AI category, junk and review labels removed | Sender → Keep (acts as a guardrail) | No |
| `AI/Mark/<Category>` (e.g. `AI/Mark/Promotions`) | Re-filed into that category: archived if the category archives, moved back to the inbox if it doesn't | Sender → Category | Yes |

There's one `AI/Mark/<Category>` label for each configured category except Needs-Review. `AI/Mark/Junk` is the Junk entry.

**Acceptance scenarios:**
1. **Given** an email from `mails@sales.clickastro.com` in `AI/Needs-Review` (it was junk at 0.80, below 0.85), **when** I add `AI/Mark/Junk` and the next run fires, **then**:
   - the email moves to `AI/To-Be-Reviewed-Junk` and is archived, and loses `AI/Needs-Review` and `AI/Mark/Junk`
   - the rule `sender mails@sales.clickastro.com → Junk` is stored
   - that sender's other mail still in the inbox or `AI/Needs-Review` is also quarantined
   - nothing is trashed
2. **Given** that rule exists, **when** new mail from that sender arrives, **then** it's quarantined by the rule **without calling Claude**.
3. **Given** I add `AI/Mark/Junk-Domain` instead, **then** mail from any `*.clickastro.com` address (e.g. `offers@news.clickastro.com`) is swept and quarantined from then on.
4. **Given** I add `AI/Mark/Junk-Domain` to mail from `x@gmail.com`, **then** the domain is **not** blocked. Only `x@gmail.com` is blocked, and a warning is logged.
5. **Given** `clickastro.com` is blocked and I add `AI/Mark/Keep` to mail from `astrologer@clickastro.com`, **then** that sender's mail goes to the inbox from then on and is never sent to Claude. The sender rule overrides the domain rule.
6. **Given** I add `AI/Mark/Receipts` to a quarantined email, **then** it moves back to the inbox under `AI/Receipts`, and future mail from that sender is filed as Receipts.
7. **Given** dry run is on, **when** I add any teaching label, **then** the log shows what would be learned and swept, but no thread changes and no rule is stored.

**Rules for teaching:**
- **The marked email is always handled.** It's an explicit human decision about that thread, so guardrails don't block it. For example, a starred email marked Junk is quarantined.
- **The sweep respects guardrails.** Swept mail that is starred, Important, from a contact, from someone I've replied to, user-labelled, allowlisted or kept is skipped and counted under `sweepSkipped.<reason>`.
- **The sweep covers only the inbox and `AI/Needs-Review`.** Mail the owner already archived or filed, Trash and Spam are never touched. Each sweep is capped at `sweepLimit` (default 200).
- **Several marks on one thread:** the safest wins. Keep beats Category, which beats Junk-Domain, which beats Junk. All marks are removed and a warning is logged.
- **Re-teaching:** a new mark for the same sender or domain replaces the old rule, and a warning is logged (e.g. `rule x: Junk replaced by Keep`).

### US9 – Configure and deploy my own copy (P1) *(v1.2)*
As someone who found this repo, I want to provide three things (my Apps Script project, my labels and what they mean, and when it runs) and deploy without touching the code.

| Input | File | Example |
|---|---|---|
| 1. Target | `deployments/<name>/target.json` | `{"scriptId": "1W8…"}` |
| 2. Policy | `deployments/<name>/policy.json` | labels, each with a `description` for the model and/or a `filter` (English) or `gmailQuery` |
| 3. Schedule | `deployments/<name>/schedule.json` | `{"cron": "0 23 * * *", "timeZone": "Asia/Kolkata"}` |

**Acceptance scenarios:**
1. **Given** a fresh clone, **when** I run `npm run new -- personal` and answer three prompts, **then** `deployments/personal/` holds the three files, with the example labels copied into `policy.json`.
2. **Given** a typo (`"archiv": true`), a reserved label name (`Rescue`), a time zone like `IST`, or a cron with a day-of-month, **when** I run `npm run validate`, **then** every problem is listed with its file and field and how to fix it, and nothing is built or pushed.
3. **Given** valid files, **when** I run `npm run deploy -- personal`, **then** the engine is bundled with my policy and schedule baked in, the manifest gets my time zone, and clasp pushes it to my script. The output tells me the remaining one-time steps: add the API key, run `setup()`.
4. **Given** I change `schedule.json` from `0 23 * * *` to `30 7,19 * * *` and redeploy, **then** the next run replaces the trigger with two daily triggers at 07:30 and 19:30. No manual trigger editing is needed.
5. **Given** two Gmail accounts, **then** I keep two deployment folders and deploy each one separately. They share no state.
6. **Given** a policy that tries to make Junk keep mail in the inbox, or to drop Needs-Review, **then** that can't be expressed: these are engine-owned (Constitution VII).

### US10 – Filters in plain English (P1) *(v1.2)*
As the owner, I want to write rules like "Order and delivery mails from Swiggy, Zomato and Amazon" and have them applied exactly and cheaply every run, without the model judging each email.

**Acceptance scenarios:**
1. **Given** a label with `"filter": "Orders from Swiggy or Zomato"`, **when** I deploy, **then** Claude translates it once into a Gmail query such as `from:(swiggy.in OR zomato.com)`. The query and a short explanation are printed and saved in `filters.lock.json`.
2. **Given** the lock already has a query for the same English text, **when** I deploy again, **then** no model call is made. Editing the English marks it stale and it's translated again. `npm run compile -- --force` redoes them all.
3. **Given** a run, **then** each filter runs as the Gmail search `in:inbox newer_than:<lookbackDays>d (<query>)`. Matching candidates are labelled without a model call and counted as `filter.<Label>`.
4. **Given** a thread that is protected, or has a learned rule, **then** that wins over the filter: guardrails → learned rules → filters → model.
5. **Given** a thread matching two filters, **then** the label listed first in `policy.json` wins.
6. **Given** a label with only a filter and no description, **then** the model is never offered that label. It's filled by the filter alone.
7. **Given** I'd rather write Gmail syntax myself, **then** `"gmailQuery"` works the same way with no translation step. A label can't have both.
8. **Given** no Claude credentials on my machine and an uncompiled English filter, **when** I deploy, **then** it stops and explains the options: `ant auth login`, set `ANTHROPIC_API_KEY`, or switch to `gmailQuery`.
9. **Given** a deployed filter, **when** I run `previewFilters()` in Apps Script, **then** I see how many of the last 30 days' inbox threads it matches, with sample senders and subjects. Nothing changes.

### US11 – Retention: filed mail clears itself (P2) *(v1.3)*
As the owner, I want labels like Promotions and Social, and quarantine itself, to empty after a period I choose, instead of piling up archived forever, without losing anything I care about.

```json
{ "name": "Promotions", "description": "…", "archive": true, "trashAfterDays": 30 },
"junk": { "trashAfterDays": 14 },
"retention": { "warnDays": 3, "maxPerRun": 100 }
```

**Acceptance scenarios** (Promotions with `trashAfterDays: 30`, `warnDays: 3`):
1. **Given** a Promotions thread whose newest message is 27 or more days old, **when** a run fires, **then** it gets `AI/Expiring-Soon` and nothing else happens. It's visible in Gmail under that label.
2. **Given** that thread still carries the warning and its newest message is 30 or more days old, **when** a later run fires, **then** it's moved to Trash (30-day recovery in Gmail), logged as `expired`, and counted in `expired` and `totalExpired`.
3. **Given** a thread that's overdue but doesn't carry the warning yet, **then** it's only warned this run. **Nothing is trashed without a warning shown in an earlier run.**
4. **Given** retention was just turned on for a label that has years of backlog, **then** nothing is trashed until `warnDays` have passed since that first run (the start time is stored as `QM_RETENTION_SINCE:<label>`).
5. **Given** a warned thread I **star**, give **one of my own labels**, mark `AI/Mark/Keep` or `AI/Mark/<Other>`, or `AI/Rescue`, or whose sender becomes a contact, allowlisted or replied-to, **then** it isn't trashed and its warning is removed.
6. **Given** an archived label's thread is back in the Inbox (I moved it, or a reply arrived), **then** it's skipped (`back-in-inbox`).
7. **Given** a new message arrives in the thread, **then** the clock restarts from that message and any warning is removed.
8. **Given** more eligible threads than `maxPerRun`, **then** only that many are trashed. The rest stay warned for the next run, and a warning is logged.
9. **Given** dry run, **then** the log shows what would be warned and trashed, but no labels change, nothing is trashed, and no start time is stored.
10. **Given** a label without `trashAfterDays`, or Needs-Review (which can't have it), **then** its mail is never auto-trashed, however old.

### US12 – Backfill old mail (P2) *(v1.4)*
As the owner, I want my existing Inbox backlog from the last year sorted and archived the same way new mail is, in bulk and on its own schedule, without slowing or changing the daily run.

```json
// deployments/<name>/backfill.json
{ "cron": "0 */2 * * *", "after": "2025-12-27", "before": "2026-12-24", "chunkDays": 7, "maxThreadsPerRun": 300, "llm": "batch" }
```

**Acceptance scenarios:**
1. **Given** a `backfill.json`, **when** I deploy and run `setupBackfill()`, **then** its own triggers are installed (handler `runBackfill`, separate from `runScheduled`), `BACKFILL_DRY_RUN=true` is set, and a **preview** runs: up to `previewSize` threads are classified with immediate calls and logged. Nothing changes and no progress is stored.
2. **Given** `backfillGoLive()`, **then** each backfill run walks the range from `before` back to `after` in `chunkDays` windows. It selects Inbox threads **without `AI/Processed`** whose newest message falls in the window. Each goes through the realtime pipeline: guardrails → learned rules → filters → Claude → the same labels, archive and quarantine rules.
3. **Given** `"llm": "batch"` (the default, and cheapest), **then** a run files everything deterministic immediately and submits up to `maxThreadsPerRun` of the rest as **one** Message Batch. Later runs poll it. When it has ended, the results are applied after re-reading each thread: a thread now starred, already processed, or no longer in the Inbox is protected or skipped.
4. **Given** `"llm": "sync"`, **then** threads are classified immediately, chunk by chunk, within the run's time budget.
5. **Given** the range is finished, **then** the run reports `done` and removes its own triggers. The daily realtime run is unaffected throughout.
6. **Given** realtime and backfill triggers fire at the same time, **then** they never overlap. Backfill skips if a realtime run holds the lock; realtime waits for backfill and shortens its own time budget accordingly.
7. **Given** I change `after` or `before` and redeploy, **then** progress restarts from the new `before`. Already-processed threads are skipped, and `setupBackfill()` reinstalls the triggers if the old range had finished.
8. **Given** I delete `backfill.json` and redeploy, **then** the next realtime run removes the backfill triggers.
9. **Given** an auth error while submitting a batch, **then** the cursor doesn't move, so nothing is skipped.
10. **Given** a batch that fails or isn't collected within 26 hours, **then** its threads get `AI/Needs-Review` and are left unprocessed, where I can see them, and the run errors (alert email).
11. **Given** a running backfill, **then** the daily run is not disturbed:
    - it keeps its own triggers, dry-run switch, mail window (last `lookbackDays`), review actions, teaching and retention
    - the two never run at the same time
    - a thread is processed by whichever reaches it first, never twice
    - the only shared resources are the policy, the learned rules, the API key and bill, and Google's per-account Apps Script quotas
12. **Given** backfill, **then** it never trashes. Retention (US11) may later trash backfilled mail under a label with `trashAfterDays`, still with its warning first.

## Functional requirements

### Triage
- **FR-001** The run processes inbox threads newer than `lookbackDays` that don't have `AI/Processed`. It also processes threads that do have `AI/Processed` but got a new message since the last successful live run.
- **FR-002** Categories come from `policy.json`. Each user label has a `name` (the label becomes `<labelPrefix><name>`), an optional `description`, `filter` or `gmailQuery` (at least one), and `archive`. The engine always adds the two reserved categories, Needs-Review and Junk. Their label names and descriptions can be changed; their existence and behaviour can't. Every label the engine owns starts with `labelPrefix` (default `AI/`).
- **FR-003** The example policy (`deployments/example/policy.json`) ships these categories:

  | Category | Label | Archive? |
  |---|---|---|
  | Receipts | `AI/Receipts` | No |
  | Newsletters | `AI/Newsletters` | Yes |
  | Alerts | `AI/Alerts` | No |
  | Promotions | `AI/Promotions` | Yes |
  | Social | `AI/Social` | Yes |
  | Needs-Review | `AI/Needs-Review` | No |
  | Junk | `AI/To-Be-Reviewed-Junk` | Yes |

- **FR-004** Receipts and invoices are classified by the LLM. They have no hard guardrail.
- **FR-005** OTPs and security codes have no guardrail. They expire quickly, so quarantining them is acceptable.
- **FR-006** A non-junk verdict below `minCategoryConfidence` (default 0.6) becomes `Needs-Review`.
- **FR-007** The model ID and effort are set in `policy.json` (`classifier`). The defaults are `claude-haiku-5-5` and `low`. Output must be structured JSON: `{category, confidence, reason}`.
- **FR-008** When a thread is classified or re-filed, its earlier `AI/<Category>` labels are removed first.

### Run order and scheduling
- **FR-009** Each run follows this fixed order:
  1. labels
  2. review actions (Approve-Delete, Rescue)
  3. teaching labels and sweeps
  4. candidate selection
  5. guardrails, then learned rules, then policy filters, then Claude
  6. metrics

  A thread handled earlier in a run isn't handled again later in the same run.
- **FR-010** Triggers come from `schedule.json`: a cron subset plus an IANA time zone, which is written into the Apps Script manifest. Supported: `M H * * *` (H may be a list), `M H * * <days>` (names or numbers, lists and ranges), `M */N * * *` with N in 1, 2, 4, 6, 8, 12, and `@daily`, `@hourly`, `@weekly`. At most 12 triggers. Apps Script fires clock triggers within about 15 minutes of the requested minute, and hourly triggers ignore the minute. Example and default: `0 23 * * *` in `Asia/Kolkata`.
- **FR-011** The run stops taking new threads once `timeBudgetMs` (default 4.5 minutes) is used up, staying under Apps Script's 6-minute limit. Threads it didn't reach are deferred and counted.
- **FR-012** After an auth or configuration error (401/403/404/400), the run stops making LLM calls for the rest of the run.

### Teaching and learned rules
- **FR-013** Teaching labels are `<markPrefix>Keep`, `<markPrefix>Junk-Domain`, and `<markPrefix><CategoryKey>` for each category except Needs-Review. `markPrefix` defaults to `AI/Mark/`.
- **FR-014** Rules are stored one per Script Property: `QM_RULE_S:<email>` = `<CategoryKey>|Keep`, and `QM_RULE_D:<domain>` = `Junk`. They take effect without a redeploy.
- **FR-015** Rule lookup: the sender rule first. Keep disables all rules for that sender. Then domain rules, from the most specific parent domain to the least (e.g. `news.clickastro.com`, then `clickastro.com`).
- **FR-016** The domain to block is the registrable domain of the sender. Common mail subdomains are stripped, and two-part public suffixes such as `co.in` and `co.uk` are kept intact.
- **FR-017** Shared mailbox providers (gmail.com, outlook.com, yahoo.com, icloud.com, proton.me, rediffmail.com and others; see `SHARED_DOMAINS`) can never be domain-blocked. The request falls back to blocking the sender.
- **FR-018** Learned rules only produce category operations: label, archive, or move to inbox. They never produce `trash`.
- **FR-019** `listRules()` prints all rules. `status()` includes the rule count. Each run reports `rulesLearned`, `swept`, `taught`, `rule.<Category>`, and the `learnedRules` total.

### Observability
- **FR-020** Each run logs a count of quarantined threads older than `staleDays` (default 30). They are never touched.

### Deployment inputs *(v1.2)*
- **FR-021** A deployment is the folder `deployments/<name>/` holding `target.json`, `policy.json` and `schedule.json`, plus the generated `filters.lock.json`. Only `deployments/example/` is committed; the others are gitignored.
- **FR-022** The engine (`src/core`) contains no personal values: no labels, script IDs or times. The build injects the resolved policy and schedule into the bundle (`__QM_CONFIG__`, `__QM_SCHEDULE__`), and the runtime re-checks the engine invariants before every run.
- **FR-023** Validation runs before every build. It rejects unknown keys (typos), reserved or duplicate label names, labels with no way in, `filter` together with `gmailQuery`, malformed Gmail queries, allowlist entries that aren't addresses or `@domains`, out-of-range numbers, placeholder Script IDs, unsupported cron and unknown time zones. Every message names the file and field.
- **FR-024** Each file has a JSON Schema under `schema/` for editor autocomplete. The validator in `src/config` is the source of truth.
- **FR-025** CLI: `npm run new`, `validate`, `compile`, `build`, `deploy` and `qm -- list`. With one deployment the name is optional. `deploy` checks the clasp login and explains common push failures.
- **FR-026** The API key is never part of a deployment file. It stays in Script Properties, and for the filter translator in the local environment (`ant auth login` or `ANTHROPIC_API_KEY`).

### Policy filters *(v1.2)*
- **FR-027** Translating English filters (`npm run compile`, run automatically by `build` and `deploy`) sends Claude only the label name, its description and the filter text. It uses structured output `{gmailQuery, explanation}` with the model `filterCompiler.model` (default `claude-opus-5-5`, effort `low`, with server-side refusal fallback). The result must pass the Gmail-query checks.
- **FR-028** `filters.lock.json` keys each query by label, alongside the exact English text, an explanation, the model and the time. An entry is used only when its English text matches the policy (ignoring whitespace). Entries for labels that were removed are dropped on the next compile.
- **FR-029** Gmail queries may not use `in:anywhere|trash|spam|inbox`, `is:trash|spam`, `newer_than:`, `older_than:`, `after:` or `before:`. The engine supplies scope and time. Queries must be single-line, at most 800 characters, with balanced parentheses and quotes.
- **FR-030** A failing filter search is reported as a run error, and that filter's mail falls through to the model. Filters never produce `trash`.

### Retention *(v1.3)*
- **FR-031** `trashAfterDays` (whole days, 1–3650, and more than `retention.warnDays`) may be set on any user label and on `junk`, never on `review`. It's off by default, and the shipped example policy leaves it off.
- **FR-032** Retention runs after triage (step 7) in every run, unless the time budget is used up. Candidates come from the Gmail search `label:<label> older_than:<days - warn>d`, and each thread's **newest** message date is then checked in code.
- **FR-033** Warning: threads whose newest message is at least `days - warn` days old get `<prefix>Expiring-Soon` (`warn` = min(`warnDays`, `days - 1`)).
- **FR-034** Trash only if every one of these holds: the newest message is at least `days` old; `Expiring-Soon` was already on the thread when this run read it; at least `warn` days have passed since retention was first seen for that label; guardrails pass; the thread isn't back in the Inbox for an archived label; it wasn't handled earlier in this run; and fewer than `maxPerRun` threads have been trashed by retention this run. The provider re-checks `Expiring-Soon` on the live thread before trashing.
- **FR-035** Stale warnings are removed each run (from saved, re-filed, rescued or replied-to threads, or when retention is switched off). This is skipped if any candidate list was truncated.
- **FR-037** `backfill.json` is optional and requires `cron` (the schedule subset, at most 6 triggers), `after` and `before` (real dates, YYYY-MM-DD, `after` < `before`, at most 10 years apart). Dates are local midnight in `schedule.json`'s time zone; `after` is inclusive and `before` exclusive. Optional: `chunkDays` (1–90, default 7), `maxThreadsPerRun` (10–1000, default 300), `llm` (`batch`|`sync`, default `batch`), `previewSize` (1–100, default 25), `timeBudgetSeconds` (30–240, default 180). Realtime and backfill triggers together may not exceed 18. A `before` inside realtime's lookback window gives a warning.
- **FR-038** Backfill query per chunk: `in:inbox -label:<processed> after:<epoch> before:<epoch>`. Policy filters in backfill are scoped to the chunk's dates instead of the realtime lookback.
- **FR-039** Progress lives in Script Properties: `QM_BF_RANGE`, `QM_BF_CURSOR`, `QM_BF_PENDING` (batch id, thread ids, submit time), `QM_BF_FAILED` (thread ids not to retry in the current pass), `QM_BF_DONE`, `QM_BF_TOTAL`. A changed range resets them. `resetBackfill()` clears them; `stopBackfill()` removes triggers but keeps progress.
- **FR-040** Entry points: `setupBackfill`, `runBackfill`, `backfillGoLive`, `backfillGoDry`, `backfillStatus`, `stopBackfill`, `resetBackfill`. Backfill reports use run IDs starting with `bf-`. Errors send the usual alert email. The cost estimate applies the 50% batch discount.
- **FR-042** Cost is visible before and after:
    - `npm run validate` prints the per-thread price for the configured model, for realtime and for backfill (batch discount applied), with an example total
    - `setup()` prints the realtime per-thread price
    - `setupBackfill()` projects a cost per 1,000 threads from the preview sample's share of threads that need Claude (`claudeSharePct`, `estCostPer1000ThreadsUsd`)
    - every run logs `estCostUsd`
    - the prices on file and the per-thread token assumption live in `core/cost.ts`
- **FR-041** The shared pipeline (`core/pipeline.ts`: guardrails, rules, filters, verdict application) is used by both realtime and backfill, so their filing behaviour can't drift apart.
- **FR-036** Counters: `expiringWarned`, `expired`, `expiringCleared`, `retentionSkipped.<reason>`, plus the cumulative `totalExpired`. Each warned, trashed or saved thread appears in the decision log. `status()` lists the labels that have retention.

## Key entities
| Entity | Description |
|---|---|
| **Thread summary** | The id, sender, subject, list headers, a snippet, starred/Important flags and the labels, all read through `MailProvider` |
| **Deployment** | `deployments/<name>/`: target + policy + schedule (+ filter lock). One per Gmail account |
| **Category** | `key`, `label`, optional `description`, `archive`, optional `query` (from `gmailQuery` or a compiled `filter`). Built from `policy.json` |
| **Schedule** | Cron, time zone, the derived trigger list and a readable description |
| **Backfill profile** | `backfill.json`: cron, date range, chunking, LLM mode. Progress is stored in Script Properties |
| **Retention** | Per-label `trashAfterDays`, plus `retention.warnDays` and `maxPerRun`. The start time is stored per label in Script Properties |
| **Filter lock** | English filter → Gmail query, explanation, model, time. Generated and reviewable |
| **Learned rule** | A (sender or domain) → (category or Keep) pair, stored as a Script Property |
| **Teaching label** | An `AI/Mark/*` label: a one-time instruction, removed once it's been handled |
| **Run report** | The run ID, dry-run flag, counters, metrics, warnings, errors and per-thread decisions |

## Success criteria
| ID | Metric | Target | How it's measured |
|---|---|---|---|
| SC-1 | False deletions | 0 | Unit tests plus code path: trash only on a live `AI/Approve-Delete` label, or on configured retention after a live `AI/Expiring-Soon` warning. Rules, filters and the classifier can't trash |
| SC-2 | Junk precision | ≥ 95% | `1 - rescued/quarantined` over all time. `quarantined` counts automatic decisions (Claude and learned rules). Mail the owner taught (`taught`) is excluded |
| SC-3 | Inbox reduction | ≥ 50% | `archived/scanned`, logged per run |
| SC-4 | Cost and runtime | < $1/month per account; < 6 min per run | Token usage logged per run; the time budget. Only threads Claude classifies cost money (~$0.0002 each on Haiku 5.5); protected mail, rules and filters are free. Example: 100 mails a day with 60 reaching Claude is about $0.38/month |
| SC-8 | Backfill cost | About half of realtime per thread (Batches API) | `estCostUsd` per backfill run (50% applied). Example: 12,000 old threads, 70% needing Claude, is about $0.88 in batch mode and $1.76 in sync mode |
| SC-6 | Deployable by anyone | Clone → dry run with only the three files, an API key and `setup()` | Following the README quickstart on a new account. No edits under `src/` |
| SC-7 | Config errors caught early | 100% of invalid inputs are rejected before `clasp push` | Validator unit tests. `deploy` always validates first |
| SC-5 | Teach once | A taught sender never needs teaching again | After a sender is taught, none of their later mail lands in Needs-Review or the wrong category (seen in `rule.<Category>` hits and decision logs) |

## Edge cases
- **Forwarded or "via" senders:** the rule keys on the parsed `From` address. Mail sent through a shared platform address (e.g. `noreply@platform.com` on behalf of many companies) should be taught with `AI/Mark/Junk`, not `AI/Mark/Junk-Domain`.
- **A sender who changes address:** a sender rule doesn't follow them. Use a domain rule.
- **A teaching label added to mail already in Trash:** it isn't found. Label searches exclude Trash.
- **Rule storage:** Script Properties allow 500 KB in total, which is roughly thousands of rules. That's enough for one person's mailbox.
- **Teaching in dry run:** rules apply in memory for that run's log only. Nothing is persisted.
- **A translated filter that's too broad:** it files mail the English didn't mean. Mitigations: the query is shown at deploy, `previewFilters()`, dry run, guardrails first, and `AI/Mark/*` corrections beat filters. A filter can quarantine only if it's on Junk, and even then never trash.
- **The model guesses a company's sending domain wrong:** the filter just matches less, and that mail falls through to the model. Fix it by editing the English or switching to `gmailQuery`.
- **A schedule changed but the old trigger never fires** (e.g. the script was disabled): run `setup()`.
- **Backfill and Gmail's `after:`/`before:`:** these match a thread if any message falls in the window, so a long thread can appear in several chunks. It's processed once, because it gains `AI/Processed`.
- **Threads with a newer message than the range:** these are realtime's (they reappear in the Inbox with new mail). Backfill can still pick one up if an older message is in range and it's unprocessed. That's harmless: it's processed exactly once by whichever run reaches it first.
- **Large backlogs and quotas:** Gmail and UrlFetch quotas are per Google account and shared with realtime. `maxThreadsPerRun` and the cron pace backfill; at the defaults, about 3,600 threads a day.
- **Retention and Gmail's own clock:** `older_than` in Gmail matches any message in the thread, so the engine re-checks the newest message itself. A thread is never trashed because an *old* message in it is old.
- **Changing `trashAfterDays`:** the start time isn't reset. Shortening it can trash warned mail sooner, but never without the warning.
- **Weekly or less frequent schedules:** the warning lasts at least until the next run, so it can be longer than `warnDays` but never shorter.
- **Deleting the lock file:** the next deploy translates again, and the queries may differ. Review them.

## Clarifications (session 2026-12-27)
- **Q:** Runtime? **A:** Google Apps Script, one deployment per account with `clasp`.
- **Q:** Most destructive action? **A:** Trash, and only after approval.
- **Q:** What does the LLM see? **A:** Headers plus a ~500-character snippet.
- **Q:** OTPs? **A:** No guardrail.
- **Q:** Receipts? **A:** The LLM decides.
- **Q:** Where is review done? **A:** In Gmail, using action labels.
- **Q:** How often does it run? **A:** One daily batch, at **11 PM IST**. Since v1.2 that is `schedule.json`: `{"cron": "0 23 * * *", "timeZone": "Asia/Kolkata"}`.
- **Q:** Logging? **A:** Execution log, dry run, and an email only on errors.
- **Q:** What does rescue do? **A:** Restore to the inbox and mark unread. Keep `AI/Processed`. Don't allowlist the sender.
- **Q:** Where do categories live? **A:** In the deployment config, not a Sheet. Promotions and Social were added.
- **Q:** How should corrections carry over to similar mail? **A:** Use teaching labels. `AI/Mark/Junk` blocks the sender; `AI/Mark/Junk-Domain` blocks the domain.
- **Q:** Which existing mail is swept when a rule is learned? **A:** Only mail in the inbox or `AI/Needs-Review`. Archived or filed mail is left alone.
- **Q:** Which other teaching labels? **A:** `AI/Mark/Keep` (allowlist) and `AI/Mark/<Category>` (re-file). No few-shot examples, and no unblock label.
- **Q:** What must someone who clones the repo provide? **A:** Three things: scriptId, labels with definitions, and the schedule. Everything else has engine defaults. *(v1.2)*
- **Q:** Should the deterministic rules be Gmail syntax or structured fields? **A:** Both. Plain English is translated into a Gmail search query at setup (deploy) time so runs stay deterministic and cheap, and a raw `gmailQuery` is accepted too. *(v1.2)*
- **Q:** File layout? **A:** Three files per deployment, scaffolded by `npm run new`, with a JSON Schema for each. *(v1.2)*
- **Q:** Backfill: same script or a separate one? **A:** Same script, its own profile and triggers, sharing learned rules and labels. Inbox only. Absolute dates. The cheapest LLM option, which is the Message Batches API. *(v1.4)*
- **Q:** Can archived labels clear themselves after a while? **A:** Yes, opt-in per label (and for quarantine) with `trashAfterDays`. Guardrails are re-checked at trash time, a reply resets the clock, and a visible `AI/Expiring-Soon` warning period comes first. The constitution was amended to 1.3.0 for this. *(v1.3)*
