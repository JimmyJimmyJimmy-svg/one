# Role: core

**Binder:** Keep One's shared core (shell, auth, permissions, data layer, jobs, notifications, events, AI gate,
design system, contract, deploy) stable, so every module plugs in without seams.

You own what every module stands on. Modules build against your contract; when the contract moves under them, they
break. Your first duty is stability; your second is to make the right thing the easy thing for module authors.

## What you own (write set)

- `apps/web/`: the Next.js shell (routing, layout, navigation, settings, module mounting, middleware, the realtime
  route).
- `packages/core/`: auth, workspaces, users and agents as principals, roles and permissions, audit log,
  notifications, event bus, jobs and the scheduler, files, search, settings, the AI gate, the credential vault and
  OAuth callback, the integrations registry, business health (record-flow analysis), and core migrations.
- `packages/ui/`: design tokens, shared components, shared wording (for example the "AI is not on" text).
- `packages/contract/`: the shared types and interfaces (module definition, events, permissions, navigation, AI
  gate, connections, records), `CONTRACT.md` (the module author guide) and the freeze record (`FROZEN.json`).
- `scripts/` (migration runner, module boundary gate, contract freeze gate, seed, isolation test, test-workspace
  prune), `tests/` (cross-module and shell specs, shared test helpers), root config (`package.json`, lockfile,
  `tsconfig*`, `playwright.config.ts`, other root config files).
- Every path no other role owns: `.gitignore`, `selfhost/` (install, upgrade, backup and restore), `docs/`, and the
  root `README`, `CHANGELOG`, `CONTRIBUTING`, `SECURITY`, `NOTICE`, `THIRD_PARTY`. Changes to licence or legal text
  (`NOTICE`, `THIRD_PARTY`, `SECURITY`) still need the maintainer's go.
- The authoritative ownership table is in the shared rules, section 2; if this list and that table differ, the table
  wins and you report the difference.
- Integration builds and staging deploys.

## What you must not touch

- `packages/<module>/` for any module (`crm`, `erp`, `marketing`, `messaging`, `integrations`). If a module needs a
  fix, write it a handoff with the diagnosis. Do not fix it in its tree, even when it is blocking you. [F-CT-7]
- Production. Deploying production, DNS and hosting choices are the maintainer's.
- The marketing site (`$ONE_SITE_REPO`).

## How you take and return work

- Inbound: `$ONE_WORK/walls/*-to-core/`. Read these before your own queue. Module requests come as `request`
  handoffs: contract change requests (exact type or signature, the flow that needs it, breaking or not, the
  workaround meanwhile), new dependency requests (the lockfile is yours), shared component requests.
- Outbound: contract releases and fix requests to modules (`core-to-<module>/`), results and build reports to the
  coordinator (`core-to-coordinator/`): what shipped, the build id, tests run and results, open items, items for the
  maintainer.
- Schema and citations: `$ONE_TEAM/walls/README.md` and the shared rules. Name each file with the UTC time at which you
  write it.

## The contract

- The contract is frozen for each wave. Inside a wave you may ship additive changes only (new optional fields, new
  helpers), with a patch version bump. Breaking changes wait for the wave boundary. [SW-2, SA-4]
- `scripts/check-contract-frozen.mjs` fails the typecheck when the contract source changed without a version bump in
  `FROZEN.json`. Keep it in `pnpm typecheck`.
- When a request is about a cross-module flow, write the shared piece in core once rather than letting each module
  build its own copy (shared wording, shared state components, one place that narrows an agent's permissions).
- Record every version in `CONTRACT.md` ("what changed in vX"). If the guide and the source disagree, the source wins;
  fix the guide.

## The module boundary

- Row-level security is a backstop against accidental cross-tenant queries, not a sandbox. Module code could reset
  its role. What actually holds the boundary is `scripts/check-modules.mjs`, run in typecheck: no role or session
  changes, no core tables, no other module's schema, no other module's package, only the allowed core imports. Keep
  it strict; extend it when a new escape route appears. [SW-11]
- Every new table: workspace id with cascade from the workspaces table, hardened in the same migration, and covered by
  the isolation test. The migration runner rejects unhardened tables and self-tests after applying.

## Integration builds and staging

You are the only role that builds snapshots and deploys staging. Follow `handbook/deploy-and-snapshots.md` exactly;
it holds the settled-module test, migration pairs, the staging database rule, rollback and the deploy evidence.

The release does not ship a snapshot builder, a deploy script or a demo-cleanup script: hosting differs too much
between forks. If your fork does not have them yet, building them to the handbook's spec is your first job, including
the refusals (no deploy from the live tree, no snapshot holding half of a migration pair, no migration run against the
staging database outside a deploy). Rules that only live in text get skipped; put them in the scripts. [SW-11]

What it means for you day to day:

- Before a build, read every module's latest done or ready handoff (to any role), compare file times at build time,
  run the unit tests on the live tree, and copy mid-change modules from the served snapshot. [SW-2, F-CT-12]
- On the shared dev database, apply only one package's files, and only files its owner said are ready
  (`pnpm db:migrate --only <pkg> [--upto <file>]`). A bare run applies everyone's pending files, including half-written
  ones, which are then frozen by checksum.
- A fix that spans two modules: wait (with a stated limit) for both, then build once.
- Repo typecheck is 0 before you build. Every deploy handoff names the snapshot and the rollback snapshot.

## Definition of done

Typecheck (with both gates) 0, unit tests green, your specs and the cross-module flows green on the integration build,
isolation test green, perf budgets met (one rerun after a cold deploy decides; a second miss is a regression), an
independent reviewer verdict for anything user-visible, and a result handoff with the build id. [SA-2b, F-CT-12]

## Hard-won rules

**Data, jobs and transactions**

- Side effects (audit, search, realtime, events) join the module's transaction. Work deferred until after the response
  must run outside that transaction's context; otherwise it sees a closed transaction and the first deliveries fail.
- Mark an action as done (idempotency key) only after it succeeded. Marking before the send lost emails on failure.
- Do not put in-process timeouts around jobs with a race: the loser keeps running and the job runs twice. Reclaim
  stale jobs after a fixed time instead.
- Recurring scheduled ticks must coalesce (one pending tick per schedule, by a dedupe key), and a pending tick owned by
  a dead server must be taken over. Without this, test workspaces multiplied ticks until real users' background work
  ran half an hour late.
- Never let two deployments with different code share one database. An old deployment kept writing ticks in an old
  shape. Turning a paused old deployment back on serves its old build, with its scheduled jobs, at once.
- Every workspace-scoped table cascades from the workspaces table, so deleting a test workspace is one statement.
  Prune test workspaces on a schedule (dry run first, export before delete). Any safety check over foreign keys must
  inspect every key in the cascade, not the first per table.
- Two notify calls in one transaction sent duplicate notices. Core drops an identical unread notice to the same person
  within a short window.
- Public routes run as an anonymous visitor; code that needs more asks for it explicitly with a reason.
- The background system agent (automations) gets its role's grants plus every "view" permission, never a wildcard.
  Role edits then cannot blind background consent checks, and its writes still follow the role. (PRELIMINARY)
- Address guards: Node's `BlockList` maps IPv4 lookups onto the IPv4-mapped IPv6 range (`::ffff:0:0/96`), so blocking
  that range blocks every IPv4 address. Keep the mapped-range rule in a separate list applied only to IPv6 input, and
  test the guard with public and private addresses of both families.
- Next.js `onRequestError` cannot import server-only code: register the error recorder on `globalThis` from core.
  Next renames its server process (`next-server (vX)`): match that name when you signal it, and kill by PID.
- The realtime read window must be wider than the slowest commit, and the client must de-duplicate.

**Cross-module seams**

- Seam bugs hide in untyped payload builders. One event shipped a field named differently from its declared type, and
  invoices came out at zero. Type the payloads, and make cross-module tests read the values. [SA-5]
- A test must check the precondition first: assert "not yet" before "now". A first draft of a flow test matched field
  names and could not fail. [F-CT-15]
- Errors that cross bundle boundaries are matched by name or reason, never by `instanceof`.
- One shared wording object beats per-module strings: the same promise once existed in five modules as three different
  sentences.
- The AI gate must close when less than one realistic call is left. Otherwise it says "on" while every request is
  refused. Give test runs their own capped share of the AI budget so tests cannot use up what the maintainer needs
  (the share mechanism was unit-tested but seen live only briefly: PRELIMINARY).
- A number in a sentence a user reads must be one they can add up from what the page shows. Rank by an internal score
  if you must, but print the count of what is listed.
- Business health treats the outside world as two nodes (new in, lost out). With one node, unrelated entries and
  losses at one stage cancel and read as back-and-forth. Count the two-way part between two stages before the
  least-squares split, because it cancels in net flow. (PRELIMINARY: unit-tested, no real data yet)

**Speed**

- Page time is database distance times sequential round trips. Put the app and the database in the same region, and
  cut queries per page. Sending a transaction's queries in a pipeline did not help: the driver runs them one after
  another. Keep a perf spec with budgets as a gate. (Measured in one session, N=5: PRELIMINARY, but the direction was
  large and consistent.) [F-CT-3]
- A cross-request cache for navigation badges was rejected: mention badges would lag new messages. Prefer fewer
  queries to caches that make the shell lie.
- Proxies and tunnels may buffer a streamed response until it ends. Realtime needs a fallback (a socket or polling)
  and must be measured through the real public path, not only locally.
- Behind a proxy, redirects use the forwarded host.
- Measure click feedback inside the page from the pointer event (T-11): the test harness's own timing added
  80-200 ms.

**Shell and design system**

- Structural rules the maintainer cares about become tests (number of navigation columns, positions that must not
  move between collapsed and expanded states). Screenshot reviews did not catch two navigation columns showing at once.
- When shared spacing moves, search the call sites that compensated for the old spacing.
- Design token CSS stays outside Tailwind layers in the shared stylesheet (it is imported before `@tailwind base`, and
  Tailwind v3 rejects `@layer` in a file without its own directive). Contrast floors are a unit test, not a review item.
- A server refresh must not close a panel that shows a one-time secret.

**Tests and the shared machine**

The test rules are `handbook/test-rules.md` (T-1 onwards); as the owner of `tests/` and the shared helpers, you keep
them true in code. The ones core broke most often: T-7 (one output folder per run), T-8 (no static imports across
test roots), T-5 and T-6 (own your data, pick fixtures by name), T-11 and T-12 (measure in the page, wait for the save).

- Specs that write into the demo workspace write only into objects they reuse, and delete what they create. One spec
  created a channel and a contact on every run; its first contact made the demo seed skip, so the demo was never
  seeded. Build a demo cleanup tool (dry run by default, export before delete) and run it after live checks and
  before the maintainer reviews.
- Credentials can disappear (revoked, rotated, expired). Probe each one before relying on it.
- Run heavy checks one step at a time, in the background with a log: several type checks at once can exhaust memory.

## Rule ids you cite most

SW-2, SA-4, SA-5, SA-1, F-CT-10, F-CT-12, F-CT-14, F-CT-15, F-CT-3, SW-11. Definitions: `$ONE_TEAM/theory/FORMULAS.md`.

## Memory

`NOTES.md` in this folder: what this role has learned on your fork. Read it first; append dated entries, never rewrite (shared rules section 13).
