# QuarantineMail

**AI inbox triage for Gmail that quarantines junk and never deletes anything without your sign-off.**

QuarantineMail runs once a day inside your own Google account as an Apps Script project. On each run it:
1. applies deterministic safety rules
2. asks Claude to sort the remaining new mail into real Gmail labels
3. moves likely junk into `AI/To-Be-Reviewed-Junk`

You review that label in Gmail as you would any folder. Nothing goes to Trash until you put `AI/Approve-Delete` on it.

> Built as a reference pattern for **human-in-the-loop AI agents working on high-stakes personal data**. The project follows Spec Kit: see the [constitution](.specify/memory/constitution.md), the [spec](specs/001-quarantinemail/spec.md), the [plan](specs/001-quarantinemail/plan.md) and the [tasks](specs/001-quarantinemail/tasks.md).

## How it works

```mermaid
flowchart LR
  A[New inbox threads] --> B{Guardrails<br/>starred · important · user label<br/>allowlist · contact · replied-to}
  B -- protected --> P[AI/Processed only<br/>stays in Inbox<br/>never sent to LLM]
  B -- not protected --> L{Learned rule?<br/>from AI/Mark/* labels}
  L -- yes --> K
  L -- no --> C[Extract headers +<br/>500-char snippet]
  C --> D[Claude Haiku<br/>structured JSON]
  D -->|Junk ≥ 0.85| J[AI/To-Be-Reviewed-Junk<br/>archived]
  D -->|low confidence / error| R[AI/Needs-Review<br/>stays in Inbox]
  D -->|other category| K[AI/Receipts, AI/Newsletters, …<br/>archive per config]
  J --> H{You review in Gmail}
  H -->|add AI/Approve-Delete| T[Next run: Move to Trash<br/>30-day recovery]
  H -->|add AI/Rescue| I[Next run: back to Inbox, unread]
  H -->|add AI/Mark/*| M[Learn sender/domain rule<br/>+ sweep Inbox & Needs-Review]
  M --> L
```

| Principle | How it's enforced |
|---|---|
| No silent data loss | A `trash` operation is created in only one place (`src/actions.ts`). The Gmail provider also re-checks the live thread for `AI/Approve-Delete` before trashing. Both are unit-tested. Nothing is ever purged. |
| Guardrails before the model | Protected threads skip the LLM entirely. |
| When unsure, leave it for review | Low confidence, an unknown category, a refusal or an API error leads to `AI/Needs-Review`. Errored threads are retried on the next run. |
| Send the LLM as little as possible | Only From, Subject, list headers and a 500-character snippet with links removed. The API key lives in Script Properties. |
| Failures are visible | Every run has a run ID, counters, HTTP diagnostics and label verification. Any error sends one alert email. |
| Dry run comes first | New deployments only log until you run `goLive()`. |

### Default categories (`src/config.ts`)
| Category | Label | Archived? |
|---|---|---|
| Receipts | `AI/Receipts` | no |
| Newsletters | `AI/Newsletters` | yes |
| Alerts | `AI/Alerts` | no |
| Promotions | `AI/Promotions` | yes |
| Social | `AI/Social` | yes |
| Needs-Review | `AI/Needs-Review` | no |
| Junk | `AI/To-Be-Reviewed-Junk` | yes |

The run also uses these action and state labels: `AI/Processed`, `AI/Approve-Delete` and `AI/Rescue`. Teaching labels go under `AI/Mark/` (see Daily use).

## Setup (once per Gmail account)

**Prerequisites:**
- Node 20 or later
- a Claude API key from the Claude Console
- the [Apps Script API turned on](https://script.google.com/home/usersettings) for each Google account

Then:

1. **Install and test.**
   ```bash
   npm install
   npm test
   ```
2. **Create the script.** Signed in as the target Gmail account, go to [script.google.com](https://script.google.com) and create a new project. Copy its **Script ID** from Project Settings.
3. **Add the account.**
   ```bash
   cp -r accounts/example accounts/personal   # gitignored
   ```
   Paste the `scriptId` into `accounts/personal/account.json`. Optionally override config (`allowlist`, `triggerHour`, `categories`, `model`, and so on) under `"config"`.
4. **Deploy.** `npx clasp login`, then `npm run deploy -- personal`.
   - Each account is a different Google login, so run `clasp login` again when you switch accounts.
   - Set `timeZone` in `appsscript.json` to your own zone so the trigger hour matches your local time.
5. **Add the API key.** In the Apps Script editor, go to **Project Settings → Script properties** and add `ANTHROPIC_API_KEY`.
6. **Run `setup()`** from the editor and grant the permissions. It creates and verifies the labels, sets `DRY_RUN=true`, installs the daily trigger, and runs a first dry run.
7. **Read the dry-run log** under **Executions**. When the decisions look right, run **`goLive()`**.

Repeat steps 2–7 for each additional account, e.g. `accounts/work`.

### Daily use
**Review quarantine** in `AI/To-Be-Reviewed-Junk`:
- Add **`AI/Approve-Delete`** to move the mail to Trash on the next run.
- Add **`AI/Rescue`** to put it back in the Inbox, unread. This is a one-off and teaches nothing.
- Anything you don't act on stays in quarantine.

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

### Entry points
| Function | What it does |
|---|---|
| `setup()` | Creates labels, installs the trigger, runs a first dry run |
| `runDaily()` | The daily batch (run by the trigger) |
| `goLive()` / `goDry()` | Turns dry run off or on |
| `status()` | Shows dry-run state, key presence, last run, cumulative counters, rule count and triggers |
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
- **Gmail marks many promotions Important,** and Important mail is protected. If too much stays in your inbox, set `"protectImportant": false`.
- **The contacts guardrail needs the People advanced service.** It's declared in `appsscript.json`. If the service is unavailable, the check is skipped with a warning.

## Development
```bash
npm test            # Vitest: pure modules + a run against an in-memory Gmail fake
npm run typecheck
npm run build       # dist/Code.js (default config)
```
The code is under `src/`. All Gmail access goes through `src/provider/MailProvider.ts`, so Outlook or IMAP providers can be added later without touching the pipeline.
