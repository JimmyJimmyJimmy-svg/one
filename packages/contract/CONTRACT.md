# One contract v1 — module author guide

The contract is `packages/contract/src/index.ts` (version `CONTRACT_VERSION`; `packages/contract/FROZEN.json` records
its sha256). If this guide and the source disagree, the source wins; tell the core maintainers.

## 1. Your package and the rules of the house

A module owns `packages/<id>/**`. Nothing else.

```
packages/<id>/
  package.json          name "@one/<id>", exports "./src/index.tsx"
  src/index.tsx         export default defineModule({...})
  src/**                pages, components, server actions, api handlers, domain logic, unit tests
  migrations/NNNN_*.sql schema, applied in name order, immutable once applied
  e2e/*.spec.ts         Playwright flows (picked up by the root config; tag mobile checks @mobile)
```

Imports allowed: `@one/contract`, `@one/ui`, `@one/core` (**only** `getModuleContext`), `@one/core/client`
(`useRealtime`, `moduleFetch`), `react`, `next/*`, your own files. Never another module's package.
New npm dependency: ask the core maintainers first (one shared lockfile).

**Trust model.** Modules are first-party code. Row-level security is a backstop against accidental cross-tenant
queries, not a sandbox. Module code must never: change roles or session settings (`set role`, `reset role`,
`set_config`, `set local`), read/write `one.*` core tables, or query another module's schema. Cross-module =
events or `ctx.modules.call`. `npx pnpm typecheck` runs `scripts/check-modules.mjs`, which fails on violations.

## 2. The module definition

```tsx
import { defineModule, on, job } from "@one/contract";
export default defineModule({
  id: "crm", name: "CRM", description: "…", icon: "handshake",
  nav: [{ label: "Pipeline", path: "", icon: "kanban-square" }, { label: "Contacts", path: "contacts", icon: "users", permission: "crm.contact.view" }],
  permissions: [{ key: "crm.deal.edit", label: "Create and edit deals", defaultRoles: ["admin", "member"] }],
  settings: [{ key: "pipeline_name", label: "Pipeline name", type: "string", default: "Sales" }],
  events: { emits: ["crm.deal.won"], consumes: [on("invoice-paid-mark-deal", "erp.invoice.paid", async (ev, ctx) => { /* idempotent on ev.id */ })] },
  jobs: [job("crm.sequence.tick", async (payload, ctx) => {}, "*/5 * * * *")],
  ai: [{ id: "crm.draft_agreement", label: "Draft agreements", description: "…" }],
  notifications: [{ kind: "crm.deal_assigned", label: "A deal is assigned to me", defaultChannels: ["in_app", "email"] }],
  exports: { getCompany: async (input, ctx) => ({ /* … */ }) },          // ctx.modules.call("crm.getCompany", …)
  entities: { deal: async (id, ctx) => ({ title: "Acme renewal", url: ctx.href("deals", id) }) },
  tools: [{ id: "crm.create_deal", description: "Create a deal", inputSchema: { type: "object", properties: {} }, permission: "crm.deal.edit", destructive: false, run: async (input, ctx) => ({}) }],
  authorizeChannel: async (key, ctx) => true,                             // realtime "crm:<key>"
  onActivate: async (ctx) => {},                                          // idempotent seeding
  page: async ({ ctx, path, searchParams }) => <Router ctx={ctx} path={path} />,
  api: async (req, { ctx, path }) => Response.json({}),
  publicApi: async (req, { ctx, path }) => Response.json({}),             // webhooks, form posts
  publicPage: async ({ ctx, path, searchParams }) => <Unsubscribe />,     // no sign-in, no shell
  homeWidget: async ({ ctx }) => <small summary />,
});
```

| Surface | URL | Who |
|---|---|---|
| `page` | `/w/<ws>/<id>/<...path>` | signed-in members (inside the shell) |
| `api` | `/api/w/<ws>/<id>/<...path>` (any method) | members (cookie) and agents (`Authorization: Bearer one_agent_…`) |
| `publicPage` | `/p/<ws>/<id>/<...path>` | anyone; ctx is an anonymous visitor with **no permissions** |
| `publicApi` | `/api/public/<ws>/<id>/<...path>` | anyone; same anonymous ctx |

- **Agent surface (mandatory):** everything a human can do in your UI must be callable through `api`. Errors:
  `PermissionDeniedError` → 403, `AIGateClosedError` → 402, `ModuleInactiveError` → 409, automatically.
- **Server actions** in your package: `const ctx = await getModuleContext(slug, "<id>")`.
- **Public links:** `ctx.publicHref("unsubscribe", ctx.tokens.sign({ c: contactId }, { scope: "unsub", expiresInSeconds: 31536000 }))`;
  in `publicPage`/`publicApi` call `ctx.tokens.verify(token, "unsub")` (null = reject), then
  `const sys = await ctx.elevate("verified unsubscribe token")` to act as the Automations agent (audit-logged).
  Tokens are bound to workspace + module + scope. Always `ctx.rateLimit(...)` public posts.
- **Icons:** `ICON_NAMES` in `@one/ui` (lucide kebab-case).

## 3. Types you extend without a contract change

```ts
declare module "@one/contract" {
  interface OneEvents      { "crm.deal.won": { dealId: string; amountCents: number; currency: string; companyId: string | null } }
  interface OneJobs        { "crm.sequence.tick": Record<string, never> }
  interface OneModuleCalls { "crm.getCompany": { input: { id: string }; output: { id: string; name: string } | null } }
}
```
Keys start with your module id (core rejects others at runtime). Event payloads and exports are your public API:
change them additively only once someone consumes them.

## 4. Runtime context (`ctx`)

| Member | v0 | Semantics |
|---|---|---|
| `principal`, `triggeredBy` | REAL | Requests: the signed-in user/agent. Handlers, jobs, cron: the workspace's **Automations** agent (admin role); the cause is `triggeredBy`. Public routes: anonymous visitor until `elevate(reason)`. |
| `db.tx(fn)` | REAL | Transaction as role `one_app`, workspace bound, RLS on. A nested `db.tx` (including via `modules.call`, `tools.run`, `resolveEntity`) joins the outer transaction. |
| transactional effects | REAL | `events`, `jobs`, `realtime`, `audit`, `search`, `notify` called inside `db.tx` commit/roll back with it (notification email is sent by a job after commit). `files.put`, `settings.set`, `ai.complete` **throw** inside `db.tx`: call them before/after. `integrations` are never transactional. |
| `can / requirePermission` | REAL | Role-based, wildcards `*`, `<module>.*`, `<module>.<res>.*`. |
| `events.publish` | REAL | Outbox + one delivery job per subscription id; at-least-once, async (right after the response, cron every 5 min as safety net). Handlers idempotent on `event.id`. |
| `jobs.enqueue/cancel` | REAL | Postgres queue, backoff, max 5 attempts, `key` dedupes pending jobs. Keep each run short (well under 60 s): a run killed with its function is reclaimed after 10 min as a failed attempt. Cron: 5-field UTC, standard semantics; first activation starts at the next slot. |
| `realtime.publish` | REAL | SSE; channel must start with `<id>:`. Subscribers pass your `authorizeChannel` (default any member). Publish ids/signals, refetch via your API. At-least-once; the client hook dedupes. `{ ephemeral: true }` for typing indicators. |
| `notify` | REAL | In-app + realtime ping on `user:<id>`; email by kind default or user pref. Kind must start with `<id>.`. `link` must be app-relative. `groupKey` stored for grouping. Muting is yours: don't notify muted users. |
| `files` | REAL (4 MB) | Bound to your module. `permission` / `visibleTo` restrict downloads; `public: true` gives a cacheable `publicUrl`. Bytes in the DB by default, or a private object-storage bucket when the server sets `ONE_FILE_STORAGE=supabase` (no API change). |
| `search` | REAL | Postgres FTS, prefix match; results filtered by `permission` and `visibleTo`. |
| `settings` | REAL | Module-scoped; `secret` encrypted. Users edit your manifest `settings` at Settings > Apps > your app (secrets are write-only). |
| `business()` | REAL | Business profile (name, legal name, address, timezone, currency, sender name, reply-to, brand voice, logo), edited at Settings > General. |
| `audit.log` | REAL | One entry per user-visible mutation. |
| `ai` | gate REAL | Closed unless the workspace has AI turned on (plan `pro`, set by a platform admin) and a provider key is configured. Always keep the non-AI path. `kind: "image"` has no provider in v0. |
| `integrations.email` | REAL (Resend) | Headers (In-Reply-To, References, List-Unsubscribe[-Post], X-Entity-Ref-ID), `idempotencyKey` (recorded only after a successful send, so retries resend failures), `tags`, `messageId` returned. Servers in preview mode (`ONE_NOINDEX` not `false`) send only to `ONE_EMAIL_ALLOWLIST`; everything else is recorded in the outbox, never sent. 500/day/workspace cap. **Replies:** `replyAddress(token)` returns `r+<code>@<inbound domain>`; use it as `replyTo` in `send` (that registers it). A reply arrives as `core.channel.inbound` `{channel:"email", token}`; replies to your Message-ID without the address arrive with `token: null` (match on `headers["in-reply-to"]`). Every module subscribed to `core.channel.inbound` receives every inbound message: **act only when `headers["x-one-module"]` is your module id** (set by core from the address or the original message). The address is registered when it appears in a message you `send` (reply-to, headers or body); an address you never send is not guaranteed to route. **Delivery:** provider feedback arrives as `core.email.delivery` with `module` = the sender; filter on it. |
| `integrations.sms` | TEST adapter | Outbox only. |
| `integrations.telegram` | REAL | Workspace bot token (Settings > General > Integrations); `botUsername()`. Messages to the bot arrive as `core.channel.inbound` `{channel:"telegram", chatId, token}`; `token` = payload of `t.me/<bot>?start=<token>` on the `/start` message, else null. Anyone can type `/start <anything>`: the token is NOT authenticated, so make it unguessable (random, at least 128 bits, single use) and never a record id. Signed start links from core: v1. The bot must reach the app URL (not a deployment behind an access gate). |
| `integrations.payments` | TEST | `createPaymentLink` returns an absolute `/pay/test/<providerRef>` URL (`live: false`, no charge). Paying or declining there publishes `core.payment.updated` with `module` = the creator and your `reference` + `metadata`; filter on `module`. Transitions: open -> succeeded/failed, failed -> succeeded, succeeded -> refunded. Refused on production servers (throws "Online payments are not set up…"): keep a manual "mark as paid" path. |
| `integrations.enrichment` | AI via gate | `method: "none"` when closed. |
| `modules.call / resolveEntity / isActive` | REAL | Callee runs in its own module context with the caller's principal. |
| `tools.list / run` | REAL | Runs as `ctx.principal`; with `onBehalfOf` the tool runs capped to permissions both hold; audit-logged. |
| `as(agentId)` | REAL | Assume an **agent** only; from system contexts, or with `core.agents.manage` for agents whose permissions you already hold (never Automations). |
| `tokens`, `http.fetch`, `rateLimit` | REAL | HMAC tokens; SSRF-guarded fetch (public IPs checked at connect time, 3 redirects, size/time caps); shared fixed-window limiter. |
| `elevate(reason)` | REAL | Public routes → Automations agent after you authenticated the caller (audit-logged). In handlers/jobs returns the system context; elsewhere throws. |
| `members()` | REAL | Users + agents with role ids. |

## 5. Database conventions

- Schema `one_<id>`. First migration: `create schema if not exists one_<id>; select one.harden_schema('one_<id>');`
- Every table: `workspace_id uuid not null references one.workspaces(id) on delete cascade`, then
  `select one.harden('one_<id>', '<table>');` in the same file (the migration runner rejects otherwise, and runs a
  post-migration self-test of every `one*` table).
- `uuid` PKs (`gen_random_uuid()`), `timestamptz`, money `bigint` cents + `text` currency, index `(workspace_id, …)`.
- People: store principal ids (`uuid`, no FK); resolve names with `ctx.members()`.
- No SECURITY DEFINER, no grants to anon/authenticated/public, no triggers on core tables.
- Defaults may use `one.current_workspace_id()` / `one.current_principal_id()`.

```sql
-- packages/crm/migrations/0001_init.sql
create schema if not exists one_crm;
select one.harden_schema('one_crm');
create table if not exists one_crm.deals (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  title text not null,
  amount_cents bigint not null default 0,
  currency text not null default 'USD',
  owner_id uuid,
  created_by uuid default one.current_principal_id(),
  created_at timestamptz not null default now()
);
create index if not exists deals_ws on one_crm.deals (workspace_id, created_at desc);
select one.harden('one_crm', 'deals');
```

Apply with `npx pnpm db:migrate` (all packages, then the self-test). If several people share one dev database: add
only; never drop another module's objects.

## 6. Run and test locally

```
cd "$ONE_REPO"                  # your checkout
npx pnpm db:migrate
npx pnpm typecheck            # whole repo + module boundary gate; keep it green (your WIP must typecheck too)
npx pnpm test                 # core unit tests; run your own with node --test or your package script
npx pnpm dev:module <id>      # own build cache .next-<id>; ports: core 3177, crm 3178, erp 3179, marketing 3180,
                              # messaging 3181, integrations 3182
```
`apps/web/.env.local` (mode 0600, never committed) holds local env, including `CRON_SECRET` for dev tools.
Playwright: `ONE_E2E_URL=http://localhost:<port> CRON_SECRET=… npx playwright test packages/<id>/e2e`.
Helpers in `tests/helpers.ts`: `signUpWithWorkspace(page, {apps})`, `signIn`, `drainJobs(request)`
(runs due jobs/events now), `outboxFor(request, "x@example.com")` (recorded email/sms/telegram),
`warmUp(request, paths)` (pre-compile routes on a cold dev server), `simulate(request, {...})` (inbound email/SMS/Telegram,
delivery feedback, payment status; see the helper's comment), then `drainJobs`. Test users must use `@example.com`.
`drainJobs(request, "<workspace slug>")` runs only that workspace's cron + jobs: use it so your suite does not wait on
(or run) other suites' backlog.
Demo data: `seedDemo: async (ctx) => {...}` in `defineModule({...})` (v1; idempotent); the demo seed
(`POST /api/core/dev/seed`) calls it for every active module. The old spread form keeps working.

## 7. Requesting a contract or core change

Open a change request to the core maintainers with: the exact type/signature, the concrete flow that needs it,
whether it is breaking, and your workaround meanwhile. Contract changes are batched into the next version; additive
core features (new ctx helpers, UI components) may ship between versions as patch releases. After a change, bump
`CONTRACT_VERSION` and update `packages/contract/FROZEN.json` (`node scripts/check-contract-frozen.mjs` fails otherwise).

## 8. Rules for every module

- No internal jargon on user surfaces. Plain product language.
- 390 px works, no page-level horizontal scroll; `@one/ui` components and tokens only; one primary action per page.
- Every mutation: permission check → `db.tx` { write → audit → search → realtime → event } (one transaction).
- AI optional everywhere: the free path is complete with the gate closed.

## 9. What changed in v1 (1.0.0, all additive)

| Item | Field | Use |
|---|---|---|
| Demo data | `ModuleManifest.seedDemo?(ctx)` | typed; replaces the spread workaround |
| Sidebar counts | `ModuleManifest.navBadges?(ctx) => Record<navPath, number>` | e.g. unread mentions; one indexed query; "" = module home (also badges the module in the workspace nav) |
| Public page title | `ModuleDefinition.publicPageMetadata?({ctx, path, searchParams})` | server-rendered title (absolute, no suffix), description, robots, canonical, ogImage; preview servers always noindex |
| Inbound owner | `core.channel.inbound.module` | module that issued the reply address / start link or sent the replied-to email; null = unattributed, token untrusted. Act only on `module === <your id>` |
| Telegram links | `ctx.integrations.telegram.startLink(token)` | short signed code (Telegram caps start payloads at 64 chars); arrives with your token + module |
| Automations agent | `Principal.system?: true` | keep it out of mention pickers, DMs, assignees |
| AI daily allowance | `AIGateClosedError.reason: "plan" \| "daily_limit"` | per-workspace daily token cap; API returns 429 for daily_limit, 402 for plan; show `e.message` |
| Icons | `smile`, `pin`, `corner-up-left` (alias `reply`), `bell-off` | `@one/ui` |


## 10. What changed in v1.1 (1.1.0-1.1.2, additive)

| Item | Field | Use |
|---|---|---|
| Held events | `OneEvent.replayed?: true` | An app that is turned off keeps its event deliveries (90 days). When it is turned back on they arrive with `replayed: true`. Apply data capture (leads, contact sync, consent/opt-out); never run automatic actions for them (no late invoices, sends, sequences); list them for review ("N items arrived while this app was off"). Apps never turned on in a workspace collect nothing. |
| Member emails | `core.members.contact` (1.1.1) | "See members' email addresses" (admin, member). Without it `ctx.members()` returns names with `email: null` (guests by default). Don't fetch member emails another way for a principal who lacks it. |
| Payment status | `ctx.integrations.payments.linkStatus(providerRef)` (1.1.2) | Current status of a link you created (`open`/`succeeded`/`failed`/`refunded`, null if unknown). For showing the result at once; record payments from `core.payment.updated`. |

Still queued for a later version: mobile title/actions slot, `elevate(reason, {audit})`, native tool calling + `AgentTool.readOnly`.

## 11. What changed in v1.2.0 (additive)

| Area | Addition | Meaning |
|---|---|---|
| Side pane | `ModuleManifest.sidePane?: { label, icon }` + `SidePaneProps` | A panel the shell opens over any page (desktop side panel, phone full-screen sheet). Content = default export of the package entry `@one/<id>/pane` ("use client"), client calls only. Shell owns opener (badge = `navBadges[""]`), open state across navigation, Esc/outside click/focus, size, keeping it mounted. One pane open at a time. First user: messaging (chat panel). Core's notifications panel is shell-internal and uses the same slot. |

## 12. What changed in v1.2.1 (additive)

| Area | Addition | Meaning |
|---|---|---|
| Agent context | `ctx.agents.context(agentId)` -> `AgentContext` | What the workspace told the agent on the AI team page: `instructions`, `knowledge.notes` (+ `fileIds`), `allowedModules`, `paused`, `capabilitySummary`. Put instructions + notes into every prompt the agent runs with. null for users and the Automations agent. |
| Allowed apps | (enforced by core) | An agent's effective permissions are its role narrowed to core.* + its allowed apps (wildcards expanded first). Tools, pages, API, `ctx.modules.call` and `resolveEntity` of other apps are refused (`no_access`). Nothing to do in modules beyond normal `ctx.can`. |
| Pause | `Principal.paused?: true`, `AgentPausedError`, events `core.agent.paused/resumed` | Paused agents start no work: core refuses their tool runs and API token. Messaging: start no run, say "<name> is paused". |
| Agent changes | event `core.agent.updated { agentId, fields }` | Refresh any cached prompt/context. |
| Message an agent | `ctx.modules.call("messaging.message_agent", MessageAgentInput)` -> `MessageAgentResult` | Automation action. Caller fills its template from the trigger record first and passes final `text`, the record `card`, `requestedBy` (automation's last editor; confirmations go to them; null = ask in thread and wait), `correlationId` (your run id), `source` label/url. Result `sent` / `ai_off` / `paused` / `loop_refused` (depth > 1). Lands in the agent's "Automations" conversation, one thread per delivery. Implemented by messaging; types live in the contract. |
| Reply | event `messaging.agent.replied` (`AgentRepliedPayload`) | Same `correlationId`; `status` done/failed/waiting_confirmation, `replyText` <= 2,000 chars, `url`. Show message + reply in the run log. |
| AI team page calls | `messaging.agent_channels` (every non-DM channel the caller sees + `member`, `canManage`), `messaging.set_agent_channels`, `messaging.agent_activity` | Implemented by messaging, called by core's AI team page (/w/<ws>/agents). Uploaded text files become notes; `knowledge.fileIds` is reserved ([] in 1.2.1). |

Shell (not contract): top-level nav item "AI team" (accent colour) -> /w/<ws>/agents; free plan shows the page with the upgrade note.

## 13. What changed in v1.3.0 (additive)

| Area | Addition | Meaning |
|---|---|---|
| Home "Needs your attention" | `ModuleManifest.attention(ctx)` -> `AttentionItem[]` | Things that need the CURRENT person now in your app (overdue/due-today tasks, meetings soon, unanswered mentions/DMs, approvals waiting, overdue invoices they own, deals with no next step). Up to 10, each with ONE primary action. Core ranks across apps (`ATTENTION_RANKING` comment: meeting <60 min > overdue > waiting >= 4 h > due today > no time pressure; max 2 of one kind in the top 3) and shows 3 on Home. One or two indexed queries; 400 ms budget; errors drop your items silently. Due/waiting time is rendered by core; `detail` is the other context. |
| Business health (admins) | `ModuleManifest.flows` = `{ definitions, transitions(range), openRecords(), href() }` | Your records that move through states (deal stages, invoice draft -> sent -> paid / written off, subscriber subscribed -> unsubscribed, campaign steps, approvals). Report EVERY move incl. backward moves, repeats (`from === to`: re-sent, redone) and owner changes (`ownerFrom`/`ownerTo`). `kind` per state: open / done / lost; `staleAfterDays` marks stalled open records. Core builds one flow graph per workspace + period and splits it into work moving forward / going in circles / slipping away; your `href` is the drill-down link. Read-only, system context, newest 5,000 moves / 2,000 open records per call. |
| Integrations vault | `ctx.connections` (`Connections`, `ConnectionSummary`, `OAuthBeginInput`) | Per workspace + calling module. Writes need `core.integrations.manage`. Secrets encrypted, never returned/logged. `fetch` substitutes `{{secret.k}}` / `{{basic(a,b)}}` in HEADER values only. Until core's vault ships, `list` = [] and other calls throw "Integrations are not available in this workspace yet." |
| Records | `ModuleManifest.records` (`RecordTypeDefinition`), `ctx.records` | Import / export / sync of your record types (CSV, accounting, CRM importers). Core routes with the CALLER's permissions and splits upserts by `batchSize` (default 200). Implement `upsert` (inside ctx.db.tx, three-way merge via `previous`, never hard-delete One-created records), `list` (cursor paging), `removeImported`. |
| Permissions | `core.health.view` (admin), `core.integrations.manage` (admin) | Reach existing workspaces through the cron's default-grant sync. |

### 13.1 v1.3.1 (additive)
Money = integer minor units of the record's currency (ISO 4217 exponent); `RecordFieldDefinition.createsMissing`, `.merge` ("module" = consent-type fields the module alone decides); `RecordTypeDefinition.matchKeys` (compound), `.importOptions` (+ `RecordUpsertInput.options`), `.dependsOn`; `RecordUpsertRow.allocations` + list rows `lines`/`allocations`; `RecordLine.account/item/taxRate/discountBps` (external-id fields deprecated); result status `needs_review` (posted-document money change waits for a person); `RecordRemoveInput.items`; `OneEvent.source` (core sets it for events published inside `ctx.records.upsert`; lands with the vault); `Connections.actingContext(id)` = the connection's creator, permissions re-checked each call, audit-logged.

### 13.2 v1.3.2 (additive)
`Connections.hmac(..., opts?: { keyEncoding?: "utf8" | "base64" })`: "base64" decodes the stored key first, dropping a `whsec_` prefix (Svix / Resend webhooks).

### 13.3 v1.3.3 (additive)
`RecordTypeInfo` (ctx.records.types()) also carries `importOptions`, `matchKeys`, `dependsOn`, `batchSize` copied from each RecordTypeDefinition.

### 13.4 v1.3.4 (additive)
`ModuleFlows.definitionsFor?(ctx)`: per-workspace flow definitions (renamable/added stages); core prefers it over `definitions`. Doc: `openRecords` reports only states where the workspace has work to do (leave out waiting-on-outside states). Core counts a repeat (from === to) only when the owner is unchanged (null -> assignee is an owner-only move).

> Note: in `RecordTypeDefinition.list()` cursors, postgres.js sends `${x}::timestamptz` through a JS Date (millisecond precision), so an `(updated_at, id)` cursor repeats rows written in one transaction. Use `${x}::text::timestamptz` and pass the cursor's timestamp as text.

### 13.5 v1.3.5 (additive)
`RecordTypeDefinition.permissions.export?`: who may export (default `read`); `canExport` and `ctx.records.list` check it. Webhook note: events with `restored: true` (CRM restore) are delivered as they are; consumers decide.

### 13.6 v1.3.7 (additive)
- `NavEntry.also?: string[]`: other module-relative path prefixes an entry owns for the "you are here" marker (People also
  owns "companies", "import"). The shell marks the entry whose own path or `also` prefix is the longest match; one marker.
- `@one/ui` `PageHeaderProps.leading?: ReactNode` (before the title, e.g. large avatar) and `children?: ReactNode` (inside the
  header below title/description, e.g. badges). `KanbanColumn.meta` widened from `string` to `ReactNode`.

### 13.7 v1.3.8 (additive)
- `TelegramProvider.status()` and `setToken(token | null)`: the workspace bot as a connection for the Integrations
  catalogue (Settings > Integrations redirects to the catalogue). Core keeps validation, permission (people with
  core.settings.manage), audit and webhook registration.
