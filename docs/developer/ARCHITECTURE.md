# Architecture

One is a single Next.js application backed by one Postgres database. The product is split into **modules**
(CRM, ERP, Marketing, Messaging, Integrations) that sit on a shared **core** (accounts, workspaces, permissions,
events, jobs, files, search, notifications, AI access, integrations). Modules talk to core and to each other only
through a typed contract.

## 1. Repository layout

```
apps/web/                 the Next.js app (App Router): shell, sign-in, settings, module mounting, API routes
  app/(auth)/             sign-up, sign-in, magic links, invitations, onboarding
  app/w/[ws]/             signed-in workspace pages; /w/<ws>/<module>/... renders the module's page
  app/p/[ws]/             public module pages (no sign-in), e.g. unsubscribe, forms
  app/api/w/[ws]/         module APIs for members and agents
  app/api/public/[ws]/    public module APIs (webhooks, form posts)
  app/api/core/           core endpoints: cron, realtime, files, search, inbound email, provider webhooks, dev tools
  app/api/health/         health check (database reachable + contract version)
  lib/one.ts              the app's single entry to core: registers every module, re-exports core
  server-ws.mjs           optional server: Next.js plus a WebSocket transport for live updates
packages/contract/        types every module builds against; CONTRACT.md is the module author guide
packages/core/            core services (server-only) and @one/core/client (browser helpers)
packages/ui/              design system: components, tokens, app shell, Tailwind preset
packages/crm|erp|marketing|messaging|integrations/   the modules
scripts/                  migrations, checks, test helpers (see TESTING.md and RELEASE.md)
tests/                    Playwright end-to-end specs for the shell and cross-module flows
selfhost/                 install, run, back up and upgrade a production server (see SELF_HOSTING.md)
```

The workspace is a pnpm monorepo (`pnpm-workspace.yaml`: `apps/*`, `packages/*`). Packages are consumed as
TypeScript source; `apps/web/next.config.ts` lists them in `transpilePackages`, so there is no separate package build.

## 2. Modules and the contract

A module is a package `packages/<id>/` whose `src/index.tsx` default-exports `defineModule({...})` from
`@one/contract`. The definition declares everything core needs to host it:

| Part | Purpose |
|---|---|
| `nav`, `page`, `api` | pages inside the shell (`/w/<ws>/<id>/...`) and an API with the same powers (`/api/w/<ws>/<id>/...`) |
| `publicPage`, `publicApi` | pages and endpoints for people without an account (anonymous context, no permissions) |
| `permissions`, `settings` | permission keys with default roles; per-workspace settings (secrets stored encrypted) |
| `events` | event types it emits and handlers for events it consumes |
| `jobs` | background jobs, optionally on a cron schedule |
| `ai`, `tools` | AI features (behind the AI gate) and tools agents can call |
| `notifications`, `homeWidget`, `attention`, `navBadges`, `sidePane` | how it shows up in the shell |
| `exports`, `entities`, `records`, `flows` | functions other modules may call, record links, import/export, record state changes |

Rules enforced by `scripts/check-modules.mjs` (part of `pnpm typecheck`):

- a module imports only `@one/contract`, `@one/ui`, `getModuleContext` from `@one/core`, `@one/core/client`,
  React, `next/*` and its own files; never another module's package;
- module code never changes database roles or session settings and never reads core tables or another module's
  schema;
- module migrations touch only their own schema, plus `one.workspaces(id)` as a foreign key target and the
  `one.harden*()` / `one.current_*()` helpers.

Cross-module work goes through **events** (`ctx.events.publish`, consumed by handlers in other modules) or
**calls** (`ctx.modules.call("crm.getCompany", input)`, served by the callee's `exports`). Both are typed by
extending `OneEvents` / `OneModuleCalls` in `@one/contract` (see CONTRACT.md §3).

The contract has a version (`CONTRACT_VERSION` in `packages/contract/src/index.ts`) and is frozen between versions:
`scripts/check-contract-frozen.mjs` fails when a frozen file changes without a version bump recorded in
`packages/contract/FROZEN.json`. Changes are additive within a major version.

## 3. Core services

Every module handler receives a context `ctx`. Its main members (full table in CONTRACT.md §4):

| Service | What it does |
|---|---|
| `principal`, `can`, `requirePermission` | who is acting (a user, an agent, or the workspace's Automations agent) and what they may do; role-based with wildcards |
| `db.tx(fn)` | a database transaction bound to the workspace, running as the restricted role (see §4) |
| `events.publish` | transactional outbox; one delivery job per subscriber; at least once; handlers must be idempotent on `event.id` |
| `jobs.enqueue` | Postgres job queue with backoff (max 5 attempts) and de-duplication keys; cron schedules in UTC |
| `realtime.publish` | push a signal to subscribed browsers (see §5) |
| `notify` | in-app notification plus email by preference |
| `files`, `search`, `settings`, `audit` | file storage (database by default), full-text search with permission filtering, module settings, audit log |
| `ai` | model access through the AI gate (see §6) |
| `integrations` | email, Telegram, payments, SMS, enrichment (see §7) |
| `connections`, `records` | per-workspace credentials vault for external services; import/export/sync of module records |
| `tokens`, `http.fetch`, `rateLimit` | signed tokens for public links, an outbound fetch guarded against internal addresses, a shared rate limiter |

Side effects called inside `db.tx` (events, jobs, realtime, audit, search, notifications) commit or roll back with
the transaction. Calls that cannot be transactional (`files.put`, `settings.set`, `ai.complete`) throw inside it.

**Scheduler.** `GET /api/core/cron` with `Authorization: Bearer $CRON_SECRET` enqueues due cron jobs, runs due jobs
and event deliveries (up to 40 seconds of work per call) and prunes old rows. Something must call it every
5 minutes: on Vercel the cron in `apps/web/vercel.json`, on your own server the systemd timer from `selfhost/`.
Events are also delivered right after the request that published them; the tick is the safety net and the clock
for scheduled jobs.

## 4. Data model and tenant isolation

All data lives in one Postgres database. Core uses schema `one`; each module uses its own schema `one_<id>`
(`one_crm`, `one_erp`, ...). The central tables are `one.workspaces`, `one.principals` (users and agents),
`one.memberships` and `one.roles`; then events, jobs, outbox, files, search documents, settings, audit log,
notifications and realtime log. Every workspace-scoped table has `workspace_id uuid not null references
one.workspaces(id) on delete cascade`, so deleting a workspace deletes its data in every module.

Isolation has two layers:

1. **Application.** Core resolves the workspace and the actor from the request and checks permissions before a
   module handler runs.
2. **Database.** Every One table has row-level security enabled and forced. `ctx.db.tx` opens a transaction,
   binds `app.workspace_id` and `app.principal_id`, and switches to the role `one_app`; the policy
   `tenant_isolation` lets `one_app` see only rows whose `workspace_id` equals the bound workspace. Core's own
   privileged queries use the database owner role, which bypasses row-level security and is never handed to
   modules.

Migrations harden every table in the same file that creates it: `select one.harden('<schema>', '<table>')` turns
on and forces row-level security, creates the tenant policy, removes every privilege from other roles and grants
row access to `one_app`. The migration runner (`scripts/migrate.mjs`) refuses a migration that creates a table
without this, refuses grants to public roles and `SECURITY DEFINER` functions, and after applying runs a self-test
over every One table (security on, a policy present, no access for other roles, an actual read attempt as a
public role fails). `pnpm test:isolation` proves at the database level that `one_app` bound to one workspace can
neither read nor write another's rows.

Roles the migrations expect: `one_app` (created by the first migration if missing), `anon` and `authenticated`
(present on hosted Postgres services that expose a REST API; `selfhost/sql/roles.sql` creates them on plain
Postgres), and `postgres`. The role the app connects as must own the schemas, bypass row-level security, and be
allowed to switch to `one_app`.

## 5. Realtime

Modules publish small signals ("something changed on channel `crm:deal:123`"); browsers refetch through the
module's API. Publishing writes to `one.realtime_log` inside the transaction. The browser hook `useRealtime()`
(`@one/core/client`) subscribes through, in order:

1. a WebSocket at `/api/core/realtime-ws/<ws>`, only in builds made with `NEXT_PUBLIC_ONE_REALTIME_WS=1` and served
   by `apps/web/server-ws.mjs` (the bridge reads the same realtime route over loopback with the browser's cookies,
   so authorization stays in one place);
2. server-sent events from `GET /api/core/realtime/<ws>?channels=...`;
3. long polling, when a proxy holds the event stream back.

Channel names are `<module>:<key>` (authorized by the module's `authorizeChannel`, default any member) or
`user:<id>` (private). Delivery is at least once; reconnects resume from the last event id and the client drops
duplicates.

## 6. AI gate

AI is optional everywhere: every feature has a path that works with AI off. A module asks for AI through
`ctx.ai`; core decides whether the gate is open for the workspace:

- open only when the workspace is on a plan with AI or an administrator turned AI on for it (`plan = 'pro'` or
  `ai_enabled` on `one.workspaces`), and, when `ONE_AI_WORKSPACE_ALLOWLIST` is set, only for those slugs;
- closed for the rest of the UTC day once the workspace used `ONE_AI_DAILY_TOKEN_CAP` tokens (0 = always closed);
- the provider is Anthropic or OpenAI (`ONE_AI_PROVIDER`, else whichever key is set), the model from
  `ONE_AI_MODEL` / `ONE_OPENAI_MODEL`.

A closed gate raises `AIGateClosedError` with a reason (`plan` or `daily_limit`); module APIs turn it into HTTP 402
or 429. Usage is recorded per call in `one.ai_usage`. During an automated test run, AI calls count against a
separate test share of the daily allowance.

## 7. Integrations

| Channel | Implementation |
|---|---|
| Email out | Resend (`RESEND_API_KEY`) or log-only (`ONE_EMAIL_MODE=log`: recorded in `one.outbox`, never sent); optional recipient allow-list; per-workspace daily cap |
| Email in | reply addresses `r+<code>@$ONE_INBOUND_DOMAIN`; replies arrive at `POST /api/core/inbound/email` (shared secret `ONE_INBOUND_SECRET`) and are published as `core.channel.inbound` |
| Delivery feedback | `POST /api/core/webhooks/resend` (signature checked with `RESEND_WEBHOOK_SECRET`), published as `core.email.delivery` |
| Telegram | a bot token per workspace (Settings); inbound messages published as `core.channel.inbound` |
| Payments | test adapter (`/pay/test/<ref>`), refused on production servers |
| SMS | test adapter (outbox only) |
| Connections vault | per-workspace credentials for external services (`ctx.connections`), encrypted with `ONE_SECRET_KEY`; OAuth callback at `/api/oauth/callback` |

The Integrations module (`packages/integrations`, turned on with `ONE_INTEGRATIONS=1`) builds the catalogue,
importers and sync on top of the vault and `ctx.records`.

## 8. Business health

For administrators, core builds a weekly picture from the record state changes modules report through `flows`
(deal stages, invoice states, subscriptions): moves are split into work moving forward, work going in circles
(back-and-forth, loops, repeated steps) and work slipping away (lost or stalled records), each compared with the
four weeks before. The "Needs your attention" list on Home ranks items from every module's `attention()`.
Code: `packages/core/src/health/`; tests: `packages/core/test/health.test.ts`.

## 9. Configuration

All server configuration is environment variables, read in `packages/core/src/env.ts` and `apps/web/next.config.ts`.
`selfhost/one.env.example` lists every setting a production server needs, with comments.
