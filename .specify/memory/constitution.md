# QuarantineMail Constitution

These principles override every other spec, plan, task, or convenience. Any change that breaks one of them is a bug, even if it "works".

## I. No silent data loss
- The most destructive action the system may take is **Move to Trash** (Gmail keeps Trash for 30 days).
- Trash happens on exactly two paths, both decided by the user:
  1. **Approval:** the user labelled the thread `AI/Approve-Delete`.
  2. **Retention the user configured:** the thread's label has `trashAfterDays` in `policy.json`. Then, and only if every condition holds:
     - the newest message in the thread is at least that many days old
     - the thread was visibly marked `AI/Expiring-Soon` in an earlier run, and that warning period (`retention.warnDays`) has passed since retention was turned on for the label
     - the thread passes the guardrails again at trash time (starred, Important, user label, allowlist, contact, replied-to, taught Keep), and archived labels are not back in the Inbox
- On both paths the required label (`AI/Approve-Delete` or `AI/Expiring-Soon`) is re-checked on the live thread right before trashing.
- Retention is opt-in per label. It is never on by default, never applies to Needs-Review, and is capped per run.
- Learned rules, filters, teaching labels and the classifier can label, archive or restore mail. They can **never** trash it.
- Nothing is ever permanently purged. Without a configured `trashAfterDays`, quarantined and filed items are never auto-trashed, however long they sit.

## II. Guardrails before the model
- Deterministic rules run before any LLM call.
- Protected threads are never quarantined, and their content is never sent to the LLM. Protected means:
  - from a contact or someone the user has replied to
  - starred or Important
  - from an allowlisted sender, or one the user taught Keep (`AI/Mark/Keep`)
  - carrying any label the user created
- Learned rules (from `AI/Mark/*` teaching labels) and policy filters (Gmail queries in `policy.json`) are deterministic too. The order is fixed: **guardrails → learned rules → policy filters → LLM**. Protection always beats a rule or a filter, and the user's own corrections beat their written policy.
- The single exception is the thread the user explicitly marked: that is the user's own decision about that thread.

## III. When unsure, leave it for review
- Low confidence, an unknown category, a refusal, or an API error all route the thread to `AI/Needs-Review`. They never route it to junk.
- A thread that hit an API error is left unprocessed, so the next run retries it.

## IV. Send the LLM as little as possible
- Only these go to the LLM:
  - From and Subject
  - the `List-Unsubscribe` and `List-Id` headers
  - the first ~500 characters of plain text
- Email content is treated as untrusted data in the prompt.
- Translating an English filter into a Gmail query happens at deploy time and sends only the filter text and the label's definition, never email.
- Backfill sends exactly the same minimal input. With the Message Batches API, results stay retrievable from Anthropic for up to 29 days. This is noted in the docs, and `"llm": "sync"` avoids it.
- Secrets (the API key) live only in Script Properties, never in code, the repo, or a deployment file.

## V. Failures are visible
- Every run logs a run ID, summary counters, and HTTP diagnostics (401/403/404/429/5xx).
- Label creation is verified after it happens.
- Any error in a run sends exactly one alert email to the account owner.

## VI. Dry run comes first
- `DRY_RUN` is on by default for every new deployment.
- In dry run the system classifies and logs what it *would* do, including what retention would warn about or trash, but changes no thread and stores no learned rule or retention start date.
- Going live is an explicit, separate step.
- Backfill has its **own** switch (`BACKFILL_DRY_RUN`), on by default. Its dry run classifies only a small preview sample and stores no progress. Going live with realtime never turns on backfill, and the reverse holds too.

## VII. Configuration is data; the engine is the same for everyone
- A deployment is three required inputs the person owns: **target** (scriptId), **policy** (labels and their definitions or filters) and **schedule** (cron and time zone). There's one optional input, **backfill** (a second cron plus a fixed date range for old Inbox mail). Nothing personal is written in `src/`.
- Realtime and backfill are independent profiles with their own triggers. They share one engine, one pipeline (guardrails → learned rules → filters → LLM) and one policy, and they never run at the same time (script lock). Backfill touches only Inbox threads without the processed label, inside its range, and it never trashes.
- Configuration can choose labels, wording, filters, thresholds and timing. It **cannot** switch off principles I-VI: Junk is always archived and never trashed without approval, Needs-Review always exists, and guardrails always run first.
- Every input is validated before anything is pushed. Errors name the file and field and say how to fix them.
- A Gmail query translated from English is a reviewable artifact (`filters.lock.json`) shown to the person at deploy time. It is not re-generated silently, and at run time it is a plain Gmail search: no model call.

## Governance
- Changing a principle requires updating this file first, in its own commit, with a written reason.
- Every spec and plan must state how it complies.
- Principle I is covered by unit tests: trash must be reachable only from the Approve-Delete path and the retention path, and the retention path only when every condition above holds.

**Version**: 1.4.0 | **Ratified**: 2026-12-27 | **Last amended**: 2026-12-27

## Amendments
| Version | Date | Change | Reason |
|---|---|---|---|
| 1.1.0 | 2026-12-27 | I: rules can't trash. II: learned Keep added as a guardrail; learned rules run after guardrails; explicitly marked threads are the exception. VI: dry run stores no rules | The teach-by-correcting feature (spec US8). Feedback must never weaken the deletion gate or the guardrails |
| 1.2.0 | 2026-12-27 | II: policy filters join the deterministic chain (guardrails → learned rules → filters → LLM). IV: filter translation sends no email; no secrets in deployment files. New VII: configuration is data, with three inputs, validated, and unable to switch off I-VI | Making the project deployable by anyone (spec US9, US10). Public configurability must not weaken safety |
| 1.3.0 | 2026-12-27 | I: a second trash path, opt-in per-label retention (`trashAfterDays`), guarded by age of the newest message, a visible `AI/Expiring-Soon` warning period, guardrails re-checked at trash time, a live label check and a per-run cap. Never on by default; never for Needs-Review | The owner wants filed and quarantined mail to clear itself after a set period instead of staying archived forever (spec US11). The guarantee changes from "nothing is trashed without approval" to "nothing is trashed without approval or a retention rule you wrote, after a visible warning" |
| 1.4.0 | 2026-12-27 | IV: backfill uses the same minimal input, and Batches API retention is noted. VI: backfill has its own dry-run switch and preview. VII: optional fourth input, backfill, an independent profile on the same pipeline that touches only unprocessed Inbox mail and never trashes | Classify old mail in bulk without a second engine or weaker rules (spec US12) |
