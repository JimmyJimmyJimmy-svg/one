/**
 * @one/contract — the shared, FROZEN interface between the One core and its modules.
 *
 * VERSION: see CONTRACT_VERSION below. This file is frozen for a wave. Modules never edit it;
 * they request changes from the core maintainers, who batch them into the next version.
 *
 * Extension WITHOUT a contract change is allowed by TypeScript module augmentation:
 *   declare module "@one/contract" { interface OneEvents { "crm.deal.won": { dealId: string } } }
 *   declare module "@one/contract" { interface OneJobs { "crm.sequence.step": { enrollmentId: string } } }
 * Use your module id as the key prefix. Never augment keys owned by another module.
 *
 * Pure types plus a few tiny runtime helpers (defineModule, error classes, id rules). No dependencies
 * except React *types*.
 */
import type { ReactNode } from "react";

export const CONTRACT_VERSION = "1.3.8" as const;

/* ───────────────────────────── identifiers ───────────────────────────── */

/** UUID string (v4 or v7). */
export type Id = string;
/** ISO-8601 UTC timestamp string. */
export type IsoDate = string;

/** Module ids are lowercase slugs. These are owned by the four W1 modules. */
export type CoreModuleId = "crm" | "erp" | "marketing" | "messaging";
export type ModuleId = CoreModuleId | (string & {});

/** Path segments under /w/<workspace>/ that no module may use as its id. */
export const RESERVED_MODULE_IDS = [
  "settings", "notifications", "search", "home", "api", "admin", "core", "files", "agents", "inbox",
] as const;

/** Module id rule: 2-24 chars, lowercase letters/digits/hyphen, starts with a letter. */
export const MODULE_ID_PATTERN = /^[a-z][a-z0-9-]{1,23}$/;

/* ───────────────────────────── principals ───────────────────────────── */

/** A principal is anything that can act: a human user or an AI agent. */
export type PrincipalKind = "user" | "agent";

export interface Principal {
  id: Id;
  kind: PrincipalKind;
  /** Display name ("Ada Lovelace", "Research Assistant"). */
  name: string;
  /** Users always have an email. Agents have none. */
  email: string | null;
  avatarUrl: string | null;
  /**
   * v1: true only for the workspace's built-in Automations agent (runs handlers/jobs). Keep it out of @mention
   * pickers, DMs and assignee lists. Absent/false for everyone else.
   */
  system?: boolean;
  /**
   * v1.2.1: true while an agent is paused on the AI team page. A paused agent starts no new work: don't start runs
   * for it, say "<name> is paused" where a person expected an answer. Core refuses its tool runs (AgentPausedError)
   * and its API token. Absent/false otherwise.
   */
  paused?: boolean;
}

/** An agent principal belongs to exactly one workspace and acts under its own role. */
export interface AgentPrincipal extends Principal {
  kind: "agent";
  workspaceId: Id;
  /** Who created it; every agent action is audit-logged against the agent id. */
  createdBy: Id;
  /** Free text: what this agent is for. Shown in member lists and @mention pickers. */
  description: string;
}

/* ───────────────────────────── workspaces ───────────────────────────── */

/** "free" = everything except AI. "pro" = AI gate open (hosted paid tier). */
export type Plan = "free" | "pro";

export interface Workspace {
  id: Id;
  /** URL slug: /w/<slug>/... */
  slug: string;
  name: string;
  plan: Plan;
  /** Modules switched on for this workspace. */
  activeModules: ModuleId[];
  createdAt: IsoDate;
}

/** Built-in roles. Custom roles have arbitrary ids. */
export type BuiltInRole = "owner" | "admin" | "member" | "guest";

export interface Role {
  id: string;
  name: string;
  builtIn: boolean;
  /** Granted permission keys. "*" = all. "<module>.*" = all of a module. */
  permissions: string[];
}

export interface Membership {
  workspaceId: Id;
  principal: Principal;
  roleId: string;
  joinedAt: IsoDate;
}

export interface Invite {
  id: Id;
  workspaceId: Id;
  email: string;
  roleId: string;
  invitedBy: Id;
  expiresAt: IsoDate;
  acceptedAt: IsoDate | null;
}

/* ───────────────────────────── permissions ───────────────────────────── */

/**
 * Permission keys are "<module>.<resource>.<action>", e.g. "crm.deal.edit". Core keys use "core.".
 * Actions are free-form but prefer: view | create | edit | delete | manage | export.
 */
export type PermissionKey = `${string}.${string}.${string}`;

export interface PermissionDefinition {
  key: PermissionKey;
  label: string;
  description?: string;
  /** Built-in roles that receive this permission when the module is activated. owner always has all. */
  defaultRoles: Exclude<BuiltInRole, "owner">[];
}

/** Signature of the permission check. Returns false, never throws. */
export type PermissionCheck = (permission: PermissionKey) => boolean;

/** Thrown by ctx.requirePermission(); the shell renders it as 403. */
export class PermissionDeniedError extends Error {
  readonly code = "PERMISSION_DENIED";
  constructor(readonly permission: string) {
    super(`Missing permission: ${permission}`);
    this.name = "PermissionDeniedError";
  }
}

/* ───────────────────────────── events ───────────────────────────── */

/**
 * Event type registry. Modules augment this interface (see file header). Key = "<module>.<noun>.<verb-past>".
 * Core events are declared here.
 */
export interface OneEvents {
  "core.module.activated": { moduleId: ModuleId };
  "core.module.deactivated": { moduleId: ModuleId };
  "core.member.joined": { principalId: Id; roleId: string };
  "core.member.removed": { principalId: Id };
  "core.agent.created": { agentId: Id };
  /** v1.2.1: instructions, knowledge, allowed apps or role changed on the AI team page. */
  "core.agent.updated": { agentId: Id; fields: ("instructions" | "knowledge" | "allowedModules" | "role" | "profile")[] };
  "core.agent.paused": { agentId: Id };
  "core.agent.resumed": { agentId: Id };
  /** v1.2.1, emitted by messaging (see AgentRepliedPayload). */
  "messaging.agent.replied": AgentRepliedPayload;
  /**
   * An inbound message reached the workspace (email reply, SMS, Telegram update). Mechanism (provider webhooks)
   * lands in W1; the shape is frozen now. `token` is the plus-token of a ctx.integrations.email.replyAddress or the
   * Telegram /start payload, so the sending module can match it.
   */
  "core.channel.inbound": {
    channel: "email" | "sms" | "telegram";
    /**
     * v1: the module the message belongs to: the issuer of the reply address / Telegram start link, or the module
     * that sent the email being replied to. null = core could not attribute it; then `token` is whatever the
     * sender typed and must be treated as untrusted. Consumers act only on module === their own id.
     */
    module: ModuleId | null;
    from: string;
    to: string;
    token: string | null;
    subject: string | null;
    text: string;
    html: string | null;
    headers: Record<string, string>;
    providerId: string | null;
    chatId: string | null;
    receivedAt: IsoDate;
  };
  /** Delivery feedback for an email sent by a module (W1 mechanism; shape frozen). */
  "core.email.delivery": { messageId: string; module: ModuleId; recipient: string; status: "delivered" | "bounced" | "complained" | "failed"; detail: string | null };
  /** Payment status change for a link created by a module (test adapter completes payments in W1). */
  "core.payment.updated": { providerRef: string; reference: string; module: ModuleId; status: "succeeded" | "failed" | "refunded"; amountCents: number; currency: string; metadata: Record<string, string> };
}

export type EventType = keyof OneEvents & string;

export interface OneEvent<T extends EventType = EventType> {
  id: Id;
  type: T;
  workspaceId: Id;
  /** Who caused it. null = system. Handlers receive it as ctx.triggeredBy. */
  actorId: Id | null;
  payload: OneEvents[T];
  occurredAt: IsoDate;
  /**
   * v1.1: true when this delivery was held because the receiving app was turned off and is delivered now that it is
   * back on (kept up to 90 days). Apply data capture (leads, contact sync, consent/opt-out); do NOT run automatic
   * actions (no late invoices, sends, sequences); list the item for review instead. Absent on normal deliveries.
   */
  replayed?: boolean;
  /**
   * v1.3.1: set by core when the event was published inside ctx.records.upsert (an import or a sync), so modules and
   * automations can tell imported changes from people's work (e.g. no welcome email for 5,000 imported contacts).
   */
  source?: { provider: string; kind: "sync" | "import"; connectionId: Id | null };
}

export interface EventBus {
  /**
   * Persist an event (outbox) and fan it out to subscribers. Delivery is asynchronous and at-least-once:
   * handlers MUST be idempotent (use event.id as the dedupe key). Called inside ctx.db.tx, the event commits or
   * rolls back with your transaction. A module may only publish types prefixed with its own id.
   */
  publish<T extends EventType>(type: T, payload: OneEvents[T]): Promise<Id>;
}

export type EventHandler<T extends EventType = EventType> = (
  event: OneEvent<T>,
  ctx: ModuleContext,
) => Promise<void>;

export interface EventSubscription<T extends EventType = EventType> {
  /** Stable id, unique within the module ("deal-won-invoice"). Pending deliveries are keyed by it: never reuse. */
  id: string;
  type: T;
  handler: EventHandler<T>;
}

/** Helper preserving the payload type for a subscription literal. */
export function on<T extends EventType>(id: string, type: T, handler: EventHandler<T>): EventSubscription<T> {
  return { id, type, handler };
}

/* ───────────────────────────── realtime ───────────────────────────── */

/**
 * Realtime fan-out to browsers. Mechanism (v0): Server-Sent Events from
 * GET /api/core/realtime/<workspace>?channels=a,b with Last-Event-ID resume; server reads a Postgres-backed log.
 * Channels are workspace-scoped automatically; name them "<module>:<key>", e.g. "messaging:channel:<id>".
 * Subscribing to "<module>:<key>" requires the module's authorizeChannel(key, ctx) to return true (default: any
 * member). "user:<principalId>" is private to that principal and receives their notifications.
 * Publish change signals (ids), not record contents. Inside ctx.db.tx the signal is sent only if the tx commits.
 */
export interface Realtime {
  /** ephemeral: send immediately even inside ctx.db.tx (typing indicators); not replayed after 6 seconds. */
  publish(channel: string, data: unknown, opts?: { ephemeral?: boolean }): Promise<void>;
}

/* ───────────────────────────── notifications ───────────────────────────── */

export type NotificationChannel = "in_app" | "email" | "telegram";

export interface NotificationInput {
  /** Recipients: principal ids. Agents receive in-app only. Muting is the module's job: don't call notify for them. */
  to: Id[];
  /** Notifications with the same groupKey collapse into one in the inbox (e.g. "thread:<id>"). */
  groupKey?: string;
  /** Stable kind key for preferences: "<module>.<kind>", e.g. "crm.deal_assigned". */
  kind: string;
  title: string;
  body?: string;
  /** App-relative link, e.g. "/w/acme/crm/deals/123". */
  link?: string;
  /** Override channels; default = recipient preferences (in_app always on). */
  channels?: NotificationChannel[];
}

export type NotifySend = (input: NotificationInput) => Promise<void>;

/* ───────────────────────────── jobs ───────────────────────────── */

/** Job registry; modules augment (see header). Key = "<module>.<name>". */
export interface OneJobs {
  "core.noop": Record<string, never>;
}
export type JobName = keyof OneJobs & string;

export interface EnqueueOptions {
  /** Earliest run time. Default now. */
  runAt?: Date;
  /** Dedupe key: an existing pending job with the same name+key is not duplicated. */
  key?: string;
  /** Max attempts (default 5, exponential backoff). */
  maxAttempts?: number;
}

export interface Jobs {
  enqueue<N extends JobName>(name: N, payload: OneJobs[N], opts?: EnqueueOptions): Promise<Id>;
  cancel(jobId: Id): Promise<void>;
}

export interface JobDefinition<N extends JobName = JobName> {
  name: N;
  handler: (payload: OneJobs[N], ctx: ModuleContext) => Promise<void>;
  /**
   * Optional recurring schedule, 5-field cron in UTC ("0 * * * *"). Runs once per workspace with the
   * module active. Granularity: the core ticker runs every minute at best; do not rely on sub-minute.
   */
  cron?: string;
}

export function job<N extends JobName>(
  name: N,
  handler: JobDefinition<N>["handler"],
  cron?: string,
): JobDefinition<N> {
  return { name, handler, cron };
}

/* ───────────────────────────── files ───────────────────────────── */

export interface StoredFile {
  /** Set when stored with public: true. Absolute, cacheable, no sign-in (site images, email images). */
  publicUrl?: string;
  id: Id;
  name: string;
  contentType: string;
  size: number;
  createdAt: IsoDate;
  createdBy: Id | null;
}

export interface FileStorage {
  /**
   * Store a file owned by the calling module. Download (url) requires workspace membership AND, when set,
   * `permission` and membership in `visibleTo`.
   */
  put(input: { name: string; contentType: string; data: Uint8Array; permission?: PermissionKey; visibleTo?: Id[]; public?: boolean }): Promise<StoredFile>;
  get(id: Id): Promise<(StoredFile & { data: Uint8Array }) | null>;
  /** App-relative download URL, permission-checked by core (same workspace). */
  url(id: Id): string;
  remove(id: Id): Promise<void>;
}

/** Maximum single file size accepted by core in v0 (bytes). Request bodies on the host are capped near 4.5 MB. */
export const MAX_FILE_BYTES = 4 * 1024 * 1024;

/* ───────────────────────────── search ───────────────────────────── */

export interface SearchDocument {
  /** Module-local type, e.g. "contact", "invoice", "message". */
  type: string;
  /** Module-local id; (module, type, id) is unique. */
  id: string;
  title: string;
  body?: string;
  /** App-relative link opened from search results / command palette. */
  url: string;
  /** Permission needed to see this result. */
  permission: PermissionKey;
  /** Restrict to these principals (private records, DMs). Omit = everyone with `permission`. */
  visibleTo?: Id[];
  updatedAt?: IsoDate;
}

export interface SearchHit extends SearchDocument {
  module: ModuleId;
  rank: number;
  snippet: string;
}

export interface SearchIndex {
  index(doc: SearchDocument): Promise<void>;
  remove(type: string, id: string): Promise<void>;
  query(q: string, opts?: { modules?: ModuleId[]; limit?: number }): Promise<SearchHit[]>;
}

/* ───────────────────────────── settings ───────────────────────────── */

export type SettingType = "string" | "text" | "number" | "boolean" | "select" | "secret";

export interface SettingDefinition {
  key: string;
  label: string;
  type: SettingType;
  description?: string;
  default?: string | number | boolean;
  /** For type "select". */
  options?: { value: string; label: string }[];
  /** Permission to edit; default "core.settings.manage". */
  permission?: PermissionKey;
}

export interface Settings {
  /** Module-scoped workspace setting (secrets are decrypted server-side only). */
  get<T = unknown>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

/* ───────────────────────────── audit ───────────────────────────── */

export interface AuditEntryInput {
  /** "<module>.<resource>.<verb>", e.g. "crm.deal.updated". */
  action: string;
  targetType?: string;
  targetId?: string;
  data?: Record<string, unknown>;
}

export interface AuditLog {
  log(entry: AuditEntryInput): Promise<void>;
}

/* ───────────────────────────── AI gate ───────────────────────────── */

export interface AIFeatureDefinition {
  /** "<module>.<feature>", e.g. "crm.draft_agreement". */
  id: string;
  /** "text" (default). "image" generation has no provider in v0: plan a non-AI path. */
  kind?: "text" | "image";
  label: string;
  description: string;
}

export interface AIMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AICompletionRequest {
  feature: string;
  system?: string;
  messages: AIMessage[];
  maxTokens?: number;
}

export interface AICompletion {
  text: string;
  usage: { inputTokens: number; outputTokens: number };
}

/**
 * Thrown when the AI gate is closed for the workspace. reason "plan": UI shows the upgrade surface.
 * reason "daily_limit": the workspace used today's AI allowance; show the message, it reopens at 00:00 UTC.
 */
export class AIGateClosedError extends Error {
  readonly code = "AI_GATE_CLOSED";
  constructor(readonly feature: string, readonly reason: "plan" | "daily_limit" = "plan") {
    super(reason === "daily_limit"
      ? "This workspace has used today's AI allowance. AI features turn back on at 00:00 UTC."
      : `AI features are not enabled for this workspace (${feature}).`);
    this.name = "AIGateClosedError";
  }
}

export interface AIGate {
  /** Non-throwing check for rendering. */
  isEnabled(feature: string): Promise<boolean>;
  /** Throws AIGateClosedError when closed. */
  require(feature: string): Promise<void>;
  /** Gate check + provider call + usage metering. The model is chosen by core config, never by modules. */
  complete(req: AICompletionRequest): Promise<AICompletion>;
}

/* ───────────────────────────── integrations ───────────────────────────── */

export interface EmailMessage {
  to: string[];
  subject: string;
  text: string;
  html?: string;
  replyTo?: string;
  /** Sender display name; the address is set by core. */
  fromName?: string;
  /** Allowed: In-Reply-To, References, List-Unsubscribe, List-Unsubscribe-Post, X-Entity-Ref-ID. Others are dropped. */
  headers?: Record<string, string>;
  /** Same key within 24 h = sent at most once (safe on job retries). */
  idempotencyKey?: string;
  /** Free-form tags echoed in core.email.delivery (e.g. { campaign: "<id>" }). */
  tags?: Record<string, string>;
  /**
   * v1.3.6: "me" = send from the signed-in person's own email account (e.g. their connected Google account), so the
   * reply goes to them. Only for messages the person sends themselves in this request: in jobs, event handlers and
   * agent contexts core sends from the workspace address. Default "workspace". If the person has no account that can
   * send, core sends from the workspace address and says so in SendResult.fallback.
   */
  sendAs?: "workspace" | "me";
}
export interface SendResult {
  ok: boolean;
  id?: string;
  /** RFC 5322 Message-ID assigned by core (for In-Reply-To threading). */
  messageId?: string;
  /** "sent" = delivered to provider; "suppressed" = staging allow-list or test adapter; "failed". */
  status: "sent" | "suppressed" | "failed";
  error?: string;
  /** v1.3.6 (email): which address it went from. */
  sentAs?: "workspace" | "me";
  /** v1.3.6 (email): plain reason when sendAs "me" was asked but it went from the workspace address. */
  fallback?: string;
}
/** v1.3.6: message core hands to a module's personEmailSender (recipients already filtered by core). */
export interface PersonEmail {
  to: string[];
  subject: string;
  text: string;
  html?: string;
  replyTo?: string;
  /** Allowed headers only, plus Message-ID assigned by core. */
  headers: Record<string, string>;
}
export type PersonEmailSendResult =
  | { ok: true; providerMessageId?: string; fromAddress: string }
  | { ok: false; error: string };
export interface EmailProvider {
  send(msg: EmailMessage): Promise<SendResult>;
  /** Reply-to address whose replies arrive as core.channel.inbound with this token (inbound mechanism: W1). */
  replyAddress(token: string): string;
}
export interface SmsProvider { send(msg: { to: string; body: string; idempotencyKey?: string }): Promise<SendResult> }
export interface TelegramProvider {
  /** Uses the workspace's bot token setting (core.telegram_bot_token). */
  send(msg: { chatId: string; text: string; idempotencyKey?: string }): Promise<SendResult>;
  /** The bot's @username; null when no bot is set. */
  botUsername(): Promise<string | null>;
  /**
   * v1: t.me/<bot>?start=<code> link whose /start arrives as core.channel.inbound with this token and
   * module = your module id. Telegram allows 64 chars; core stores the token and sends a short code, so any token
   * length works. null when no bot is set.
   */
  startLink(token: string): Promise<string | null>;
  /**
   * 1.3.8: the workspace bot as a connection (Integrations catalogue card; Settings > Integrations is gone).
   * canEdit = a signed-in person with core.settings.manage. Same data the Settings page showed.
   */
  status(): Promise<{ connected: boolean; botUsername: string | null; canEdit: boolean }>;
  /**
   * 1.3.8: save (token) or remove (null) the workspace bot token. Core checks the permission (people only, never
   * agents or jobs), validates the token with Telegram, audits, and (re)registers the webhook. Throws an Error whose
   * message is for the user on refusal. warning = saved, but Telegram could not be reached for the webhook.
   */
  setToken(token: string | null): Promise<{ botUsername: string | null; warning?: string }>;
}
export interface PaymentsProvider {
  /**
   * Hosted payment link. Status changes arrive as core.payment.updated to the calling module.
   * v0: test adapter only (live: false, no charges).
   */
  createPaymentLink(input: { amountCents: number; currency: string; description: string; reference: string; metadata?: Record<string, string> }): Promise<{ url: string; providerRef: string; live: boolean }>;
  /**
   * v1.1.2: current status of a link this module created in this workspace (null = unknown / not yours). Use it to
   * show the result right away (e.g. a payer page after checkout); core.payment.updated stays the source of truth
   * for recording the payment.
   */
  linkStatus(providerRef: string): Promise<"open" | "succeeded" | "failed" | "refunded" | null>;
}
export interface EnrichmentResult {
  fields: Record<string, string>;
  sources: string[];
  /** "ai_research" (through the AI gate) or "vendor" (stub) */
  method: "ai_research" | "vendor" | "none";
}
export interface EnrichmentProvider {
  enrichCompany(input: { name?: string; domain?: string }): Promise<EnrichmentResult>;
  enrichPerson(input: { name?: string; email?: string; company?: string }): Promise<EnrichmentResult>;
}

export interface Integrations {
  email: EmailProvider;
  sms: SmsProvider;
  telegram: TelegramProvider;
  payments: PaymentsProvider;
  enrichment: EnrichmentProvider;
}

/* ───────────────────────────── database ───────────────────────────── */

/**
 * Tagged-template SQL (postgres.js semantics): sql`select * from one_crm.deals where id = ${id}`.
 * Values are always parameterised. Use sql(identifier) only for trusted identifiers.
 */
export interface Sql {
  <T = Record<string, unknown>>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T[]>;
  /** Fragment helpers (postgres.js): sql(identifier), sql(row, ...columns), sql(rows, ...columns), sql(array). */
  (value: string | readonly unknown[] | Record<string, unknown> | readonly Record<string, unknown>[], ...columns: string[]): unknown;
  /** Raw helper for JSON values: sql.json(obj). */
  json(value: unknown): unknown;
}

export interface Database {
  /**
   * Run fn in a transaction under the restricted app role with the workspace bound:
   * Row-level security limits every row to ctx.workspace.id. Your tables MUST carry
   * `workspace_id uuid not null` and the tenant policy (see DB_CONVENTIONS).
   */
  tx<T>(fn: (sql: Sql) => Promise<T>): Promise<T>;
}
/*
 * Transaction semantics: calls to ctx.events, ctx.jobs, ctx.realtime, ctx.audit, ctx.search and ctx.notify made
 * while a ctx.db.tx callback is running join that transaction (commit/rollback together). A nested ctx.db.tx (also
 * via modules.call / tools.run / resolveEntity) joins the outer transaction. ctx.files.put, ctx.settings.set and
 * ctx.ai.complete throw inside a transaction: call them before or after it. ctx.integrations are never transactional.
 *
 * Trust model: modules are first-party code reviewed by the integrator. Row-level security is a backstop against
 * accidental cross-tenant queries, not a sandbox. Module SQL must never change roles or settings (set role,
 * reset role, set_config, set local), never read or write schema "one" tables, and never query another module's
 * schema (use ctx.modules.call). scripts/check-modules.mjs enforces this.
 */

export const DB_CONVENTIONS = {
  /** Core tables live in schema "one". Each module owns schema "one_<moduleId>" (hyphen -> underscore). */
  coreSchema: "one",
  moduleSchema: (moduleId: string) => `one_${moduleId.replace(/-/g, "_")}`,
  /** Every tenant table has this column, NOT NULL, FK to one.workspaces(id) on delete cascade. */
  tenantColumn: "workspace_id",
  /** Migrations: packages/<module>/migrations/NNNN_description.sql, applied in filename order, once. */
  migrationsDir: "migrations",
  /** The restricted role used by ctx.db.tx. Grant it on your tables in every migration. */
  appRole: "one_app",
  /** Function returning the bound workspace id inside ctx.db.tx. */
  currentWorkspaceFn: "one.current_workspace_id()",
  /** Function returning the acting principal id inside ctx.db.tx. */
  currentPrincipalFn: "one.current_principal_id()",
} as const;

/* ───────────────────────────── signed tokens ───────────────────────────── */

/** Signed, expiring tokens for public links (unsubscribe, sign, pay, view). Bound to workspace + module + scope. */
export interface Tokens {
  sign(payload: Record<string, string | number | boolean>, opts: { scope: string; expiresInSeconds: number }): string;
  /** Returns the payload, or null if tampered, expired, or minted for another workspace/module/scope. */
  verify<T extends Record<string, string | number | boolean>>(token: string, scope: string): T | null;
}

/* ───────────────────────────── outbound HTTP ───────────────────────────── */

/** SSRF-guarded fetch (public hosts only, http/https, size and time caps). Use for unfurls and imports. */
export interface SafeHttp {
  fetch(url: string, opts?: { method?: "GET" | "HEAD"; maxBytes?: number; timeoutMs?: number; headers?: Record<string, string> }): Promise<{ status: number; url: string; headers: Record<string, string>; body: Uint8Array }>;
}

/* ───────────────────────────── business profile ───────────────────────────── */

/** Workspace-level business details edited in Settings > General (footers, invoices, AI copy). */
export interface BusinessProfile {
  name: string;
  legalName: string | null;
  postalAddress: string | null;
  country: string | null;
  timezone: string;
  currency: string;
  defaultFromName: string | null;
  replyTo: string | null;
  brandVoice: string | null;
  logoFileId: Id | null;
}

/* ───────────────────────────── agent tools + entity cards ───────────────────────────── */

/**
 * Actions a module offers to AI agents (and to chat). Core runs them under the agent principal; when invoked on
 * behalf of a user, the user must ALSO hold `permission`. Every run is audit-logged by core.
 */
export interface AgentTool {
  /** "<module>.<name>", e.g. "crm.create_deal". */
  id: string;
  description: string;
  /** JSON Schema (object) for the input. */
  inputSchema: Record<string, unknown>;
  permission: PermissionKey;
  /** Destructive tools require explicit human confirmation in the UI that invokes them. */
  destructive: boolean;
  run(input: unknown, ctx: ModuleContext): Promise<unknown>;
}

/** Compact live card for a record, shown in chat, notifications and other modules. */
export interface EntityCard {
  title: string;
  subtitle?: string;
  status?: { label: string; tone?: "neutral" | "accent" | "success" | "warning" | "danger" };
  /** Up to 4 label/value pairs. */
  fields?: { label: string; value: string }[];
  url: string;
  icon?: string;
}
export type EntityResolution = { found: true; card: EntityCard } | { found: false; reason: "not_found" | "no_access" | "module_off" };
export interface EntityRef { module: ModuleId; entity: string; id: string }

export interface AgentTools {
  /** Tools from active modules the current principal may run. */
  list(): AgentTool[];
  /** Run a tool as ctx.principal; with onBehalfOf, the tool runs capped to permissions BOTH hold. */
  run(toolId: string, input: unknown, opts?: { onBehalfOf?: Id }): Promise<unknown>;
}

/* ───────────────────────────── AI team: agent context (v1.2.1) ───────────────────────────── */

/**
 * What a workspace has told an agent, edited on the AI team page (core). Use it whenever the agent works:
 * put `instructions` and `knowledge.notes` into its prompt. Permissions are NOT here: they flow through the agent
 * principal (its role, narrowed by `allowedModules`), so ctx.can / ctx.tools / ctx.modules already respect them.
 */
export interface AgentContext {
  agentId: Id;
  name: string;
  /** What it is for (same as AgentPrincipal.description). */
  description: string;
  /** Standing instructions ("Always answer in English; never promise discounts"). Up to 8,000 chars. */
  instructions: string;
  /** Notes (up to 20, 4,000 chars each, newest first) and attached files (read with ctx.files under the agent). */
  knowledge: { notes: { id: Id; title: string; body: string; updatedAt: IsoDate }[]; fileIds: Id[] };
  /**
   * Apps the agent may use. null = every app turned on in the workspace. Core removes every permission of other
   * apps from the agent's effective permissions, so their tools, pages, API and ctx.modules.call are refused.
   */
  allowedModules: ModuleId[] | null;
  paused: boolean;
  /** Plain sentence(s) built by core from role + allowed apps, for prompts and the AI team page. */
  capabilitySummary: string;
}

export interface Agents {
  /** The agent's context, or null when the id is not a (non-system) agent of this workspace. Any context may read it. */
  context(agentId: Id): Promise<AgentContext | null>;
}

/** Thrown when a paused agent would start work (tool run, API token). Show `message`. */
export class AgentPausedError extends Error {
  readonly code = "AGENT_PAUSED";
  constructor(readonly agentId: string, name = "This agent") {
    super(`${name} is paused.`);
    this.name = "AgentPausedError";
  }
}

/**
 * "Message an agent" (automation action, v1.2.1). The calling app (CRM today) fills the template from its trigger
 * record FIRST ({{deal.title}} etc., with its own merge fields) and passes the final text. Messaging implements the
 * call: the message lands in the agent's "Automations" conversation as a new thread with the record card, and the
 * agent answers in that thread with its normal tools and permissions. Result comes back as the event
 * "messaging.agent.replied" with the same correlationId (show message + reply in the run log).
 * Declared here (not in messaging) so callers type-check without importing messaging. Messaging must not
 * redeclare it with a different shape.
 */
export interface MessageAgentInput {
  agentId: Id;
  /** Final text after template filling. 1-4,000 chars. */
  text: string;
  /** The trigger record, shown as a live card and linked. */
  card?: EntityRef;
  /**
   * The person answerable for this automation (last editor). Agent tools that need confirmation ask THEM (their
   * permissions also cap the run, as onBehalfOf). null = nobody: the agent asks in the thread and waits; never
   * auto-approve.
   */
  requestedBy: Id | null;
  /** Your run id; echoed in messaging.agent.replied. Same chain twice = loop (see status "loop_refused"). */
  correlationId: string;
  /** Where it came from, for the thread header: { module: "crm", label: 'Automation "New deal triage"', url }. */
  source: { module: ModuleId; label: string; url?: string };
}
export type MessageAgentResult =
  | { status: "sent"; runId: string; conversationId: string; messageId: string; url: string }
  /** AI is off for this workspace (free plan or daily allowance): nothing posted. Record "skipped: AI is off". */
  | { status: "ai_off"; message: string }
  /** The agent is paused: nothing posted. */
  | { status: "paused"; message: string }
  /** Called from a run that was itself started by message_agent (depth > 1): refused to stop loops. */
  | { status: "loop_refused"; message: string };

/** messaging.agent.replied payload (event declared here with the call, emitted by messaging). */
export interface AgentRepliedPayload {
  runId: string;
  correlationId: string;
  agentId: Id;
  status: "done" | "failed" | "waiting_confirmation";
  /** The agent's answer, up to 2,000 chars. */
  replyText: string;
  url: string;
}

/** One line of an agent's activity for the AI team page (messaging.agent_activity). */
export interface AgentActivityItem {
  at: IsoDate;
  /** Conversation name ("#sales", "DM with Ada", "Automations"). */
  conversation: string;
  requestedBy: Id | null;
  status: "done" | "failed" | "waiting_confirmation" | "running";
  /** Tool ids used in that run. */
  tools: string[];
  url: string;
}

/* ───────────────────────────── attention: Home "Needs your attention" (v1.3.0) ───────────────────────────── */

/** What kind of thing needs the person. Core ranks by kind + time (see ATTENTION_RANKING). */
export type AttentionKind = "meeting" | "task" | "mention" | "message" | "approval" | "invoice" | "deal" | (string & {});

/**
 * One thing that needs THIS person now, from one app. Returned by ModuleManifest.attention; core merges every app's
 * candidates, ranks them and shows the top 3 on Home (the rest stays in each app).
 */
export interface AttentionItem {
  /** Stable within the module, e.g. "task:<id>". */
  id: string;
  kind: AttentionKind;
  /** Names the thing in plain words: "Call Dana Lee about the renewal". */
  title: string;
  /** One line of context: "Acme Inc · $4,800". The due/waiting time is added by core; do not repeat it. */
  detail?: string | null;
  /** The record's page. */
  href: string;
  /** The single primary action ("Open task", "Reply", "Review", "Join", "Add next step"); href defaults to `href`. */
  action: { label: string; href?: string };
  /** When it is/was due: task due, invoice due date, meeting start, approval deadline. */
  dueAt?: IsoDate | null;
  /** dueAt is a date without a time (all-day task): due until the end of that day in the workspace time zone. */
  dueIsDate?: boolean;
  /** Since when it has waited for this person: unanswered mention or DM, approval requested. */
  waitingSince?: IsoDate | null;
  /** Money at stake, minor units (invoices, deals). */
  amountCents?: number | null;
  currency?: string | null;
}

/**
 * Ranking core applies (documented here so every app knows how its items compete; implemented and unit-tested in
 * core). Tiers, first match wins; inside a tier the tie-break shown:
 *   1 meeting starting within 60 min (or started <= 15 min ago)        -> soonest start
 *   2 overdue (dueAt passed; dueIsDate: the day ended)                 -> most overdue, then larger amount
 *   3 waiting on you >= 4 h (waitingSince)                             -> longest waiting
 *   4 due today, meeting later today, waiting < 4 h                     -> soonest due / longest waiting
 *   5 no time pressure (deal with no next step, approvals without date) -> larger amount, then oldest
 * Top 3 = best ranked, at most 2 of the same kind while another kind is available.
 */
export const ATTENTION_RANKING = "v1" as const;

/* ───────────────────────────── flows: admin Business health (v1.3.0) ───────────────────────────── */

/** open = still being worked; done = finished successfully; lost = left without the intended result. */
export type FlowStateKind = "open" | "done" | "lost";

export interface FlowStateDefinition {
  /** Stable key, e.g. "proposal", "sent", "paid", "written_off". */
  key: string;
  /** Plain label: "Proposal", "Sent", "Paid". */
  label: string;
  kind: FlowStateKind;
  /** An open record sitting in this state longer than this is stalled (counts as slipping). Omit = never stalls. */
  staleAfterDays?: number;
}

/** A kind of record that moves through states (a deal through stages, an invoice draft -> sent -> paid). */
export interface FlowDefinition {
  /** "<module>.<entity>", e.g. "crm.deal", "erp.invoice", "marketing.subscriber". */
  recordType: string;
  /** "Deal" / "Deals". */
  label: string;
  pluralLabel: string;
  /** In forward order, start to finish. */
  states: FlowStateDefinition[];
}

/**
 * One move of one record. Report every move, including backward moves (deal back to an earlier stage), repeats
 * (from === to: invoice re-sent, the same step done again) and owner changes (ownerFrom !== ownerTo, state may be
 * unchanged): those are exactly what the health view needs to see.
 */
export interface FlowTransition {
  recordType: string;
  recordId: Id;
  /** null = the record entered (created or imported). */
  from: string | null;
  /** State after the move (a "lost" state = it left unsuccessfully). */
  to: string;
  at: IsoDate;
  /** Owner before / after, when the move changed or kept an owner (handoffs). */
  ownerFrom?: Id | null;
  ownerTo?: Id | null;
  amountCents?: number | null;
}

/** A record currently in an open state (stalled detection + "see what is causing it"). */
export interface FlowOpenRecord {
  recordType: string;
  recordId: Id;
  state: string;
  /** Entered the current state at. */
  since: IsoDate;
  ownerId: Id | null;
  /** Plain name shown in drill-down lists: "Acme renewal", "INV-0042 · Acme". */
  title: string;
  amountCents?: number | null;
}

export interface ModuleFlows {
  definitions: FlowDefinition[];
  /**
   * v1.3.4: this workspace's definitions when states are configurable (renamed / added pipeline stages). Core uses it
   * instead of `definitions` when present (system context, same 5 s budget as transitions).
   */
  definitionsFor?(ctx: ModuleContext): Promise<FlowDefinition[]>;
  /**
   * Moves with at in [from, to), read-only, this workspace only, any principal's records (core calls it as the
   * workspace system context; output is shown only to admins). Keep it to one or two indexed queries; at most 5,000
   * rows per call (newest kept).
   */
  transitions(range: { from: IsoDate; to: IsoDate }, ctx: ModuleContext): Promise<FlowTransition[]>;
  /**
   * Records now in an open state; at most 2,000 (oldest `since` first). Report only states where the workspace has
   * work to do: leave out "waiting on someone outside" states (e.g. subscribers not yet confirmed), or they become the
   * biggest open pile and the named cause. (v1.3.4 note)
   */
  openRecords(ctx: ModuleContext): Promise<FlowOpenRecord[]>;
  /** App-relative link to the record page, e.g. ctx.href("deals", id). */
  href(recordType: string, recordId: Id, ctx: ModuleContext): string;
}

/* ───────────────────────────── connections: credential vault (v1.3.0, W5) ───────────────────────────── */

export type ConnectionAuthKind = "api_key" | "basic" | "oauth2" | "oauth_app" | "webhook_secret" | "none";
export type ConnectionStatus = "connected" | "needs_attention" | "paused" | "disconnected";

/** Never contains secret values. */
export interface ConnectionSummary {
  id: Id;
  /** Catalogue id, e.g. "quickbooks". */
  provider: string;
  label: string;
  authKind: ConnectionAuthKind;
  status: ConnectionStatus;
  /** Plain-language reason when status != connected (shown to admins). */
  statusReason: string | null;
  /** Non-secret provider data: account name, realmId, tenantId, sandbox flag, granted scopes ... */
  meta: Record<string, string | number | boolean | null>;
  /** Hosts ctx.connections.fetch may reach with this connection (exact host or "*.host"). */
  allowedHosts: string[];
  /** Secret keys present (names only), e.g. ["access_token","refresh_token"]. */
  secretKeys: string[];
  /** OAuth: access-token expiry, if known. */
  expiresAt: IsoDate | null;
  createdAt: IsoDate;
  createdBy: Id | null;
  lastUsedAt: IsoDate | null;
}

export interface OAuthBeginInput {
  provider: string;
  label: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  /** How the client authenticates at tokenUrl. */
  tokenAuth: "basic" | "body";
  /**
   * Which OAuth app: the platform's (core reads env ONE_OAUTH_<PROVIDER>_CLIENT_ID / _SECRET; error if unset) or a
   * workspace app saved as an oauth_app connection (secret keys client_id, client_secret).
   */
  app: { kind: "platform" } | { kind: "workspace"; appConnectionId: Id };
  /** Extra authorize query params (e.g. access_type=offline, prompt=consent). */
  extraParams?: Record<string, string>;
  /** Callback query params core stores into meta (e.g. ["realmId"]). Others are dropped. */
  keepCallbackParams?: string[];
  allowedHosts: string[];
  /** App-relative path core redirects to after the callback, with ?connection=<id> or ?oauth_error=<plain>. */
  returnTo: string;
  /** Reconnect: refresh tokens of an existing connection instead of creating one. */
  connectionId?: Id;
}

/**
 * ctx.connections. Rows are scoped to the workspace AND the calling module (a module sees only connections it
 * created). Writes need core.integrations.manage and are audit-logged; secrets are encrypted at rest and never
 * returned, logged or put in thrown messages.
 */
export interface Connections {
  list(filter?: { provider?: string }): Promise<ConnectionSummary[]>;
  get(id: Id): Promise<ConnectionSummary | null>;
  create(input: { provider: string; label: string; authKind: ConnectionAuthKind; secret: Record<string, string>; meta?: ConnectionSummary["meta"]; allowedHosts: string[] }): Promise<ConnectionSummary>;
  /** Replace secret values (reconnect / rotate). */
  updateSecret(id: Id, secret: Record<string, string>): Promise<void>;
  updateMeta(id: Id, meta: ConnectionSummary["meta"]): Promise<void>;
  setStatus(id: Id, status: ConnectionStatus, reason?: string | null): Promise<void>;
  /** Destroys the secret and marks disconnected (row kept for audit). */
  remove(id: Id): Promise<void>;
  /**
   * Send a request with this connection's credentials. Core replaces, in HEADER VALUES only (never URL or body),
   * "{{secret.<key>}}" with the decrypted value and "{{basic(<k1>,<k2>)}}" with base64("<v1>:<v2>"); refreshes an
   * OAuth token expiring within 60 s first (and once more on a 401); enforces allowedHosts + the public-host guard +
   * 30 s timeout + 10 MB response cap. Updates lastUsedAt. Not transactional.
   */
  fetch(id: Id, request: Request): Promise<Response>;
  /**
   * HMAC of data with secret[key] (verifying inbound webhook signatures). v1.3.2 opts.keyEncoding: "utf8" (default)
   * uses the stored text as the key; "base64" decodes it first, after dropping a "whsec_" prefix (Svix / Resend).
   */
  hmac(id: Id, key: string, alg: "sha1" | "sha256", data: string | Uint8Array, opts?: { keyEncoding?: "utf8" | "base64" }): Promise<{ hex: string; base64: string }>;
  /** OAuth2 authorization code + PKCE (S256). Returns the provider URL to send the browser to. */
  beginOAuth(input: OAuthBeginInput): Promise<{ url: string }>;
  /**
   * v1.3.1: the context a background sync of this connection acts in = the member who made the connection
   * (createdBy), with their CURRENT permissions re-checked on every call; audit-logged. Throws PermissionDeniedError
   * when they left the workspace or lost access (show the stream as Needs attention naming that member). File imports
   * act as the uploader (no change).
   */
  actingContext(id: Id): Promise<ModuleContext>;
}

/* ───────────────────────────── records: import / export / sync (v1.3.0, W5) ───────────────────────────── */

/**
 * v1.3.1 units: a "money" value and every *Cents / *Minor field are INTEGER MINOR units of the record's currency (ISO
 * 4217 exponent: JPY 0, USD 2, KWD 3). Currency = the record's field "currency"; absent = workspace default.
 * Quantities are decimals with up to 4 places.
 */
export type RecordFieldValue = string | number | boolean | null | string[];

export interface RecordFieldDefinition {
  key: string;
  label: string;
  type: "string" | "text" | "email" | "phone" | "url" | "number" | "money" | "date" | "datetime" | "boolean" | "select" | "reference" | "list";
  required?: boolean;
  options?: { value: string; label: string }[];
  /** For "reference": target record ref, e.g. "crm.company"; value = that record's id OR a match-key value. */
  reference?: string;
  /** Header names that map here in CSV import (lowercase), besides key and label. */
  aliases?: string[];
  /** Usable to find an existing record (email, domain, invoice number, sku). */
  matchKey?: boolean;
  /** Shown in exports but not writable by import (ids, computed totals). */
  readOnly?: boolean;
  /**
   * v1.3.1, "reference" only: create the target when no match is found. References resolve by id first, then by the
   * target type's match keys in declared order; the row message says which matched.
   */
  createsMissing?: boolean;
  /** v1.3.1: "module" = the module alone decides (consent, opt-outs): never in the review queue, conflictPolicy ignored. Default "three_way". */
  merge?: "three_way" | "module";
}

export interface RecordLine {
  description: string | null;
  quantity: number | null;
  unitAmountCents: number | null;
  amountCents: number;
  /** @deprecated v1.3.1: integrations resolves external ids through its record links; use `account`. */
  accountExternalId?: string | null;
  /** @deprecated v1.3.1: use `item`. */
  itemExternalId?: string | null;
  /** An assertion: the module may return an error when its own tax differs by more than 1 minor unit. */
  taxCents?: number | null;
  /** v1.3.1: each an id or a match-key value (same rule as references). */
  account?: string | null;
  item?: string | null;
  taxRate?: string | null;
  /** v1.3.1: line discount in basis points (1250 = 12.5%). */
  discountBps?: number | null;
}

/** v1.3.1: a payment / credit applied to a document (invoice, bill). */
export interface RecordAllocation {
  target: RecordRef;
  /** Id or document number of the target. */
  document: string;
  amountMinor: number;
}

export interface RecordUpsertRow {
  /** Caller's row key (provider external id, or "row:<n>" for files). Echoed in results. */
  key: string;
  /** Existing One record id when the caller already linked it; else the module matches on match keys. */
  id?: Id | null;
  fields: Record<string, RecordFieldValue>;
  lines?: RecordLine[];
  /** Values the caller wrote last time (three-way merge). Absent = first import of this row. */
  previous?: Record<string, RecordFieldValue>;
  /** Archive the linked record (never hard-delete records created in One). */
  deleted?: boolean;
  /** v1.3.1 */
  allocations?: RecordAllocation[];
}

export interface RecordUpsertInput {
  source: { provider: string; connectionId: Id | null; kind: "sync" | "import" };
  rows: RecordUpsertRow[];
  mode: "create_or_update" | "create_only" | "update_only";
  /** On conflict: "keep_one" (default) leaves One's value and reports conflict; "take_incoming" overwrites. */
  conflictPolicy?: "keep_one" | "take_incoming";
  /** Validate + match only; write nothing. */
  dryRun?: boolean;
  /** v1.3.1: batch-level values for RecordTypeDefinition.importOptions (keyed by option key). */
  options?: Record<string, RecordFieldValue>;
}

export interface RecordUpsertResult {
  results: {
    key: string;
    /**
     * v1.3.1 "needs_review": the update would change money fields of a posted document; other fields were updated,
     * the money change waits for a person (message says what).
     */
    status: "created" | "updated" | "unchanged" | "archived" | "skipped" | "conflict" | "needs_review" | "error";
    id?: Id;
    /** Plain-language, per row (validation errors, skip reasons). */
    message?: string;
    /** Fields One kept because they were edited in One since the previous import (status may still be "updated"). */
    conflicts?: { field: string; one: RecordFieldValue; incoming: RecordFieldValue }[];
  }[];
}

export interface RecordListInput { cursor: string | null; limit: number; updatedSince?: IsoDate | null; ids?: Id[] }
export interface RecordListResult { rows: { id: Id; updatedAt: IsoDate; fields: Record<string, RecordFieldValue>; lines?: RecordLine[]; allocations?: RecordAllocation[] }[]; nextCursor: string | null }

/** v1.3.1: removeImported input. `items` carries when each was imported and what was written last (edited-since check). */
export interface RecordRemoveInput { ids: Id[]; items?: { id: Id; importedAt: IsoDate; lastValues?: Record<string, RecordFieldValue> }[] }

export interface RecordTypeDefinition {
  label: string;
  pluralLabel: string;
  /** v1.3.5 export: who may export (default read). Import needs write; listing the type needs read. */
  permissions: { read: PermissionKey; write: PermissionKey; export?: PermissionKey };
  fields: RecordFieldDefinition[];
  /** Max rows per upsert call the module accepts; core splits larger calls. Default 200. */
  batchSize?: number;
  /** v1.3.1: compound match keys, tried in order (field-level matchKey stays as shorthand for a single-field key). */
  matchKeys?: string[][];
  /** v1.3.1: batch-level options shown on the import screen (required ones block the import); values arrive in input.options. */
  importOptions?: RecordFieldDefinition[];
  /** v1.3.1: types whose records must exist first (integrations orders streams; unlinked references come back "skipped"). */
  dependsOn?: RecordRef[];
  /** Validate, match, merge and write inside ctx.db.tx; emit the module's usual events. */
  upsert?(input: RecordUpsertInput, ctx: ModuleContext): Promise<RecordUpsertResult>;
  /** Export / mapping preview: flat field maps, stable order, cursor paging. */
  list?(input: RecordListInput, ctx: ModuleContext): Promise<RecordListResult>;
  /** Undo an import / disconnect with delete. Keeps records edited since import and says why. */
  removeImported?(input: RecordRemoveInput, ctx: ModuleContext): Promise<{ removed: Id[]; kept: { id: Id; reason: string }[] }>;
}

/** "<module>.<type>", e.g. "crm.contact", "erp.invoice". */
export type RecordRef = `${string}.${string}`;

export interface RecordTypeInfo {
  ref: RecordRef;
  module: ModuleId;
  type: string;
  label: string;
  pluralLabel: string;
  fields: RecordFieldDefinition[];
  canImport: boolean;
  canExport: boolean;
  /** v1.3.3: copied from the RecordTypeDefinition. */
  importOptions?: RecordFieldDefinition[];
  matchKeys?: string[][];
  dependsOn?: RecordRef[];
  batchSize?: number;
}

/** ctx.records: core routes to the owning module's definition with the CALLER's principal (like modules.call). */
export interface Records {
  /** Types of ACTIVE modules the caller can read (canImport also requires write permission). */
  types(): Promise<RecordTypeInfo[]>;
  upsert(ref: RecordRef, input: RecordUpsertInput): Promise<RecordUpsertResult>;
  list(ref: RecordRef, input: RecordListInput): Promise<RecordListResult>;
  removeImported(ref: RecordRef, input: RecordRemoveInput): Promise<{ removed: Id[]; kept: { id: Id; reason: string }[] }>;
}

/* ───────────────────────────── cross-module calls ───────────────────────────── */

/**
 * Read/act across modules without touching another module's tables. A module exports named functions in its
 * manifest (`exports`); others call them through ctx.modules.call. Registry is augmented per module:
 *   declare module "@one/contract" { interface OneModuleCalls { "crm.getCompany": { input: { id: string }; output: Company | null } } }
 * Key = "<owning module>.<name>". The callee runs with the caller's principal and permissions, in the callee's
 * module context. Calls to a module that is turned off throw ModuleInactiveError.
 */
export interface OneModuleCalls {
  "core.ping": { input: Record<string, never>; output: { ok: true } };
  /* v1.2.1, implemented by messaging (declared here so core + CRM can call them; see MessageAgentInput). */
  "messaging.message_agent": { input: MessageAgentInput; output: MessageAgentResult };
  /**
   * Channels (DMs excluded) the CALLER can see, with whether the agent is a member and whether the caller may change
   * that membership. Used as the AI team page's "Teams and channels" picker.
   */
  "messaging.agent_channels": { input: { agentId: Id }; output: { id: string; name: string; kind: "public" | "private"; memberCount: number; member: boolean; canManage: boolean }[] };
  /** Make the agent a member of exactly these channels. Caller needs to manage each channel changed. */
  "messaging.set_agent_channels": { input: { agentId: Id; channelIds: string[] }; output: { added: string[]; removed: string[] } };
  /** Most recent runs, newest first (limit 1-50, default 20). */
  "messaging.agent_activity": { input: { agentId: Id; limit?: number }; output: AgentActivityItem[] };
}
export type ModuleCallName = keyof OneModuleCalls & string;
export type ModuleExport<N extends ModuleCallName = ModuleCallName> = (
  input: OneModuleCalls[N]["input"],
  ctx: ModuleContext,
) => Promise<OneModuleCalls[N]["output"]>;
export interface ModuleCalls {
  call<N extends ModuleCallName>(name: N, input: OneModuleCalls[N]["input"]): Promise<OneModuleCalls[N]["output"]>;
  /** Live card for a record of any active module (permission-checked by the owning module's resolver). */
  resolveEntity(ref: EntityRef): Promise<EntityResolution>;
  /** Is the module active in this workspace? */
  isActive(moduleId: ModuleId): boolean;
}
export class ModuleInactiveError extends Error {
  readonly code = "MODULE_INACTIVE";
  constructor(readonly moduleId: string) {
    super(`The ${moduleId} app is turned off in this workspace.`);
    this.name = "ModuleInactiveError";
  }
}

/* ───────────────────────────── module context ───────────────────────────── */

/** Everything a module may touch at runtime. Bound to one workspace + one acting principal + one module. */
export interface ModuleContext {
  moduleId: ModuleId;
  workspace: Workspace;
  /**
   * Who is acting. In event handlers, jobs and cron this is the workspace's "Automations" agent (the human/agent
   * who caused it is in triggeredBy). In public routes it is an anonymous visitor until ctx.elevate().
   */
  principal: Principal;
  /** In handlers/jobs: the principal whose action led here (null for cron/system). Equals principal.id in requests. */
  triggeredBy: Id | null;
  roleId: string;
  can: PermissionCheck;
  /** Throws PermissionDeniedError. */
  requirePermission(permission: PermissionKey): void;
  db: Database;
  events: EventBus;
  realtime: Realtime;
  notify: NotifySend;
  jobs: Jobs;
  files: FileStorage;
  search: SearchIndex;
  settings: Settings;
  audit: AuditLog;
  ai: AIGate;
  integrations: Integrations;
  /** Workspace members (users + agents) for pickers and @mentions. */
  members(): Promise<Membership[]>;
  /**
   * Fixed-window rate limit shared across instances: returns false when `key` was used `max` times in the last
   * `windowSeconds`. Keys are workspace+module scoped. Use on public routes and anything that sends messages.
   */
  rateLimit(key: string, max: number, windowSeconds: number): Promise<boolean>;
  /** Cross-module calls (see OneModuleCalls). */
  modules: ModuleCalls;
  tokens: Tokens;
  http: SafeHttp;
  /** Workspace business profile (read-only for modules). */
  business(): Promise<BusinessProfile>;
  /** Agent tools across active modules. */
  tools: AgentTools;
  /** v1.2.1: AI team context of agents in this workspace. */
  agents: Agents;
  /** v1.3.0 (W5): this module's connections to outside services (credential vault). */
  connections: Connections;
  /** v1.3.0 (W5): import / export / sync records of any active module, with the caller's permissions. */
  records: Records;
  /**
   * The same context acting as another principal of this workspace. Only AGENT principals may be assumed, and
   * only from a system context (handlers, jobs, public routes) or by a principal holding core.agents.manage.
   */
  as(principalId: Id): Promise<ModuleContext>;
  /**
   * Public routes start as an anonymous "Public visitor" with NO permissions. After you have authenticated the
   * caller (verified token or webhook signature), elevate to the workspace's Automations agent; core audit-logs
   * the reason. Also returns the system context inside handlers/jobs. Throws PermissionDeniedError elsewhere.
   */
  elevate(reason: string): Promise<ModuleContext>;
  /** Build an app-relative URL inside this module: ctx.href("deals", id) -> "/w/acme/crm/deals/<id>". */
  href(...segments: string[]): string;
  /** Absolute public URL (no sign-in) for publicPage/publicApi: ctx.publicHref("unsubscribe", token). */
  publicHref(...segments: string[]): string;
}

/* ───────────────────────────── module UI + API ───────────────────────────── */

export interface ModulePageProps {
  ctx: ModuleContext;
  /** Path segments after /w/<ws>/<module>/ ; [] for the module home. */
  path: string[];
  searchParams: Record<string, string | string[] | undefined>;
}

/** A module renders its own pages. May be an async React Server Component. */
export type ModulePage = (props: ModulePageProps) => ReactNode | Promise<ReactNode>;

/**
 * API handler for /api/w/<workspace>/<module>/<...path>. Callable by browsers (session cookie) AND agents
 * (Authorization: Bearer <agent token>). Return a standard Response.
 */
export type ModuleApiHandler = (req: Request, args: { ctx: ModuleContext; path: string[] }) => Promise<Response>;

/**
 * Public surfaces (no sign-in): webhooks, unsubscribe links, lead forms, invoice payment pages, hosted sites.
 *   publicApi  -> /api/public/<workspace>/<module>/<...path>   (any method)
 *   publicPage -> /p/<workspace>/<module>/<...path>            (rendered without the app shell)
 * ctx is an anonymous "Public visitor" with no permissions. Authenticate the caller (webhook signature, signed
 * token via ctx.tokens.verify, ctx.rateLimit), then ctx.elevate(reason) to act as the Automations agent.
 */
export type PublicApiHandler = (req: Request, args: { ctx: ModuleContext; path: string[] }) => Promise<Response>;
export type PublicPage = (props: { ctx: ModuleContext; path: string[]; searchParams: Record<string, string | string[] | undefined> }) => ReactNode | Promise<ReactNode>;

export interface NavEntry {
  label: string;
  /** Module-relative path ("" = module home, "deals", "contacts/new"). */
  path: string;
  /** Icon name from @one/ui icon set (lucide names, kebab-case, e.g. "kanban-square"). */
  icon?: string;
  /** Hidden unless the principal has this permission. */
  permission?: PermissionKey;
  /**
   * 1.3.7: other module-relative path prefixes this entry owns for the "you are here" marker (e.g. People also owns
   * "companies" and "import"). The shell marks the entry current when the path equals or is under
   * `<module>/<prefix>/`; longest match across all entries wins; one marker only.
   */
  also?: string[];
}

/** v1: metadata for a public page (document title, description, robots, canonical, social image). */
export interface PublicPageMetadata {
  /** Used as-is (no " · One" suffix). */
  title?: string;
  description?: string;
  /** e.g. "index,follow". Staging deployments always add noindex regardless. */
  robots?: string;
  /** Absolute URL. */
  canonical?: string;
  /** Absolute URL. */
  ogImage?: string;
}

export interface ModuleManifest {
  id: ModuleId;
  name: string;
  /** One line shown in the module switcher and Settings > Modules. */
  description: string;
  /** Icon name from @one/ui icon set. */
  icon: string;
  /** Sidebar entries shown when the module is the current one. First entry = module home. */
  nav: NavEntry[];
  permissions: PermissionDefinition[];
  settings?: SettingDefinition[];
  events?: {
    /** Event types this module publishes (documentation + integrator checks). */
    emits?: EventType[];
    consumes?: EventSubscription<any>[];
  };
  jobs?: JobDefinition<any>[];
  ai?: AIFeatureDefinition[];
  /** Notification kinds this module sends, for the preferences screen. */
  notifications?: { kind: string; label: string; defaultChannels: NotificationChannel[] }[];
  onActivate?: (ctx: ModuleContext) => Promise<void>;
  onDeactivate?: (ctx: ModuleContext) => Promise<void>;
  /** May the current principal subscribe to realtime channel "<module>:<key>"? Default: any member. */
  authorizeChannel?: (key: string, ctx: ModuleContext) => Promise<boolean>;
  /** Functions other modules may call through ctx.modules.call("<id>.<name>", input). */
  exports?: Record<string, ModuleExport<any>>;
  /** Actions AI agents can take in this module. */
  tools?: AgentTool[];
  /** Live cards for this module's records: entities.deal = (id, ctx) => card | null (null = not found). Throw PermissionDeniedError for no access. */
  entities?: Record<string, (id: string, ctx: ModuleContext) => Promise<EntityCard | null>>;
  /**
   * v1: counts for this module's sidebar entries, keyed by NavEntry.path ("" = module home), e.g. unread mentions.
   * Called by the shell on every page load of the workspace for the current principal: keep it to one indexed
   * query. 0 or missing = no badge. Errors are swallowed (no badge).
   */
  navBadges?: (ctx: ModuleContext) => Promise<Record<string, number>>;
  /**
   * v1: demo data. Run by the demo seed as the Automations agent, once per seed call, for every active module.
   * Must be idempotent. Failures are reported, not thrown.
   */
  seedDemo?: (ctx: ModuleContext) => Promise<void>;
  /**
   * v1.2: a panel the shell can open over any page without leaving it (desktop: side panel; phone: full-screen sheet).
   * The content is the DEFAULT export of the package entry "@one/<id>/pane" (a "use client" file; add it to the
   * package's "exports"), rendered with SidePaneProps. It must work from client calls only (/api/w/<ws>/<id>/...):
   * the shell does not server-render it.
   * The shell owns: the opener (sidebar, rail and phone top bar; badge = navBadges[""]), the open state (kept across
   * page navigation in the same tab), Esc / outside click / focus trap, width and the phone sheet, and keeping the
   * pane mounted while open. The module owns everything inside it. At most one pane is open at a time.
   */
  sidePane?: { label: string; icon: string };
  /**
   * v1.3.0: what needs the CURRENT principal now in this app (Home "Needs your attention"). Return up to 10
   * candidates, each with one primary action; core ranks across apps (ATTENTION_RANKING) and shows the top 3.
   * Called on every Home load: one or two indexed queries, 400 ms budget; errors and timeouts drop the app's items.
   */
  attention?: (ctx: ModuleContext) => Promise<AttentionItem[]>;
  /** v1.3.0: state moves of this app's records, for the admin Business health view (see ModuleFlows). */
  flows?: ModuleFlows;
  /** v1.3.0 (W5): record types other apps and integrations may import, export and sync (key = type, e.g. "contact"). */
  records?: Record<string, RecordTypeDefinition>;
}

/** v1.2: what the shell passes to a module's side pane (see ModuleManifest.sidePane). */
export interface SidePaneProps {
  /** Workspace slug. */
  ws: string;
  /** The signed-in person's principal id. */
  me: string;
  /** Close the pane (same as Esc). */
  close(): void;
  /** The module's full page, e.g. /w/acme/messaging, for an "Open full view" link. */
  fullHref: string;
  /** "side" on desktop (lg and up), "sheet" (full screen) below. */
  layout: "side" | "sheet";
}

export interface ModuleDefinition extends ModuleManifest {
  page: ModulePage;
  api?: ModuleApiHandler;
  publicApi?: PublicApiHandler;
  publicPage?: PublicPage;
  /** v1: server-rendered <title>/<meta> for publicPage (crawlers + link previews). null = defaults. */
  publicPageMetadata?: (args: { ctx: ModuleContext; path: string[]; searchParams: Record<string, string | string[] | undefined> }) => Promise<PublicPageMetadata | null>;
  /** Optional small component rendered on the workspace home dashboard. */
  homeWidget?: ModulePage;
  /**
   * v1.3.6 (integrations only): send email from a person's own connected account. Core calls it for sendAs "me" with
   * a ctx for this module triggered by that person; outbox, idempotency, daily cap and the staging allow-list stay in
   * core. Return null when the person has no account that can send (core then uses the workspace address).
   */
  personEmailSender?: (args: { ctx: ModuleContext; personId: Id; message: PersonEmail }) => Promise<PersonEmailSendResult | null>;
}

/** Identity helper giving modules type inference. */
export function defineModule(def: ModuleDefinition): ModuleDefinition {
  if (!MODULE_ID_PATTERN.test(def.id)) throw new Error(`Invalid module id "${def.id}"`);
  if ((RESERVED_MODULE_IDS as readonly string[]).includes(def.id)) throw new Error(`Reserved module id "${def.id}"`);
  for (const p of def.permissions) {
    if (!p.key.startsWith(`${def.id}.`)) throw new Error(`Permission ${p.key} must start with "${def.id}."`);
  }
  for (const t of def.tools ?? []) {
    if (!t.id.startsWith(`${def.id}.`)) throw new Error(`Tool ${t.id} must start with "${def.id}."`);
  }
  const subIds = new Set<string>();
  for (const sub of def.events?.consumes ?? []) {
    if (subIds.has(sub.id)) throw new Error(`Duplicate subscription id "${sub.id}" in ${def.id}`);
    subIds.add(sub.id);
  }
  return def;
}

/* ───────────────────────────── core permissions ───────────────────────────── */

export const CORE_PERMISSIONS: PermissionDefinition[] = [
  { key: "core.workspace.manage", label: "Manage workspace", defaultRoles: ["admin"] },
  { key: "core.members.view", label: "See members", defaultRoles: ["admin", "member", "guest"] },
  /** v1.1.1: without it, ctx.members() and the Members page show names but email is null (guests by default). */
  { key: "core.members.contact", label: "See members' email addresses", defaultRoles: ["admin", "member"] },
  { key: "core.members.manage", label: "Invite and remove members", defaultRoles: ["admin"] },
  { key: "core.roles.manage", label: "Edit roles", defaultRoles: ["admin"] },
  { key: "core.modules.manage", label: "Turn apps on and off", defaultRoles: ["admin"] },
  { key: "core.settings.manage", label: "Change settings", defaultRoles: ["admin"] },
  { key: "core.agents.manage", label: "Create and manage AI agents", defaultRoles: ["admin"] },
  { key: "core.audit.view", label: "See the activity log", defaultRoles: ["admin"] },
  { key: "core.files.upload", label: "Upload files", defaultRoles: ["admin", "member"] },
  /** v1.3.0: see Business health (Home card + page). */
  { key: "core.health.view", label: "See business health", defaultRoles: ["admin"] },
  /** v1.3.0 (W5): connect, change and remove integrations (credential vault). */
  { key: "core.integrations.manage", label: "Connect and manage integrations", defaultRoles: ["admin"] },
];
