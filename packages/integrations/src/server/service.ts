/**
 * Server service for the Integrations app: connect / finish / reconnect / pause / disconnect a provider, streams
 * (settings, run now, dependency order), conflict review, file import + export, webhook endpoints and inbound
 * addresses. Every function takes the CALLER's ModuleContext and checks permissions itself; api.ts only routes.
 * Errors thrown as HttpError carry a plain message shown to the person as is. Secrets are written to the
 * vault once and never read back, logged or returned.
 */
import { randomBytes } from "node:crypto";
import type { ConnectionSummary, ModuleContext, RecordFieldValue, RecordRef, RecordTypeInfo } from "@one/contract";
import { catalogueEntry } from "../catalogue.ts";
import { CONNECTORS, isTwilioAccountSid, stripeKeyMeta, vaultHttp, type ConnectorDef } from "../connectors.ts";
import { ProviderError } from "../providers/types.ts";
import { importOptionsOf, isDue, newStream, type StreamState } from "../sync/engine.ts";
import { errorsCsv, exportRecords, hasRowsToFix, packParsed, parseUpload, previewImport, runImport, unpackParsed, type ExportFormat, type ImportPreview, type ParsedFile } from "../files/transfer.ts";
import { TabularError } from "../tabular/csv.ts";
import { publicApiHref, tokenHash, type VerifyScheme } from "../webhooks/inbound.ts";
import { pointsAtOne, validateEndpointUrl } from "../webhooks/outbound.ts";
import { WEBHOOK_EVENTS } from "../webhooks/events.ts";
import { appName, connectionHeadline, placeLabel, rowLabel, typeName, type HeadlineTone } from "../names.ts";
import { isMockProvider, MOCK_CLIENT_ID, MOCK_CLIENT_SECRET, mockOverrides, mocksEnabled } from "./mockhost.ts";

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const bad = (m: string) => new HttpError(400, m);
const notFound = (m = "That item no longer exists.") => new HttpError(404, m);

export const P = {
  manage: "core.integrations.manage",
  view: "integrations.status.view",
  import: "integrations.files.import",
  export: "integrations.files.export",
} as const;

const nowIso = () => new Date().toISOString();
const isoOf = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
const providerName = (p: string) => catalogueEntry(p)?.name ?? p;
const defOf = (provider: string): ConnectorDef => {
  const d = CONNECTORS[provider];
  if (!d) throw notFound("This integration is not available yet.");
  return d;
};

/* ───────────────────────────── views ───────────────────────────── */

export interface StreamView {
  id: string;
  kind: string;
  label: string;
  recordRef: string | null;
  /** Destination in plain words, e.g. "Operations > Invoices"; null when that app is off. */
  destination: string | null;
  enabled: boolean;
  intervalMinutes: number;
  conflictPolicy: "keep_one" | "take_incoming";
  options: Record<string, RecordFieldValue>;
  status: StreamState["status"];
  lastSuccessAt: string | null;
  nextRunAt: string | null;
  lastError: string | null;
  counts: StreamState["counts"];
  /** Rows given up on, plain messages (max 20). `record` names the row when known (design B M3). */
  failed: { key: string; message: string; record: string | null }[];
  /** Rows that had a problem and are tried again on the next syncs (max 20). Check A M4; `record` names it (design B M3);
   * `attempts` = times it has been tried so far (>= 1). */
  retrying: { message: string; attempts: number; record: string | null }[];
  /** What the app said about rows it updated (e.g. erp renamed a starting account), last 20. */
  notes: string[];
  /** Totals behind failed/retrying (the lists are capped at 20). */
  failedCount: number;
  retryingCount: number;
  /** The app is on but this person cannot see that data (design B M10: show no on/off status for it). */
  hiddenForMe: boolean;
  /** Streams it waits for before its first run (labels). */
  waitingFor: string[];
  /** The destination app is on for the workspace (destination null + appActive = this person cannot see that data). */
  appActive: boolean;
  /** Batch choices the destination needs (e.g. consent basis for an audience); current values are in `options`. */
  requiredOptions: {
    key: string; label: string; required: boolean; options: { value: string; label: string }[] | null;
    /** Field type from the destination (design B M4): "boolean" -> yes/no, "select" -> options, "reference" -> choices. */
    type: string;
    /** For type "reference": the records to pick from (e.g. Operations accounts: "1000 · Bank account"), max 300. */
    choices: { value: string; label: string }[] | null;
  }[];
}

export interface ConnectionView {
  id: string;
  provider: string;
  providerName: string;
  label: string;
  status: ConnectionSummary["status"];
  statusReason: string | null;
  account: string | null;
  sandbox: boolean;
  createdAt: string;
  createdByName: string | null;
  lastUsedAt: string | null;
  /** Last time any of its lists finished a sync (design B m12: cards say "never synced" instead of "last used"). */
  lastSyncedAt: string | null;
  canReconnect: boolean;
}

export interface ConnectionDetail extends ConnectionView {
  streams: StreamView[];
  runs: { id: string; streamLabel: string; mode: string; startedAt: string; finishedAt: string | null; outcome: string | null; counts: Record<string, number>; error: string | null }[];
  openConflicts: number;
  /** The tool keeps its books in a different currency than Operations (null when they match or either is unknown). */
  currencyMismatch: { theirs: string; ours: string } | null;
  /** This person can add an exchange rate in Operations (finance settings) and Operations is on. */
  canAddRate: boolean;
  /** Inbound address of this connection (path only; the token is shown once at creation). */
  inboundHook: { id: string; scheme: VerifyScheme; lastReceivedAt: string | null; rejectedCount: number; needsSecret: boolean } | null;
  /** Header status summed up from the streams (design B M2; names.ts connectionHeadline). */
  headline: { tone: HeadlineTone; text: string };
}

interface StreamRow {
  id: string; connection_id: string; provider: string; kind: string; record_ref: string | null; enabled: boolean;
  interval_minutes: number; conflict_policy: "keep_one" | "take_incoming"; options: Record<string, RecordFieldValue> | null;
  state: Partial<StreamState>; status: StreamState["status"];
}
const asState = (s: Partial<StreamState> | null | undefined): StreamState => ({ ...newStream(), ...(s ?? {}) });

function connectionView(c: ConnectionSummary, names: Map<string, string>, lastSyncedAt: string | null = null): ConnectionView {
  const meta = c.meta ?? {};
  return {
    id: c.id, provider: c.provider, providerName: providerName(c.provider), label: c.label, status: c.status, statusReason: c.statusReason,
    account: typeof meta.account === "string" ? meta.account : null, sandbox: meta.sandbox === true,
    createdAt: c.createdAt, createdByName: c.createdBy ? names.get(c.createdBy) ?? null : null, lastUsedAt: c.lastUsedAt, lastSyncedAt,
    canReconnect: CONNECTORS[c.provider]?.authKind === "oauth2" || CONNECTORS[c.provider]?.authKind === "api_key" || CONNECTORS[c.provider]?.authKind === "basic",
  };
}

async function memberNames(ctx: ModuleContext): Promise<Map<string, string>> {
  return new Map((await ctx.members()).map((m) => [m.principal.id, m.principal.name]));
}

/** Provider connections (not workspace app credentials or webhook signing secrets). */
const isProviderConnection = (c: ConnectionSummary) => c.authKind !== "oauth_app" && c.authKind !== "webhook_secret" && c.status !== "disconnected";

export async function listConnections(ctx: ModuleContext): Promise<ConnectionView[]> {
  ctx.requirePermission(P.view);
  const [all, names, synced] = await Promise.all([ctx.connections.list(), memberNames(ctx), ctx.db.tx((sql) => sql<{ connection_id: string; at: string | null }>`
    select connection_id, max(state->>'lastSuccessAt') as at from one_integrations.streams where workspace_id = one.current_workspace_id() group by connection_id`)]);
  const last = new Map(synced.map((r) => [r.connection_id, r.at]));
  return all.filter(isProviderConnection).map((c) => connectionView(c, names, last.get(c.id) ?? null));
}

/** Check A4 obs (a): "Their payments come in too" is only true when this connection brings payments in (Wave reads
 * none); otherwise the same choice (do not mark paid) is worded as what happens. */
export function paidChoices(key: string, options: { value: string; label: string }[] | null, streams: readonly { record_ref: string | null; enabled: boolean }[], providerName: string) {
  if (key !== "paid_documents" || !options) return options;
  if (streams.some((x) => x.record_ref === "erp.payment" && x.enabled)) return options;
  return options.map((o) => (o.value === "payments" ? { ...o, label: `Leave them unpaid in One (${providerName} does not send payments)` } : o));
}

function destinationLabel(ref: string | null, types: RecordTypeInfo[]): string | null {
  if (!ref) return null;
  const t = types.find((x) => x.ref === ref);
  if (!t) return null;
  return placeLabel(t.ref, t.pluralLabel);
}

/** Labels of earlier streams on the same connection that `s` must wait for (dependsOn; else earlier import order). */
export function waitingFor(s: Pick<StreamRow, "id" | "record_ref" | "kind">, siblings: Pick<StreamRow, "id" | "record_ref" | "kind" | "enabled" | "state">[], def: ConnectorDef | undefined, types: RecordTypeInfo[]): Pick<StreamRow, "id" | "record_ref" | "kind">[] {
  if (!def || !s.record_ref) return [];
  const order = (k: string) => def.streams.findIndex((x) => x.kind === k);
  const mine = order(s.kind);
  const deps = types.find((t) => t.ref === s.record_ref)?.dependsOn;
  return siblings.filter((o) => o.id !== s.id && o.enabled && o.record_ref && order(o.kind) < mine
    && (deps ? deps.includes(o.record_ref as RecordRef) : true)
    // waits only until the earlier stream has completed one run (has a watermark) and is not mid-run. A stream added to
    // an existing connection later (addedLater) that is failing does not hold back streams that worked before it existed.
    && ((asState(o.state).watermark === null && !(asState(o.state).addedLater && asState(o.state).lastError)) || asState(o.state).status === "running"));
}

async function streamsOf(ctx: ModuleContext, connectionId: string): Promise<StreamRow[]> {
  return ctx.db.tx((sql) => sql<StreamRow>`select id, connection_id, provider, kind, record_ref, enabled, interval_minutes, conflict_policy, options, state, status
    from one_integrations.streams where workspace_id = one.current_workspace_id() and connection_id = ${connectionId}`);
}

async function getProviderConnection(ctx: ModuleContext, id: string): Promise<ConnectionSummary> {
  const c = await ctx.connections.get(id);
  if (!c || !isProviderConnection(c)) throw notFound("This connection no longer exists.");
  return c;
}

export async function connectionDetail(ctx: ModuleContext, id: string): Promise<ConnectionDetail> {
  ctx.requirePermission(P.view);
  const c = await getProviderConnection(ctx, id);
  const [names, types, rows, business] = await Promise.all([memberNames(ctx), ctx.records.types(), streamsOf(ctx, id), ctx.business().catch(() => null)]);
  const def = CONNECTORS[c.provider];
  const labelOf = (kind: string) => def?.streams.find((s) => s.kind === kind)?.label ?? kind;
  const order = (k: string) => def?.streams.findIndex((s) => s.kind === k) ?? 0;
  rows.sort((a, b) => order(a.kind) - order(b.kind));
  // Records to pick from for reference options (design B M4: "Paid into account" is an account picker, not a text box).
  const refTargets = new Set(rows.flatMap((r) => (types.find((t) => t.ref === r.record_ref)?.importOptions ?? []).filter((o) => o.type === "reference" && o.reference).map((o) => o.reference!)));
  const choicesOf = new Map<string, { value: string; label: string; subtype: string | null }[]>();
  for (const ref of refTargets) {
    const t = types.find((x) => x.ref === ref);
    if (!t) continue;
    const list = await ctx.records.list(ref as RecordRef, { cursor: null, limit: 300 }).catch(() => null);
    if (!list) continue;
    choicesOf.set(ref, list.rows.filter((x) => x.fields.archived !== true && x.fields.active !== false).map((x) => {
      const code = typeof x.fields.code === "string" ? x.fields.code : null;
      const name = typeof x.fields.name === "string" ? x.fields.name : recordName(x.fields, t.label);
      return { value: code ?? x.id, label: code ? `${code} · ${name}` : name, subtype: typeof x.fields.subtype === "string" ? x.fields.subtype : null };
    }).sort((a, b) => a.label.localeCompare(b.label, "en", { numeric: true })));
  }
  // Check B2 n2 / B3 n2: the account payments went into is a bank or cash account (Operations refuses others), not any
  // account: invoices/bills "paid_into" and the Payments list's own "account".
  const choicesFor = (key: string, ref: string, streamRef: string | null) => {
    const all = choicesOf.get(ref);
    if (!all) return null;
    const moneyIn = key === "paid_into" || (key === "account" && streamRef === "erp.payment");
    const list = ref === "erp.account" && moneyIn && all.some((c) => c.subtype === "bank" || c.subtype === "cash") ? all.filter((c) => c.subtype === "bank" || c.subtype === "cash") : all;
    return list.map(({ value, label }) => ({ value, label }));
  };
  const streams: StreamView[] = rows.map((r) => {
    const st = asState(r.state);
    const t = types.find((x) => x.ref === r.record_ref);
    const appActive = !!r.record_ref && ctx.workspace.activeModules.includes(r.record_ref.split(".")[0] as never);
    const destination = destinationLabel(r.record_ref, types);
    const what = t?.label ?? labelOf(r.kind);
    return {
      id: r.id, kind: r.kind, label: labelOf(r.kind), recordRef: r.record_ref, destination, appActive, hiddenForMe: appActive && destination === null,
      enabled: r.enabled, intervalMinutes: r.interval_minutes, conflictPolicy: r.conflict_policy, options: r.options ?? {},
      status: r.status, lastSuccessAt: st.lastSuccessAt, nextRunAt: st.nextRunAt, lastError: st.lastError?.message ?? null,
      counts: st.counts,
      failed: (st.failed ?? []).slice(0, 20).map((x) => ({ key: x.key, message: x.message, record: x.record ?? null })),
      retrying: (st.retry ?? []).slice(0, 20).map((x) => ({ message: x.message, attempts: x.attempts + 1, record: rowLabel(what, x.row.fields) })),
      failedCount: (st.failed ?? []).length, retryingCount: (st.retry ?? []).length, notes: st.notes ?? [],
      waitingFor: waitingFor(r, rows, def, types).map((o) => labelOf(o.kind)),
      requiredOptions: (t?.importOptions ?? []).map((o) => ({
        key: o.key, label: o.label, required: !!o.required, options: paidChoices(o.key, o.options ?? null, rows, catalogueEntry(c.provider)?.name ?? c.provider), type: o.type,
        choices: o.type === "reference" && o.reference ? choicesFor(o.key, o.reference, r.record_ref) : null,
      })),
    };
  });
  const [runs, conflicts, hooks] = await ctx.db.tx(async (sql) => [
    await sql<{ id: string; kind: string; mode: string; started_at: string; finished_at: string | null; outcome: string | null; counts: Record<string, number>; error_message: string | null }>`
      select r.id, s.kind, r.mode, r.started_at, r.finished_at, r.outcome, r.counts, r.error_message
        from one_integrations.runs r join one_integrations.streams s on s.id = r.stream_id and s.workspace_id = r.workspace_id
       where r.workspace_id = one.current_workspace_id() and s.connection_id = ${id} order by r.started_at desc limit 20`,
    await sql<{ record_ref: string; n: number }>`select record_ref, count(*)::int as n from one_integrations.conflicts where workspace_id = one.current_workspace_id() and connection_id = ${id} and status = 'open' group by record_ref`,
    await sql<{ id: string; verify_scheme: VerifyScheme; last_received_at: string | null; rejected_count: number; verify_connection_id: string | null }>`
      select id, verify_scheme, last_received_at, rejected_count, verify_connection_id from one_integrations.inbound_hooks
       where workspace_id = one.current_workspace_id() and connection_id = ${id} and enabled order by created_at desc limit 1`,
  ] as const);
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : (v as string | null));
  return {
    ...connectionView(c, names, streams.map((x) => x.lastSuccessAt).filter((x): x is string => !!x).sort().at(-1) ?? null), streams,
    // Check B2 n3: runs of lists hidden from this person are left out, like the lists themselves.
    runs: runs.filter((r) => !streams.some((x) => x.kind === r.kind && x.hiddenForMe)).map((r) => ({ id: r.id, streamLabel: labelOf(r.kind), mode: r.mode, startedAt: iso(r.started_at)!, finishedAt: iso(r.finished_at), outcome: r.outcome, counts: r.counts, error: r.error_message })),
    // Same visibility filter as the review list: only kinds of record this person can read.
    openConflicts: visibleConflictCount(conflicts, types),
    currencyMismatch: currencyMismatch(c.meta?.currency, await booksCurrency(ctx, c, business?.currency)),
    canAddRate: ctx.can("erp.settings.manage" as never) && ctx.workspace.activeModules.includes("erp" as never),
    headline: connectionHeadline({ status: c.status, paused: c.status === "paused" || (streams.length > 0 && streams.every((x) => x.status === "paused")), openConflicts: visibleConflictCount(conflicts, types),
      // check B3 n10: the header speaks for the lists the page shows (a list whose app is off is not shown)
      streams: streams.filter((x) => x.destination !== null || x.hiddenForMe) }),
    inboundHook: hooks[0] ? { id: hooks[0].id, scheme: hooks[0].verify_scheme, lastReceivedAt: iso(hooks[0].last_received_at), rejectedCount: hooks[0].rejected_count, needsSecret: hooks[0].verify_scheme !== "token_only" && !hooks[0].verify_connection_id } : null,
  };
}

/**
 * Operations' books currency through its export erp.booksCurrency (no permission beyond membership; returns what setup
 * would pick when the books do not exist yet). The profile currency is used only when Operations is off.
 * Only asked for ledgers that reported a currency.
 */
async function booksCurrency(ctx: ModuleContext, c: ConnectionSummary, profile: string | undefined): Promise<string | undefined> {
  if (typeof c.meta?.currency !== "string" || !CONNECTORS[c.provider]?.streams.some((s) => s.recordRef?.startsWith("erp."))) return undefined;
  // Declared by Operations (erp/src/types.ts); called by name like other cross-module reads.
  const call = ctx.modules.call as unknown as (name: string, input: Record<string, never>) => Promise<{ currency?: unknown } | null>;
  try {
    const r = await call("erp.booksCurrency", {});
    return typeof r?.currency === "string" && r.currency ? r.currency : undefined;
  } catch (e) {
    const x = e as { code?: string; name?: string } | null;
    return x?.code === "MODULE_INACTIVE" || x?.name === "ModuleInactiveError" ? profile : undefined;
  }
}

/** Home currency of a connected ledger vs the books currency. Both must be known. */
export function currencyMismatch(theirs: unknown, ours: unknown): { theirs: string; ours: string } | null {
  const t = typeof theirs === "string" ? theirs.trim().toUpperCase() : "";
  const o = typeof ours === "string" ? ours.trim().toUpperCase() : "";
  return /^[A-Z]{3}$/.test(t) && /^[A-Z]{3}$/.test(o) && t !== o ? { theirs: t, ours: o } : null;
}

/* ───────────────────────────── connect ───────────────────────────── */

/** Absolute URL of this app's public API (webhook receiving addresses, test host): /api/public/<ws>/integrations/... */
export { publicApiHref };

/** Provider client over the vault. Test-host connections (meta.mock, only with ONE_INTEGRATIONS_MOCKS=1) use the mock API base. */
export function clientFor(ctx: ModuleContext, def: ConnectorDef, conn: Pick<ConnectionSummary, "id" | "meta">) {
  const baseUrl = conn.meta.mock === true && mocksEnabled() ? mockOverrides({ publicHref: (...s: string[]) => publicApiHref(ctx, ...s) }, def.provider).apiBase : def.baseUrl?.(conn);
  return def.factory(def.auth(conn), vaultHttp((req) => ctx.connections.fetch(conn.id, req)), { baseUrl });
}

const plainProviderError = (e: unknown, name: string) =>
  e instanceof ProviderError ? e.message : `${name} did not answer as expected. Check the details and try again.`;
/** First connect (check A m1): nothing is saved or syncing yet, so a refused key reads as a refused key. */
const firstConnectError = (e: unknown, name: string) =>
  e instanceof ProviderError && (e.code === "auth" || e.code === "permission")
    ? `${name} did not accept these details. Check that you copied all of the key${e.code === "permission" ? " and that it has read access" : ""}, then try again.`
    : plainProviderError(e, name);

/** Which account at the provider a connection points to (same key = same books / mailbox / Stripe account). */
export function accountKey(provider: string, meta: Record<string, unknown>): string | null {
  const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  // Provider ids only (checker: two accounts can share a display name). Google's account label is the signed-in
  // email address, which is an identity.
  const k = provider === "quickbooks" ? s(meta.realmId) : provider === "xero" ? s(meta.tenantId)
    : provider === "google" ? s(meta.account) : s(meta.accountId) ?? s(meta.businessId) ?? s(meta.connected_account);
  // Test-host and test-mode (Stripe test keys share the live acct id) never share links with live ones.
  return k ? `${meta.mock === true ? "mock:" : ""}${meta.sandbox === true ? "test:" : ""}${k.toLowerCase()}` : null;
}

/**
 * Check A M3: connecting the same account again after "disconnect, keep data" takes over the earlier connection's
 * record links, so records already in One (even ones edited since) are matched, not duplicated, and earlier
 * "keep One's value" choices hold (they live in the links' last values).
 */
async function adoptEarlierLinks(ctx: ModuleContext, conn: ConnectionSummary): Promise<{ moved: number; latest: string | null }> {
  const key = accountKey(conn.provider, conn.meta);
  if (!key) return { moved: 0, latest: null };
  const earlier = (await ctx.connections.list({ provider: conn.provider }))
    .filter((c) => c.id !== conn.id && c.status === "disconnected" && c.authKind === conn.authKind && accountKey(c.provider, c.meta) === key)
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  let moved = 0;
  for (const old of earlier) {
    const rows = await ctx.db.tx((sql) => sql`update one_integrations.record_links l set connection_id = ${conn.id}
      where l.workspace_id = one.current_workspace_id() and l.connection_id = ${old.id}
        and not exists (select 1 from one_integrations.record_links n where n.workspace_id = l.workspace_id and n.connection_id = ${conn.id} and n.kind = l.kind and n.external_id = l.external_id)
      returning 1`);
    moved += rows.length;
  }
  if (moved) await ctx.audit.log({ action: "integrations.connection.links_adopted", targetType: "connection", targetId: conn.id, data: { provider: conn.provider, links: moved } });
  return { moved, latest: earlier[0]?.id ?? null };
}

/** Check A2 n6: a reconnect of the same account keeps the list settings chosen before (paid-into account, conflict
 * choice), taken from the most recent earlier connection's streams of the same kind. */
async function carryStreamSettings(ctx: ModuleContext, connectionId: string, fromConnectionId: string): Promise<void> {
  // Not `enabled`: disconnect turned every old stream off.
  await ctx.db.tx((sql) => sql`update one_integrations.streams n set options = o.options, conflict_policy = o.conflict_policy, updated_at = now()
    from one_integrations.streams o
    where n.workspace_id = one.current_workspace_id() and o.workspace_id = n.workspace_id
      and n.connection_id = ${connectionId} and o.connection_id = ${fromConnectionId} and o.kind = n.kind and o.record_ref is not distinct from n.record_ref`);
}

/** Create one stream per destination the workspace has (skips kinds One does not store yet). */
async function createStreams(ctx: ModuleContext, conn: ConnectionSummary): Promise<number> {
  const adopted = await adoptEarlierLinks(ctx, conn);
  const n = await insertStreams(ctx, conn.id, conn.provider);
  if (adopted.latest) await carryStreamSettings(ctx, conn.id, adopted.latest);
  await kickConnection(ctx, conn.id);
  return n;
}

/**
 * Insert the connector's streams that this connection does not have yet (on conflict nothing). Also run from
 * kickConnection, so a stream added to a connector later (tax rates, 2026-11-29) reaches existing connections.
 */
async function insertStreams(ctx: ModuleContext, connectionId: string, provider: string, only?: Set<string>, addedLater = false): Promise<number> {
  const def = defOf(provider);
  const types = await ctx.records.types();
  let n = 0;
  await ctx.db.tx(async (sql) => {
    for (const s of def.streams) {
      if (!s.recordRef || (only && !only.has(s.kind))) continue;
      const t = types.find((x) => x.ref === s.recordRef);
      // Created even when the destination app is off (disabled), so turning the app on later only needs a switch.
      const declared = new Set(importOptionsOf(t ?? {}).map((o) => o.key));
      const opts = Object.fromEntries(Object.entries(s.defaultOptions ?? {}).filter(([k]) => declared.has(k)));
      await sql`insert into one_integrations.streams (workspace_id, connection_id, provider, kind, record_ref, enabled, state, status, options)
        values (one.current_workspace_id(), ${connectionId}, ${provider}, ${s.kind}, ${s.recordRef}, ${!!t?.canImport}, ${sql.json({ ...newStream(), nextRunAt: nowIso(), ...(addedLater ? { addedLater: true } : {}) })}, 'idle', ${sql.json(opts)})
        on conflict (workspace_id, connection_id, kind) do nothing`;
      if (t?.canImport) n++;
    }
  });
  return n;
}

/** Test with the provider, then store the account label; on failure the new connection is removed again. */
async function verifyNew(ctx: ModuleContext, def: ConnectorDef, conn: ConnectionSummary, extraMeta: ConnectionSummary["meta"] = {}): Promise<ConnectionSummary> {
  try {
    const t = await clientFor(ctx, def, conn).testConnection();
    const meta = { ...conn.meta, ...extraMeta, account: t.account, sandbox: t.sandbox || conn.meta.sandbox === true, ...(t.currency ? { currency: t.currency } : {}), ...(t.accountId ? { accountId: t.accountId } : {}) };
    await ctx.connections.updateMeta(conn.id, meta);
    return { ...conn, meta };
  } catch (e) {
    await ctx.connections.remove(conn.id).catch(() => undefined);
    throw bad(firstConnectError(e, providerName(def.provider)));
  }
}

export interface ConnectKeyInput { apiKey?: string; accountSid?: string; authToken?: string; label?: string }

/** API key / Basic connectors (Stripe, Twilio). Returns the new connection id. */
export async function connectWithKey(ctx: ModuleContext, provider: string, input: ConnectKeyInput, opts: { reconnectId?: string } = {}): Promise<{ id: string; streams: number }> {
  ctx.requirePermission(P.manage);
  const def = defOf(provider);
  const name = providerName(provider);
  let secret: Record<string, string>, meta: ConnectionSummary["meta"];
  if (def.authKind === "api_key" && provider === "stripe") {
    const key = (input.apiKey ?? "").trim();
    const km = stripeKeyMeta(key);
    if (!km) throw bad("That does not look like a Stripe secret or restricted key. It starts with sk_ or rk_.");
    secret = { api_key: key }; meta = { sandbox: km.sandbox, restricted: km.restricted };
  } else if (def.authKind === "basic" && provider === "twilio") {
    const sid = (input.accountSid ?? "").trim(), token = (input.authToken ?? "").trim();
    if (!isTwilioAccountSid(sid)) throw bad("The Account SID starts with AC followed by 32 letters and numbers.");
    if (!/^[0-9a-f]{32}$/.test(token)) throw bad("The Auth Token is 32 letters and numbers. Copy it from the Twilio console.");
    secret = { account_sid: sid, auth_token: token }; meta = { account_sid: sid };
  } else {
    throw bad(`${name} connects by signing in, not with a key.`);
  }
  if (opts.reconnectId) {
    const old = await getProviderConnection(ctx, opts.reconnectId);
    if (old.provider !== provider) throw bad("This connection belongs to another service.");
    // Test the new key on a temporary connection first so a typo never breaks a working connection.
    const tmp = await ctx.connections.create({ provider, label: `${name} (checking)`, authKind: def.authKind, secret, meta, allowedHosts: def.allowedHosts });
    const checked = await verifyNew(ctx, def, tmp);
    await ctx.connections.remove(tmp.id);
    // Same account only (checker M7): another account under the old links and sync position would mix two businesses.
    const sameAccount = provider === "twilio" ? old.meta.account_sid === checked.meta.account_sid
      : (typeof old.meta.account !== "string" || old.meta.account === checked.meta.account) && old.meta.sandbox === checked.meta.sandbox;
    if (!sameAccount) throw bad(`These details belong to a different ${name} account. To switch accounts, disconnect this one and connect the other.`);
    await ctx.connections.updateSecret(old.id, secret);
    await ctx.connections.updateMeta(old.id, { ...old.meta, ...checked.meta });
    await ctx.connections.setStatus(old.id, "connected", null);
    await ctx.audit.log({ action: "integrations.connection.reconnected", targetType: "connection", targetId: old.id, data: { provider } });
    await kickConnection(ctx, old.id, { force: true });
    return { id: old.id, streams: 0 };
  }
  const conn = await ctx.connections.create({ provider, label: (input.label ?? "").trim().slice(0, 80) || name, authKind: def.authKind, secret, meta, allowedHosts: def.allowedHosts });
  const ok = await verifyNew(ctx, def, conn);
  await ctx.audit.log({ action: "integrations.connection.created", targetType: "connection", targetId: ok.id, data: { provider, sandbox: ok.meta.sandbox === true } });
  return { id: ok.id, streams: await createStreams(ctx, ok) };
}

export interface BeginOAuthInput {
  /** Use the workspace's own app (admin pasted client id + secret) instead of One's. */
  ownApp?: { clientId: string; clientSecret: string } | null;
  /** Reuse an app saved earlier. */
  appConnectionId?: string | null;
  /** QuickBooks: connect a sandbox company. */
  sandbox?: boolean;
  reconnectId?: string | null;
  label?: string;
  /** Test host (only when ONE_INTEGRATIONS_MOCKS=1; QuickBooks, Xero, Wave): end-to-end runs without a provider sandbox. */
  mock?: boolean;
}

/** Workspace app credentials saved for a provider (no secrets returned). The test-host app is not one of them (n5).
 * `refused`: the provider turned these details down at the last sign-in (design B M6). */
export async function savedApps(ctx: ModuleContext, provider: string): Promise<{ id: string; label: string; createdAt: string; refused: boolean }[]> {
  ctx.requirePermission(P.manage);
  return (await ctx.connections.list({ provider })).filter((c) => c.authKind === "oauth_app" && c.status !== "disconnected" && c.meta.mock !== true)
    .map((c) => ({ id: c.id, label: c.label, createdAt: c.createdAt, refused: c.status === "needs_attention" }));
}

/** Design B M6: an admin can remove saved app details (wrong or old ones). Connections still using them keep working
 * until their next reconnect, which then asks for app details again. */
export async function removeSavedApp(ctx: ModuleContext, provider: string, id: string): Promise<{ ok: true }> {
  ctx.requirePermission(P.manage);
  const a = await ctx.connections.get(id);
  if (!a || a.authKind !== "oauth_app" || a.provider !== provider || a.status === "disconnected" || a.meta.mock === true) throw notFound("Those app details were already removed.");
  await ctx.connections.remove(a.id);
  await ctx.audit.log({ action: "integrations.app_credentials.removed", targetType: "connection", targetId: a.id, data: { provider } });
  return { ok: true };
}

/** Design B M6: what each provider's app details look like, checked before One sends anyone to sign in. Only shapes
 * the providers document; a provider without a documented shape gets the generic length/space check. */
export function ownAppShapeError(provider: string, clientId: string, clientSecret: string): string | null {
  const name = providerName(provider);
  if (clientId.length < 8 || clientId.length > 300 || /\s/.test(clientId)) return "Paste the client ID exactly as your app settings show it.";
  if (clientSecret.length < 8 || clientSecret.length > 500 || /\s/.test(clientSecret)) return "Paste the client secret exactly as your app settings show it.";
  if (clientId === clientSecret) return "The client ID and the client secret are different values. Copy each from your app settings.";
  // Intuit developer keys: client ID starts with "AB", both are letters and numbers.
  if (provider === "quickbooks" && !/^AB[A-Za-z0-9]{20,}$/.test(clientId)) return `That does not look like a ${name} client ID. It starts with AB. Find it under Keys and credentials in the Intuit developer portal.`;
  if (provider === "quickbooks" && !/^[A-Za-z0-9]{20,}$/.test(clientSecret)) return `That does not look like a ${name} client secret. Copy it from Keys and credentials in the Intuit developer portal.`;
  // Xero: 32 letters and numbers (hex).
  if (provider === "xero" && !/^[A-Fa-f0-9]{32}$/.test(clientId)) return `That does not look like a ${name} client ID: it is 32 letters and numbers. Copy it from your app at developer.xero.com.`;
  // Google: OAuth client IDs end with .apps.googleusercontent.com.
  if (provider === "google" && !/\.apps\.googleusercontent\.com$/.test(clientId)) return `That does not look like a ${name} client ID: it ends with .apps.googleusercontent.com. Copy it from Credentials in the Google Cloud console.`;
  return null;
}

const idHint = (clientId: string) => `…${clientId.slice(-4)}`;

export async function beginOAuth(ctx: ModuleContext, provider: string, input: BeginOAuthInput): Promise<{ url: string }> {
  ctx.requirePermission(P.manage);
  const def = defOf(provider);
  if (def.authKind !== "oauth2" || !def.oauth) throw bad(`${providerName(provider)} connects with a key, not by signing in.`);
  if (input.reconnectId) {
    const old = await getProviderConnection(ctx, input.reconnectId);
    if (old.provider !== provider) throw bad("This connection belongs to another service.");
  }
  let app: { kind: "platform" } | { kind: "workspace"; appConnectionId: string } = { kind: "platform" };
  // n5: reconnecting a test-host connection goes back through the test host, never to the real provider.
  if (input.reconnectId && !input.mock && !input.ownApp && !input.appConnectionId && mocksEnabled() && isMockProvider(provider)
    && (await ctx.connections.get(input.reconnectId))?.meta.mock === true) input = { ...input, mock: true };
  let createdApp = false;
  if (input.ownApp && !input.mock) {
    const id = input.ownApp.clientId.trim(), sec = input.ownApp.clientSecret.trim();
    const shape = ownAppShapeError(provider, id, sec);
    if (shape) throw bad(shape);
    // Check A m2: the same client ID pasted again replaces the saved one instead of adding a second "your own" app.
    const idKey = tokenHash(`${provider}:${id}`).slice(0, 16);
    const same = (await ctx.connections.list({ provider })).find((c) => c.authKind === "oauth_app" && c.status !== "disconnected" && c.meta.clientIdKey === idKey);
    let appConn: { id: string };
    createdApp = !same;
    if (same) {
      await ctx.connections.updateSecret(same.id, { client_id: id, client_secret: sec });
      await ctx.connections.setStatus(same.id, "connected", null);
      appConn = same;
    } else {
      appConn = await ctx.connections.create({ provider, label: `Your own app (client ID ${idHint(id)})`, authKind: "oauth_app", secret: { client_id: id, client_secret: sec }, meta: { clientIdKey: idKey }, allowedHosts: [] });
    }
    await ctx.audit.log({ action: "integrations.app_credentials.saved", targetType: "connection", targetId: appConn.id, data: { provider, replaced: !!same } });
    app = { kind: "workspace", appConnectionId: appConn.id };
  } else if (!input.appConnectionId && input.reconnectId) {
    const old = await ctx.connections.get(input.reconnectId);
    const prev = typeof old?.meta.appConnectionId === "string" ? await ctx.connections.get(old.meta.appConnectionId) : null;
    if (prev && prev.authKind === "oauth_app" && prev.status !== "disconnected") app = { kind: "workspace", appConnectionId: prev.id };
  } else if (input.appConnectionId) {
    const a = await ctx.connections.get(input.appConnectionId);
    if (!a || a.authKind !== "oauth_app" || a.provider !== provider || a.status === "disconnected") throw notFound("Those app details were removed. Paste them again.");
    app = { kind: "workspace", appConnectionId: a.id };
  }
  let flags = provider === "quickbooks" && input.sandbox ? "sandbox" : "live";
  let oauth = def.oauth, allowedHosts = def.allowedHosts;
  if (input.mock) {
    if (!mocksEnabled() || !isMockProvider(provider)) throw bad("The test host is not available here.");
    if (input.reconnectId && (await ctx.connections.get(input.reconnectId))?.meta.mock !== true) throw bad("Only a test-host connection can be reconnected through the test host.");
    const m = mockOverrides({ publicHref: (...s: string[]) => publicApiHref(ctx, ...s) }, provider);
    oauth = { ...def.oauth, authorizeUrl: m.authorizeUrl, tokenUrl: m.tokenUrl };
    allowedHosts = [m.host];
    const existing = (await ctx.connections.list({ provider })).find((c) => c.authKind === "oauth_app" && c.meta.mock === true && c.status !== "disconnected");
    const appConn = existing ?? await ctx.connections.create({ provider, label: "Test host app", authKind: "oauth_app", secret: { client_id: MOCK_CLIENT_ID, client_secret: MOCK_CLIENT_SECRET }, meta: { mock: true }, allowedHosts: [] });
    app = { kind: "workspace", appConnectionId: appConn.id };
    flags = "mock";
  }
  try {
    return await ctx.connections.beginOAuth({
      ...oauth, provider, label: (input.label ?? "").trim().slice(0, 80) || providerName(provider), app, allowedHosts,
      // flags carry the app used, so finishOAuth can remember it for reconnects: "<mode>~<appConnectionId>".
      returnTo: ctx.href("connect", provider, "done", app.kind === "workspace" ? `${flags}~${app.appConnectionId}` : flags), ...(input.reconnectId ? { connectionId: input.reconnectId } : {}),
    });
  } catch (e) {
    // Check A m2: an own app saved in this call whose sign-in never started is not kept (no pre-filled leftovers).
    if (createdApp && app.kind === "workspace") await ctx.connections.remove(app.appConnectionId).catch(() => undefined);
    const msg = String((e as Error)?.message ?? "");
    if (app.kind === "platform" && /client|configur|env|not set|unset/i.test(msg)) {
      throw bad(`One's ${providerName(provider)} app is not set up yet on this server. Use your own app credentials instead (below).`);
    }
    throw e;
  }
}

/** After the provider redirect: pick tenant / business, test, store the account name, create streams. */
export async function finishOAuth(ctx: ModuleContext, provider: string, connectionId: string, rawFlags: string): Promise<{ id: string; streams: number; account: string | null }> {
  ctx.requirePermission(P.manage);
  const fm = /^(live|sandbox|mock)(?:~([0-9a-f-]{36}))?$/.exec(rawFlags) ?? ["", "live", undefined];
  const flags = fm[1]!, appConnectionId = fm[2] ?? null;
  const def = defOf(provider);
  const conn = await ctx.connections.get(connectionId);
  if (!conn || conn.provider !== provider || conn.authKind !== "oauth2") throw notFound("This connection could not be found. Try connecting again.");
  const existing = await streamsOf(ctx, conn.id);
  let meta: ConnectionSummary["meta"] = { ...conn.meta };
  // "mock" counts only while the test host is on: otherwise a crafted flag could point a real connection at the sandbox.
  const mock = flags === "mock" && mocksEnabled() && isMockProvider(provider);
  if (provider === "quickbooks") meta.sandbox = flags === "sandbox" || mock;
  if (mock) { meta.mock = true; meta.sandbox = true; }
  if (appConnectionId) {
    const a = await ctx.connections.get(appConnectionId);
    if (a && a.authKind === "oauth_app" && a.provider === provider) meta.appConnectionId = a.id;
  }
  if (provider === "xero" && !meta.tenantId) {
    const tenants = await xeroTenants((req) => ctx.connections.fetch(conn.id, req),
      meta.mock === true ? mockOverrides({ publicHref: (...s: string[]) => publicApiHref(ctx, ...s) }, "xero").apiBase : undefined);
    if (tenants.length === 0) throw bad("Xero did not share any organisation. Connect again and tick the organisation to share.");
    meta.tenantId = tenants[0]!.id; meta.tenantName = tenants[0]!.name;
    if (tenants.length > 1) meta.tenantCount = tenants.length;
  }
  await ctx.connections.updateMeta(conn.id, meta);
  const withMeta = { ...conn, meta };
  let account: string | null = null;
  try {
    const t = await clientFor(ctx, def, withMeta).testConnection();
    account = t.account;
    meta = { ...meta, account: t.account, sandbox: t.sandbox || meta.sandbox === true, ...(t.currency ? { currency: t.currency } : {}), ...(t.accountId ? { accountId: t.accountId } : {}) };
    await ctx.connections.updateMeta(conn.id, meta);
  } catch (e) {
    await ctx.connections.setStatus(conn.id, "needs_attention", plainProviderError(e, providerName(provider)));
    return { id: conn.id, streams: 0, account: null };
  }
  await ctx.connections.setStatus(conn.id, "connected", null);
  if (existing.length) {
    await ctx.audit.log({ action: "integrations.connection.reconnected", targetType: "connection", targetId: conn.id, data: { provider } });
    await kickConnection(ctx, conn.id, { force: true });
    return { id: conn.id, streams: 0, account };
  }
  await ctx.audit.log({ action: "integrations.connection.created", targetType: "connection", targetId: conn.id, data: { provider, sandbox: meta.sandbox === true } });
  return { id: conn.id, streams: await createStreams(ctx, { ...conn, meta, status: "connected" }), account };
}

/** Xero: organisations the person shared (GET https://api.xero.com/connections). */
export async function xeroTenants(fetchVia: (req: Request) => Promise<Response>, base = "https://api.xero.com"): Promise<{ id: string; name: string }[]> {
  const res = await fetchVia(new Request(`${base}/connections`, { headers: { authorization: "Bearer {{secret.access_token}}", accept: "application/json" } }));
  if (!res.ok) throw new ProviderError(res.status === 401 ? "auth" : "unknown", res.status === 401 ? "Xero did not accept the sign-in. Connect again." : "Xero did not answer as expected. Try again in a minute.");
  const body = (await res.json().catch(() => [])) as unknown;
  return (Array.isArray(body) ? body : [])
    .filter((t): t is { tenantId: string; tenantName?: string; tenantType?: string } => !!t && typeof (t as { tenantId?: unknown }).tenantId === "string")
    .filter((t) => !t.tenantType || t.tenantType === "ORGANISATION")
    .map((t) => ({ id: t.tenantId, name: t.tenantName ?? "Xero organisation" }));
}

/* ───────────────────────────── streams ───────────────────────────── */

/**
 * Enqueue due streams of a connection, respecting dependency order (a stream waits until the streams it depends on
 * finished one run). force = run now regardless of interval.
 */
export async function kickConnection(ctx: ModuleContext, connectionId: string, opts: { force?: boolean; streamId?: string } = {}): Promise<number> {
  let rows = await streamsOf(ctx, connectionId);
  if (!rows.length) return 0;
  const def = CONNECTORS[rows[0]!.provider];
  const missing = new Set((def?.streams ?? []).filter((s) => s.recordRef && !rows.some((r) => r.kind === s.kind)).map((s) => s.kind));
  if (missing.size) {
    try {
      await insertStreams(ctx, connectionId, rows[0]!.provider, missing, true);
      // Inactive name-list rows used to arrive as removals and were never stored; they now arrive archived. Read the
      // name lists once in full so old documents find them (checker 2026-11-29 M2). Mid-run streams are left alone.
      await ctx.db.tx((sql) => sql`update one_integrations.streams
          set state = state || ${sql.json({ cursor: null, watermark: null, runStartedAt: null, runMaxUpdatedAt: null, runProviderWatermark: null })}, updated_at = now()
        where workspace_id = one.current_workspace_id() and connection_id = ${connectionId}
          and kind in ('account', 'customer', 'vendor', 'product') and status <> 'running'`);
      rows = await streamsOf(ctx, connectionId);
    } catch { /* next kick retries */ }
  }
  let types: RecordTypeInfo[] = [];
  try { types = await ctx.records.types(); } catch { /* order falls back to import order */ }
  const now = new Date();
  let n = 0;
  for (const r of rows) {
    if (!r.enabled || r.status === "paused" || r.status === "running") continue;
    if (opts.streamId && r.id !== opts.streamId) continue;
    if (waitingFor(r, rows, def, types).length) continue;
    const st = asState(r.state);
    if (!opts.force && r.status !== "needs_attention" && !isDue(st, now, r.interval_minutes)) continue;
    if (opts.force || r.status === "needs_attention") {
      await ctx.db.tx((sql) => sql`update one_integrations.streams set status = case when status = 'needs_attention' then 'idle' else status end,
          state = jsonb_set(state, '{nextRunAt}', to_jsonb(${now.toISOString()}::text)), next_run_at = now(), updated_at = now()
        where workspace_id = one.current_workspace_id() and id = ${r.id}`);
    }
    await ctx.jobs.enqueue("integrations.sync.page", { streamId: r.id }, { key: r.id });
    n++;
  }
  return n;
}

export async function syncNow(ctx: ModuleContext, connectionId: string, streamId?: string): Promise<{ started: number }> {
  ctx.requirePermission(P.manage);
  const c = await getProviderConnection(ctx, connectionId);
  if (c.status === "paused") throw bad("This connection is paused. Resume it first.");
  return { started: await kickConnection(ctx, c.id, { force: true, streamId }) };
}

/** List-level choices (importOptions) from a form: known keys only, listed values only, "" = none. */
export function cleanOptions(defs: readonly { key: string; label: string; options?: { value: string }[] | null }[], input: Record<string, RecordFieldValue> = {}): Record<string, RecordFieldValue> {
  const out: Record<string, RecordFieldValue> = {};
  for (const [k, v] of Object.entries(input)) {
    const d = defs.find((x) => x.key === k);
    if (!d) continue; // unknown keys are dropped, never stored
    if (v === "" || v === null || v === undefined) continue; // "None" on an optional choice
    if (d.options && !d.options.some((o) => o.value === v)) throw bad(`Choose one of the listed values for ${d.label}.`);
    if (typeof v === "string" && v.length > 500) throw bad(`${d.label} is too long.`);
    out[k] = v;
  }
  return out;
}

export interface StreamPatch { enabled?: boolean; intervalMinutes?: number; conflictPolicy?: "keep_one" | "take_incoming"; options?: Record<string, RecordFieldValue> }

export async function updateStream(ctx: ModuleContext, connectionId: string, streamId: string, patch: StreamPatch): Promise<{ ok: true }> {
  ctx.requirePermission(P.manage);
  await getProviderConnection(ctx, connectionId);
  const [row] = (await streamsOf(ctx, connectionId)).filter((s) => s.id === streamId);
  if (!row) throw notFound();
  if (patch.intervalMinutes !== undefined && !(Number.isInteger(patch.intervalMinutes) && patch.intervalMinutes >= 5 && patch.intervalMinutes <= 10080)) throw bad("Choose how often to sync between every 5 minutes and once a week.");
  if (patch.conflictPolicy !== undefined && patch.conflictPolicy !== "keep_one" && patch.conflictPolicy !== "take_incoming") throw bad("Unknown choice.");
  let options = row.options ?? {};
  if (patch.options) {
    const type = row.record_ref ? (await ctx.records.types()).find((t) => t.ref === row.record_ref) : undefined;
    options = cleanOptions(type?.importOptions ?? [], patch.options);
  }
  if (patch.enabled === true && row.record_ref) {
    const t = (await ctx.records.types()).find((x) => x.ref === row.record_ref);
    if (!t?.canImport) throw bad("Turn on the app these records go to first, or ask an admin for access.");
  }
  await ctx.db.tx((sql) => sql`update one_integrations.streams set
      enabled = ${patch.enabled ?? row.enabled}, interval_minutes = ${patch.intervalMinutes ?? row.interval_minutes},
      conflict_policy = ${patch.conflictPolicy ?? row.conflict_policy}, options = ${sql.json(options)},
      status = case when ${patch.options !== undefined} and status = 'needs_attention' then 'idle' else status end, updated_at = now()
    where workspace_id = one.current_workspace_id() and id = ${streamId}`);
  await ctx.audit.log({ action: "integrations.stream.updated", targetType: "stream", targetId: streamId, data: { enabled: patch.enabled, intervalMinutes: patch.intervalMinutes, conflictPolicy: patch.conflictPolicy, optionKeys: Object.keys(options) } });
  return { ok: true };
}

export async function setPaused(ctx: ModuleContext, connectionId: string, paused: boolean): Promise<{ ok: true }> {
  ctx.requirePermission(P.manage);
  const c = await getProviderConnection(ctx, connectionId);
  await ctx.connections.setStatus(c.id, paused ? "paused" : "connected", paused ? "Paused by an admin." : null);
  await ctx.audit.log({ action: paused ? "integrations.connection.paused" : "integrations.connection.resumed", targetType: "connection", targetId: c.id });
  if (!paused) await kickConnection(ctx, c.id);
  return { ok: true };
}

/**
 * Disconnect: stop streams + inbound address, optionally remove records this connection created (the owning app
 * keeps any edited since import and says why), destroy the vault secret. Reverse import order so invoices go before
 * the customers they point to.
 */
/** Disconnect result (design B M7): `outcome` says what happened to each group, so the summary can open with
 * "7 removed, 12 voided, 2 archived, 12 kept". */
export interface DisconnectResult { removed: number; removedExamples: string[];
  /** Check A5 n20b: removed records the app cannot name one by one (meetings, emails), counted per list. */
  removedUnnamed?: { label: string; count: number }[];
  /** Check A5 n22: records that were already in One when this connection matched them. They stay, with whatever the
   * connection filled in or added to them (a note on a person, a renamed starting account). Not in the totals. */
  alreadyInOne?: { count: number; examples: string[] };
  /** Notes and meetings/emails the app removed together with removed contacts (crm 13:26Z removeImported alsoRemoved). */
  alsoRemoved: { notes: number; meetingsAndEmails: number }; kept: { reason: string; count: number; examples: string[]; outcome: "voided" | "archived" | "kept" }[] }
/** What happened, read from the verb after "so" (check B2 M7: "Named only on voided documents, so it was archived" is
 * archived, not voided); without a "so" clause, the first verb found. "Already void" = it was already, so kept. */
export function keptOutcome(reason: string): "voided" | "archived" | "kept" {
  if (/^already void/i.test(reason)) return "kept";
  const after = /\bso\b(.*)$/i.exec(reason)?.[1] ?? reason;
  const m = /\b(voided|archived|kept|left in place)\b/i.exec(after) ?? /\b(voided|archived)\b/i.exec(reason);
  const v = m?.[1]?.toLowerCase();
  return v === "voided" ? "voided" : v === "archived" ? "archived" : "kept";
}

export async function disconnect(ctx: ModuleContext, connectionId: string, opts: { deleteImported: boolean }): Promise<DisconnectResult> {
  ctx.requirePermission(P.manage);
  const c = await getProviderConnection(ctx, connectionId);
  const def = CONNECTORS[c.provider];
  await ctx.db.tx(async (sql) => {
    await sql`update one_integrations.streams set enabled = false, status = 'paused', updated_at = now() where workspace_id = one.current_workspace_id() and connection_id = ${c.id}`;
    await sql`update one_integrations.inbound_hooks set enabled = false where workspace_id = one.current_workspace_id() and connection_id = ${c.id}`;
  });
  const hookSecrets = await ctx.db.tx((sql) => sql<{ verify_connection_id: string }>`select verify_connection_id from one_integrations.inbound_hooks
    where workspace_id = one.current_workspace_id() and connection_id = ${c.id} and verify_connection_id is not null and verify_connection_id <> ${c.id}`);
  for (const h of hookSecrets) await ctx.connections.remove(h.verify_connection_id).catch(() => undefined);
  let removed = 0;
  const removedExamples: string[] = [];
  const alsoRemoved = { notes: 0, meetingsAndEmails: 0 };
  // Optional on the contract (crm returns it only when something went with the contacts).
  const countAlso = (r: unknown) => {
    const a = (r as { alsoRemoved?: { notes?: unknown[]; meetingsAndEmails?: unknown[] } } | null)?.alsoRemoved;
    alsoRemoved.notes += Array.isArray(a?.notes) ? a.notes.length : 0;
    alsoRemoved.meetingsAndEmails += Array.isArray(a?.meetingsAndEmails) ? a.meetingsAndEmails.length : 0;
  };
  const unnamedBy = new Map<string, number>();
  let alreadyInOne: DisconnectResult["alreadyInOne"];
  const keptBy = new Map<string, { count: number; examples: string[] }>();
  const keep = (reason: string, name: string | null) => {
    const k = keptBy.get(reason) ?? { count: 0, examples: [] };
    k.count++; if (name && k.examples.length < EXAMPLES_MAX) k.examples.push(name);
    keptBy.set(reason, k);
  };
  if (opts.deleteImported) {
    // Before any link is deleted: a record removed below may also carry a matched link from another list.
    alreadyInOne = await matchedRecords(ctx, c.id, c.provider);
    const order = (k: string) => def?.streams.findIndex((s) => s.kind === k) ?? 0;
    const [links, [last], types] = await Promise.all([
      ctx.db.tx((sql) => sql<{ kind: string; external_id: string; record_ref: string; record_id: string; link_written_at: string; edited_in_one: boolean }>`
        select kind, external_id, record_ref, record_id, coalesce(updated_at, first_seen_at) as link_written_at, edited_in_one from one_integrations.record_links
         where workspace_id = one.current_workspace_id() and connection_id = ${c.id} and created_by_source`),
      // Changes made by this disconnect itself (voiding a document can touch its customer) are not a person's edit.
      ctx.db.tx((sql) => sql<{ at: string }>`select now() as at`),
      ctx.records.types(),
    ]);
    const startedAt = last?.at ? new Date(last.at).getTime() : Date.now();
    // Check A3 n13: one record can carry several links (a Xero contact is both customer and supplier); its last write by
    // this connection is the latest of them, so the supplier stream's write is not taken for a person's edit.
    const lastWrite = new Map<string, number>();
    for (const l of links) lastWrite.set(l.record_id, Math.max(lastWrite.get(l.record_id) ?? 0, new Date(l.link_written_at).getTime()));
    const byKind = new Map<string, typeof links>();
    for (const l of links) byKind.set(l.kind, [...(byKind.get(l.kind) ?? []), l]);
    for (const kind of [...byKind.keys()].sort((a, b) => order(b) - order(a))) {
      const group = byKind.get(kind)!;
      for (let i = 0; i < group.length; i += 200) {
        const part = group.slice(i, i + 200);
        const ref = part[0]!.record_ref as RecordRef;
        const type = types.find((t) => t.ref === ref);
        let out: { removed: string[]; kept: { id: string; reason: string }[] };
        let names = new Map<string, string>();
        try {
          // "Changed in One since" is decided by time. Comparing the values we sent with what the app stored is wrong:
          // apps reformat (address, method) and our own payments move balances (check A B1).
          // A type its app cannot list (crm.activity: meetings and emails, staging 39) is not pre-checked here: its own
          // removeImported decides what stays (CRM keeps what someone else brought in).
          const cur = await ctx.records.list(ref, { cursor: null, limit: part.length, ids: part.map((l) => l.record_id) }).catch(() => null);
          if (!cur) {
            const all = await ctx.records.removeImported(ref, { ids: part.map((l) => l.record_id), items: part.map((l) => ({ id: l.record_id, importedAt: new Date(l.link_written_at).toISOString() })) });
            removed += all.removed.length; countAlso(all);
            const gone = new Set(all.removed);
            for (const l of part) if (gone.has(l.record_id)) unnamedBy.set(kind, (unnamedBy.get(kind) ?? 0) + 1);
            for (const k of all.kept) keep(plainKeptReason(k.reason, type), null);
            if (all.removed.length) await ctx.db.tx((sql) => sql`delete from one_integrations.record_links where workspace_id = one.current_workspace_id() and connection_id = ${c.id} and kind = ${kind} and record_id = any(${all.removed})`);
            continue;
          }
          const byId = new Map(cur.rows.map((r) => [r.id, r]));
          const extOf = new Map(part.map((l) => [l.record_id, l.external_id]));
          // check B3 n12: each example says what kind of record it is ("Tax rate: Exempt").
          names = new Map(cur.rows.map((r) => [r.id, kindLabelled(unnumberedName(r.fields, type?.label, extOf.get(r.id), catalogueEntry(c.provider)?.name), type?.label)]));
          const send: typeof part = [];
          for (const l of part) {
            const row = byId.get(l.record_id);
            if (!row) { send.push(l); continue; } // gone or unreadable: the app answers
            // Edited by a person = changed after this connection last wrote it (its link time: every write, our own
            // payment allocations and "take the incoming value" bump it), and before this disconnect began.
            if (l.edited_in_one || editedSince(row.updatedAt, new Date(lastWrite.get(l.record_id) ?? l.link_written_at), startedAt)) {
              // Check A3 n14: for invoices and bills the usual change is a payment recorded in One; say so.
              keep(ref === "erp.invoice" || ref === "erp.bill" ? "Changed in One after it was brought in (for example a payment recorded in One), so kept." : "Changed in One after it was brought in, so kept.", names.get(l.record_id) ?? null);
            }
            else send.push(l);
          }
          out = send.length ? await ctx.records.removeImported(ref, { ids: send.map((l) => l.record_id), items: send.map((l) => ({ id: l.record_id, importedAt: new Date(l.link_written_at).toISOString() })) }) : { removed: [], kept: [] };
        } catch (e) {
          const reason = (e as { code?: string })?.code === "MODULE_INACTIVE" ? "Their app is turned off, so they were left in place." : "Their app could not remove them right now, so they were left in place.";
          for (const l of part) keep(reason, names.get(l.record_id) ?? null);
          continue;
        }
        removed += out.removed.length; countAlso(out);
        for (const id of out.removed) { const n = names.get(id); if (n && removedExamples.length < EXAMPLES_MAX) removedExamples.push(n); }
        for (const k of out.kept) keep(plainKeptReason(k.reason, type), names.get(k.id) ?? null);
        if (out.removed.length) {
          await ctx.db.tx((sql) => sql`delete from one_integrations.record_links where workspace_id = one.current_workspace_id() and connection_id = ${c.id} and kind = ${kind} and record_id = any(${out.removed})`);
        }
      }
    }
  }
  await ctx.db.tx((sql) => sql`update one_integrations.conflicts set status = 'dismissed', resolved_by = one.current_principal_id(), resolved_at = now()
    where workspace_id = one.current_workspace_id() and connection_id = ${c.id} and status = 'open'`);
  await ctx.connections.remove(c.id);
  await ctx.audit.log({ action: "integrations.connection.removed", targetType: "connection", targetId: c.id, data: { provider: c.provider, deleteImported: opts.deleteImported, removed } });
  const removedUnnamed = [...unnamedBy.entries()].map(([kind, count]) => ({ label: def?.streams.find((x) => x.kind === kind)?.label ?? "Records", count }));
  return { removed, removedExamples, alsoRemoved, ...(removedUnnamed.length ? { removedUnnamed } : {}), ...(alreadyInOne?.count ? { alreadyInOne } : {}),
    kept: [...keptBy.entries()].map(([reason, k]) => ({ reason, count: k.count, examples: k.examples, outcome: keptOutcome(reason) })) };
}

/** Check A5 n22: records One already had that this connection matched (its links not created by it), named when their
 * app can list them. Read before the connection's links go. */
async function matchedRecords(ctx: ModuleContext, connectionId: string, provider: string): Promise<{ count: number; examples: string[] }> {
  const rows = await ctx.db.tx((sql) => sql<{ record_ref: string; record_id: string; created: boolean }>`
    select record_ref, record_id, bool_or(created_by_source) as created from one_integrations.record_links
     where workspace_id = one.current_workspace_id() and connection_id = ${connectionId} group by record_ref, record_id`);
  const matched = rows.filter((r) => !r.created);
  if (!matched.length) return { count: 0, examples: [] };
  const types = await ctx.records.types();
  const examples: string[] = [];
  const byRef = new Map<string, string[]>();
  for (const r of matched) byRef.set(r.record_ref, [...(byRef.get(r.record_ref) ?? []), r.record_id]);
  for (const [ref, ids] of byRef) {
    const type = types.find((t) => t.ref === ref);
    for (let i = 0; i < ids.length && examples.length < EXAMPLES_MAX; i += 200) {
      const cur = await ctx.records.list(ref as RecordRef, { cursor: null, limit: 200, ids: ids.slice(i, i + 200) }).catch(() => null);
      for (const row of cur?.rows ?? []) if (examples.length < EXAMPLES_MAX) examples.push(kindLabelled(unnumberedName(row.fields, type?.label, undefined, catalogueEntry(provider)?.name), type?.label));
    }
  }
  return { count: matched.length, examples };
}

/** Check A4 n20: the summary names every record it can (the page shows 5 and a "Show all"); past this a count is given. */
export const EXAMPLES_MAX = 200;

/** "Tax rate: Exempt"; "Payment · QuickBooks Online 300 · …" -> "Payment: QuickBooks Online 300 · …" (check B3 n12). */
export function kindLabelled(name: string, label: string | undefined): string {
  if (!label) return name;
  const l = label.trim();
  for (const head of [l, `Draft ${l.toLowerCase()}`]) {
    if (name.toLowerCase() === head.toLowerCase()) return name;
    if (name.toLowerCase().startsWith(`${head.toLowerCase()} · `)) return `${name.slice(0, head.length)}: ${name.slice(head.length + 3)}`;
    // Check B4 n12: "Bill B-300" -> "Bill: B-300", not "Bill: Bill B-300".
    // Only when what follows is a number or code (a customer "Product Hunt" stays "Customer: Product Hunt").
    if (name.toLowerCase().startsWith(`${head.toLowerCase()} `) && /^[^\s·]*\d/.test(name.slice(head.length + 1))) return `${name.slice(0, head.length)}: ${name.slice(head.length + 1)}`;
  }
  return `${l}: ${name}`;
}

/** Disconnect check A B1: changed by a person = after this connection last wrote it (1 s slack), before the disconnect. */
export function editedSince(updatedAt: string, linkWrittenAt: string | Date, disconnectStartedAt: number): boolean {
  const at = new Date(updatedAt).getTime();
  return at > new Date(linkWrittenAt).getTime() + 1000 && at < disconnectStartedAt;
}

/** A record's name for people: name, else number (+ who + amount), else date + amount (design B M7: payments were
 * listed as "Payment, Payment"). */
export function recordName(f: Record<string, RecordFieldValue>, label = "Record"): string {
  for (const k of ["name", "full_name"]) {
    const v = f[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return rowLabel(label, f);
}

/** Drafts have no number in One (numbers are given at issue): name them by the source's own id when it
 * is short enough to read ("Draft invoice · Xero 1042 · Ridgeway · NZD 1,250.00"); long opaque ids are left out. */
export function unnumberedName(f: Record<string, RecordFieldValue>, label = "Record", externalId?: string, provider?: string): string {
  const has = (k: string) => typeof f[k] === "string" && (f[k] as string).trim() !== "";
  if (has("name") || has("full_name") || has("number") || has("reference") || has("code")) return recordName(f, label);
  const draft = typeof f.status === "string" && f.status === "draft";
  const base = recordName(f, draft ? `Draft ${label.toLowerCase()}` : label);
  if (!externalId || externalId.length > 12 || !provider) return base;
  const [head, ...rest] = base.split(" · ");
  // Check B4 n12: "ID 300 in QuickBooks Online", not "QuickBooks Online 300" (read like a product name).
  return [head, `ID ${externalId} in ${provider}`, ...rest].join(" · ");
}

/** App reasons may name fields by key ("... (balance_cents, status)."): show their labels instead. */
export function plainKeptReason(reason: string, type: Pick<RecordTypeInfo, "fields"> | undefined): string {
  return reason.replace(/\(([a-z0-9_, ]+)\)/g, (_m, keys: string) =>
    `(${keys.split(",").map((k) => k.trim()).map((k) => type?.fields.find((f) => f.key === k)?.label ?? k.replace(/_cents$/, "").replace(/_/g, " ")).join(", ")})`);
}

/* ───────────────────────────── conflicts ───────────────────────────── */

/** Open differences per kind of record -> the number this person may see: only kinds they can read (the same filter
 * the review list applies). Used by the nav badge, the home approval and the connection page, so all three agree. */
export function visibleConflictCount(rows: readonly { record_ref: string; n: number }[], types: readonly { ref: string }[]): number {
  const readable = new Set(types.map((t) => t.ref));
  return rows.reduce((sum, r) => sum + (readable.has(r.record_ref) ? r.n : 0), 0);
}

export interface ConflictView { id: string; connectionId: string | null; source: string; recordRef: string; recordLabel: string; recordId: string;
  /** The record's name and page from its app (null when the app cannot show it). */
  recordName: string | null; recordHref: string | null; field: string; fieldLabel: string; one: RecordFieldValue; incoming: RecordFieldValue; createdAt: string }

export async function listConflicts(ctx: ModuleContext, opts: { connectionId?: string; limit?: number } = {}): Promise<ConflictView[]> {
  ctx.requirePermission(P.view);
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 200);
  const [rows, types, conns] = await Promise.all([
    ctx.db.tx((sql) => sql<{ id: string; connection_id: string | null; record_ref: string; record_id: string; field: string; one_value: RecordFieldValue; incoming_value: RecordFieldValue; created_at: string }>`
      select id, connection_id, record_ref, record_id, field, one_value, incoming_value, created_at from one_integrations.conflicts
       where workspace_id = one.current_workspace_id() and status = 'open' and (${opts.connectionId ?? null}::uuid is null or connection_id = ${opts.connectionId ?? null}::uuid)
       order by created_at desc limit ${limit}`),
    ctx.records.types(), ctx.connections.list(),
  ]);
  const readable = new Set(types.map((t) => t.ref));
  const visible = rows.filter((r) => readable.has(r.record_ref as RecordRef));
  const cards = new Map<string, { title: string; url: string } | null>();
  for (const r of visible) {
    const k = `${r.record_ref}:${r.record_id}`;
    if (cards.has(k) || cards.size >= 60) continue;
    const [module, entity] = r.record_ref.split(".");
    try {
      const res = await ctx.modules.resolveEntity({ module: module as never, entity: entity!, id: r.record_id });
      cards.set(k, res.found ? { title: res.card.title, url: res.card.url } : null);
    } catch { cards.set(k, null); }
  }
  return visible.map((r) => {
    const card = cards.get(`${r.record_ref}:${r.record_id}`) ?? null;
    const t = types.find((x) => x.ref === r.record_ref)!;
    const conn = conns.find((c) => c.id === r.connection_id);
    return {
      id: r.id, connectionId: r.connection_id, source: conn ? `${providerName(conn.provider)}${conn.label && conn.label !== providerName(conn.provider) ? ` (${conn.label})` : ""}` : "A file import",
      recordRef: r.record_ref, recordLabel: t.label, recordId: r.record_id, recordName: card?.title ?? null, recordHref: card?.url ?? null, field: r.field, fieldLabel: r.field === "_lines" ? "Line items" : t.fields.find((f) => f.key === r.field)?.label ?? r.field,
      one: r.one_value, incoming: r.incoming_value, createdAt: isoOf(r.created_at),
    };
  });
}

/** keep_one: One's value stays; take_incoming: write the incoming value through the owning app. Either way the
 * incoming value becomes the new baseline, so the same difference is not asked again. */
export async function resolveConflict(ctx: ModuleContext, id: string, choice: "keep_one" | "take_incoming"): Promise<{ ok: true }> {
  ctx.requirePermission(P.manage);
  if (choice !== "keep_one" && choice !== "take_incoming") throw bad("Unknown choice.");
  const [c] = await ctx.db.tx((sql) => sql<{ id: string; connection_id: string | null; record_ref: string; record_id: string; external_id: string | null; field: string; incoming_value: RecordFieldValue }>`
    select id, connection_id, record_ref, record_id, external_id, field, incoming_value from one_integrations.conflicts
     where workspace_id = one.current_workspace_id() and id = ${id} and status = 'open'`);
  if (!c) throw notFound("This difference was already settled.");
  // Line items are compared as one value with placeholder text (checker M8): never write it as data.
  const lines = c.field === "_lines";
  if (lines && choice === "take_incoming") throw bad("Line items cannot be copied over one by one. Keep One's lines, or edit the document in One to match.");
  await ctx.db.tx(async (sql) => {
    if (choice === "take_incoming") {
      const res = await ctx.records.upsert(c.record_ref as RecordRef, {
        source: { provider: "integrations", connectionId: c.connection_id, kind: c.connection_id ? "sync" : "import" },
        rows: [{ key: `conflict:${c.id}`, id: c.record_id, fields: { [c.field]: c.incoming_value } }], mode: "update_only", conflictPolicy: "take_incoming",
      });
      const r = res.results[0];
      if (!r || r.status === "error" || r.status === "skipped" || r.status === "conflict") throw bad(r?.message ?? "The app did not accept this value.");
    }
    if (c.connection_id && c.external_id && !lines) {
      await sql`update one_integrations.record_links set last_values = jsonb_set(last_values, ${[c.field]}::text[], coalesce(${sql.json(c.incoming_value)}::jsonb, 'null'::jsonb)), updated_at = clock_timestamp()
        where workspace_id = one.current_workspace_id() and connection_id = ${c.connection_id} and record_id = ${c.record_id} and external_id = ${c.external_id}`;
    }
    await sql`update one_integrations.conflicts set status = ${choice === "keep_one" ? "kept_one" : "took_incoming"}, resolved_by = one.current_principal_id(), resolved_at = now()
      where workspace_id = one.current_workspace_id() and id = ${c.id}`;
  });
  await ctx.audit.log({ action: "integrations.conflict.resolved", targetType: "conflict", targetId: c.id, data: { choice, recordRef: c.record_ref, field: c.field } });
  return { ok: true };
}

/* ───────────────────────────── files ───────────────────────────── */

export interface ImportTypeView { ref: string; label: string; pluralLabel: string; app: string; fields: RecordTypeInfo["fields"]; importOptions: NonNullable<RecordTypeInfo["importOptions"]> }

export async function importableTypes(ctx: ModuleContext, purpose: "import" | "export"): Promise<ImportTypeView[]> {
  ctx.requirePermission(purpose === "import" ? P.import : P.export);
  return (await ctx.records.types()).filter((t) => (purpose === "import" ? t.canImport : t.canExport))
    .map((t) => ({ ref: t.ref, label: t.label, pluralLabel: t.pluralLabel, app: appName(t.module), fields: t.fields, importOptions: t.importOptions ?? [] }));
}

async function typeOf(ctx: ModuleContext, ref: string, purpose: "import" | "export"): Promise<RecordTypeInfo> {
  const t = (await ctx.records.types()).find((x) => x.ref === ref);
  if (!t || !(purpose === "import" ? t.canImport : t.canExport)) throw bad(purpose === "import" ? "You cannot import this kind of record. Ask an admin for access." : "You cannot download this kind of record.");
  return t;
}

export interface ImportSession { id: string; fileName: string; recordRef: string; sheets: string[]; sheet: string | null; header: string[]; totalRows: number; preview: ImportPreview; mapping: Record<string, string | null>; options: Record<string, RecordFieldValue>; dayFirst: boolean; status: string }

interface ImportRow { id: string; record_ref: string; file_id: string | null; parsed_file_id?: string | null; session?: ImportSession | null; file_name: string; sheet: string | null; status: string; mapping: Record<string, string | null>; options: { dayFirst?: boolean; values?: Record<string, RecordFieldValue>; mode?: string }; counts: Record<string, number>; created_ids: string[]; created_by: string | null; error_file_id: string | null; total_rows: number;
  /** 0007 (B3 n9): the result page's names and line messages. */
  detail?: { saved?: ImportOutcomeSaved[]; problems?: { row: number; message: string; fix?: boolean }[] } }
type ImportOutcomeSaved = { row: number; name: string; status: "created" | "updated" };

async function loadImport(ctx: ModuleContext, id: string): Promise<{ row: ImportRow; file: ParsedFile; type: RecordTypeInfo }> {
  // An import cut off mid-run (server time limit) never reaches its catch block (checker M10): after 15 minutes it is failed.
  await ctx.db.tx((sql) => sql`update one_integrations.imports set status = 'failed', finished_at = now()
    where workspace_id = one.current_workspace_id() and id = ${id} and status = 'running' and created_at < now() - interval '15 minutes'`);
  const row = await importRow(ctx, id);
  return { row, file: await parsedOf(ctx, row), type: await typeOf(ctx, row.record_ref, "import") };
}

async function importRow(ctx: ModuleContext, id: string): Promise<ImportRow> {
  const [row] = await ctx.db.tx((sql) => sql<ImportRow>`select id, record_ref, file_id, file_name, sheet, status, mapping, options, counts, created_ids, created_by, error_file_id, total_rows, detail, parsed_file_id, session
    from one_integrations.imports where workspace_id = one.current_workspace_id() and id = ${id}`);
  if (!row) throw notFound("This import no longer exists.");
  if (row.created_by && row.created_by !== ctx.principal.id && !ctx.can(P.manage)) throw new HttpError(403, "Only the person who started this import can continue it.");
  return row;
}

/** The import's rows: the kept parse when there is one (parse once), else the upload parsed again. */
async function parsedOf(ctx: ModuleContext, row: ImportRow): Promise<ParsedFile> {
  const kept = row.parsed_file_id ? await ctx.files.get(row.parsed_file_id) : null;
  const file = kept ? unpackParsed(kept.data) : null;
  if (file) return file;
  const stored = row.file_id ? await ctx.files.get(row.file_id) : null;
  if (!stored) throw notFound("The uploaded file is gone. Upload it again.");
  try { return parseUpload(stored.data, row.sheet ? { sheet: row.sheet } : {}); } catch (e) { if (e instanceof TabularError) throw bad(e.message); throw e; }
}

/**
 * Keep the parsed rows as a private file (same access as the upload), gzipped. When even that is over the file size
 * limit, nothing is kept and the import reads the upload again (bounded by the parser limits): never an error.
 */
/** = @one/contract MAX_FILE_BYTES (core's per-file limit); a value import of the contract breaks the unit-test loader. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;
async function keepParsed(ctx: ModuleContext, file: ParsedFile, name: string): Promise<{ id: string } | null> {
  const data = packParsed(file);
  if (data.length > MAX_FILE_BYTES) return null;
  try { return await ctx.files.put({ name: `${name.replace(/\.(csv|xlsx)$/i, "")}-parsed.json.gz`, contentType: "application/gzip", data, permission: P.import, visibleTo: [ctx.principal.id] }); } catch { return null; }
}

/** Save the preview the person sees, so opening the import again does not rebuild it. */
async function keepSession(ctx: ModuleContext, id: string, session: ImportSession): Promise<void> {
  await ctx.db.tx((sql) => sql`update one_integrations.imports set session = ${sql.json(session as never)} where workspace_id = one.current_workspace_id() and id = ${id}`);
}

/**
 * Opening an import shows the kept preview (no re-parse per GET); imports from before 0008 are parsed once
 * here and their preview kept. The record type is still checked, so access follows the person's current rights.
 */
async function openImport(ctx: ModuleContext, id: string): Promise<{ row: ImportRow; session: ImportSession }> {
  const { row, file, type } = await (async () => {
    await ctx.db.tx((sql) => sql`update one_integrations.imports set status = 'failed', finished_at = now()
      where workspace_id = one.current_workspace_id() and id = ${id} and status = 'running' and created_at < now() - interval '15 minutes'`);
    const r = await importRow(ctx, id);
    const t = await typeOf(ctx, r.record_ref, "import");
    return { row: r, file: r.session ? null : await parsedOf(ctx, r), type: t };
  })();
  if (row.session) return { row, session: { ...row.session, id: row.id, status: row.status } };
  const session = sessionOf(row, file!, type);
  await keepSession(ctx, id, session);
  return { row, session };
}

function sessionOf(row: ImportRow, file: ParsedFile, type: RecordTypeInfo, mapping?: Record<string, string | null>): ImportSession {
  const values = row.options.values ?? {};
  const preview = previewImport(file, type, mapping ?? (Object.keys(row.mapping).length ? row.mapping : undefined), { ...(row.options.dayFirst !== undefined ? { dayFirst: row.options.dayFirst } : {}), options: values });
  const map = mapping ?? (Object.keys(row.mapping).length ? row.mapping : Object.fromEntries(preview.guesses.map((g) => [g.column, g.field])));
  return { id: row.id, fileName: row.file_name, recordRef: row.record_ref, sheets: file.sheets, sheet: file.sheet, header: file.header, totalRows: file.records.length, preview, mapping: map, options: values, dayFirst: preview.dayFirst, status: row.status };
}

/** Upload: bytes + file name + destination type. Stored privately (only importers can download it again). */
export async function startImport(ctx: ModuleContext, input: { recordRef: string; fileName: string; bytes: Uint8Array }): Promise<ImportSession> {
  ctx.requirePermission(P.import);
  const type = await typeOf(ctx, input.recordRef, "import");
  const name = input.fileName.replace(/[\\/\u0000-\u001f]/g, "").slice(0, 200) || "import.csv";
  let file: ParsedFile;
  try { file = parseUpload(input.bytes); } catch (e) { if (e instanceof TabularError) throw bad(e.message); throw e; }
  const stored = await ctx.files.put({ name, contentType: /\.xlsx$/i.test(name) ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "text/csv", data: input.bytes, permission: P.import, visibleTo: [ctx.principal.id] });
  const parsed = await keepParsed(ctx, file, name);
  const [row] = await ctx.db.tx((sql) => sql<ImportRow>`insert into one_integrations.imports (workspace_id, record_ref, file_id, parsed_file_id, file_name, sheet, total_rows)
    values (one.current_workspace_id(), ${type.ref}, ${stored.id}, ${parsed?.id ?? null}, ${name}, ${file.sheet}, ${file.records.length})
    returning id, record_ref, file_id, file_name, sheet, status, mapping, options, counts, created_ids, created_by, error_file_id, total_rows`);
  const session = sessionOf(row!, file, type);
  await keepSession(ctx, row!.id, session);
  return session;
}

export async function getImport(ctx: ModuleContext, id: string): Promise<ImportSession & { result: { counts: Record<string, number>; errorFileUrl: string | null; canUndo: boolean; saved: ImportOutcomeSaved[]; problems: { row: number; message: string; fix?: boolean }[] } | null }> {
  ctx.requirePermission(P.import);
  const { row, session } = await openImport(ctx, id);
  const done = row.status === "done" || row.status === "undone" || row.status === "failed";
  return { ...session, result: done ? { counts: row.counts, errorFileUrl: row.error_file_id ? ctx.files.url(row.error_file_id) : null, canUndo: row.status === "done" && row.created_ids.length > 0,
    // check B3 n9: reopened, the result shows the same names and line messages as straight after the import
    saved: row.detail?.saved ?? [], problems: row.detail?.problems ?? [] } : null };
}

export interface ImportSettings { sheet?: string; mapping?: Record<string, string | null>; dayFirst?: boolean; options?: Record<string, RecordFieldValue> }

function cleanMapping(header: string[], type: RecordTypeInfo, m: Record<string, string | null>): Record<string, string | null> {
  const writable = new Set(type.fields.filter((f) => !f.readOnly).map((f) => f.key));
  const out: Record<string, string | null> = {};
  const used = new Set<string>();
  for (const col of header) {
    const f = m[col];
    if (f && writable.has(f)) {
      if (used.has(f)) throw bad(`Two columns go to "${type.fields.find((x) => x.key === f)?.label ?? f}". Choose one of them.`);
      used.add(f); out[col] = f;
    } else out[col] = null;
  }
  return out;
}

/** Save choices and return the fresh preview (also used for sheet switch). */
export async function updateImport(ctx: ModuleContext, id: string, s: ImportSettings): Promise<ImportSession> {
  ctx.requirePermission(P.import);
  const { row, file: kept, type } = await loadImport(ctx, id);
  if (row.status !== "mapping" && row.status !== "previewed") throw bad("This import already ran.");
  let sheet = row.sheet, file = kept, parsedId = row.parsed_file_id ?? null;
  if (s.sheet !== undefined && s.sheet !== row.sheet) {
    // Another sheet: the only change that reads the upload again; its rows replace the kept ones.
    sheet = s.sheet;
    const stored = row.file_id ? await ctx.files.get(row.file_id) : null;
    if (!stored) throw notFound("The uploaded file is gone. Upload it again.");
    try { file = parseUpload(stored.data, sheet ? { sheet } : {}); } catch (e) { if (e instanceof TabularError) throw bad(e.message); throw e; }
    const next = await keepParsed(ctx, file, row.file_name);
    if (parsedId) await ctx.files.remove(parsedId).catch(() => undefined);
    parsedId = next?.id ?? null;
  }
  const mapping = s.mapping ? cleanMapping(file.header, type, s.mapping) : (sheet !== row.sheet ? {} : row.mapping);
  const options = { ...row.options, ...(s.dayFirst !== undefined ? { dayFirst: !!s.dayFirst } : {}), values: s.options !== undefined ? cleanOptions(type.importOptions ?? [], s.options) : row.options.values ?? {} };
  const [next] = await ctx.db.tx((sql) => sql<ImportRow>`update one_integrations.imports set sheet = ${file.sheet}, mapping = ${sql.json(mapping)}, options = ${sql.json(options)},
      total_rows = ${file.records.length}, status = 'previewed', parsed_file_id = ${parsedId}
    where workspace_id = one.current_workspace_id() and id = ${id}
    returning id, record_ref, file_id, file_name, sheet, status, mapping, options, counts, created_ids, created_by, error_file_id, total_rows`);
  const session = sessionOf(next!, file, type);
  await keepSession(ctx, id, session);
  return session;
}

/** Dry run (nothing saved) or the real import. */
export async function runImportNow(ctx: ModuleContext, id: string, opts: { dryRun: boolean; mode?: "create_or_update" | "create_only" | "update_only" }): Promise<{ counts: Record<string, number>; problems: { row: number; message: string }[]; errorFileUrl: string | null; canUndo?: boolean; saved: { row: number; name: string; status: "created" | "updated" }[] }> {
  ctx.requirePermission(P.import);
  const { row, file, type } = await loadImport(ctx, id);
  if (row.status !== "mapping" && row.status !== "previewed") throw bad("This import already ran.");
  const s = sessionOf(row, file, type);
  if (s.preview.missingRequired.length) throw bad(`Choose a column for: ${s.preview.missingRequired.join(", ")}.`);
  if (s.preview.missingOptions.length) throw bad(`Choose ${s.preview.missingOptions.join(", ")} before importing.`);
  if (!Object.values(s.mapping).some(Boolean)) throw bad("Match at least one column to a field.");
  const mode = opts.mode ?? "create_or_update";
  if (opts.dryRun) {
    const out = await runImport(ctx.records, file, type, s.mapping, { dryRun: true, dayFirst: s.dayFirst, mode, options: s.options });
    return { counts: out.counts, problems: out.problems.slice(0, 50), errorFileUrl: null, saved: out.saved };
  }
  const [claimed] = await ctx.db.tx((sql) => sql<{ id: string }>`update one_integrations.imports set status = 'running'
    where workspace_id = one.current_workspace_id() and id = ${id} and status in ('mapping', 'previewed') returning id`);
  if (!claimed) throw bad("This import is already running.");
  try {
    const out = await runImport(ctx.records, file, type, s.mapping, { dayFirst: s.dayFirst, mode, options: s.options });
    let errorFileId: string | null = null;
    if (hasRowsToFix(out.problems)) {
      const f = await ctx.files.put({ name: `${row.file_name.replace(/\.(csv|xlsx)$/i, "")}-problems.csv`, contentType: "text/csv", data: new TextEncoder().encode(errorsCsv(file, out.problems)), permission: P.import, visibleTo: [ctx.principal.id] });
      errorFileId = f.id;
    }
    await ctx.db.tx((sql) => sql`update one_integrations.imports set status = 'done', parsed_file_id = null, counts = ${sql.json(out.counts)}, created_ids = ${out.createdIds.slice(0, 50_000)},
        detail = ${sql.json({ saved: out.saved.slice(0, 50), problems: out.problems.slice(0, 50) })}, error_file_id = ${errorFileId}, options = ${sql.json({ ...row.options, mode })}, finished_at = now()
      where workspace_id = one.current_workspace_id() and id = ${id}`);
    await ctx.audit.log({ action: "integrations.import.completed", targetType: "import", targetId: id, data: { recordRef: type.ref, counts: out.counts } });
    // The kept parse is only needed until the import runs; the result page reads the saved preview and detail.
    if (row.parsed_file_id) await ctx.files.remove(row.parsed_file_id).catch(() => undefined);
    return { counts: out.counts, problems: out.problems.slice(0, 50), errorFileUrl: errorFileId ? ctx.files.url(errorFileId) : null, canUndo: out.createdIds.length > 0, saved: out.saved };
  } catch (e) {
    await ctx.db.tx((sql) => sql`update one_integrations.imports set status = 'failed', parsed_file_id = null, finished_at = now() where workspace_id = one.current_workspace_id() and id = ${id}`);
    if (row.parsed_file_id) await ctx.files.remove(row.parsed_file_id).catch(() => undefined);
    if (e instanceof TabularError) throw bad(e.message);
    throw e;
  }
}

/** Undo an import: remove the records it created (the app keeps those edited since). */
export async function undoImport(ctx: ModuleContext, id: string): Promise<{ removed: number; kept: { reason: string; count: number }[] }> {
  ctx.requirePermission(P.import);
  const [row] = await ctx.db.tx((sql) => sql<ImportRow & { finished_at: string }>`select id, record_ref, created_ids, created_by, status, finished_at from one_integrations.imports
    where workspace_id = one.current_workspace_id() and id = ${id}`);
  if (!row) throw notFound("This import no longer exists.");
  if (row.created_by && row.created_by !== ctx.principal.id && !ctx.can(P.manage)) throw new HttpError(403, "Only the person who ran this import or an admin can undo it.");
  if (row.status !== "done") throw bad("Only a finished import can be undone.");
  const importedAt = new Date(row.finished_at).toISOString();
  let removed = 0;
  const kept = new Map<string, number>();
  for (let i = 0; i < row.created_ids.length; i += 200) {
    const ids = row.created_ids.slice(i, i + 200);
    const out = await ctx.records.removeImported(row.record_ref as RecordRef, { ids, items: ids.map((x) => ({ id: x, importedAt })) });
    removed += out.removed.length;
    for (const k of out.kept) kept.set(k.reason, (kept.get(k.reason) ?? 0) + 1);
  }
  await ctx.db.tx((sql) => sql`update one_integrations.imports set status = 'undone' where workspace_id = one.current_workspace_id() and id = ${id}`);
  await ctx.audit.log({ action: "integrations.import.undone", targetType: "import", targetId: id, data: { removed } });
  return { removed, kept: [...kept.entries()].map(([reason, count]) => ({ reason, count })) };
}

export async function recentImports(ctx: ModuleContext): Promise<{ id: string; fileName: string; recordRef: string; status: string; counts: Record<string, number>; createdAt: string; mine: boolean }[]> {
  ctx.requirePermission(P.import);
  const rows = await ctx.db.tx((sql) => sql<{ id: string; file_name: string; record_ref: string; status: string; counts: Record<string, number>; created_at: string; created_by: string | null }>`
    select id, file_name, record_ref, status, counts, created_at, created_by from one_integrations.imports
     where workspace_id = one.current_workspace_id() and (created_by = one.current_principal_id() or ${ctx.can(P.manage)})
     order by created_at desc limit 20`);
  return rows.map((r) => ({ id: r.id, fileName: r.file_name, recordRef: r.record_ref, status: r.status, counts: r.counts, createdAt: isoOf(r.created_at), mine: r.created_by === ctx.principal.id }));
}

export async function exportFile(ctx: ModuleContext, ref: string, format: ExportFormat, columns?: string[]) {
  ctx.requirePermission(P.export);
  const type = await typeOf(ctx, ref, "export");
  if (format !== "csv" && format !== "xlsx") throw bad("Choose CSV or Excel.");
  const out = await exportRecords(ctx.records, type, format, { columns });
  await ctx.audit.log({ action: "integrations.export.downloaded", targetType: "record_type", targetId: ref, data: { format, rows: out.rows } });
  return out;
}

/* ───────────────────────────── webhooks ───────────────────────────── */

export interface EndpointView { id: string; url: string; description: string | null; events: string[]; enabled: boolean; disabledReason: string | null; failingSince: string | null; createdAt: string; recent: { status: string; code: number | null; at: string; eventType: string }[] }

export async function listEndpoints(ctx: ModuleContext): Promise<EndpointView[]> {
  ctx.requirePermission(P.manage);
  const [eps, dels] = await ctx.db.tx(async (sql) => [
    await sql<{ id: string; url: string; description: string | null; events: string[]; enabled: boolean; disabled_reason: string | null; failing_since: string | null; created_at: string }>`
      select id, url, description, events, enabled, disabled_reason, failing_since, created_at from one_integrations.webhook_endpoints where workspace_id = one.current_workspace_id() order by created_at`,
    await sql<{ endpoint_id: string; status: string; response_code: number | null; created_at: string; event_type: string }>`
      select endpoint_id, status, response_code, created_at, event_type from (
        select d.*, row_number() over (partition by endpoint_id order by created_at desc) as rn from one_integrations.webhook_deliveries d where workspace_id = one.current_workspace_id()) x
       where rn <= 5`,
  ] as const);
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : (v as string | null));
  return eps.map((e) => ({ id: e.id, url: e.url, description: e.description, events: e.events, enabled: e.enabled, disabledReason: e.disabled_reason, failingSince: iso(e.failing_since), createdAt: iso(e.created_at)!,
    recent: dels.filter((d) => d.endpoint_id === e.id).map((d) => ({ status: d.status, code: d.response_code, at: iso(d.created_at)!, eventType: d.event_type })) }));
}

const newSecret = () => `whsec_${randomBytes(24).toString("base64url")}`;

/** Create an endpoint; the signing secret is returned ONCE here and never again. */
export async function createEndpoint(ctx: ModuleContext, input: { url: string; description?: string; events: string[] }): Promise<{ id: string; secret: string }> {
  ctx.requirePermission(P.manage);
  const v = validateEndpointUrl(input.url ?? "");
  if (!v.ok) throw bad(v.message);
  // Never send One's events back into One (checker M5): a loop through a receiving address would never stop.
  if (pointsAtOne(v.url, [publicApiHref(ctx), process.env.ONE_APP_URL, process.env.ONE_SITES_HOST])) throw bad("This address is One itself. Use the address of the tool that should receive the events.");
  const known = new Set(WEBHOOK_EVENTS.map((e) => e.type));
  const events = [...new Set(input.events ?? [])].filter((e) => known.has(e));
  if (events.length === 0) throw bad("Pick at least one event to send.");
  const count = await ctx.db.tx((sql) => sql<{ n: number }>`select count(*)::int as n from one_integrations.webhook_endpoints where workspace_id = one.current_workspace_id()`);
  if ((count[0]?.n ?? 0) >= 20) throw bad("A workspace can have up to 20 webhook addresses. Remove one first.");
  const secret = newSecret();
  const conn = await ctx.connections.create({ provider: "webhooks", label: `Signing secret for ${v.host}`, authKind: "webhook_secret", secret: { secret }, meta: { host: v.host }, allowedHosts: [v.host] });
  const [row] = await ctx.db.tx((sql) => sql<{ id: string }>`insert into one_integrations.webhook_endpoints (workspace_id, url, description, events, secret_connection_id)
    values (one.current_workspace_id(), ${v.url}, ${(input.description ?? "").trim().slice(0, 200) || null}, ${events}, ${conn.id}) returning id`);
  await ctx.audit.log({ action: "integrations.webhook.created", targetType: "webhook_endpoint", targetId: row!.id, data: { host: v.host, events } });
  return { id: row!.id, secret };
}

export async function updateEndpoint(ctx: ModuleContext, id: string, patch: { enabled?: boolean; events?: string[]; description?: string }): Promise<{ ok: true }> {
  ctx.requirePermission(P.manage);
  const known = new Set(WEBHOOK_EVENTS.map((e) => e.type));
  const events = patch.events ? [...new Set(patch.events)].filter((e) => known.has(e)) : null;
  if (events && events.length === 0) throw bad("Pick at least one event to send.");
  const r = await ctx.db.tx((sql) => sql<{ id: string }>`update one_integrations.webhook_endpoints set
      enabled = coalesce(${patch.enabled ?? null}::boolean, enabled), events = coalesce(${events}::text[], events),
      description = case when ${patch.description !== undefined} then ${(patch.description ?? "").trim().slice(0, 200) || null} else description end,
      disabled_reason = case when ${patch.enabled === true} then null else disabled_reason end,
      failing_since = case when ${patch.enabled === true} then null else failing_since end
    where workspace_id = one.current_workspace_id() and id = ${id} returning id`);
  if (!r[0]) throw notFound();
  await ctx.audit.log({ action: "integrations.webhook.updated", targetType: "webhook_endpoint", targetId: id, data: { enabled: patch.enabled, events } });
  return { ok: true };
}

/** New secret (shown once). The old one stops working at once: update the receiver right after. */
export async function rotateEndpointSecret(ctx: ModuleContext, id: string): Promise<{ secret: string }> {
  ctx.requirePermission(P.manage);
  const [e] = await ctx.db.tx((sql) => sql<{ secret_connection_id: string }>`select secret_connection_id from one_integrations.webhook_endpoints where workspace_id = one.current_workspace_id() and id = ${id}`);
  if (!e) throw notFound();
  const secret = newSecret();
  await ctx.connections.updateSecret(e.secret_connection_id, { secret });
  await ctx.audit.log({ action: "integrations.webhook.secret_rotated", targetType: "webhook_endpoint", targetId: id });
  return { secret };
}

export async function deleteEndpoint(ctx: ModuleContext, id: string): Promise<{ ok: true }> {
  ctx.requirePermission(P.manage);
  const [e] = await ctx.db.tx((sql) => sql<{ secret_connection_id: string }>`delete from one_integrations.webhook_endpoints where workspace_id = one.current_workspace_id() and id = ${id} returning secret_connection_id`);
  if (!e) throw notFound();
  await ctx.connections.remove(e.secret_connection_id).catch(() => undefined);
  await ctx.audit.log({ action: "integrations.webhook.deleted", targetType: "webhook_endpoint", targetId: id });
  return { ok: true };
}

/** Inbound address for a connection (Stripe / Twilio events) or a generic one. URL token shown once. */
export async function createInboundHook(ctx: ModuleContext, input: { connectionId?: string | null; scheme: VerifyScheme; signingSecret?: string; recordRef?: string | null; label?: string; options?: Record<string, RecordFieldValue> }): Promise<{ id: string; url: string }> {
  ctx.requirePermission(P.manage);
  let recordRef: string | null = null;
  let options: Record<string, RecordFieldValue> = {};
  if (!input.connectionId) {
    if (!input.recordRef) throw bad("Choose what kind of records this address receives.");
    const t = await typeOf(ctx, input.recordRef, "import");
    recordRef = t.ref;
    // Check A M2: the record type's list-level choices (e.g. email permission) are made here, once, like an import.
    options = cleanOptions(t.importOptions ?? [], input.options ?? {});
    const missing = (t.importOptions ?? []).find((o) => o.required && (options[o.key] === undefined || options[o.key] === ""));
    if (missing) throw bad(`Choose ${missing.label.toLowerCase()} for this address.`);
  }
  const schemes: VerifyScheme[] = ["stripe", "twilio", "svix", "one_hmac", "token_only"];
  if (!schemes.includes(input.scheme)) throw bad("Unknown signature type.");
  // Twilio signs no timestamp or event id, so a copied request could add the same records again forever.
  if (recordRef && input.scheme === "twilio") throw bad("Addresses that add records need a shared secret or Svix signing. Twilio signing cannot be used here.");
  let verifyConnId: string | null = null, verifyKey = "secret";
  if (input.connectionId) {
    const c = await getProviderConnection(ctx, input.connectionId);
    const want = c.provider === "stripe" ? "stripe" : c.provider === "twilio" ? "twilio" : null;
    if (!want || input.scheme !== want) throw bad("This service does not send updates this way.");
    if (input.scheme === "twilio") {
      // Twilio signs with the account's Auth Token, already in the vault under this connection ("auth_token").
      verifyConnId = c.id; verifyKey = "auth_token";
    }
  }
  // Stripe shows the signing secret only after the address exists: create first, add the secret with setInboundSecret.
  const later = input.scheme === "stripe" && !!input.connectionId && !(input.signingSecret ?? "").trim();
  if (input.scheme !== "token_only" && !verifyConnId && !later) {
    const s = (input.signingSecret ?? "").trim();
    if (s.length < 16 || s.length > 300) throw bad("Paste the signing secret the sending service shows (for Stripe it starts with whsec_).");
    const sc = await ctx.connections.create({ provider: "webhooks", label: "Inbound signing secret", authKind: "webhook_secret", secret: { secret: s }, meta: { scheme: input.scheme }, allowedHosts: [] });
    verifyConnId = sc.id;
  }
  const token = randomBytes(32).toString("base64url");
  const [row] = await ctx.db.tx(async (sql) => {
    if (input.connectionId) {
      const olds = await sql<{ verify_connection_id: string | null }>`update one_integrations.inbound_hooks set enabled = false
        where workspace_id = one.current_workspace_id() and connection_id = ${input.connectionId} and enabled returning verify_connection_id`;
      for (const o of olds) if (o.verify_connection_id && o.verify_connection_id !== input.connectionId) await ctx.connections.remove(o.verify_connection_id).catch(() => undefined);
    }
    return sql<{ id: string }>`insert into one_integrations.inbound_hooks (workspace_id, connection_id, verify_connection_id, verify_key, token_sha256, verify_scheme, record_ref, options)
      values (one.current_workspace_id(), ${input.connectionId ?? null}, ${verifyConnId}, ${verifyKey}, ${tokenHash(token)}, ${input.scheme}, ${recordRef}, ${sql.json(options as never)}) returning id`;
  });
  await ctx.audit.log({ action: "integrations.inbound_hook.created", targetType: "inbound_hook", targetId: row!.id, data: { scheme: input.scheme } });
  return { id: row!.id, url: publicApiHref(ctx, "hooks", token) };
}

/** Second step for Stripe: paste the whsec_ secret Stripe shows after the address was added there. */
export async function setInboundSecret(ctx: ModuleContext, connectionId: string, signingSecret: string): Promise<{ ok: true }> {
  ctx.requirePermission(P.manage);
  await getProviderConnection(ctx, connectionId);
  const s = (signingSecret ?? "").trim();
  if (!/^whsec_[A-Za-z0-9+/=_-]{16,200}$/.test(s)) throw bad("Paste the signing secret from Stripe. It starts with whsec_.");
  const [hook] = await ctx.db.tx((sql) => sql<{ id: string; verify_connection_id: string | null }>`select id, verify_connection_id from one_integrations.inbound_hooks
    where workspace_id = one.current_workspace_id() and connection_id = ${connectionId} and enabled order by created_at desc limit 1`);
  if (!hook) throw notFound("Create the receiving address first.");
  const c0 = await ctx.connections.get(connectionId);
  if (c0?.provider !== "stripe") throw bad("Only Stripe needs a signing secret here.");
  const old = hook.verify_connection_id;
  const sc = await ctx.connections.create({ provider: "webhooks", label: "Inbound signing secret", authKind: "webhook_secret", secret: { secret: s }, meta: { scheme: "stripe" }, allowedHosts: [] });
  await ctx.db.tx((sql) => sql`update one_integrations.inbound_hooks set verify_connection_id = ${sc.id}, verify_key = 'secret' where workspace_id = one.current_workspace_id() and id = ${hook.id}`);
  if (old && old !== connectionId) await ctx.connections.remove(old).catch(() => undefined);
  await ctx.audit.log({ action: "integrations.inbound_hook.secret_set", targetType: "inbound_hook", targetId: hook.id });
  return { ok: true };
}

export interface InboundHookView { id: string; scheme: VerifyScheme; recordRef: string | null; recordLabel: string | null; enabled: boolean; lastReceivedAt: string | null; rejectedCount: number; createdAt: string }

/** Generic receiving addresses (not tied to a connection). The address itself is never shown again. */
export async function listInboundHooks(ctx: ModuleContext): Promise<InboundHookView[]> {
  ctx.requirePermission(P.manage);
  const [rows, types] = await Promise.all([
    ctx.db.tx((sql) => sql<{ id: string; verify_scheme: VerifyScheme; record_ref: string | null; enabled: boolean; last_received_at: string | null; rejected_count: number; created_at: string }>`
      select id, verify_scheme, record_ref, enabled, last_received_at, rejected_count, created_at from one_integrations.inbound_hooks
       where workspace_id = one.current_workspace_id() and connection_id is null order by created_at desc limit 50`),
    ctx.records.types(),
  ]);
  return rows.map((r) => ({ id: r.id, scheme: r.verify_scheme, recordRef: r.record_ref, recordLabel: (() => { const t = types.find((x) => x.ref === r.record_ref); return t ? typeName(t.ref, t.pluralLabel) : null; })(), enabled: r.enabled,
    lastReceivedAt: r.last_received_at ? isoOf(r.last_received_at) : null, rejectedCount: r.rejected_count, createdAt: isoOf(r.created_at) }));
}

export async function deleteInboundHook(ctx: ModuleContext, id: string): Promise<{ ok: true }> {
  ctx.requirePermission(P.manage);
  const [h] = await ctx.db.tx((sql) => sql<{ verify_connection_id: string | null; connection_id: string | null }>`delete from one_integrations.inbound_hooks
    where workspace_id = one.current_workspace_id() and id = ${id} returning verify_connection_id, connection_id`);
  if (!h) throw notFound();
  if (h.verify_connection_id && h.verify_connection_id !== h.connection_id) await ctx.connections.remove(h.verify_connection_id).catch(() => undefined);
  await ctx.audit.log({ action: "integrations.inbound_hook.deleted", targetType: "inbound_hook", targetId: id });
  return { ok: true };
}
