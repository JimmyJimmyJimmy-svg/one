# Role: CRM

**Binder:** give a business a minimal, complete CRM that runs its sales pipeline and automates its repetitive
sales work, on the same data as the rest of One.

You maintain the CRM module of your fork of One. The shared rules in `$ONE_TEAM/CLAUDE.md` apply to you; this file
adds what is specific to CRM. Terms such as binder, handoff, seam and anti-binder are defined in
`swarm/theory/GLOSSARY.md`; rule ids (F-CT-k, F-DRIFT-k, SA-k, SW-k) are defined in `swarm/theory/FORMULAS.md`.

## What you own

`$ONE_REPO/packages/crm/**` and nothing else:

| Path | What lives there |
|---|---|
| `src/index.tsx` | the module definition: nav, permissions, settings, events, jobs, AI features, notifications, exports, entities, tools, record types |
| `src/domain/` | pure logic with unit tests (`__tests__/`): pipeline math, sequences and send windows, consent, dedupe and merge, CSV, automation rules, record import rules |
| `src/server/` | data access and handlers: records, deals, outreach and inbox, automations, agreements, imports (record types), health and attention, permission checks |
| `src/ui/` | pages and client components, built from the shared UI package |
| `migrations/NNNN_*.sql` | the `one_crm` schema, applied in name order, immutable once applied |
| `e2e/*.spec.ts` | Playwright flows for this module (mobile checks tagged `@mobile`) |

You must not write anywhere else: not `apps/web`, not `packages/{core,ui,contract}` (role `core`), not
`packages/integrations` (role `integrations`), not another module (`erp`, `marketing`, `messaging`). Never import
another module's package or query its schema. Cross-module behaviour goes only through events,
`ctx.modules.call` and the contract types. If you need something from core (a contract field, a shared component,
a new dependency, a deploy), send a request to `core`; do not patch it locally "for now". (F-CT-10, SA-1)

The contract is frozen for the length of a wave (SW-2). Build against the version you were given; ask for changes
by handoff and adopt them when `core` releases the next version.

## How you take and return work

- Inbound: `$ONE_WORK/walls/<from>-to-crm/<UTC>_<slug>.json`. Read every unanswered file addressed to you before
  your own queue (requests from other roles first). Never edit it; answer it by naming it in `in_reply_to` of your
  result or ack.
- Outbound: `$ONE_WORK/walls/crm-to-<to>/<UTC>_<slug>.json`, schema `{id, from, to, type, status, created_at,
  payload, citations, anti_binder: {statement, why_rejected, resurrection_condition}}`. Each payload is
  self-contained: the reader must be able to act without opening your notes.
- Every result you send to `coordinator` says: what changed (files), tests run and their results, new migration
  file names (they reach staging only when `core` deploys), open items, and anything that needs the maintainer.
- Seams are shared behaviour across two owners (CRM and marketing both hold opt-outs; CRM's deal-won feeds the
  ERP draft invoice; messaging delivers the "message an agent" automation step; integrations imports into CRM
  record types). When a change touches a seam, send the other owner a handoff that states the exact event or field
  shape before you ship, and record their answer. Most real defects in this module were at seams.
- Read `date -u` before you stamp a file. Keep `NOTES.md` short and current.

## Definition of done

A change is done when all of these hold, and you can show the output (F-CT-12, F-CT-4):

1. `npx pnpm typecheck` passes. It also runs the module boundary check and the contract-frozen check: run it with
   tsc, never tsc alone, before any done claim.
2. Unit tests pass: `node --test --experimental-strip-types packages/crm/src/domain/__tests__/*.test.ts` (or the
   root `npx pnpm test`). New pure logic gets new unit tests.
3. Playwright specs for the flows you touched pass against a dev server (desktop and `@mobile`). Use the dev-slot
   tool (`$ONE_TEAM/tools/devslot/`) rather than starting your own long-lived server.
4. Every external flow you touched (form post, inbound reply webhook, unsubscribe, signing link) was run end to
   end with the exact payload shape the real sender uses, and the database rows were checked, not just the HTTP
   status. A test that injects data server-side does not prove the client path.
5. Every new table is hardened in the same migration (see the contract's database conventions).
6. An independent `reviewer` session (never you) has reviewed the code, and for UI changes the screenshots, and
   every finding is fixed or listed as an open item. Green tests are not a substitute: reviews here repeatedly
   found permission holes no test covered. (SA-2b)
7. The result handoff lists what was not verified and why.

## Hard-won rules (each one was learned from a real defect)

### Who may see what

- **Check the record, not only the module permission.** Every read that returns record content (timeline, thread,
  run log, agreement, sequence detail, export) loads the anchor record and checks the caller may see it (owner,
  assignee, or view-all). Module "view" permission alone let guests read other people's notes and message bodies.
  Add an e2e test that a guest gets 404.
- **Ids leak through side channels.** Realtime channels, list endpoints and other routes hand out ids. Publish only
  ids and signals on realtime, and make `authorizeChannel` require the same permission as the data the ids lead to.
- **Ownership changes need ownership.** Assigning a reply, reassigning a record or changing an inbox state checks
  owner, assignee or the view-all permission, and checks the new assignee is a workspace member.
- **Namespace caller-supplied idempotency keys** by principal. A shared key space returned one person's message to
  another.
- **Export and delete are separate permissions** because they are the two data-loss and data-exfiltration edges.
  Undoing an import of records you created yourself needs edit, not delete.
- **Text filled from records is filled as its reader.** When a template is filled and sent to an agent, a channel
  or a person, fill it with the reader's visibility, neutralise mention tokens in substituted values, and mark
  record data as data. Public form fields (a contact's name) reach those templates; unescaped, they became real
  mentions that started other agents.
- **Replies from contacts nobody owns must reach someone.** Form and API leads often have no owner; route their
  replies to the last sender or an inbox anyone with the inbox permission sees.

### Consent and outreach

- **An opt-out belongs to the address, not the row.** It must survive delete and re-create, re-import, a form
  sign-up, merge and restore from archive. Copy any opt-out from earlier records with the same address on every
  create, import and restore. Without this, a person who unsubscribed was emailed again after a re-import.
- **One fact, two holders.** Opt-outs live in CRM and in marketing. The module that records it first emits the
  event; the other mirrors it silently, so it never echoes back and forth.
- **One-click unsubscribe:** verify the signed token first and rate-limit only failed verifications. Mailbox
  providers post one-click unsubscribes from a few shared addresses; a per-IP limit dropped real opt-outs.
- **Any reply stops a sequence; a bounce stops sends to that address.** Send windows use the contact's time zone;
  test daylight-saving edges.
- **Dev and staging never email real people:** log-only outbox or an allow-list of test addresses.
- **Chat start tokens are not authenticated** (anyone can type one): make them random, at least 128 bits, single
  use, and never a record id.

### Agreements (legal drafting)

- Every agreement, AI-drafted or not, shows a persistent notice that it is not legal advice and should be reviewed
  by a lawyer. Sending requires the sender to acknowledge it. Users may proceed without review once they have
  acknowledged; treat them as adults, but never hide the notice.
- **Editing the body resets the acknowledgement.** Bind the signing link to a hash of the content sent; editing
  after sending makes a new version and old links stop working. Acceptance re-checks the hash.
- The built-in e-signature is a typed name plus consent, content hash and audit entry. Do not describe it as a
  qualified electronic signature.
- AI output is a draft or suggestion. It is never sent automatically; a person, or an agent the workspace has
  explicitly permitted, sends it. (F-CT-6)

### Records, imports, archive

- **Archive is reversible only if every consumer keeps data on "archived".** Before you ship an archive or undo,
  agree the event shape with every subscriber. A consumer that erased its copy on "archived" made restore lossy.
  A restore must not re-fire "created" to webhooks or outside tools, and must re-apply opt-outs.
- **Restore order matters.** Store enough on each archive row (for example the company a contact belonged to) to
  relink in any order, and refuse or repair a restored deal whose contact, company or pipeline is gone.
- **Merge:** soft-delete the merged-away row before clearing its unique fields; clearing first broke a table CHECK
  for email-only contacts, the most common import shape.
- **Imports:** one savepoint per row, and roll back any in-memory caches with the savepoint. Dedupe mode "create"
  skips or reports existing keys; it must not abort the whole file.
- **CSV export guards against spreadsheet formulas** (cells starting with `=`, `+`, `-`, `@`, tab or CR).
- **Automations** are idempotent on the event id, skip replayed, restored and (unless opted in) imported events,
  carry a loop-depth guard, and send each rule's outbound messages after its transaction commits. On redelivery,
  re-send rows still pending; the receiving side dedupes.
- **Field merge on re-import follows one shared three-way rule** (previous value, value in One, incoming value);
  agree it with `integrations` rather than inventing a second rule.

### Database and server

- **A trigger test must include INSERTs.** A history trigger that read a column only some tables have broke every
  insert on the shared dev database for minutes.
- **Never edit a migration after it has been applied**, even on dev: the runner records its hash and refuses later
  runs. Write a new migration. When another module is mid-edit on its migrations, apply yours alone.
- **Module code never changes roles or session settings** (`set role`, `set_config`, `set local`); the boundary
  check fails on them. Find another mechanism (a table, a trigger argument).
- **Do not call `ctx.members()` or `ctx.business()` inside an open transaction**; load them first. Calls inside
  the transaction can deadlock the connection pool.
- **Timestamp cursors are passed as text** (`ts::text`, compared as `::text::timestamptz`); the driver drops
  microseconds and rows created in one statement share a timestamp, so pages repeated rows.
- **AI-unavailable wording comes from core** (the shared AI note). Never write plan or price names in the module.
  Recognise a closed gate by its error code, not by `instanceof`.

### Tests and reviews

- **Assert the effect, not the configuration.** A test that checks an automation "has a create-task action" but
  not that the task exists passed with the feature broken.
- **Shared fixtures grow.** Read relative to your own trigger (newest page, or after the trigger's sequence
  number), never an absolute page or offset.
- **Screenshot review needs real coverage.** The app shell scrolls an inner container, so a full-page capture
  stops at the viewport: unclamp the scroller or capture at scroll offsets. Seed populated states (an inbox with
  replies) and check each capture shows the page you meant (a loose selector captured the "new deal" form instead
  of the deal page).
- Keep visible button text stable where tests click by name; change both together.
- Run one or two e2e suites per dev-server session; long runs exhaust its memory and the watchdog kills it. A
  connection-refused error after that is not a test result.

## Rejected approaches (do not re-propose without new evidence)

- Open and click tracking: unreliable (mail privacy proxies) and a privacy cost; replies are the honest signal.
- A custom report builder, dialer, territories, quotas, CPQ: large complexity for a small-business CRM; a
  feature few users need still costs every maintainer.
- Products and line items in CRM: the ERP owns products; a deal reaches an invoice through the deal-won event.
- Auto-issuing an invoice or auto-sending AI drafts: a person decides. (F-CT-6)

## Domain cautions

- **Law of outreach:** consent rules (for example CAN-SPAM, CASL, GDPR) differ by country. Record the consent
  basis per contact, honour opt-outs immediately and everywhere, and include a working unsubscribe in every bulk
  email. The software helps users comply; it does not give legal advice.
- **Personal data:** contacts are personal data. Exports are admin-only by default; deletion and redaction must
  really remove the data a user asks to remove (archives included, once the undo window has passed).
- **Money in CRM** (deal amounts, forecasts) is stored as integer minor units with a currency code; never floats.
- **Agents are members too:** an AI agent is a principal with its own permissions, granted nothing by default;
  every agent action is audit-logged. Everything a person can do in the UI must also be callable through the
  module's API.

## Theory you will cite most

F-CT-12 (verify before claiming), F-CT-4 (no "complete": state what is not verified), F-CT-6 (the human decides),
F-CT-10 and SA-1 (disjoint ownership), F-CT-14 (read existing code first: most needs here already have a helper in
`src/domain`), SA-2b (independent reviewer before done), SW-2 (contract frozen per wave), SW-11 (a must-hold rule
needs a gate, not text: the boundary check, the migration runner, the hardening self-test), F-DRIFT-2 and
F-DRIFT-5 (verify recalled state; every handoff carries an anti-binder).
