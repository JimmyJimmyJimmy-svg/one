import "server-only";
import { recordSource } from "./record-source";
import type {
  AIGate, AuditLog, EventBus, FileStorage, Jobs, Membership, NotificationInput, Principal, Realtime,
  SearchHit, SearchIndex, Settings, StoredFile, Workspace, AICompletionRequest, PermissionKey,
} from "@one/contract";
import { AIGateClosedError, MAX_FILE_BYTES } from "@one/contract";
import { assertNotInTx, q, sql, type Q, privilegedTx } from "./db";
import { config, jobOrigin } from "./env";
import { decryptSecret, encryptSecret } from "./crypto";
import { getModule, installedModules } from "./registry";
import { hasPermission } from "./perm";
import { getObject, objectStorageEnabled, putObject, removeObject } from "./storage";
import { randomUUID } from "node:crypto";
import { AI_MIN_CALL_TOKENS, aiTestLeft, aiTestShare } from "./ai-share";
import { alertDue, billedNano, centsToNano, costNano, dollars, effectiveLimitCents, ESTABLISHED_PAID_CENTS, NEW_CARD_LIMIT_CENTS, outputTokensThatFit, periodOf, priceFor, realisticCallNano, withinLimit, type AiPrice } from "./billing-pure";

/** Module may only use names under its own id ("crm.x"); core may use "core.x". */
function assertOwnPrefix(moduleId: string, name: string, what: string) {
  if (!name.startsWith(`${moduleId}.`)) throw new Error(`${what} "${name}" must start with "${moduleId}." (published by ${moduleId})`);
}

/** App-relative links only ("/w/..."), never protocol-relative or absolute. */
export function safeLink(link: string | undefined | null): string | null {
  if (!link) return null;
  return /^\/(?![/\\])[^\s\\]*$/.test(link) ? link : null;
}

/* ───────── audit ───────── */
export function auditFor(ws: string, moduleId: string, actorId: string | null): AuditLog {
  return {
    async log(e) {
      const db = q(ws);
      await db`insert into one.audit_log (workspace_id, actor_id, module_id, action, target_type, target_id, data)
        values (${ws}, ${actorId}, ${moduleId}, ${e.action}, ${e.targetType ?? null}, ${e.targetId ?? null}, ${e.data ? db.json(e.data as never) : null})`;
    },
  };
}

/* ───────── realtime ───────── */
export async function realtimePublish(ws: string, channel: string, data: unknown) {
  const db = q(ws);
  await db`insert into one.realtime_log (workspace_id, channel, data) values (${ws}, ${channel}, ${db.json((data ?? null) as never)})`;
}
export function realtimeFor(ws: string, moduleId: string): Realtime {
  return {
    publish: async (channel, data, opts) => {
      if (!channel.startsWith(`${moduleId}:`)) throw new Error(`Realtime channel "${channel}" must start with "${moduleId}:"`);
      if (opts?.ephemeral) {
        await sql()`insert into one.realtime_log (workspace_id, channel, data) values (${ws}, ${channel}, ${sql().json((data ?? null) as never)})`;
        return;
      }
      return realtimePublish(ws, channel, data);
    },
  };
}
/** Rows after `afterId`, plus a short look-back window for rows whose ids committed out of order. */
export async function realtimeSince(ws: string, channels: string[], afterId: bigint | number) {
  return sql()<{ id: string; channel: string; data: unknown; at: Date }[]>`
    select id::text, channel, data, at from one.realtime_log
    where workspace_id = ${ws} and channel = any(${channels})
      and (id > ${afterId.toString()} or at > now() - interval '40 seconds')
    order by id limit 300`;
}
export async function realtimeHead(ws: string): Promise<string> {
  const [r] = await sql()<{ id: string | null }[]>`select max(id)::text as id from one.realtime_log where workspace_id = ${ws}`;
  return r?.id ?? "0";
}

/* ───────── events + jobs ───────── */
export const EVENT_JOB = "core.__deliver_event";
export const EMAIL_JOB = "core.__send_email";

export function eventsFor(ws: string, moduleId: string, actorId: string | null): EventBus {
  return {
    async publish(type, payload) {
      assertOwnPrefix(moduleId, type, "Event type");
      const db = q(ws);
      const source = recordSource.getStore() ?? null;
      const [ev] = await db<{ id: string }[]>`
        insert into one.events (workspace_id, module_id, type, actor_id, payload, source)
        values (${ws}, ${moduleId}, ${type}, ${actorId}, ${db.json(payload as never)}, ${source ? db.json(source as never) : null}) returning id`;
      const states = await moduleStates(ws);
      for (const m of installedModules()) {
        // On: deliver now. Off (turned on before, now off): keep the delivery as 'held' until it is turned back on
        // (then it runs with event.replayed = true; see releaseHeldEvents). Never turned on: nothing to keep.
        const st = states.get(m.id);
        if (st === undefined) continue;
        for (const sub of m.events?.consumes ?? []) {
          if (sub.type !== type) continue;
          await db`insert into one.jobs (workspace_id, module_id, name, payload, actor_id, origin, status)
            values (${ws}, ${m.id}, ${EVENT_JOB}, ${db.json({ eventId: ev!.id, subId: sub.id } as never)}, ${actorId}, ${jobOrigin()}, ${st ? "pending" : "held"})`;
        }
      }
      kickJobs();
      return ev!.id;
    },
  };
}

export function jobsFor(ws: string, moduleId: string, actorId: string | null): Jobs {
  return {
    async enqueue(name, payload, opts) {
      assertOwnPrefix(moduleId, name, "Job name");
      return enqueueJob(ws, moduleId, name, payload, actorId, opts);
    },
    async cancel(id) {
      await sql()`update one.jobs set status = 'cancelled' where id = ${id} and workspace_id = ${ws} and module_id = ${moduleId} and status = 'pending'`;
    },
  };
}

export async function enqueueJob(ws: string, moduleId: string, name: string, payload: unknown, actorId: string | null, opts?: { runAt?: Date; key?: string; maxAttempts?: number }): Promise<string> {
  const db = q(ws);
  for (let attempt = 0; attempt < 3; attempt++) {
    const rows = await db<{ id: string }[]>`
      insert into one.jobs (workspace_id, module_id, name, payload, dedupe_key, run_at, max_attempts, actor_id, origin)
      values (${ws}, ${moduleId}, ${name}, ${db.json(payload as never)}, ${opts?.key ?? null}, ${opts?.runAt ?? new Date()}, ${opts?.maxAttempts ?? 5}, ${actorId}, ${jobOrigin()})
      on conflict (workspace_id, name, dedupe_key) where dedupe_key is not null and status = 'pending' do nothing
      returning id`;
    if (rows[0]) {
      if (!opts?.runAt || opts.runAt.getTime() <= Date.now()) kickJobs();
      return rows[0].id;
    }
    const [ex] = await db<{ id: string }[]>`select id from one.jobs where workspace_id = ${ws} and name = ${name} and dedupe_key = ${opts!.key!} and status = 'pending'`;
    if (ex) return ex.id; // else it was claimed between insert and select: retry the insert
  }
  throw new Error("Could not enqueue job (dedupe race)");
}

/** Best-effort immediate processing after the response; the cron sweep is the safety net. */
let kicker: (() => void) | null = null;
export function setJobKicker(fn: () => void) { kicker = fn; }
export function kickJobs() { try { kicker?.(); } catch { /* cron will pick it up */ } }

/** Run work after the response is sent when the host supports it (Next after()); otherwise now. Errors are logged. */
let deferrer: ((fn: () => Promise<unknown>) => boolean) | null = null;
export function setDeferrer(fn: (fn: () => Promise<unknown>) => boolean) { deferrer = fn; }
export async function afterResponse(fn: () => Promise<unknown>): Promise<void> {
  const safe = () => fn().catch((e) => console.error("[afterResponse]", e));
  if (deferrer?.(safe)) return;
  await safe();
}

/* ───────── notifications ───────── */
const cleanName = (s: string) => s.replace(/[<>"\r\n\\]/g, "").slice(0, 60) || "One";

export async function sendNotification(ws: Workspace, moduleId: string, input: NotificationInput) {
  if (!input.kind.startsWith(`${moduleId}.`)) throw new Error(`Notification kind "${input.kind}" must start with "${moduleId}."`);
  const mod = getModule(moduleId);
  const kindDef = mod?.notifications?.find((n) => n.kind === input.kind);
  const link = safeLink(input.link);
  const db = q(ws.id);
  for (const rid of [...new Set(input.to)]) {
    const [p] = await db<{ kind: string; email: string | null }[]>`
      select p.kind, p.email from one.principals p join one.memberships m on m.principal_id = p.id and m.workspace_id = ${ws.id}
      where p.id = ${rid}`;
    if (!p) continue; // not a member: drop silently
    // The same unread notice twice within 10 minutes (same kind, title, body, link) is one notice: skip it and its
    // email (design W4-2: "INV-0008 is paid" x2 from one transaction; same-titled tasks with one list link).
    const [dup] = await db<{ id: string }[]>`
      select id from one.notifications where workspace_id = ${ws.id} and recipient_id = ${rid} and kind = ${input.kind}
        and title = ${input.title} and body is not distinct from ${input.body ?? null} and link is not distinct from ${link}
        and read_at is null and created_at > now() - interval '10 minutes' limit 1`;
    if (dup) continue;
    const [n] = await db<{ id: string }[]>`
      insert into one.notifications (workspace_id, recipient_id, module_id, kind, title, body, link, group_key)
      values (${ws.id}, ${rid}, ${moduleId}, ${input.kind}, ${input.title}, ${input.body ?? null}, ${link}, ${input.groupKey ?? null}) returning id`;
    await realtimePublish(ws.id, `user:${rid}`, { type: "notification", id: n!.id, groupKey: input.groupKey ?? null });
    if (p.kind !== "user" || !p.email) continue;
    const [pref] = await db<{ channels: string[] }[]>`
      select channels from one.notification_prefs where workspace_id = ${ws.id} and principal_id = ${rid} and kind = ${input.kind}`;
    const channels = input.channels ?? pref?.channels ?? kindDef?.defaultChannels ?? ["in_app"];
    if (channels.includes("email")) {
      const url = link ? `${config.appUrl()}${link}` : config.appUrl();
      // Sent by a job so that email only goes out if the surrounding transaction commits.
      await enqueueJob(ws.id, "core", EMAIL_JOB, {
        to: [p.email],
        subject: input.title,
        text: `${input.body ?? input.title}\n\nOpen: ${url}\n\n— ${ws.name} on One. Change email preferences in Settings > Notifications.`,
        fromName: cleanName(ws.name),
      }, null);
    }
  }
}

/* ───────── files ───────── */
type FileRow = { id: string; name: string; content_type: string; size: number; created_at: Date; created_by: string | null; is_public: boolean };
const toFile = (r: FileRow): StoredFile => ({
  id: r.id, name: r.name, contentType: r.content_type, size: r.size, createdAt: r.created_at.toISOString(), createdBy: r.created_by,
  ...(r.is_public ? { publicUrl: `${config.appUrl()}/api/core/public-files/${r.id}` } : {}),
});

export function filesFor(ws: Workspace, moduleId: string, actorId: string | null): FileStorage {
  return {
    async put({ name, contentType, data, permission, visibleTo, public: isPublic }) {
      assertNotInTx(ws.id, "ctx.files");
      if (data.byteLength > MAX_FILE_BYTES) throw new Error(`File too large (max ${MAX_FILE_BYTES / 1048576} MB)`);
      const external = objectStorageEnabled();
      // Object storage: upload first under a fresh id, then insert the row with storage_key (no orphan rows).
      const id = randomUUID();
      const key = external ? `${ws.id}/${id}` : null;
      if (key) await putObject(key, data, contentType);
      let r: FileRow | undefined;
      try {
        [r] = await sql()<FileRow[]>`
          insert into one.files (id, workspace_id, module_id, name, content_type, size, data, storage_key, created_by, permission, visible_to, is_public)
          values (${id}, ${ws.id}, ${moduleId}, ${name.slice(0, 200)}, ${contentType || "application/octet-stream"}, ${data.byteLength}, ${key ? null : Buffer.from(data)}, ${key},
            ${actorId}, ${permission ?? null}, ${visibleTo ?? null}, ${!!isPublic})
          returning id, name, content_type, size, created_at, created_by, is_public`;
      } catch (e) {
        if (key) await removeObject(key).catch(() => undefined);
        throw e;
      }
      return toFile(r!);
    },
    async get(id) {
      const [r] = await sql()<(FileRow & { data: Buffer | null; storage_key: string | null })[]>`
        select id, name, content_type, size, created_at, created_by, is_public, data, storage_key from one.files where id = ${id} and workspace_id = ${ws.id} and module_id = ${moduleId}`;
      if (!r) return null;
      const bytes = await fileBytes(r);
      return bytes ? { ...toFile(r), data: bytes } : null;
    },
    url: (id) => `/api/core/files/${ws.slug}/${id}`,
    async remove(id) {
      const [r] = await sql()<{ storage_key: string | null }[]>`select storage_key from one.files where id = ${id} and workspace_id = ${ws.id} and module_id = ${moduleId}`;
      if (!r) return;
      if (r.storage_key) await removeObject(r.storage_key); // throws -> row kept, caller can retry
      await sql()`delete from one.files where id = ${id} and workspace_id = ${ws.id} and module_id = ${moduleId}`;
    },
  };
}

/** Bytes of a file row, from the row or from object storage. */
async function fileBytes(r: { data: Buffer | null; storage_key: string | null }): Promise<Uint8Array | null> {
  if (r.data) return new Uint8Array(r.data);
  return r.storage_key ? getObject(r.storage_key) : null;
}

/** Public files: images only, served without sign-in. */
export async function publicFile(id: string) {
  const [r] = await sql()<{ name: string; content_type: string; size: number; data: Buffer | null; storage_key: string | null }[]>`
    select f.name, f.content_type, f.size, f.data, f.storage_key from one.files f
    where f.id = ${id} and f.is_public and (f.module_id = 'core' or exists (select 1 from one.workspace_modules wm
      where wm.workspace_id = f.workspace_id and wm.module_id = f.module_id and wm.active))`;
  if (!r) return null;
  const data = await fileBytes(r);
  return data ? { name: r.name, content_type: r.content_type, size: r.size, data: Buffer.from(data) } : null;
}

/** For the download route: metadata + access rules; call load() only after the access checks pass. */
export async function fileForDownload(ws: string, id: string) {
  const [r] = await sql()<(FileRow & { storage_key: string | null; has_data: boolean; permission: string | null; visible_to: string[] | null; module_id: string })[]>`
    select id, name, content_type, size, created_at, created_by, is_public, storage_key, data is not null as has_data, permission, visible_to, module_id
    from one.files where id = ${id} and workspace_id = ${ws}`;
  if (!r) return null;
  const load = async (): Promise<Buffer | null> => {
    if (r.has_data) {
      const [d] = await sql()<{ data: Buffer }[]>`select data from one.files where id = ${id} and workspace_id = ${ws}`;
      return d?.data ?? null;
    }
    const b = r.storage_key ? await getObject(r.storage_key) : null;
    return b ? Buffer.from(b) : null;
  };
  return { ...r, load };
}

/* ───────── search ───────── */
export function searchFor(ws: string, moduleId: string, principalId: string, can: (p: PermissionKey) => boolean): SearchIndex {
  return {
    async index(d) {
      const db = q(ws);
      await db`insert into one.search_documents (workspace_id, module_id, type, doc_id, title, body, url, permission, visible_to, updated_at)
        values (${ws}, ${moduleId}, ${d.type}, ${d.id}, ${d.title}, ${d.body ?? ""}, ${d.url}, ${d.permission}, ${d.visibleTo ?? null}, ${d.updatedAt ?? new Date().toISOString()})
        on conflict (workspace_id, module_id, type, doc_id) do update set title = excluded.title, body = excluded.body,
          url = excluded.url, permission = excluded.permission, visible_to = excluded.visible_to, updated_at = excluded.updated_at`;
    },
    async remove(type, id) {
      await q(ws)`delete from one.search_documents where workspace_id = ${ws} and module_id = ${moduleId} and type = ${type} and doc_id = ${id}`;
    },
    query: (text, opts) => searchWorkspace(ws, text, principalId, can, opts),
  };
}

export async function searchWorkspace(ws: string, text: string, principalId: string, can: (p: PermissionKey) => boolean, opts?: { modules?: string[]; limit?: number }): Promise<SearchHit[]> {
  const terms = text.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.slice(0, 8) ?? [];
  if (!terms.length) return [];
  const tsq = terms.map((t) => `${t}:*`).join(" & ");
  const active = await activeModuleIds(ws);
  const mods = (opts?.modules ?? active).filter((m) => active.includes(m));
  const rows = await sql()<{ module_id: string; type: string; doc_id: string; title: string; body: string; url: string; permission: string; updated_at: Date; rank: number; snippet: string }[]>`
    select module_id, type, doc_id, title, body, url, permission, updated_at, ts_rank(tsv, tq)::float as rank,
      ts_headline('simple', body, tq, 'MaxWords=18, MinWords=6, StartSel=«, StopSel=»') as snippet
    from one.search_documents, to_tsquery('simple', ${tsq}) tq
    where workspace_id = ${ws} and module_id = any(${mods}) and tsv @@ tq
      and (visible_to is null or ${principalId}::uuid = any(visible_to))
    order by rank desc, updated_at desc limit ${Math.min((opts?.limit ?? 20) * 3, 150)}`;
  return rows
    .filter((r) => can(r.permission as PermissionKey))
    .slice(0, opts?.limit ?? 20)
    .map((r) => ({ module: r.module_id, type: r.type, id: r.doc_id, title: r.title, body: r.body, url: r.url, permission: r.permission as PermissionKey, updatedAt: r.updated_at.toISOString(), rank: r.rank, snippet: r.snippet }));
}

/* ───────── settings ───────── */
export const CORE_SETTINGS = [
  { key: "legal_name", label: "Legal business name", type: "string" as const },
  { key: "postal_address", label: "Postal address", type: "text" as const, description: "Shown in email footers and on invoices." },
  { key: "country", label: "Country", type: "string" as const },
  { key: "timezone", label: "Time zone", type: "string" as const, default: "UTC" },
  { key: "currency", label: "Default currency", type: "string" as const, default: "USD" },
  { key: "default_from_name", label: "Email sender name", type: "string" as const },
  { key: "reply_to", label: "Reply-to email", type: "string" as const },
  { key: "brand_voice", label: "Brand voice", type: "text" as const, description: "A few lines on how your business sounds." },
  { key: "logo_file_id", label: "Logo", type: "string" as const },
  { key: "telegram_bot_token", label: "Telegram bot token", type: "secret" as const, description: "Lets apps send Telegram messages from your own bot." },
];

export async function businessProfile(ws: Workspace) {
  const rows = await sql()<{ key: string; value: unknown }[]>`select key, value from one.settings where workspace_id = ${ws.id} and module_id = 'core'`;
  const v = (k: string) => { const r = rows.find((x) => x.key === k)?.value; return typeof r === "string" && r ? r : null; };
  return {
    name: ws.name, legalName: v("legal_name"), postalAddress: v("postal_address"), country: v("country"),
    timezone: v("timezone") ?? "UTC", currency: v("currency") ?? "USD", defaultFromName: v("default_from_name"),
    replyTo: v("reply_to"), brandVoice: v("brand_voice"), logoFileId: v("logo_file_id"),
  };
}
function isSecret(moduleId: string, key: string) {
  if (moduleId === "core") return CORE_SETTINGS.some((s) => s.key === key && s.type === "secret");
  return getModule(moduleId)?.settings?.some((s) => s.key === key && s.type === "secret") ?? false;
}
export function settingsFor(ws: string, moduleId: string): Settings {
  return {
    async get<T>(key: string) {
      const [r] = await sql()<{ value: unknown }[]>`select value from one.settings where workspace_id = ${ws} and module_id = ${moduleId} and key = ${key}`;
      if (!r) return undefined;
      if (isSecret(moduleId, key) && typeof r.value === "string") return decryptSecret(r.value) as T;
      return r.value as T;
    },
    async set(key, value) {
      assertNotInTx(ws, "ctx.settings.set");
      const v = isSecret(moduleId, key) && typeof value === "string" && value ? encryptSecret(value) : value;
      await sql()`insert into one.settings (workspace_id, module_id, key, value) values (${ws}, ${moduleId}, ${key}, ${sql().json((v ?? null) as never)})
        on conflict (workspace_id, module_id, key) do update set value = excluded.value, updated_at = now()`;
    },
  };
}

/* ───────── AI gate ───────── */
export const CORE_AI_FEATURES = [{ id: "core.enrichment", label: "Web look-ups for every app", description: "The shared service apps use to look up public facts about a company or a person, for example CRM's research." }];
/** Why the gate is closed. plan/daily_limit are the contract's reasons; the rest come from paid AI (billing.ts). */
export type AiGateReason = "plan" | "daily_limit" | "spend_limit" | "payment_failed" | "price_unknown";
const BILLING_CLOSED_TEXT = {
  spend_limit: "This workspace reached its monthly AI spending limit. An admin can raise it in Settings > AI.",
  payment_failed: "AI is paused because the last AI bill could not be charged. An admin can update the card in Settings > AI.",
  price_unknown: "AI is not available right now. Please try again later.",
} as const;
/**
 * Gate closed by paid AI. The contract (frozen) knows only "plan" | "daily_limit": spend limit and failed payment
 * travel as "daily_limit" so modules show this error's own message (as they do for the daily allowance) and HTTP
 * surfaces answer 429; billingReason carries the exact cause.
 */
export class AIBillingClosedError extends AIGateClosedError {
  constructor(feature: string, readonly billingReason: keyof typeof BILLING_CLOSED_TEXT) {
    super(feature, billingReason === "price_unknown" ? "plan" : "daily_limit");
    this.message = BILLING_CLOSED_TEXT[billingReason];
  }
}
function gateClosed(feature: string, reason: AiGateReason | null): AIGateClosedError {
  return reason === "spend_limit" || reason === "payment_failed" || reason === "price_unknown"
    ? new AIBillingClosedError(feature, reason) : new AIGateClosedError(feature, reason ?? "plan");
}

/**
 * Who opens AI for this workspace. override = the server operator turned it on (ai_enabled, or the legacy 'pro' plan): no
 * charge. billed = the workspace added a card (one.ai_billing status active) and paid AI is configured.
 */
type AiAccess = { open: boolean; billed: boolean; reason: "plan" | "payment_failed" | null; limitCents: number };
async function aiAccess(ws: string, db: Q = sql()): Promise<AiAccess> {
  const [r] = await db<{ override: boolean; slug: string; status: string | null; limit: number | null; paid_cents: string }[]>`
    select (w.plan = 'pro' or w.ai_enabled) as override, w.slug, b.status, b.spend_limit_cents as limit,
      (select coalesce(sum(i.amount_cents), 0) from one.ai_invoices i where i.workspace_id = w.id and i.status = 'paid')::text as paid_cents
    from one.workspaces w left join one.ai_billing b on b.workspace_id = w.id where w.id = ${ws}`;
  const limitCents = effectiveLimitCents(r?.limit ?? 0, Number(r?.paid_cents ?? 0));
  const closed = (reason: AiAccess["reason"]): AiAccess => ({ open: false, billed: false, reason, limitCents });
  if (!r) return closed("plan");
  const allow = config.aiWorkspaceAllowlist();
  if (allow.length && !allow.includes(r.slug.toLowerCase())) return closed("plan");
  if (r.override) return { open: true, billed: false, reason: null, limitCents };
  if (!config.paidAi()) return closed("plan");
  if (r.status === "active") return { open: true, billed: true, reason: null, limitCents };
  return closed(r.status === "payment_failed" ? "payment_failed" : "plan");
}
/** Billed amount (nano-dollars) of this workspace's paid AI use this UTC month, reservations included. */
export async function aiBilledThisMonth(ws: string, db: Q = sql()): Promise<number> {
  const [r] = await db<{ n: string | null }[]>`select sum(billed_nano)::text as n from one.ai_usage
    where workspace_id = ${ws} and billable and at >= date_trunc('month', now() at time zone 'utc') at time zone 'utc'`;
  return Number(r?.n ?? 0);
}
/** Tokens (input + output) this workspace used since 00:00 UTC. */
export async function aiTokensToday(ws: string): Promise<number> {
  const [r] = await sql()<{ n: string | null }[]>`select sum(input_tokens + output_tokens)::text as n from one.ai_usage
    where workspace_id = ${ws} and at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'`;
  return Number(r?.n ?? 0);
}
export { AI_MIN_CALL_TOKENS, aiTestShare };
/** Gate state: open, closed by plan (incl. cap 0), or closed for the rest of the UTC day by the daily cap. */
export type AiGateView = {
  open: boolean; reason: AiGateReason | null; usedToday: number; dailyCap: number;
  /** Paid by card (false: no charge, or AI off). */
  billed: boolean; monthBilledNano: number; limitCents: number;
};
export async function aiGateState(ws: string): Promise<AiGateView> {
  const dailyCap = config.aiDailyTokenCap();
  const acc = await aiAccess(ws);
  const base = { billed: acc.billed, monthBilledNano: 0, limitCents: acc.limitCents };
  if (dailyCap <= 0 || !acc.open) return { open: false, reason: acc.reason ?? "plan", usedToday: 0, dailyCap, ...base };
  if (acc.billed) {
    // Unknown price = never billed at $0: the gate stays closed until the model is in the price table.
    const price = priceFor(config.aiModel());
    if (!price) return { open: false, reason: "price_unknown", usedToday: 0, dailyCap, ...base };
    base.monthBilledNano = await aiBilledThisMonth(ws);
    if (!withinLimit(base.monthBilledNano, acc.limitCents, realisticCallNano(price, config.aiMarkupBp()))) return { open: false, reason: "spend_limit", usedToday: 0, dailyCap, ...base };
  }
  const usedToday = await aiTokensToday(ws);
  // Used up once less than one realistic call is left: otherwise the gate reads "open" while every real request
  // (agent prompts are thousands of tokens) is refused at reservation, and surfaces show a generic failure (2026-11-28).
  if (usedToday >= dailyCap - Math.min(AI_MIN_CALL_TOKENS, Math.floor(dailyCap / 10))) return { open: false, reason: "daily_limit", usedToday, dailyCap, ...base };
  return { open: true, reason: null, usedToday, dailyCap, ...base };
}
/* Test share: while a test run is open (one.ai_test_runs), AI calls count
 * as source 'test' and may use at most the test share of the day; the rest stays for people. */
/** Open test runs for this workspace (or every workspace): any at all, and whether one of them may call AI live. */
export async function aiTestRunOpen(ws: string, db: Q = sql()): Promise<{ open: boolean; live: boolean }> {
  const [r] = await db<{ n: number; live: boolean }[]>`select count(*)::int as n, coalesce(bool_or(live), false) as live from one.ai_test_runs
    where ended_at is null and expires_at > now() and (workspace_id is null or workspace_id = ${ws})`;
  return { open: (r?.n ?? 0) > 0, live: !!r?.live };
}
async function aiTestTokensToday(ws: string, db: Q = sql()): Promise<number> {
  const [r] = await db<{ n: string | null }[]>`select sum(input_tokens + output_tokens)::text as n from one.ai_usage
    where workspace_id = ${ws} and source = 'test' and at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'`;
  return Number(r?.n ?? 0);
}
/** Gate as seen by the caller: during a test run, closed once the test share is used (people's share untouched). */
async function aiCallerGate(ws: string, db: Q = sql()) {
  const g = await aiGateState(ws);
  const run = g.open ? await aiTestRunOpen(ws, db) : { open: false, live: false };
  if (!run.open) return { ...g, source: "people" as const, stub: false, left: g.dailyCap - g.usedToday };
  if (!run.live) return { ...g, source: "test" as const, stub: true, left: 0 };
  const left = aiTestLeft(g.dailyCap, g.usedToday, aiTestShare(g.dailyCap), await aiTestTokensToday(ws, db));
  if (left <= 0) return { ...g, open: false, reason: "daily_limit" as const, source: "test" as const, stub: false, left: 0 };
  return { ...g, source: "test" as const, stub: false, left };
}
/** Open a test run (dev tools only): AI calls in its window count against the test share. Max 4 h, default 90 min. */
export async function openAiTestRun(label: string, minutes = 90, workspaceSlug?: string | null, live = false): Promise<{ id: string; expiresAt: Date; live: boolean }> {
  const m = Math.min(Math.max(Math.floor(minutes) || 90, 1), 240);
  const [r] = await sql()<{ id: string; expires_at: Date }[]>`insert into one.ai_test_runs (workspace_id, label, expires_at, live)
    values ((select id from one.workspaces where slug = ${workspaceSlug ?? null}), ${label.slice(0, 120) || "test run"}, now() + make_interval(mins => ${m}), ${live})
    returning id::text, expires_at`;
  return { id: r!.id, expiresAt: r!.expires_at, live };
}
export async function endAiTestRun(id: string): Promise<boolean> {
  const r = await sql()`update one.ai_test_runs set ended_at = now() where id = ${id}::uuid and ended_at is null`;
  return r.count > 0;
}
/** Settings > AI: today's use by source and by person/agent. */
export async function aiUsageToday(ws: string) {
  // member = still in the workspace; system = the built-in Automations agent (checker 10: a removed test agent and
  // Automations both read as "AI teammate").
  const rows = await sql()<{ source: string; principal_id: string | null; name: string | null; kind: string | null; tokens: string; member: boolean; system: boolean }[]>`
    select u.source, u.principal_id, p.name, p.kind, sum(u.input_tokens + u.output_tokens)::text as tokens,
      exists (select 1 from one.memberships m where m.workspace_id = ${ws} and m.principal_id = u.principal_id) as member,
      exists (select 1 from one.settings s where s.workspace_id = ${ws} and s.module_id = 'core' and s.key = 'system_agent_id' and (s.value #>> '{}') = u.principal_id::text) as system
    from one.ai_usage u left join one.principals p on p.id = u.principal_id
    where u.workspace_id = ${ws} and u.at >= date_trunc('day', now() at time zone 'utc') at time zone 'utc'
    group by 1, 2, 3, 4 order by sum(u.input_tokens + u.output_tokens) desc`;
  // Last 30 days by source, so test usage (incl. rows relabelled 'test') is shown apart.
  const month = await sql()<{ source: string; tokens: string }[]>`
    select source, sum(input_tokens + output_tokens)::text as tokens from one.ai_usage
    where workspace_id = ${ws} and at > now() - interval '30 days' group by 1`;
  const m30 = (src: string) => Number(month.find((r) => r.source === src)?.tokens ?? 0);
  const dailyCap = config.aiDailyTokenCap();
  const by = (src: string) => rows.filter((r) => r.source === src).reduce((n, r) => n + Number(r.tokens), 0);
  return {
    dailyCap, testShare: aiTestShare(dailyCap), testUsed: by("test"), peopleUsed: by("people"),
    last30: { people: m30("people"), test: m30("test") },
    rows: rows.map((r) => ({ source: r.source as "people" | "test", principalId: r.principal_id, name: r.name, kind: r.kind as "user" | "agent" | null, tokens: Number(r.tokens), member: r.member, system: r.system })),
  };
}
export async function aiEnabledFor(ws: string): Promise<boolean> {
  return (await aiGateState(ws)).open;
}
const MAX_OUTPUT_TOKENS = 8192;
/** Rough input size before the call (~4 chars per token, rounded up). */
const estimateInput = (req: AICompletionRequest) =>
  Math.ceil(((req.system ?? "").length + req.messages.reduce((n, m) => n + m.content.length, 0)) / 4) + 16;

/**
 * Reserve tokens under a per-workspace advisory lock, so concurrent calls can't all see the same remaining amount.
 * The reservation row (estimated input + allowed output) counts toward the cap until settled to real usage.
 */
/** Below this many output tokens left under the spend limit, a call is refused rather than cut off mid-answer. */
const MIN_FIT_OUTPUT = 64;
/** Money columns for a usage row (price, markup and amounts travel with the row; the math is in billing-pure.ts). */
function rowMoney(price: AiPrice | null, markupBp: number, input: number, cached: number, output: number) {
  if (!price) return { cost: null, billed: null };
  const cost = costNano(price, input, cached, output);
  return { cost, billed: billedNano(cost, markupBp) };
}
type Pricing = { price: AiPrice | null; markupBp: number; billable: boolean };
async function reserveAI(ws: string, moduleId: string, principalId: string | null, req: AICompletionRequest, model: string) {
  const asked = Number.isFinite(req.maxTokens) ? Math.max(1, Math.floor(req.maxTokens!)) : 1024;
  return privilegedTx(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${"ai:" + ws}))`;
    const g = await aiCallerGate(ws, tx); // reads committed rows; the lock serialises reservations per workspace
    if (!g.open) throw gateClosed(req.feature, g.reason);
    if (g.stub) throw new Error(AI_NOT_CONFIGURED); // non-live test run: as on a server without a key (no spend)
    const estIn = estimateInput(req);
    const left = g.left; // during a test run: also within the test share
    if (estIn >= left) throw new AIGateClosedError(req.feature, "daily_limit");
    let maxTokens = Math.max(1, Math.min(asked, MAX_OUTPUT_TOKENS, left - estIn));
    // Test runs are our own checks: priced for the record, never charged.
    const pricing: Pricing = { price: priceFor(model), markupBp: config.aiMarkupBp(), billable: g.billed && g.source === "people" };
    if (g.billed && !pricing.price) throw gateClosed(req.feature, "price_unknown");
    if (pricing.billable) {
      // Platform circuit breaker: all paid AI pauses when the last 24 h of billed use passes the ceiling.
      // Workspaces that have not paid a bill share a smaller ceiling of their own, so many new cards (or one card on many
      // workspaces) cannot use up the platform ceiling and pause paying customers.
      const [day] = await tx<{ n: string; unproven: string; proven: boolean }[]>`select coalesce(sum(u.billed_nano), 0)::text as n,
          coalesce(sum(u.billed_nano) filter (where (select coalesce(sum(i.amount_cents), 0) from one.ai_invoices i where i.workspace_id = u.workspace_id and i.status = 'paid') < ${ESTABLISHED_PAID_CENTS}), 0)::text as unproven,
          ((select coalesce(sum(i.amount_cents), 0) from one.ai_invoices i where i.workspace_id = ${ws} and i.status = 'paid') >= ${ESTABLISHED_PAID_CENTS}) as proven
        from one.ai_usage u where u.billable and u.at > now() - interval '24 hours'`;
      if (Number(day!.n) >= centsToNano(config.aiPlatformDailyCents())) {
        console.error(`[ai] platform paid-AI ceiling reached (${config.aiPlatformDailyCents()} cents / 24 h); paid AI paused`);
        throw gateClosed(req.feature, "daily_limit");
      }
      if (!day!.proven && Number(day!.unproven) >= centsToNano(config.aiUnprovenDailyCents())) {
        console.error(`[ai] new-workspace paid-AI ceiling reached (${config.aiUnprovenDailyCents()} cents / 24 h); paid AI paused for workspaces without a paid bill`);
        throw gateClosed(req.feature, "daily_limit");
      }
      // The reservation (estimated input + allowed output) is billed until settled, so concurrent calls can't pass the limit.
      const fit = outputTokensThatFit(pricing.price!, pricing.markupBp, estIn, centsToNano(g.limitCents) - (await aiBilledThisMonth(ws, tx)));
      if (fit < Math.min(maxTokens, MIN_FIT_OUTPUT)) throw gateClosed(req.feature, "spend_limit");
      maxTokens = Math.min(maxTokens, fit);
    }
    const m = rowMoney(pricing.price, pricing.markupBp, estIn, 0, maxTokens);
    const p = pricing.price;
    const [r] = await tx<{ id: string }[]>`insert into one.ai_usage (workspace_id, principal_id, module_id, feature, model, input_tokens, output_tokens, source,
        price_in_nano, price_cached_nano, price_out_nano, markup_bp, cost_nano, billed_nano, billable, reserved)
      values (${ws}, ${principalId}, ${moduleId}, ${req.feature}, ${model}, ${estIn}, ${maxTokens}, ${g.source},
        ${p?.inNano ?? null}, ${p?.cachedNano ?? null}, ${p?.outNano ?? null}, ${p ? pricing.markupBp : null}, ${m.cost}, ${m.billed}, ${pricing.billable}, true)
      returning id::text as id`;
    return { id: r!.id, maxTokens, estIn, g, pricing };
  });
}
/**
 * Settle a reservation to real usage. The stored per-token prices are the short-context ones; a call over the
 * long-context threshold is priced at the long rates (ratesFor in billing-pure.ts).
 */
async function settleAI(ws: string, id: string, pricing: Pricing, input: number, cached: number, output: number) {
  const m = rowMoney(pricing.price, pricing.markupBp, input, cached, output);
  for (let i = 0; i < 3; i++) {
    try {
      // Never changes a row already on an invoice (reserved rows are not invoiced, so this only guards a sweep race).
      await sql()`update one.ai_usage set input_tokens = ${input}, cached_input_tokens = ${Math.min(cached, input)}, output_tokens = ${output},
        cost_nano = ${m.cost}, billed_nano = ${m.billed}, reserved = false where id = ${id}::bigint and invoice_id is null`;
      break;
    } catch (e) { if (i === 2) { console.error(`[ai] could not settle usage row ${id}; reservation kept: ${(e as Error).message}`); return; } }
  }
  if (pricing.billable) await aiSpendAlert(ws).catch((e) => console.error(`[ai] spend alert ws=${ws}: ${(e as Error).message}`));
}

/**
 * A call whose real usage is unknown (network error, unreadable answer): not billed. The row keeps its token estimate
 * for the daily safety cap, but billable = false so it is never charged (we carry the provider cost).
 */
async function abandonAI(id: string, why: string) {
  try {
    await sql()`update one.ai_usage set reserved = false, billable = false, billed_nano = 0 where id = ${id}::bigint and invoice_id is null`;
  } catch (e) { console.error(`[ai] could not release usage row ${id} (${why}): ${(e as Error).message}`); }
}

/** Reservations older than 15 minutes were never settled (function killed mid-call): release them unbilled. */
export async function sweepStaleAIReservations(): Promise<number> {
  const r = await sql()`update one.ai_usage set reserved = false, billable = false, billed_nano = 0
    where reserved and at < now() - interval '15 minutes' and invoice_id is null`;
  if (r.count) console.warn(`[ai] released ${r.count} unsettled AI reservation(s) unbilled`);
  return r.count;
}

/** Owners are told at 80% and at 100% of the spend limit, once each calendar month (in-app notification + email per their prefs). */
export async function aiSpendAlert(ws: string): Promise<80 | 100 | null> {
  const [b] = await sql()<{ limit: number; period: string | null; pct: number }[]>`
    select effective_limit as limit, alerted_period as period, alerted_pct as pct from (
      select b.*, least(b.spend_limit_cents, greatest(${NEW_CARD_LIMIT_CENTS}, 2 * (select coalesce(sum(i.amount_cents), 0) from one.ai_invoices i where i.workspace_id = b.workspace_id and i.status = 'paid')))::int as effective_limit
      from one.ai_billing b where b.workspace_id = ${ws} and b.status = 'active') x`; // the limit in force (re-check m4)
  if (!b) return null;
  const period = periodOf(new Date());
  const month = await aiBilledThisMonth(ws);
  const due = alertDue(month, b.limit, b.period === period ? b.pct : 0);
  if (!due) return null;
  // Claim the alert atomically so two settling calls can't both send it.
  const claimed = await sql()`update one.ai_billing set alerted_period = ${period}, alerted_pct = ${due}, updated_at = now()
    where workspace_id = ${ws} and (alerted_period is distinct from ${period} or alerted_pct < ${due})`;
  if (!claimed.count) return null;
  const [w] = await sql()<{ slug: string; name: string }[]>`select slug, name from one.workspaces where id = ${ws}`;
  const owners = await sql()<{ id: string }[]>`select principal_id as id from one.memberships where workspace_id = ${ws} and role_id = 'owner'`;
  const title = due === 100 ? "AI reached this month's spending limit" : "AI has used 80% of this month's spending limit";
  const body = due === 100
    ? `AI features in ${w?.name ?? "your workspace"} are paused until next month (limit ${dollars(b.limit)}). An admin can raise the limit in Settings > AI.`
    : `AI in ${w?.name ?? "your workspace"} has used 80% of the ${dollars(b.limit)} monthly limit. An admin can change the limit in Settings > AI.`;
  await sendNotification({ id: ws, slug: w?.slug ?? "", name: w?.name ?? "" } as Workspace, "core", {
    to: owners.map((o) => o.id), kind: "core.ai_spend", title, body, link: `/w/${w?.slug ?? ""}/settings/ai`, groupKey: `ai-spend:${period}:${due}`, channels: ["in_app", "email"],
  });
  return due;
}

const AI_NOT_CONFIGURED = "AI provider is not configured on this server.";
export function aiFor(ws: string, moduleId: string, principalId: string | null): AIGate {
  const gate: AIGate = {
    isEnabled: async () => (await aiCallerGate(ws)).open,
    async require(feature) {
      const g = await aiCallerGate(ws);
      if (!g.open) throw gateClosed(feature, g.reason);
    },
    async complete(req: AICompletionRequest) {
      assertNotInTx(ws, "ctx.ai.complete");
      const stub = config.aiStubUrl(); // local tests only (never in production)
      const key = config.aiKey() || (stub ? "stub" : "");
      const acc = await aiAccess(ws);
      if (!acc.open || config.aiDailyTokenCap() <= 0) throw gateClosed(req.feature, acc.reason);
      if (!key) throw new Error(AI_NOT_CONFIGURED);
      const provider = config.aiProvider();
      const model = config.aiModel();
      const rsv = await reserveAI(ws, moduleId, principalId, req, model);
      let res: Response;
      try {
        res = await fetch(`${stub || (provider === "openai" ? "https://api.openai.com" : "https://api.anthropic.com")}${provider === "openai" ? "/v1/chat/completions" : "/v1/messages"}`, {
          method: "POST",
          headers: provider === "openai"
            ? { authorization: `Bearer ${key}`, "content-type": "application/json" }
            : { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify(provider === "openai"
            ? { model, max_completion_tokens: rsv.maxTokens, // No hidden reasoning by default: modules size maxTokens for the answer itself (as with Claude).
                reasoning_effort: process.env.ONE_OPENAI_REASONING || "none",
                messages: [...(req.system ? [{ role: "system", content: req.system }] : []), ...req.messages] }
            : { model, max_tokens: rsv.maxTokens, ...(req.system ? { system: req.system } : {}), messages: req.messages }),
          signal: AbortSignal.timeout(90_000),
        });
      } catch (e) {
        // Unknown whether the provider spent tokens (timeout after send): not billed to the customer.
        await abandonAI(rsv.id, "network");
        console.error(`[ai] ${moduleId}/${req.feature} ws=${ws} model=${model} network: ${(e as Error).message}`);
        throw new Error("AI request failed: the AI provider did not answer in time.");
      }
      const raw = (await res.json().catch(() => null)) as {
        content?: { type: string; text?: string }[];
        usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
        choices?: { message?: { content?: string | null; refusal?: string | null }; finish_reason?: string }[]; error?: { message: string };
      } | null;
      if (!res.ok) {
        await settleAI(ws, rsv.id, rsv.pricing, 0, 0, 0); // rejected requests are not billed
        console.error(`[ai] ${moduleId}/${req.feature} ws=${ws} model=${model} failed: ${res.status} ${raw?.error?.message ?? ""}`);
        throw new Error(`AI request failed: ${raw?.error?.message ?? res.status}`);
      }
      if (!raw?.usage) {
        await abandonAI(rsv.id, "no usage");
        console.error(`[ai] ${moduleId}/${req.feature} ws=${ws} no usage in response; not billed`);
        throw new Error("AI request failed: unreadable response.");
      }
      if (provider === "openai" && !raw.choices?.[0]?.message?.content) {
        await settleAI(ws, rsv.id, rsv.pricing, raw.usage.prompt_tokens ?? 0, raw.usage.prompt_tokens_details?.cached_tokens ?? 0, raw.usage.completion_tokens ?? 0);
        console.error(`[ai] ${moduleId}/${req.feature} ws=${ws} model=${model} empty answer: ${raw.choices?.[0]?.finish_reason ?? "?"}${raw.choices?.[0]?.message?.refusal ? " (refusal)" : ""}`);
        throw new Error(raw.choices?.[0]?.message?.refusal ? "AI request declined by the provider." : "AI request failed: the answer was cut off; try a shorter request.");
      }
      // input tokens include cached ones on both providers (OpenAI prompt_tokens does; Anthropic reports cache reads apart).
      const j = provider === "openai"
        ? { usage: { input_tokens: raw.usage.prompt_tokens ?? 0, cached: raw.usage.prompt_tokens_details?.cached_tokens ?? 0, output_tokens: raw.usage.completion_tokens ?? 0 },
            content: [{ type: "text", text: raw.choices?.[0]?.message?.content ?? "" }] }
        : { usage: { input_tokens: (raw.usage.input_tokens ?? 0) + (raw.usage.cache_read_input_tokens ?? 0), cached: raw.usage.cache_read_input_tokens ?? 0, output_tokens: raw.usage.output_tokens ?? 0 }, content: raw.content };
      const usage = { inputTokens: j.usage.input_tokens, outputTokens: j.usage.output_tokens };
      await settleAI(ws, rsv.id, rsv.pricing, usage.inputTokens, j.usage.cached, usage.outputTokens);
      console.info(`[ai] ${moduleId}/${req.feature} ws=${ws} model=${model} in=${usage.inputTokens} out=${usage.outputTokens} cap=${rsv.g.dailyCap} source=${rsv.g.source}`);
      return { text: (j.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join(""), usage };
    },
  };
  return gate;
}

/** Billing for AI: interface + stub (no live charges in v0). */
export const billing = {
  async createUpgradeCheckout(_ws: string): Promise<{ url: string | null; live: false; message: string }> {
    return { url: null, live: false, message: "Upgrades are not available yet." };
  },
  /**
   * Free workspace asks for AI (no checkout exists yet): recorded once per workspace as audit core.ai.requested so
   * the server's operator can turn AI on by hand. Admins only (core.modules.manage).
   */
  async requestAi(ws: string, actorId: string, permissions: readonly string[], kind: "ai" | "plan" = "ai"): Promise<{ at: Date; already: boolean }> {
    if (!hasPermission(permissions, "core.modules.manage")) throw new Error("Only admins can ask for AI.");
    const prev = await billing.aiRequest(ws, kind);
    if (prev) return { at: prev.at, already: true };
    await auditFor(ws, "core", actorId).log({ action: kind === "plan" ? "core.ai.plan_change_requested" : "core.ai.requested", targetType: "workspace", targetId: ws });
    // Tell the workspace's owners; the server's operator reads requests from the audit log
    // (action core.ai.requested) and the server log line below.
    const db = q(ws);
    const [who] = await db<{ name: string; slug: string }[]>`select p.name, w.slug from one.principals p, one.workspaces w where p.id = ${actorId} and w.id = ${ws}`;
    const owners = await db<{ id: string }[]>`select principal_id as id from one.memberships where workspace_id = ${ws} and role_id = 'owner'`;
    for (const o of owners) {
      const [n] = await db<{ id: string }[]>`insert into one.notifications (workspace_id, recipient_id, module_id, kind, title, body, link)
        values (${ws}, ${o.id}, 'core', 'core.ai_requested', ${kind === "plan" ? `${cleanName(who?.name ?? "Someone")} asked about changing the AI plan` : `${cleanName(who?.name ?? "Someone")} asked to be told when AI is available`}, ${kind === "plan" ? "We'll get back to you about the plan." : "We'll let you know here when AI features can be turned on for this workspace."}, ${`/w/${who?.slug ?? ""}/settings/ai`}) returning id`;
      await realtimePublish(ws, `user:${o.id}`, { type: "notification", id: n!.id, groupKey: null });
    }
    console.info(`[ai-request] workspace=${who?.slug ?? ws} kind=${kind} at=${new Date().toISOString()}`);
    return { at: new Date(), already: false };
  },
  /** Latest request of this kind; a plan-change request counts only for 30 days (then it can be asked again). */
  async aiRequest(ws: string, kind: "ai" | "plan" = "ai"): Promise<{ at: Date } | null> {
    const db = q(ws);
    const action = kind === "plan" ? "core.ai.plan_change_requested" : "core.ai.requested";
    const [r] = await db<{ at: Date }[]>`select at from one.audit_log where workspace_id = ${ws} and module_id = 'core' and action = ${action}
      and (${kind} = 'ai' or at > now() - interval '30 days') order by at desc limit 1`;
    return r ? { at: r.at } : null;
  },
};

/** Unread notifications for the shell badge. */
export async function unreadNotificationCount(ws: string, principalId: string): Promise<number> {
  const [r] = await sql()<{ n: number }[]>`select count(*)::int as n from one.notifications where workspace_id = ${ws} and recipient_id = ${principalId} and read_at is null`;
  return r?.n ?? 0;
}

/* ───────── members + modules (read helpers) ───────── */
/** How long deliveries for a turned-off app are kept (stated on the Apps settings page). */
export const HELD_EVENT_DAYS = 90;

/** module id -> active, for installed modules that have ever been turned on/off in the workspace. */
async function moduleStates(ws: string): Promise<Map<string, boolean>> {
  const rows = await sql()<{ module_id: string; active: boolean }[]>`select module_id, active from one.workspace_modules where workspace_id = ${ws}`;
  const installed = new Set(installedModules().map((m) => m.id));
  return new Map(rows.filter((r) => installed.has(r.module_id)).map((r) => [r.module_id, r.active]));
}

/**
 * App turned back on: held deliveries from the last HELD_EVENT_DAYS run now, flagged replayed (the handler sees
 * event.replayed = true and must not run automatic actions for it). Older held deliveries are dropped.
 */
export async function releaseHeldEvents(ws: string, moduleId: string): Promise<number> {
  await sql()`delete from one.jobs where workspace_id = ${ws} and module_id = ${moduleId} and status = 'held'
    and created_at < now() - (${HELD_EVENT_DAYS} || ' days')::interval`;
  const r = await sql()`update one.jobs set status = 'pending', run_at = now(), attempts = 0,
      payload = payload || '{"replayed": true}'::jsonb
    where workspace_id = ${ws} and module_id = ${moduleId} and status = 'held'`;
  if (r.count) kickJobs();
  return r.count;
}

export async function heldEventCount(ws: string, moduleId: string): Promise<number> {
  const [r] = await sql()<{ n: number }[]>`select count(*)::int as n from one.jobs where workspace_id = ${ws} and module_id = ${moduleId} and status = 'held'`;
  return r?.n ?? 0;
}

export async function activeModuleIds(ws: string): Promise<string[]> {
  const rows = await sql()<{ module_id: string }[]>`select module_id from one.workspace_modules where workspace_id = ${ws} and active`;
  const installed = new Set(installedModules().map((m) => m.id));
  return rows.map((r) => r.module_id).filter((m) => installed.has(m));
}

/** opts.emails=false (caller lacks core.members.contact, e.g. guests): names only, email null. */
export async function membersOf(ws: string, opts: { emails?: boolean } = {}): Promise<Membership[]> {
  const showEmail = opts.emails !== false;
  // paused (contract 1.2.1): same rule as the actor (workspaces.ts): set while paused on the AI team page, never on
  // the system agent. Missing here until 2026-11-28 10:40Z, so modules reading members() never saw a paused agent.
  const rows = await sql()<{ id: string; kind: "user" | "agent"; name: string; email: string | null; avatar_url: string | null; role_id: string; joined_at: Date; is_system: boolean; paused: boolean }[]>`
    select p.id, p.kind, p.name, p.email, p.avatar_url, m.role_id, m.joined_at,
      exists (select 1 from one.settings s where s.workspace_id = m.workspace_id and s.module_id = 'core' and s.key = 'system_agent_id' and (s.value #>> '{}') = p.id::text) as is_system,
      (ap.paused_at is not null) as paused
    from one.memberships m join one.principals p on p.id = m.principal_id
    left join one.agent_profiles ap on ap.agent_id = p.id and ap.workspace_id = m.workspace_id
    where m.workspace_id = ${ws} order by p.kind, p.name`;
  return rows.map((r) => ({
    workspaceId: ws,
    principal: { id: r.id, kind: r.kind, name: r.name, email: showEmail ? r.email : null, avatarUrl: r.avatar_url, ...(r.is_system ? { system: true } : {}), ...(r.paused && !r.is_system ? { paused: true } : {}) } as Principal,
    roleId: r.role_id,
    joinedAt: r.joined_at.toISOString(),
  }));
}

/** Can this principal download the file? */
export function canSeeFile(f: { permission: string | null; visible_to: string[] | null }, principalId: string, permissions: string[]): boolean {
  if (f.visible_to && !f.visible_to.includes(principalId)) return false;
  return !f.permission || hasPermission(permissions, f.permission);
}
