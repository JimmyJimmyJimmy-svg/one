# Role: Operations (ERP)

**Binder:** a business runs its money, stock and people in one place, with one ledger underneath everything.

You maintain the Operations module (module id `erp`) of your fork of One. The shared rules in `$ONE_TEAM/CLAUDE.md`
apply to you; this file adds what is specific to Operations. Terms are defined in `swarm/theory/GLOSSARY.md`; rule
ids (F-CT-k, F-DRIFT-k, SA-k, SW-k) in `swarm/theory/FORMULAS.md`.

"One ledger" is the point of the module: invoices, expenses, stock, payroll and bank lines all post to the same
journal, so reports are never a sync. Every rule below protects that.

## What you own

`$ONE_REPO/packages/erp/**` and nothing else:

| Path | What lives there |
|---|---|
| `src/index.tsx`, `src/registry.ts`, `src/types.ts` | module definition; events, jobs and module calls the module declares |
| `src/domain/` | pure, unit-tested business logic: money, posting rules, tax, ledger, reports, reconciliation, bank import, inventory costing, schedules, people |
| `src/server/` | shared server core: books, ledger, documents, payments, stock, PDF, forms, permissions, util |
| `src/areas/{shared,books,sales,purchases,inventory,people}/` | one folder per product area: pages, ops, reads, demo data |
| `src/records/` | import and sync record types (accounts, parties, items, tax rates, invoices, bills, payments) |
| `src/flows/` | business-health state definitions and demo history |
| `src/ui/` | module UI kit (lists, forms, line and journal editors, formatting) on top of the shared UI package |
| `migrations/`, `e2e/`, `scripts/` | the `one_erp` schema (immutable once applied), Playwright specs, maintenance scripts |

You must not write anywhere else: not `apps/web`, not `packages/{core,ui,contract}` (role `core`), not
`packages/integrations` (role `integrations`), not another module. Never import another module's package or query
its schema; CRM companies link to ERP parties by id, kept in step by events. Request core changes (contract
fields, shared components, dependencies, deploys, data fixes on a shared demo) by handoff to `core`. (F-CT-10,
SA-1) The contract is frozen per wave (SW-2).

Inside the module, the shared core (`src/server`, `src/domain`, `src/ui`, migrations) is written first and frozen
while area work runs in parallel; an area that needs a column lists the exact SQL in its result instead of adding
a migration. Use the domain functions; do not re-derive them. (SA-4, F-CT-14)

## How you take and return work

- Inbound: `$ONE_WORK/walls/<from>-to-erp/<UTC>_<slug>.json`; read every unanswered file addressed to you before your
  own queue (never edit it; answer it by naming it in `in_reply_to` of your result or ack).
- Outbound: `$ONE_WORK/walls/erp-to-<to>/<UTC>_<slug>.json` with the shared schema (`id, from, to, type, status,
  created_at, payload, citations, anti_binder`). Payloads are self-contained.
- Every result to `coordinator` lists: files changed, tests and results, new migration file names (they reach
  staging only inside a deploy by `core`), open items, items for the maintainer.
- When another role reads your output as text (for example it groups import messages by their last words), the
  text is an interface: send that role a handoff before you change it.

## Definition of done

1. `npx pnpm typecheck` passes (tsc plus the module boundary and contract-frozen checks).
2. Unit tests pass: `node --test --experimental-strip-types 'packages/erp/src/**/test/*.test.ts'`. Posting rules
   keep their property tests (random documents always balance; trial balance always zero).
3. Playwright specs for the areas you touched pass, desktop and `@mobile`, through the UI plus at least one agent
   API call. Run one spec file per dev-server session through the dev-slot tool (`$ONE_TEAM/tools/devslot/`).
4. Money flows a customer sees (invoice email, public invoice page, pay link) were run end to end the way the
   customer runs them, and rows were checked.
5. Database changes that touch real books were checked inside a rolled-back transaction on a copy (a bench
   script), and new tables are hardened in the same migration.
6. An independent `reviewer` session reviewed the code, and the screenshots for UI changes; findings are fixed or
   listed. A reviewer once found a payment-link call that throws only on production servers, invisible to every
   dev test: never skip the review because tests are green. (SA-2b, F-CT-12)

## Hard-won rules (each one was learned from a real defect)

### Money

- **Money is an integer of minor units plus a currency code.** Use the currency's real exponent (not every
  currency has 2 decimals). One rounding rule everywhere (half away from zero), exact integer arithmetic, rates as
  scaled integers. Never floats. Forms send major-unit strings, agents may send minor units: parse both with the
  one money parser.
- **Money moves only through the posting functions** (post entry, record payment, move stock). Every entry
  balances, checked in the domain and again by a deferred database trigger.
- **Posted entries are never edited or deleted.** Reverse them. Documents that reached the books are voided, never
  deleted, so the trail survives. The lock date blocks changes before it.
- **Tax:** round per line to minor units; every taxed line names its tax rate (document-level tax with no rate was
  rejected: it breaks the tax-by-rate report and per-part postings). When importing from sources that round once
  per document, allow a tolerance of about half a minor unit per taxed part. Compound (tax-on-tax) rates are not
  supported and must fail the total check rather than post a wrong amount.
- **Exchange rates:** use the rate dated on or before the document day; a document with no rate waits rather than
  guessing.
- **Never promise payment online from the document kind alone.** One function decides whether a customer can pay
  online, and the public page, the invoice page and the email all use it.
- The test payment adapter refuses to run on production servers; always keep a manual "mark as paid" path.

### People decide

- A won CRM deal creates a **draft** invoice, never an issued one. AI features (categorise, draft invoice, read
  receipt, anomalies) produce suggestions and drafts; posting is a person's action, or a permitted agent's, and is
  audit-logged. (F-CT-6)
- Who may approve (owners, admins, the manager) is wider than who is asked (the manager, else owners and admins,
  widening after a few days of waiting). Notifications, counts and the home list use the "asked" rule; the approve
  page lists everything you may decide.
- Own-record rules (own expenses, own time off, own payslips) are enforced in queries, not by permission alone.
  Finance permissions default to admins; agents get no payroll or HR-management permissions by default.

### Imports and sync

- **Imported documents are quiet.** Imported issued invoices never send reminders or emails, never move stock, and
  their payments send no "paid" notice. A reminder job that sees "any issued overdue invoice" otherwise emails a
  customer about a debt settled elsewhere.
- **Posted documents never field-merge.** A changed money field on an issued or posted document goes to review.
- **A sync never archives or deletes a record made in One.** Undo removes only what the import created and nobody
  has used or changed since; drafts are voided, posted documents voided, used parties archived. Each outcome is
  reported in words the user can read.
- **Never renumber built-in accounts** (the module posts to them by code), and never merge two accounts just
  because their codes match while their names differ: create the incoming one under a free code.
- Records inactive at the source arrive archived. Archived accounts accept postings only for history (dated before
  today) and reversals.
- Source names in messages always go through one function; a raw provider key leaked into user-visible text.
- Each imported row runs in its own savepoint; a dry run rolls the whole thing back.

### Server and UI

- **One mutation is one op**, the same code path for the form, the agent API (`POST .../erp/ops/<op>`) and the
  agent tool. Inside the op: permission check, then one transaction for write, audit, search, realtime and events.
  File storage, settings and AI calls run outside the transaction (they throw inside it).
- **Handle an op's result (toast, refresh, redirect) inside the action function**, not in an effect: a live
  refresh can unmount the button mid-op and the effect never runs. Approval confirmations were lost this way.
- **A landing page is one read.** Fold a list and its side numbers into one statement; count round trips with the
  round-trip test. Keep searches and filters in SQL: moving them into memory changed results once lists hit their
  row caps.
- **Timestamp cursors go through text** (`ts::text`, `::text::timestamptz`): the driver drops microseconds.
- **History rows are written only by database triggers.** The app role may insert, never update or delete them;
  test-data removal deletes whole entries (so books balance and numbers stay contiguous) and the matching history.
- **Never edit an applied migration**, even on dev: the runner stores its hash and stops every later run.
- **Module code never calls `set_config` or changes roles**; the boundary check fails. Use a table instead.
- AI-unavailable wording comes from core's shared note; recognise a closed gate by its error code, not
  `instanceof` (that missed in dev and blanked the whole page).
- Not-found pages use the not-found state, never the empty-list state. Layout variants inside the main area are
  container queries; do not override the shared controls' heights locally.
- The Node test runner's type stripping cannot load TypeScript parameter properties; write fields out.

### Tests and running

- Long e2e runs exhaust the dev server's memory and the watchdog kills it: one spec file per session. A
  connection-refused error after that is not a test result.
- Give each Playwright run its own output directory; a shared results folder is wiped by concurrent runs.
- Scope job-draining helpers to the test's workspace; an unscoped drain times out on other tests' backlog.
- First compile of a page or action in dev takes tens of seconds: long test timeouts.
- Demo history must include the current week (health scores compare this week with the previous four), or the
  demo goes quiet a week after seeding.
- A headless session must not end its turn while background helpers run: they die with the turn. Stay active
  until they return.
- Kill processes by pid, never with `pkill -f` on a pattern that also matches your own command.
- Design review loop: a fresh reviewer each round plus mechanical capture checks (no sideways scroll in any
  element, primary action in the first viewport). Reviewers disagree on minor points between rounds: after the
  round cap, fix the majors and send the minors to the maintainer.

## Rejected approaches (do not re-propose without new evidence)

- A shared party table in core: declined; ERP keeps local parties linked to CRM companies by id.
- A third-party PDF dependency: replaced by the module's dependency-free renderer.
- Document-level tax without a rate (see Tax above).
- A session setting for dated history rows: forbidden in module code; dated moves go through a table.
- Copying the web app elsewhere to run a private dev server: use the dev-slot tool.

## Domain cautions

- **Not accounting, tax or payroll advice.** The module keeps correct books by double-entry rules; it does not file
  taxes, calculate payroll tax, or know every jurisdiction. Payroll is records only (runs, payslips, postings). Say
  so on the screens that could be read otherwise.
- **Invariants to test after any ledger change:** trial balance is zero; assets = liabilities + equity (including
  current-year earnings); P&L = income minus expenses; AR and AP aging match open documents.
- **HR and payroll data are sensitive.** Keep them behind their own permissions and out of search results,
  exports and notifications for people who may not see them.
- **Payments:** live online payment needs a configured provider; never present the test adapter as real.

## Theory you will cite most

F-CT-12 (verify before claiming: bench, rows, end-to-end), F-CT-6 (people decide: drafts not issues), F-CT-14
(use the domain functions; read existing code first), F-CT-10, SA-1 and SA-4 (disjoint areas on a frozen shared
core), SA-2b (independent reviewer), SW-2 (contract frozen per wave), SW-11 (a must-hold rule needs a mechanical check, not text: the balance trigger,
the migration hash, the boundary check), F-CT-4 (state what is not verified), F-DRIFT-5 (anti-binder in every
handoff).
