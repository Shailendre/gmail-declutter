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

**Got a big old Inbox?** Add the optional fourth file, `backfill.json` (see [Backfill](#4-optional-backfilljson-sort-your-old-inbox)), to sort past mail in bulk on its own schedule without disturbing the daily run.

**What it costs:** only threads Claude has to classify, about $0.0002 each on the default model (half that for backfill). 100 new mails a day comes to well under $1 a month. Details and examples are in [Cost](#cost-what-you-pay-for).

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
- **Cost doesn't depend on how often you run.** Each thread is classified once, whichever run reaches it first. `0 */4 * * *` costs the same per month as `0 23 * * *`; it just files mail sooner. An empty run costs nothing.

### 4. Optional: `backfill.json`: sort your old Inbox
The daily run only looks at the last couple of days. **Backfill** is a second, independent profile that works through the mail already sitting in your Inbox, over a date range you choose, in bulk, on its own schedule.

```json
{
  "$schema": "../../schema/backfill.schema.json",
  "cron": "30 0,4,8,18,22 * * *",
  "after": "2025-12-27",
  "before": "2026-12-24",
  "chunkDays": 7,
  "maxThreadsPerRun": 300,
  "llm": "batch"
}
```

| Field | Required | Meaning | Default |
|---|---|---|---|
| `cron` | yes | When backfill runs. It uses the same cron subset as `schedule.json`, read in its time zone, with at most 6 triggers | – |
| `after` | yes | First day included (`YYYY-MM-DD`, local midnight) | – |
| `before` | yes | First day **not** included. Keep it a few days before today: recent mail is the daily run's job | – |
| `chunkDays` | no | The range is walked newest to oldest in windows of this many days | `7` |
| `maxThreadsPerRun` | no | The most threads one backfill run handles | `300` |
| `llm` | no | `"batch"`: Message Batches API at **half price**, with results applied on the next run (usually within an hour, at most 24 h). `"sync"`: classified immediately, at full price | `"batch"` |
| `previewSize` | no | Threads classified in the dry-run preview | `25` |
| `timeBudgetSeconds` | no | Run time limit (keeps room for the daily run) | `180` |

**What it touches:** only threads **still in your Inbox**, without `AI/Processed`, whose newest message is between `after` and `before`. Mail you've archived or filed under your own labels is left alone. Each thread goes through the **same process as the daily run**: guardrails, then learned rules, then your filters, then Claude, ending in the same labels, archiving and quarantine. Backfill **never trashes** anything.

#### Running a backfill, step by step
1. **Create the file:** `cp deployments/example/backfill.json deployments/<name>/` and set `after`, `before` and `cron`.
2. **Check it:** `npm run validate -- <name>`. Section **4. backfill** shows the range, chunking, schedule and a cost estimate.
3. **Deploy:** `npm run deploy -- <name>`.
4. **In Apps Script, run `setupBackfill()`.** It installs the backfill triggers and runs a **dry-run preview**: 25 threads are classified, nothing changes, and no progress is saved. The log shows each decision plus a cost estimate based on your own mail, for example *"35% of the sample needs Claude … about $0.04 per 1,000 threads"*.
5. **Run `backfillGoLive()`** when the preview looks right. This switch is separate from `goLive()`, so neither profile can turn the other on.
6. **Watch it:**
   - `backfillStatus()` shows the cursor date, any pending batch, `totalProcessed`, and whether it's `done`.
   - Backfill runs appear under **Executions** with run IDs starting `bf-`.
   - In batch mode, the first live run submits a batch, and the next run applies it and submits the next.
7. **When the range is finished,** backfill removes its own triggers. To do another range, edit the dates, deploy, and run `setupBackfill()` again. Already-processed mail is skipped.
   - `stopBackfill()` pauses it and keeps progress; `setupBackfill()` resumes.
   - `resetBackfill()` starts the range over.
   - Deleting `backfill.json` and redeploying makes the next daily run remove the backfill triggers.

#### Does backfill disturb the daily (realtime) run?
No. The two profiles share one engine and one policy, but they're separate in every way that matters:

| | Daily run (`schedule.json`) | Backfill (`backfill.json`) |
|---|---|---|
| Triggers | `runScheduled` | `runBackfill` (its own; removed when done) |
| Dry-run switch | `DRY_RUN` → `goLive()` | `BACKFILL_DRY_RUN` → `backfillGoLive()` |
| Mail it looks at | Inbox, last `lookbackDays` (2) | Inbox, `after` to `before`, unprocessed only |
| Also does | review actions (Approve-Delete, Rescue), teaching (`AI/Mark/*`), retention | only filing |
| Run IDs in the log | `qm-…` | `bf-…` |

- **They never run at the same time.** A script lock means that if both fire together, backfill skips its turn. If backfill is mid-run, the daily run waits for it (at most about 3 minutes, since backfill's run limit is 180 s) and then runs with a correspondingly shorter time budget. To avoid even that, give backfill hours away from your daily time. The example above runs at 00:30, 04:30, 08:30, 18:30 and 22:30, clear of a 14:00 daily run.
- **No mail is processed twice.** Whichever run reaches a thread first gives it `AI/Processed`, and the other skips it.
- **Your corrections apply to both.** A sender you taught with `AI/Mark/*` is filed the same way in both, because they share the learned rules.
- **What they do share:**
  - Google's per-account Apps Script quotas, such as total trigger run time per day and Gmail and URL-fetch calls. The defaults (300 threads × 5 runs) stay well inside them, but large `maxThreadsPerRun` values or hourly crons use more.
  - Your Anthropic API key and bill.
- **Errors in backfill** send the usual alert email (with a `bf-` run ID). They don't affect the daily run.
- **Combining with retention:** if a label has `trashAfterDays`, old mail that backfill files there will soon get `AI/Expiring-Soon` and later go to Trash. That still follows the warning rules, but think about it before backfilling a year of Promotions.

## Cost: what you pay for
QuarantineMail runs on Google Apps Script, which is free within Google's quotas. The only bill is **Claude API usage**, and only for **threads Claude has to classify**. Everything else is a Gmail operation and costs nothing:

| Free | Costs money |
|---|---|
| Protected mail (contacts, starred, Important, your labels, allowlist, replied-to) · learned rules (`AI/Mark/*`) · policy filters (`filter` / `gmailQuery` run as Gmail searches) · labelling, archiving, Approve-Delete, Rescue, retention · backfill's deterministic hits | Each thread that reaches Claude · translating an English filter at deploy time (once per change) |

**Price per classified thread** (about 600 input and 300 output tokens) with the default model `claude-haiku-5-5` ($0.10 in / $0.50 out per million tokens):

| How it's classified | Per thread | Per 1,000 threads |
|---|---|---|
| Daily run (immediate calls) | ~$0.0002 | ~$0.21 |
| Backfill, `"llm": "batch"` (half price) | ~$0.0001 | ~$0.11 |
| Backfill, `"llm": "sync"` | ~$0.0002 | ~$0.21 |
| If you set `classifier.model` to `claude-sonnet-5-5` ($2 / $10) | ~$0.004 | ~$4.20, about 20× more |

**Example: the daily run.** You get 100 new threads a day:
- 30 are protected (people you know, starred).
- 10 match your filters or learned rules.
- 60 go to Claude.
- 60 × $0.0002 ≈ **$0.013 a day, about $0.38 a month.** Add filters for your common senders so that only 20 a day reach Claude, and it drops to about **$0.13 a month**.

**Example: backfilling a year.** Your Inbox holds 12,000 unprocessed threads from the past year:
- The preview says 30% are free (protected, rules, filters), so 8,400 go to Claude.
- In batch mode, 8,400 × $0.0001 ≈ **$0.88 in total** (sync mode: about $1.76).
- At 300 threads per run, 5 runs a day (the example cron), it finishes in about 8 days. With `0 */2 * * *` (12 runs a day), it takes about 3–4 days.
- The `setupBackfill()` preview costs under a cent.

**Other costs to know about:**
- **Dry runs call Claude too.** A week of dry runs at 60 threads a day is about $0.09.
- **English filters** are translated with Claude Opus 5.5 at deploy time: about $0.01 per filter, paid again only when you change its wording.
- **Errors** (network failures, rate limits) are retried on a later run, so a bad day can cost slightly more.

**Where to see it:**
- `npm run validate` prints the per-thread price for your model, and for backfill too.
- `setup()` prints it as well, and `setupBackfill()` estimates the cost for *your* mail.
- Every run logs `estCostUsd` and its token counts. Backfill's estimate already includes the batch discount.
- Prices change, so the figures here use the list prices on file in `src/core/cost.ts`. Check the Claude pricing page for current rates.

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
- **Cost** (`estCostUsd`) is estimated from the run's token usage. See [Cost: what you pay for](#cost-what-you-pay-for) for worked examples.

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
