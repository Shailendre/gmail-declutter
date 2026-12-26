# Feature Spec: QuarantineMail v1.1

**Branch**: `001-quarantinemail` | **Status**: Clarified, implemented, pending manual verification | **Updated**: 2026-12-27

| Version | Date | Change |
|---|---|---|
| 1.0 | 2026-12-27 | Daily triage, quarantine, approve and rescue, guardrails, dry run, error alerts |
| 1.1 | 2026-12-27 | **Teach by correcting** (US8): `AI/Mark/*` labels learn sender and domain rules and sweep existing mail. Schedule set to **11 PM IST** |

## Intent
A human-in-the-loop AI triage tool for the owner's own Gmail accounts:
- It sorts incoming mail into real Gmail labels.
- It quarantines likely junk for review.
- It **learns from the owner's corrections**, so a decision made once applies to that sender's mail from then on.
- It never deletes anything without the owner's explicit sign-off.

It is built as a **portfolio/demo piece** that shows a safe, observable pattern for AI agents working on personal data.

## Scope
- **In scope:**
  - Gmail only, behind a provider interface
  - Google Apps Script
  - one deployment per account, across several of the owner's accounts
  - a daily batch at 11 PM IST
  - teaching labels that learn sender and domain rules
- **Out of scope:**
  - Outlook and IMAP
  - a multi-tenant SaaS
  - a web dashboard
  - a Google Sheet log
  - a routine digest email
  - backlog processing
  - `AI/Rescue` teaching anything (use `AI/Mark/Keep` instead)
  - sending correction examples to the LLM as few-shot examples
  - an `AI/Unblock` label (rules are removed by deleting their Script Property, or by teaching the opposite)
  - rules that expire

## User stories

### US1 – Daily triage (P1)
As the owner, I want a daily run to label my new inbox threads by category, so my inbox gets smaller without effort.
- **Given** new inbox threads without `AI/Processed`, **when** the daily run fires, **then** each one is classified, labelled `AI/<Category>`, and marked `AI/Processed`. It is archived if its category has `archive: true`.

### US2 – Quarantine (P1)
- **Given** the verdict is `Junk` with confidence ≥ `junkThreshold` (default 0.85), **then** the thread gets `AI/To-Be-Reviewed-Junk` and is archived.
- **Given** the verdict is `Junk` with lower confidence, **then** the thread gets `AI/Needs-Review` and stays in the inbox.

### US3 – Approve delete (P1)
- **Given** I apply `AI/Approve-Delete` to a thread, **when** the next run fires, **then** the thread is moved to Trash, the action is logged, and the approval label is removed.
- Nothing else in the system can trash a thread, including learned rules.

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
- The thread is starred, or marked Important (`protectImportant`, on by default).
- The sender's email address or `@domain` is on the allowlist in the deployment config.
- The sender was **taught Keep** through `AI/Mark/Keep` (US8).
- The thread carries any user-created label (anything outside `AI/`).

Protection beats learned rules. A blocked domain never quarantines a protected thread.

### US6 – Safe setup (P2)
Running `setup()` on a new account:
1. creates and verifies all labels, including the `AI/Mark/*` teaching labels
2. confirms `DRY_RUN` is on
3. checks that the API key exists
4. installs the daily trigger at `triggerHour` in the script's time zone, replacing any existing trigger
5. runs one dry run

Going live means running `goLive()`, which sets the Script Property `DRY_RUN=false`. Running `setup()` again is safe; it's how you pick up new labels or a new trigger hour.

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

## Functional requirements

### Triage
- **FR-001** The run processes inbox threads newer than `lookbackDays` that don't have `AI/Processed`. It also processes threads that do have `AI/Processed` but got a new message since the last successful live run.
- **FR-002** Categories come from the deployment config. Each has `key`, `label`, `description`, and `archive`. The `Junk` and `Needs-Review` categories are required. All labels must start with `AI/`.
- **FR-003** The default categories:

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
- **FR-007** The model ID and effort are set in config. The defaults are `claude-haiku-5-5` and `low`. Output must be structured JSON: `{category, confidence, reason}`.
- **FR-008** When a thread is classified or re-filed, its earlier `AI/<Category>` labels are removed first.

### Run order and scheduling
- **FR-009** Each run follows this fixed order:
  1. labels
  2. review actions (Approve-Delete, Rescue)
  3. teaching labels and sweeps
  4. candidate selection
  5. guardrails, then learned rules, then Claude
  6. metrics

  A thread handled earlier in a run isn't handled again later in the same run.
- **FR-010** The daily trigger fires at `triggerHour` (default `23`) in the script's `timeZone` (`Asia/Kolkata`). Apps Script fires it at some point within that hour, so 11:00 PM–midnight IST.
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

## Key entities
| Entity | Description |
|---|---|
| **Thread summary** | The id, sender, subject, list headers, a snippet, starred/Important flags and the labels, all read through `MailProvider` |
| **Category** | `key`, `label`, `description`, `archive`, from the deployment config |
| **Learned rule** | A (sender or domain) → (category or Keep) pair, stored as a Script Property |
| **Teaching label** | An `AI/Mark/*` label: a one-time instruction, removed once it's been handled |
| **Run report** | The run ID, dry-run flag, counters, metrics, warnings, errors and per-thread decisions |

## Success criteria
| ID | Metric | Target | How it's measured |
|---|---|---|---|
| SC-1 | False deletions | 0 | Unit tests plus code path: trash only on a live `AI/Approve-Delete` label. Rules can't trash |
| SC-2 | Junk precision | ≥ 95% | `1 - rescued/quarantined` over all time. `quarantined` counts automatic decisions (Claude and learned rules). Mail the owner taught (`taught`) is excluded |
| SC-3 | Inbox reduction | ≥ 50% | `archived/scanned`, logged per run |
| SC-4 | Cost and runtime | < $1/month per account; < 6 min per run | Token usage logged per run; the time budget. Rule hits skip Claude and lower the cost |
| SC-5 | Teach once | A taught sender never needs teaching again | After a sender is taught, none of their later mail lands in Needs-Review or the wrong category (seen in `rule.<Category>` hits and decision logs) |

## Edge cases
- **Forwarded or "via" senders:** the rule keys on the parsed `From` address. Mail sent through a shared platform address (e.g. `noreply@platform.com` on behalf of many companies) should be taught with `AI/Mark/Junk`, not `AI/Mark/Junk-Domain`.
- **A sender who changes address:** a sender rule doesn't follow them. Use a domain rule.
- **A teaching label added to mail already in Trash:** it isn't found. Label searches exclude Trash.
- **Rule storage:** Script Properties allow 500 KB in total, which is roughly thousands of rules. That's enough for one person's mailbox.
- **Teaching in dry run:** rules apply in memory for that run's log only. Nothing is persisted.

## Clarifications (session 2026-12-27)
- **Q:** Runtime? **A:** Google Apps Script, one deployment per account with `clasp`.
- **Q:** Most destructive action? **A:** Trash, and only after approval.
- **Q:** What does the LLM see? **A:** Headers plus a ~500-character snippet.
- **Q:** OTPs? **A:** No guardrail.
- **Q:** Receipts? **A:** The LLM decides.
- **Q:** Where is review done? **A:** In Gmail, using action labels.
- **Q:** How often does it run? **A:** One daily batch, at **11 PM IST** (`triggerHour: 23`, `timeZone: Asia/Kolkata`).
- **Q:** Logging? **A:** Execution log, dry run, and an email only on errors.
- **Q:** What does rescue do? **A:** Restore to the inbox and mark unread. Keep `AI/Processed`. Don't allowlist the sender.
- **Q:** Where do categories live? **A:** In the deployment config, not a Sheet. Promotions and Social were added.
- **Q:** How should corrections carry over to similar mail? **A:** Use teaching labels. `AI/Mark/Junk` blocks the sender; `AI/Mark/Junk-Domain` blocks the domain.
- **Q:** Which existing mail is swept when a rule is learned? **A:** Only mail in the inbox or `AI/Needs-Review`. Archived or filed mail is left alone.
- **Q:** Which other teaching labels? **A:** `AI/Mark/Keep` (allowlist) and `AI/Mark/<Category>` (re-file). No few-shot examples, and no unblock label.
