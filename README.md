# QuarantineMail

**AI inbox triage for Gmail that quarantines junk and never deletes anything without your sign-off. Clone it, fill in three files, deploy it to your own Google account.**

QuarantineMail runs on a schedule inside your own Google account as an Apps Script project. On each run it:
1. applies deterministic safety rules
2. files mail matched by **your own filters** (plain English, compiled to Gmail searches)
3. asks Claude to sort the remaining new mail into real Gmail labels
4. moves likely junk into `AI/To-Be-Reviewed-Junk`

You review that label in Gmail as you would any folder. Nothing goes to Trash until you put `AI/Approve-Delete` on it, or until you opt a label into **retention** (`trashAfterDays`), which shows an `AI/Expiring-Soon` warning first.

> Built as a reference pattern for **human-in-the-loop AI agents working on high-stakes personal data**. The project follows Spec Kit: see the [constitution](.specify/memory/constitution.md), the [spec](specs/001-quarantinemail/spec.md), the [plan](specs/001-quarantinemail/plan.md) and the [tasks](specs/001-quarantinemail/tasks.md).

## Quickstart: three inputs, one deploy

| You provide | File | Example |
|---|---|---|
| **1. Which script** | `deployments/<name>/target.json` | `{"scriptId": "1W8…"}` |
| **2. Your labels and what they mean** | `deployments/<name>/policy.json` | `{"name": "Receipts", "description": "…", "filter": "Order emails from Amazon and Swiggy"}` |
| **3. When it runs** | `deployments/<name>/schedule.json` | `{"cron": "0 23 * * *", "timeZone": "Asia/Kolkata"}` |

Everything else (the guardrails, the quarantine, review labels, teaching, dry run, alerts) is the engine. It's the same for everyone and you don't edit it.

**Prerequisites:** Node 18 or later; a Claude API key ([Claude Console](https://platform.claude.com)); the [Apps Script API turned on](https://script.google.com/home/usersettings) for your Google account.

```bash
git clone <this repo> && cd gmail-declutter
npm install
npm run new -- personal        # asks for Script ID, cron and time zone; copies the example policy
#   edit deployments/personal/policy.json   (your labels)
npm run validate -- personal   # checks all three files, shows exactly what will run
npx clasp login                # as the Gmail account this deployment is for
npm run deploy -- personal     # translates English filters, bundles, pushes
```

To get the **Script ID**: signed in as the target Gmail account, create a project at [script.google.com](https://script.google.com), then copy it from **Project Settings → IDs**.

Then, in the Apps Script editor (the deploy prints the link):
1. **Project Settings → Script properties**: add `ANTHROPIC_API_KEY`. You do this once, and the key never goes into a file in the repo.
2. Run **`setup()`** and grant the permissions. It creates the labels, installs your schedule's triggers, and does a **dry run**.
3. Read the log under **Executions**. If you used filters, run **`previewFilters()`** too. When the decisions look right, run **`goLive()`**.

**Got a big old Inbox?** Add the optional fourth file, `backfill.json` (see [Backfill](#4-optional-backfilljson-sort-your-old-inbox)), to sort past mail in bulk on its own schedule.

For more Gmail accounts, add more deployments (`npm run new -- work`) and repeat. Each one is independent.

**Changing things later:** edit a file and run `npm run deploy` again. Label and policy changes take effect on the next run. A new schedule is picked up by the next scheduled run, or right away if you run `setup()`.

## How it works

```mermaid
flowchart LR
  A[New inbox threads] --> B{Guardrails<br/>starred · important · user label<br/>allowlist · contact · replied-to}
  B -- protected --> P[AI/Processed only<br/>stays in Inbox<br/>never sent to LLM]
  B -- not protected --> L{Learned rule?<br/>from AI/Mark/* labels}
  L -- yes --> K
  L -- no --> F{Your policy filter?<br/>Gmail query, no LLM}
  F -- match --> K
  F -- no --> C[Extract headers +<br/>500-char snippet]
  C --> D[Claude Haiku<br/>structured JSON]
  D -->|Junk ≥ 0.85| J[AI/To-Be-Reviewed-Junk<br/>archived]
  D -->|low confidence / error| R[AI/Needs-Review<br/>stays in Inbox]
  D -->|other category| K[AI/Receipts, AI/Newsletters, …<br/>archive per policy.json]
  J --> H{You review in Gmail}
  H -->|add AI/Approve-Delete| T[Next run: Move to Trash<br/>30-day recovery]
  H -->|add AI/Rescue| I[Next run: back to Inbox, unread]
  H -->|add AI/Mark/*| M[Learn sender/domain rule<br/>+ sweep Inbox & Needs-Review]
  M --> L
```

| Principle | How it's enforced |
|---|---|
| No silent data loss | A `trash` operation is created in only two places: approval (`src/core/actions.ts`) and opt-in retention after a visible warning (`src/core/retention.ts`). The Gmail provider also re-checks the live thread for `AI/Approve-Delete` before trashing. Both are unit-tested. Nothing is ever purged. |
| Guardrails before the model | Protected threads skip the LLM entirely. Order: guardrails, then learned rules, then your filters, then Claude. |
| When unsure, leave it for review | Low confidence, an unknown category, a refusal or an API error leads to `AI/Needs-Review`. Errored threads are retried on the next run. |
| Send the LLM as little as possible | Only From, Subject, list headers and a 500-character snippet with links removed. The API key lives in Script Properties. |
| Failures are visible | Every run has a run ID, counters, HTTP diagnostics and label verification. Any error sends one alert email. |
| Dry run comes first | New deployments only log until you run `goLive()`. |
| Configuration is data | Your three files can't switch off any of the above: Junk is always archived, never auto-trashed, and Needs-Review always exists. |

## The three inputs in detail

### 1. `target.json`
```json
{ "scriptId": "1W8…your Script ID…" }
```

### 2. `policy.json`: your labels
Each label becomes `<labelPrefix><name>` (`AI/Receipts`) and needs **at least one** way in:

| Field | Meaning | Decided by | Cost per run |
|---|---|---|---|
| `description` | What belongs here, in plain English | Claude reads it while classifying | a few cents a month |
| `filter` | A rule in plain English, e.g. *"Order and delivery mails from Swiggy, Zomato and Amazon"* | **Translated once at deploy time** into a Gmail search, then run exactly as written | free |
| `gmailQuery` | A Gmail search you write yourself, e.g. `from:(linkedin.com) -subject:(invitation)` | Run exactly as written | free |

```json
{
  "labelPrefix": "AI/",
  "labels": [
    { "name": "Receipts", "archive": false,
      "description": "Purchase receipts, invoices, order/shipping confirmations, bills.",
      "filter": "Order, payment, invoice and delivery emails from Amazon, Flipkart, Swiggy, Zomato and Uber" },
    { "name": "Social", "archive": true,
      "description": "Notifications from social networks and forums.",
      "gmailQuery": "from:(linkedin.com OR facebookmail.com OR reddit.com)" },
    { "name": "OTP", "archive": true, "gmailQuery": "subject:(OTP OR \"verification code\")" }
  ],
  "junk":   { "label": "To-Be-Reviewed-Junk", "threshold": 0.85 },
  "review": { "label": "Needs-Review" },
  "allowlist": ["@mybank.com", "boss@work.com"]
}
```
- **`description` + `filter` together:** the filter catches the obvious mail for free, and Claude fills the label with whatever the filter misses.
- **A label with only a filter or `gmailQuery`** (like `OTP` above) is never offered to Claude.
- **If two filters match the same thread,** the label listed first wins.
- **English filters** are translated with Claude Opus 5.5 when you deploy. Only the label name, its description and the filter text are sent, never email. This needs credentials on your machine: run `ant auth login`, or export the same `ANTHROPIC_API_KEY`.
  - Each result is printed and saved to `deployments/<name>/filters.lock.json` for you to review. It's reused until you change the English (`npm run compile -- --force` redoes them all).
  - Translating guesses senders' domains, so check the queries. `previewFilters()` in Apps Script shows what each one matches.
- **`junk` and `review`** are engine-owned. You can rename them, reword them and set the junk threshold. A `junk.filter` or `junk.gmailQuery` sends matches to quarantine, never to Trash.
- **Optional sections, with defaults:**
  - `guardrails`: `contacts`, `repliedTo`, `important`
  - `classifier`: `model` (default `claude-haiku-5-5`), `effort`, `minConfidence`, `snippetChars`, `batchSize`
  - `filterCompiler.model`
  - `limits`: `lookbackDays`, `maxThreadsPerRun`, `sweepLimit`, `staleDays`, `timeBudgetSeconds`
- Every field is documented in [`schema/policy.schema.json`](schema/policy.schema.json), so your editor will autocomplete and flag mistakes.
- **Reserved names** you can't use for your own labels: `Junk`, `Needs-Review`, `Keep`, `Junk-Domain`, `Processed`, `Approve-Delete`, `Rescue`, `Mark` and `Expiring-Soon`.

#### Retention: let a label clear itself (opt-in)
By default, archived labels and quarantine keep mail indefinitely. To have them empty themselves, add `trashAfterDays`:
```json
{ "name": "Promotions", "description": "…", "archive": true, "trashAfterDays": 30 },
"junk":      { "trashAfterDays": 14 },
"retention": { "warnDays": 3, "maxPerRun": 100 }
```
1. When a thread's **newest** message is `trashAfterDays − warnDays` days old, it gets **`AI/Expiring-Soon`**, so you can see what's about to go.
2. On a later run, once the newest message is `trashAfterDays` old, it's moved to **Trash**, where Gmail keeps it 30 more days.
3. **To save a thread,** star it, add one of your own labels, or use `AI/Mark/Keep`, `AI/Mark/<Other>` or `AI/Rescue`.
4. **A reply resets the clock.** So does moving an archived thread back to the Inbox.
5. **No surprises:**
   - Nothing is trashed without a warning shown in an earlier run.
   - Turning retention on for a big backlog still waits `warnDays` first.
   - Guardrails are checked again before trashing, and at most `maxPerRun` threads go per run.
   - Dry run only logs what would happen.
   - Needs-Review can't use retention.

The [example policy](deployments/example/policy.json) ships these labels: Receipts and Alerts stay in the Inbox, while Newsletters, Promotions and Social are archived. Needs-Review and quarantine are always added.

### 3. `schedule.json`: when it runs
```json
{ "cron": "0 23 * * *", "timeZone": "Asia/Kolkata" }
```
Apps Script has clock triggers, not real cron, so the cron is limited to what those triggers can do:

| Cron | Meaning |
|---|---|
| `0 23 * * *` | every day at 23:00 |
| `30 7,19 * * *` | every day at 07:30 and 19:30 |
| `0 9 * * MON-FRI` | weekdays at 09:00 |
| `0 */4 * * *` | every 4 hours (also 1, 2, 6, 8, 12) |
| `@daily`, `@hourly`, `@weekly` | shortcuts |

- Day-of-month and month must be `*`.
- Google fires each trigger within about 15 minutes of the requested time.
- `timeZone` is any IANA zone: `Asia/Kolkata`, `Europe/London`, `America/New_York`.

### 4. Optional: `backfill.json`: sort your old Inbox
The daily run only looks at recent mail. To process the backlog already sitting in your Inbox, add:
```json
{ "cron": "0 */2 * * *", "after": "2025-12-27", "before": "2026-12-24", "llm": "batch" }
```
- **Same process as realtime:** guardrails → learned rules → your filters → Claude, with the same labels, archiving and quarantine. It never trashes anything.
- **Scope:** only threads **still in your Inbox** without `AI/Processed`, whose newest message falls between `after` (inclusive) and `before` (exclusive). Dates are read in `schedule.json`'s time zone. Mail you've archived or filed is left alone.
- **Runs independently:** it has its own triggers (`runBackfill`) on its own cron, and it never runs at the same time as the daily run. It walks the range newest to oldest in `chunkDays` windows (default 7), up to `maxThreadsPerRun` (default 300) threads a run, then removes its own triggers when it's done.
- **Cheapest by default:** `"llm": "batch"` uses the Message Batches API at half price. Each run submits one batch and applies it on a later run, usually within an hour. Batch results stay retrievable from Anthropic for up to 29 days; use `"llm": "sync"` to classify immediately instead.
- **Starting it:** after deploying, run **`setupBackfill()`**. It installs the triggers and does a **dry-run preview** of 25 threads (`previewSize`). When it looks right, run **`backfillGoLive()`**. This switch is separate from `goLive()`.
- **Other controls:** `backfillStatus()` shows the cursor, any pending batch and progress. `stopBackfill()` pauses; `setupBackfill()` resumes. `resetBackfill()` starts over. Changing the dates and redeploying restarts from the new range.
- **Combining with retention:** if a label has `trashAfterDays`, old mail backfilled into it will soon get `AI/Expiring-Soon` and later go to Trash. That still follows the warning rules, but think about it before backfilling a year of Promotions.

## Daily use
**Review quarantine** in `AI/To-Be-Reviewed-Junk`:
- Add **`AI/Approve-Delete`** to move the mail to Trash on the next run.
- Add **`AI/Rescue`** to put it back in the Inbox, unread. This is a one-off and teaches nothing.
- Anything you don't act on stays in quarantine, unless you set `junk.trashAfterDays` (see Retention).

**Teach it** by adding a label under `AI/Mark/` to any email, wherever it is (Inbox, `AI/Needs-Review`, quarantine). On the next run, your correction applies to that email, to that sender's mail **still in the Inbox or Needs-Review**, and to all their future mail:

| Add this label | This email | Learned for the future |
|---|---|---|
| `AI/Mark/Junk` | Quarantined | This sender → quarantine (no Claude call) |
| `AI/Mark/Junk-Domain` | Quarantined | The whole domain → quarantine, e.g. `mails@sales.clickastro.com` blocks `clickastro.com`. Not allowed for gmail.com, outlook.com and similar |
| `AI/Mark/Keep` | Back to the Inbox | This sender is never quarantined again |
| `AI/Mark/Promotions` (or any category) | Re-filed into that category | This sender → that category |

**Rules for teaching:**
- Rules only ever **quarantine** mail. Deleting still needs `AI/Approve-Delete`.
- Guardrails still win. Starred mail, contacts and people you've replied to are never swept.
- If an email carries several marks, the safest one wins: Keep beats a category, which beats Junk.
- Run `listRules()` to see what's been learned. To forget a rule, delete its `QM_RULE_S:<email>` or `QM_RULE_D:<domain>` entry under **Project Settings → Script properties**, or teach the opposite label.

### Entry points (Apps Script editor)
| Function | What it does |
|---|---|
| `setup()` | Creates labels, installs the triggers from `schedule.json`, runs a first dry run |
| `runScheduled()` | One triage run (what the triggers call). It also applies a changed schedule after a redeploy |
| `previewFilters()` | Shows what each filter matches in the last 30 days of Inbox mail. Changes nothing |
| `setupBackfill()` · `runBackfill()` | Installs backfill triggers and previews · one backfill step (what its triggers call) |
| `backfillGoLive()` / `backfillGoDry()` · `backfillStatus()` | Backfill dry-run switch · progress, pending batch, done |
| `stopBackfill()` · `resetBackfill()` | Pause (progress kept) · start the range over |
| (retention) | Runs automatically as part of each run for labels with `trashAfterDays`. `status()` lists them along with `totalExpired` |
| `goLive()` / `goDry()` | Turns dry run off or on |
| `status()` | Shows dry-run state, key presence, last run, cumulative counters, rule count, schedule and triggers |
| `listRules()` | Lists learned sender and domain rules |

## Observability and metrics
Each run logs a JSON summary to the execution log, followed by one line per decision:
```json
{"runId":"qm-20261227180002-3fa1","dryRun":false,"counters":{"scanned":42,"protected.replied-to":6,
 "category.Promotions":14,"category.Junk":9,"quarantined":9,"archived":27,"trashed":12,"rescued":1,
 "staleQuarantine":0},"metrics":{"inboxReductionPct":64,"junkPrecisionPct":97.8,"estCostUsd":0.008},
 "warnings":[],"errors":[]}
```
- **Junk precision** is `1 − rescued / quarantined`, over all time. The target is at least 95%.
- **Inbox reduction** is archived threads divided by threads scanned, per run. The target is at least 50%.
- **Cost** is estimated from token usage. Haiku 5.5 at low effort costs about $0.0002 per thread, so roughly $0.60 a month at 100 threads a day.

## Known trade-offs
- **Receipts and invoices are classified by the LLM, with no hard rule.** A misread receipt still only ends up in quarantine, never in Trash, but check quarantine before you approve deletions.
- **OTPs and security codes have no guardrail.** They expire quickly, so this was a deliberate choice.
- **English filters are only as good as their translation.** The query is shown to you at deploy time, saved for review, and checked by `previewFilters()` and the dry run. If it's wrong, edit the English or write a `gmailQuery`.
- **Gmail marks many promotions Important,** and Important mail is protected. If too much stays in your inbox, set `"guardrails": {"important": false}` in `policy.json`.
- **The contacts guardrail needs the People advanced service.** It's declared in the manifest (`src/gas/appsscript.json`). If the service is unavailable, the check is skipped with a warning.

## Project layout
```
deployments/example/     the three input files (template for `npm run new`) + an example backfill.json
deployments/<name>/      your deployments (gitignored) + generated filters.lock.json
schema/                  JSON Schemas for the three files
src/core/                the engine: pure, no personal values, no Apps Script globals
src/config/              the deployment contract: validate the three files → engine config
src/gas/                 Apps Script adapter: entry points, Gmail, triggers
src/cli/                 new / validate / compile / build / deploy
scripts/qm.mjs           runs the CLI (esbuild, no extra runtime)
```
All Gmail access goes through `src/core/provider/MailProvider.ts`, so Outlook or IMAP providers can be added later without touching the pipeline.

## Development
```bash
npm test                     # Vitest: engine, config contract, and runs against an in-memory Gmail fake
npm run typecheck
npm run build -- <name>      # dist/<name>/ without pushing
npm run qm -- help
```
