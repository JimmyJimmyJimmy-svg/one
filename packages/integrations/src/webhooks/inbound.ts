/**
 * Inbound webhooks: POST /api/public/<ws>/integrations/hooks/<token>. The token (random, shown once) finds the hook
 * by sha256; the provider's signature is checked with ctx.connections.hmac so the signing secret never leaves core.
 * A verified call triggers a sync of the hook's connection (the payload itself is not trusted as data: the sync
 * re-reads from the provider). Unverified calls get 401 and are counted.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { ModuleContext, RecordFieldValue, RecordRef } from "@one/contract";
import { guessMapping, mapRows } from "../tabular/mapping.ts";

export type VerifyScheme = "stripe" | "twilio" | "svix" | "one_hmac" | "token_only";

export const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

const eq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/** Twilio's signed string: full URL + each POST param (sorted by key; repeated keys' values sorted) as key+value. */
export function twilioSignedData(url: string, params: URLSearchParams): string {
  const keys = [...new Set([...params.keys()])].sort();
  let data = url;
  for (const k of keys) for (const v of params.getAll(k).sort()) data += k + v;
  return data;
}

type Hmac = (alg: "sha1" | "sha256", data: string) => Promise<{ hex: string; base64: string }>;

/**
 * Check a request's signature for a scheme, given an HMAC function bound to the hook's secret.
 * Returns false for anything malformed; timestamps older than 5 minutes are refused (replay).
 */
export async function verifyInbound(scheme: VerifyScheme, req: { url: string; headers: Headers; body: string }, hmac: Hmac, nowSeconds = Math.floor(Date.now() / 1000)): Promise<boolean> {
  return (await checkInbound(scheme, req, hmac, nowSeconds)).ok;
}

/**
 * verifyInbound plus the request's replay key: built only from signed parts, so adding
 * text to a header (",v1=00") gives the same key. stripe / one_hmac: t + the matching v1. svix: the signed message
 * id. twilio: null (no timestamp or event id is signed, so a replay cannot be told from a resend).
 */
export async function checkInbound(scheme: VerifyScheme, req: { url: string; headers: Headers; body: string }, hmac: Hmac, nowSeconds = Math.floor(Date.now() / 1000)): Promise<{ ok: boolean; replayKey: string | null }> {
  const no = { ok: false, replayKey: null };
  const h = req.headers;
  if (scheme === "token_only") return { ok: true, replayKey: null }; // the unguessable URL token is the only check (generic tools that cannot sign)
  if (scheme === "stripe" || scheme === "one_hmac") {
    const header = h.get(scheme === "stripe" ? "stripe-signature" : "one-signature");
    if (!header || header.length > 2000) return no;
    const parts = header.split(",").map((p) => p.trim().split("="));
    const t = Number(parts.find(([k]) => k === "t")?.[1]);
    if (!Number.isInteger(t) || Math.abs(nowSeconds - t) > 300) return no;
    const { hex } = await hmac("sha256", `${t}.${req.body}`);
    const ok = parts.some(([k, v]) => k === "v1" && typeof v === "string" && eq(v, hex));
    if (!ok) return no;
    // Stripe signs a retry again with a new t; its event id (inside the signed body) stays the same.
    if (scheme === "stripe") { const id = eventId(req.body); if (id) return { ok, replayKey: `stripe-event:${id}` }; }
    return { ok, replayKey: `${scheme}:${t}:${hex}` };
  }
  if (scheme === "twilio") {
    const sig = h.get("x-twilio-signature");
    if (!sig || sig.length > 200) return no;
    const ct = h.get("content-type") ?? "";
    const params = ct.includes("application/x-www-form-urlencoded") ? new URLSearchParams(req.body) : new URLSearchParams();
    const { base64 } = await hmac("sha1", twilioSignedData(req.url, params));
    return { ok: eq(sig, base64), replayKey: null };
  }
  // svix (Resend and others): "v1,<base64>" entries over `${id}.${timestamp}.${body}`; the stored whsec_ value is
  // base64-decoded by core (hmac keyEncoding "base64", contract 1.3.2).
  const id = h.get("svix-id"), ts = h.get("svix-timestamp"), sig = h.get("svix-signature");
  if (!id || !ts || !sig || !/^\d+$/.test(ts) || Math.abs(nowSeconds - Number(ts)) > 300) return no;
  const { base64 } = await hmac("sha256", `${id}.${ts}.${req.body}`);
  const ok = sig.split(" ").some((p) => { const [v, b] = p.split(","); return v === "v1" && !!b && eq(b, base64); });
  return ok ? { ok, replayKey: `svix:${id}` } : no;
}

/** Stripe event id ("evt_...") from a JSON body, or null. */
function eventId(body: string): string | null {
  try { const o = JSON.parse(body) as { id?: unknown }; return typeof o?.id === "string" && /^evt_[A-Za-z0-9_]{1,250}$/.test(o.id) ? o.id : null; } catch { return null; }
}

/** Replay keys are kept this long (Stripe retries for up to 3 days); signed timestamps alone allow only 600 s. */
export const REPLAY_KEEP_DAYS = 3;

interface HookRow { id: string; connection_id: string | null; verify_connection_id: string | null; verify_key: string; verify_scheme: VerifyScheme; enabled: boolean; record_ref: string | null; options: Record<string, RecordFieldValue> | null }

/** Absolute public API address (core's publicHref gives the page path /p/<ws>/integrations/...). */
export function publicApiHref(ctx: Pick<ModuleContext, "publicHref">, ...segments: string[]): string {
  return ctx.publicHref(...segments).replace(/\/p\/([^/]+)\/integrations(?=\/|$)/, "/api/public/$1/integrations");
}

/** publicApi handler for path ["hooks", token]. */
export async function handleInboundHook(req: Request, ctx: ModuleContext, token: string): Promise<Response> {
  const plain = (status: number, message: string) => new Response(JSON.stringify({ ok: status < 300, message }), { status, headers: { "content-type": "application/json" } });
  if (req.method !== "POST") return plain(405, "Send events with POST.");
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) return plain(404, "Unknown address.");
  if (!(await ctx.rateLimit(`hook:${token.slice(0, 12)}`, 120, 60))) return plain(429, "Too many requests. Slow down and retry.");
  const body = await req.text();
  if (body.length > 1_000_000) return plain(413, "The request is too large.");
  const sys = await ctx.elevate("Inbound webhook lookup");
  const [hook] = await sys.db.tx((sql) => sql<HookRow>`select id, connection_id, verify_connection_id, verify_key, verify_scheme, enabled, record_ref, options from one_integrations.inbound_hooks
    where workspace_id = one.current_workspace_id() and token_sha256 = ${tokenHash(token)}`);
  if (!hook || !hook.enabled) return plain(404, "Unknown address.");
  const connId = hook.connection_id;
  const vId = hook.verify_connection_id;
  // Svix secrets are "whsec_<base64>": core decodes them (contract 1.3.2 keyEncoding). Stripe's whsec_ is used as text.
  const keyEncoding = hook.verify_scheme === "svix" ? "base64" as const : "utf8" as const;
  const mac: Hmac = (alg, data) => sys.connections.hmac(vId!, hook.verify_key, alg, data, { keyEncoding });
  // Twilio signs the address it was given (the public one); behind a proxy req.url can carry the internal host.
  const urls = [req.url];
  if (hook.verify_scheme === "twilio") { const pub = publicApiHref(ctx, "hooks", token) + new URL(req.url).search; if (pub !== req.url) urls.unshift(pub); }
  let ok = hook.verify_scheme === "token_only", replayKey: string | null = null;
  for (const url of urls) if (!ok && vId) ({ ok, replayKey } = await checkInbound(hook.verify_scheme, { url, headers: req.headers, body }, mac));
  if (!ok) {
    await sys.db.tx((sql) => sql`update one_integrations.inbound_hooks set rejected_count = rejected_count + 1 where workspace_id = one.current_workspace_id() and id = ${hook.id}`);
    return plain(401, "The signature did not match.");
  }
  if (!connId && hook.record_ref) {
    // Twilio signs no timestamp or event id: a captured request could be sent again forever. Refused here;
    // createInboundHook no longer makes such addresses.
    if (hook.verify_scheme === "twilio") return plain(409, "This address cannot add records from Twilio requests. Make a new address with a shared secret.");
    // Replays: a signed request is accepted once. The key comes from the signed parts only and
    // is stored once per hook (0009), so there is no counter window to slip a copy through. A copy gets 200 (nothing
    // written) so a sender that retries stops retrying. The key is released when the request was refused, so a retry
    // after a turned-off app or a bad record can still land.
    const key = replayKey ? tokenHash(replayKey) : null;
    if (key) {
      const fresh = await sys.db.tx(async (sql) => {
        await sql`delete from one_integrations.hook_receipts where workspace_id = one.current_workspace_id() and hook_id = ${hook.id} and received_at < now() - make_interval(days => ${REPLAY_KEEP_DAYS})`;
        return sql`insert into one_integrations.hook_receipts (workspace_id, hook_id, key_sha256) values (one.current_workspace_id(), ${hook.id}, ${key})
          on conflict do nothing returning key_sha256`;
      });
      if (fresh.length === 0) return plain(200, "This request was already received. Nothing was added again.");
    }
    const release = () => key ? sys.db.tx((sql) => sql`delete from one_integrations.hook_receipts where workspace_id = one.current_workspace_id() and hook_id = ${hook.id} and key_sha256 = ${key}`) : Promise.resolve();
    await sys.db.tx((sql) => sql`update one_integrations.inbound_hooks set last_received_at = now() where workspace_id = one.current_workspace_id() and id = ${hook.id}`);
    // Released only on a refused request (4xx: nothing saved). A crash may come after some rows were saved, so the key
    // stays then: a copy must not add them again (independent check, minor 2).
    const res = await receiveRecords(sys, hook.record_ref as RecordRef, body, plain, hook.options ?? {});
    if (res.status >= 400 && res.status < 500) await release();
    return res;
  }
  await sys.db.tx((sql) => sql`update one_integrations.inbound_hooks set last_received_at = now() where workspace_id = one.current_workspace_id() and id = ${hook.id}`);
  // Sync now, in dependency order (checker M4): payments after the invoices they pay.
  if (connId) {
    const { kickConnection } = await import("../server/service.ts");
    await kickConnection(sys, connId, { force: true });
  }
  return plain(200, "Received.");
}

/** Flatten one JSON object to text cells (nested objects one level deep as "a.b"). Lists are joined with "; ", the
 * separator list fields split on (tabular/mapping.ts), so ["first","second"] stays two tags (check A2 n4). */
export function flattenRow(o: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) out[k] = v.filter((x) => x !== null && typeof x !== "object").map((x) => String(x).trim()).filter(Boolean).join("; ");
    else if (typeof v === "object") { for (const [k2, v2] of Object.entries(v as Record<string, unknown>)) if (v2 !== null && typeof v2 !== "object") out[`${k}.${k2}`] = String(v2); }
    else out[k] = String(v);
  }
  return out;
}

/**
 * Generic receiving address bound to a record type (Zapier / Make / own tools): body = one JSON object or a list
 * (max 200). Keys are matched to fields like spreadsheet columns (key, label or alias); unknown keys are ignored.
 * Written by the owning app with its usual matching (email, number ...), as the workspace's Automations agent.
 */
export async function receiveRecords(sys: ModuleContext, ref: RecordRef, body: string, plain: (s: number, m: string) => Response, options: Record<string, RecordFieldValue> = {}): Promise<Response> {
  let data: unknown;
  try { data = JSON.parse(body); } catch { return plain(400, "Send JSON: one object, or a list of objects."); }
  const list = (Array.isArray(data) ? data : [data]).filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x));
  if (list.length === 0) return plain(400, "Send JSON: one object, or a list of objects.");
  if (list.length > 200) return plain(413, "Send up to 200 records per request.");
  const type = (await sys.records.types()).find((t) => t.ref === ref);
  if (!type || !type.canImport) return plain(409, "The app these records go to is turned off.");
  const rows = list.map(flattenRow);
  const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  const mapping = Object.fromEntries(guessMapping(cols, type.fields).map((g) => [g.column, g.field]));
  const mapped = mapRows(rows, mapping, type.fields);
  const valid = mapped.filter((m) => m.errors.length === 0 && Object.keys(m.fields).length > 0);
  const problems = mapped.filter((m) => m.errors.length > 0 || Object.keys(m.fields).length === 0).map((m) => ({ index: m.row - 2, message: m.errors.join(" ") || "No field in this record matched." }));
  const notes = valid.filter((m) => m.notes.length).map((m) => ({ index: m.row - 2, message: m.notes.join(" ") }));
  const counts: Record<string, number> = {};
  if (valid.length) {
    const res = await sys.records.upsert(ref, { source: { provider: "webhooks", connectionId: null, kind: "import" }, rows: valid.map((m) => ({ key: `item:${m.row - 2}`, fields: m.fields as Record<string, RecordFieldValue> })), mode: "create_or_update", ...(Object.keys(options).length ? { options } : {}) });
    for (const r of res.results) {
      counts[r.status] = (counts[r.status] ?? 0) + 1;
      if (r.status === "error" || r.status === "skipped") problems.push({ index: Number(r.key.slice(5)), message: r.message ?? "Not saved." });
    }
  }
  return new Response(JSON.stringify({ ok: problems.length === 0, counts, problems: problems.slice(0, 50), ...(notes.length ? { notes: notes.slice(0, 50) } : {}) }), { status: valid.length ? 200 : 422, headers: { "content-type": "application/json" } });
}
