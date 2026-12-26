# QuarantineMail Constitution

These principles override every other spec, plan, task, or convenience. Any change that breaks one of them is a bug, even if it "works".

## I. No silent data loss
- The most destructive action the system may take is **Move to Trash** (Gmail keeps Trash for 30 days).
- Trash happens **only** to threads the user has labelled `AI/Approve-Delete`, and the label is re-checked on the live thread right before trashing.
- Learned rules and teaching labels can label, archive or restore mail. They can **never** trash it.
- Nothing is ever permanently purged. Quarantined items are never auto-trashed, however long they sit.

## II. Guardrails before the model
- Deterministic rules run before any LLM call.
- Protected threads are never quarantined, and their content is never sent to the LLM. Protected means:
  - from a contact or someone the user has replied to
  - starred or Important
  - from an allowlisted sender, or one the user taught Keep (`AI/Mark/Keep`)
  - carrying any label the user created
- Learned rules (from `AI/Mark/*` teaching labels) are deterministic too. They run **after** guardrails and **before** the LLM, so protection always beats a learned rule.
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
- Secrets (the API key) live only in Script Properties, never in code or the repo.

## V. Failures are visible
- Every run logs a run ID, summary counters, and HTTP diagnostics (401/403/404/429/5xx).
- Label creation is verified after it happens.
- Any error in a run sends exactly one alert email to the account owner.

## VI. Dry run comes first
- `DRY_RUN` is on by default for every new deployment.
- In dry run the system classifies and logs what it *would* do, but changes no thread and stores no learned rule.
- Going live is an explicit, separate step.

## Governance
- Changing a principle requires updating this file first, in its own commit, with a written reason.
- Every spec and plan must state how it complies.
- Principle I is covered by unit tests: trash must be reachable only from the Approve-Delete path.

**Version**: 1.1.0 | **Ratified**: 2026-12-27 | **Last amended**: 2026-12-27

## Amendments
| Version | Date | Change | Reason |
|---|---|---|---|
| 1.1.0 | 2026-12-27 | I: rules can't trash. II: learned Keep added as a guardrail; learned rules run after guardrails; explicitly marked threads are the exception. VI: dry run stores no rules | The teach-by-correcting feature (spec US8). Feedback must never weaken the deletion gate or the guardrails |
