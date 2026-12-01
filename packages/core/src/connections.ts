import "server-only";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { ConnectionAuthKind, ConnectionStatus, ConnectionSummary, Connections, Id, ModuleContext, OAuthBeginInput, PermissionKey } from "@one/contract";
import { PermissionDeniedError } from "@one/contract";
import { sql } from "./db";
import { decryptSecret, encryptSecret } from "./crypto";
import { config } from "./env";
import { guardedRequest } from "./http";
import { auditFor } from "./services";
import { ANY_PLACEHOLDER, VaultError, cleanHosts, cleanSecret, hostAllowed, substitute } from "./connections-pure.ts";
export { VaultError };

/**
 * Credential vault (contract 1.3.0/1.3.1, W5). Rows are scoped to workspace AND module; secrets are AES-256-GCM
 * encrypted JSON objects, decrypted only inside fetch/hmac/refresh and never returned, logged or put in errors.
 */
const MANAGE = "core.integrations.manage" as PermissionKey;

type Row = {
  id: string; workspace_id: string; module_id: string; provider: string; label: string; auth_kind: ConnectionAuthKind; status: ConnectionStatus;
  status_reason: string | null; meta: ConnectionSummary["meta"]; allowed_hosts: string[]; secret_enc: string | null; secret_keys: string[];
  oauth: OAuthConfig | null; expires_at: Date | null; created_at: Date; created_by: string | null; last_used_at: Date | null;
};
type OAuthConfig = { tokenUrl: string; tokenAuth: "basic" | "body"; app: OAuthBeginInput["app"]; scopes: string[]; provider: string };


const summary = (r: Row): ConnectionSummary => ({
  id: r.id, provider: r.provider, label: r.label, authKind: r.auth_kind, status: r.status, statusReason: r.status_reason, meta: r.meta ?? {},
  allowedHosts: r.allowed_hosts, secretKeys: r.secret_keys, expiresAt: r.expires_at?.toISOString() ?? null, createdAt: r.created_at.toISOString(),
  createdBy: r.created_by, lastUsedAt: r.last_used_at?.toISOString() ?? null,
});

const enc = (s: Record<string, string>) => encryptSecret(JSON.stringify(s));
const dec = (r: Row): Record<string, string> => (r.secret_enc ? (JSON.parse(decryptSecret(r.secret_enc)) as Record<string, string>) : {});

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const b64url = (b: Buffer) => b.toString("base64url");

export function connectionsFor(ws: string, moduleId: string, principalId: string, can: (p: PermissionKey) => boolean, isSystem: () => Promise<boolean>, publicVisitor = false): Connections {
  const audit = auditFor(ws, moduleId, principalId);
  const needManage = async (allowSystem = false) => {
    if (can(MANAGE)) return;
    if (allowSystem && (await isSystem())) return;
    throw new PermissionDeniedError(MANAGE);
  };
  const row = async (id: Id): Promise<Row> => {
    const [r] = await sql()<Row[]>`select * from one.connections where id = ${id} and workspace_id = ${ws} and module_id = ${moduleId}`;
    if (!r) throw new VaultError("That connection was not found.");
    return r;
  };

  async function refresh(r: Row): Promise<Row> {
    const s = dec(r);
    if (!r.oauth || !s.refresh_token) return r;
    const tok = await tokenCall(ws, moduleId, r.oauth, { grant_type: "refresh_token", refresh_token: s.refresh_token });
    if (!tok.ok) {
      await sql()`update one.connections set status = 'needs_attention', status_reason = ${tok.reason}, updated_at = now() where id = ${r.id}`;
      throw new VaultError(tok.reason);
    }
    const next = { ...s, access_token: tok.access_token, ...(tok.refresh_token ? { refresh_token: tok.refresh_token } : {}) };
    const [u] = await sql()<Row[]>`update one.connections set secret_enc = ${enc(next)}, secret_keys = ${Object.keys(next)}, expires_at = ${tok.expiresAt},
      status = 'connected', status_reason = null, updated_at = now() where id = ${r.id} returning *`;
    return u!;
  }

  return {
    async list(filter) {
      const rows = await sql()<Row[]>`select * from one.connections where workspace_id = ${ws} and module_id = ${moduleId}
        and (${filter?.provider ?? null}::text is null or provider = ${filter?.provider ?? null}) order by created_at`;
      return rows.map(summary);
    },
    async get(id) {
      const [r] = await sql()<Row[]>`select * from one.connections where id = ${id} and workspace_id = ${ws} and module_id = ${moduleId}`;
      return r ? summary(r) : null;
    },
    async create(input) {
      await needManage();
      const secret = cleanSecret(input.secret);
      const hosts = cleanHosts(input.allowedHosts);
      const [r] = await sql()<Row[]>`insert into one.connections (workspace_id, module_id, provider, label, auth_kind, meta, allowed_hosts, secret_enc, secret_keys, created_by)
        values (${ws}, ${moduleId}, ${String(input.provider).slice(0, 64)}, ${String(input.label).slice(0, 120)}, ${input.authKind}, ${sql().json((input.meta ?? {}) as never)},
          ${hosts}, ${Object.keys(secret).length ? enc(secret) : null}, ${Object.keys(secret)}, ${principalId}) returning *`;
      await audit.log({ action: "core.connection.created", targetType: "connection", targetId: r!.id, data: { provider: r!.provider, label: r!.label, authKind: r!.auth_kind } });
      return summary(r!);
    },
    async updateSecret(id, secretIn) {
      await needManage();
      const r = await row(id);
      const secret = cleanSecret(secretIn);
      await sql()`update one.connections set secret_enc = ${enc(secret)}, secret_keys = ${Object.keys(secret)}, status = 'connected', status_reason = null, updated_at = now() where id = ${r.id}`;
      await audit.log({ action: "core.connection.secret_replaced", targetType: "connection", targetId: r.id, data: { provider: r.provider, keys: Object.keys(secret) } });
    },
    async updateMeta(id, meta) {
      await needManage(true);
      const r = await row(id);
      await sql()`update one.connections set meta = ${sql().json((meta ?? {}) as never)}, updated_at = now() where id = ${r.id}`;
    },
    async setStatus(id, status, reason) {
      await needManage(true);
      const r = await row(id);
      if (r.status === "disconnected" && status !== "disconnected") throw new VaultError("This connection was removed. Connect it again instead.");
      await sql()`update one.connections set status = ${status}, status_reason = ${reason ? String(reason).slice(0, 500) : null}, updated_at = now() where id = ${r.id}`;
      if (status !== r.status) await audit.log({ action: "core.connection.status", targetType: "connection", targetId: r.id, data: { from: r.status, to: status } });
    },
    async remove(id) {
      await needManage();
      const r = await row(id);
      await sql()`update one.connections set secret_enc = null, secret_keys = '{}', status = 'disconnected', status_reason = null, expires_at = null, updated_at = now() where id = ${r.id}`;
      await audit.log({ action: "core.connection.removed", targetType: "connection", targetId: r.id, data: { provider: r.provider, label: r.label } });
    },
    async fetch(id, request) {
      // A public visitor's context (forms, hosted pages, inbound hooks) never calls out with a stored credential.
      if (publicVisitor) throw new PermissionDeniedError(MANAGE);
      let r = await row(id);
      if (r.status === "disconnected" || r.status === "paused") throw new VaultError(r.status === "paused" ? "This connection is paused." : "This connection was removed.");
      const url = new URL(request.url);
      if (url.protocol !== "https:") throw new VaultError("Connections only call https addresses.");
      if (url.username || url.password) throw new VaultError("Credentials in addresses are not allowed.");
      if (!hostAllowed(url.hostname, r.allowed_hosts)) throw new VaultError(`This connection may not call ${url.hostname}.`);
      if (ANY_PLACEHOLDER.test(decodeURIComponent(request.url))) throw new VaultError("Secrets may only be used in request headers.");
      const body = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined;
      if (body && ANY_PLACEHOLDER.test(Buffer.from(body).toString("utf8"))) throw new VaultError("Secrets may only be used in request headers.");
      if (r.oauth && r.expires_at && r.expires_at.getTime() - Date.now() < 60_000) r = await refresh(r);
      const send = async (cur: Row) => {
        const secret = dec(cur);
        const headers: Record<string, string> = { "user-agent": "One/1.0 (+integrations)" };
        request.headers.forEach((v, k) => { headers[k] = substitute(v, secret); });
        const res = await guardedRequest(url, request.method, headers, 10_000_000, AbortSignal.timeout(30_000), body);
        return res;
      };
      let res = await send(r);
      if (res.status === 401 && r.oauth) {
        r = await refresh(r);
        res = await send(r);
      }
      await sql()`update one.connections set last_used_at = now() where id = ${r.id}`;
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (!/^(content-encoding|transfer-encoding|content-length|connection)$/i.test(k)) h.set(k, v);
      return new Response(res.status === 204 || res.status === 304 ? null : (res.body as unknown as BodyInit), { status: res.status, headers: h });
    },
    async hmac(id, key, alg, data, opts) {
      const r = await row(id);
      const s = dec(r);
      if (!(key in s)) throw new VaultError(`This connection has no secret field "${key}".`);
      const k = opts?.keyEncoding === "base64" ? Buffer.from(s[key]!.replace(/^whsec_/, ""), "base64") : s[key]!;
      const m = createHmac(alg, k).update(typeof data === "string" ? data : Buffer.from(data)).digest();
      return { hex: m.toString("hex"), base64: m.toString("base64") };
    },
    async beginOAuth(input) {
      await needManage();
      for (const u of [input.authorizeUrl, input.tokenUrl]) if (new URL(u).protocol !== "https:") throw new VaultError("OAuth addresses must use https.");
      if (!input.returnTo.startsWith("/") || input.returnTo.startsWith("//") || input.returnTo.includes("\\")) throw new VaultError("returnTo must be a path inside One.");
      if (input.connectionId) await row(input.connectionId);
      const { clientId } = await clientCreds(ws, moduleId, { provider: input.provider, app: input.app });
      const state = b64url(randomBytes(32));
      const verifier = b64url(randomBytes(48));
      const challenge = b64url(createHash("sha256").update(verifier).digest());
      const keep: OAuthBeginInput = { ...input, allowedHosts: cleanHosts(input.allowedHosts) };
      await sql()`delete from one.oauth_states where expires_at < now()`;
      await sql()`insert into one.oauth_states (state_hash, workspace_id, module_id, principal_id, input, verifier_enc)
        values (${sha(state)}, ${ws}, ${moduleId}, ${principalId}, ${sql().json(keep as never)}, ${encryptSecret(verifier)})`;
      const u = new URL(input.authorizeUrl);
      for (const [k, v] of Object.entries(input.extraParams ?? {})) u.searchParams.set(k, v);
      u.searchParams.set("response_type", "code");
      u.searchParams.set("client_id", clientId);
      u.searchParams.set("redirect_uri", redirectUri());
      if (input.scopes.length) u.searchParams.set("scope", input.scopes.join(" "));
      u.searchParams.set("state", state);
      u.searchParams.set("code_challenge", challenge);
      u.searchParams.set("code_challenge_method", "S256");
      return { url: u.toString() };
    },
    async actingContext(id): Promise<ModuleContext> {
      // Acting as the connection's creator is for the system (jobs) and integration admins only.
      await needManage(true);
      const r = await row(id);
      const [{ actorFor }, { buildContext }] = await Promise.all([import("./workspaces"), import("./context")]);
      const [w] = await sql()<{ slug: string }[]>`select slug from one.workspaces where id = ${ws}`;
      const actor = r.created_by && w ? await actorFor(w.slug, r.created_by) : null;
      if (!actor) throw new PermissionDeniedError(MANAGE);
      await auditFor(ws, moduleId, r.created_by).log({ action: "core.connection.acted_as", targetType: "connection", targetId: r.id, data: { provider: r.provider } });
      return buildContext(actor, moduleId, actor.principal.id);
    },
  };
}

export const redirectUri = () => `${config.appUrl()}/api/oauth/callback`;

async function clientCreds(ws: string, moduleId: string, o: { provider: string; app: OAuthBeginInput["app"] }): Promise<{ clientId: string; clientSecret: string }> {
  if (o.app.kind === "platform") {
    const p = o.provider.toUpperCase().replace(/[^A-Z0-9]/g, "_");
    const clientId = process.env[`ONE_OAUTH_${p}_CLIENT_ID`], clientSecret = process.env[`ONE_OAUTH_${p}_CLIENT_SECRET`];
    if (!clientId || !clientSecret) throw new VaultError("This service is not set up on this server yet. An admin can connect it with your own app credentials instead.");
    return { clientId, clientSecret };
  }
  const [r] = await sql()<Row[]>`select * from one.connections where id = ${o.app.appConnectionId} and workspace_id = ${ws} and module_id = ${moduleId} and auth_kind = 'oauth_app'`;
  if (!r || r.status === "disconnected") throw new VaultError("The app credentials for this connection were not found.");
  const s = dec(r);
  if (!s.client_id || !s.client_secret) throw new VaultError("The saved app credentials need a client id and a client secret.");
  return { clientId: s.client_id, clientSecret: s.client_secret };
}

type TokenOk = { ok: true; access_token: string; refresh_token?: string; expiresAt: Date | null; scope?: string };
type TokenFail = { ok: false; reason: string };

async function tokenCall(ws: string, moduleId: string, cfg: OAuthConfig, params: Record<string, string>): Promise<TokenOk | TokenFail> {
  const { clientId, clientSecret } = await clientCreds(ws, moduleId, { provider: cfg.provider, app: cfg.app });
  const form = new URLSearchParams(params);
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  if (cfg.tokenAuth === "basic") headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64")}`;
  else { form.set("client_id", clientId); form.set("client_secret", clientSecret); }
  const url = new URL(cfg.tokenUrl);
  if (url.protocol !== "https:") return { ok: false, reason: "The sign-in address must use https." };
  try {
    const res = await guardedRequest(url, "POST", headers, 1_000_000, AbortSignal.timeout(20_000), new TextEncoder().encode(form.toString()));
    const text = Buffer.from(res.body).toString("utf8");
    let j: Record<string, unknown> = {};
    try { j = JSON.parse(text) as Record<string, unknown>; } catch { j = Object.fromEntries(new URLSearchParams(text)); }
    if (res.status >= 400 || typeof j.access_token !== "string") {
      const code = typeof j.error === "string" ? j.error : `HTTP ${res.status}`;
      return { ok: false, reason: code === "invalid_grant" ? "The service no longer accepts this sign-in. Reconnect it." : `The service refused the sign-in (${code.slice(0, 60)}). Reconnect it.` };
    }
    const exp = Number(j.expires_in);
    return { ok: true, access_token: j.access_token, refresh_token: typeof j.refresh_token === "string" ? j.refresh_token : undefined,
      expiresAt: Number.isFinite(exp) && exp > 0 ? new Date(Date.now() + exp * 1000) : null, scope: typeof j.scope === "string" ? j.scope : undefined };
  } catch {
    return { ok: false, reason: "The service could not be reached for sign-in. Try again in a few minutes." };
  }
}

/**
 * GET /api/oauth/callback: single-use state, same signed-in person who started it, code + PKCE verifier exchanged for
 * tokens, connection created (or reconnected), then back to returnTo with ?connection=<id> or ?oauth_error=<plain>.
 */
export async function completeOAuth(params: URLSearchParams, sessionPrincipalId: string | null): Promise<{ redirect: string }> {
  const state = params.get("state") ?? "";
  const [st] = state ? await sql()<{ workspace_id: string; module_id: string; principal_id: string; input: OAuthBeginInput; verifier_enc: string; expires_at: Date }[]>`
    delete from one.oauth_states where state_hash = ${sha(state)} returning workspace_id, module_id, principal_id, input, verifier_enc, expires_at` : [];
  if (!st || st.expires_at.getTime() < Date.now()) return { redirect: "/?oauth_error=" + encodeURIComponent("That sign-in link expired. Start connecting again.") };
  const back = (q: Record<string, string>) => {
    const u = new URL(st.input.returnTo, "http://x");
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
    return { redirect: u.pathname + u.search };
  };
  if (sessionPrincipalId !== st.principal_id) return back({ oauth_error: "Finish connecting while signed in as the person who started it." });
  if (params.get("error")) return back({ oauth_error: params.get("error") === "access_denied" ? "Access was not granted." : "The service did not complete the sign-in." });
  const code = params.get("code");
  if (!code) return back({ oauth_error: "The service did not return a sign-in code." });
  const input = st.input;
  const cfg: OAuthConfig = { tokenUrl: input.tokenUrl, tokenAuth: input.tokenAuth, app: input.app, scopes: input.scopes, provider: input.provider };
  const tok = await tokenCall(st.workspace_id, st.module_id, cfg, { grant_type: "authorization_code", code, redirect_uri: redirectUri(), code_verifier: decryptSecret(st.verifier_enc) });
  if (!tok.ok) return back({ oauth_error: tok.reason });
  const meta: ConnectionSummary["meta"] = { scopes: tok.scope ?? input.scopes.join(" ") };
  for (const k of input.keepCallbackParams ?? []) { const v = params.get(k); if (v !== null) meta[k] = v.slice(0, 200); }
  const secret: Record<string, string> = { access_token: tok.access_token, ...(tok.refresh_token ? { refresh_token: tok.refresh_token } : {}) };
  const audit = auditFor(st.workspace_id, st.module_id, st.principal_id);
  let id: string;
  if (input.connectionId) {
    const [u] = await sql()<{ id: string }[]>`update one.connections set secret_enc = ${enc(secret)}, secret_keys = ${Object.keys(secret)}, oauth = ${sql().json(cfg as never)},
      expires_at = ${tok.expiresAt}, meta = meta || ${sql().json(meta as never)}, status = 'connected', status_reason = null, updated_at = now()
      where id = ${input.connectionId} and workspace_id = ${st.workspace_id} and module_id = ${st.module_id} returning id`;
    if (!u) return back({ oauth_error: "That connection was not found." });
    id = u.id;
    await audit.log({ action: "core.connection.reconnected", targetType: "connection", targetId: id, data: { provider: input.provider } });
  } else {
    const [r] = await sql()<{ id: string }[]>`insert into one.connections (workspace_id, module_id, provider, label, auth_kind, meta, allowed_hosts, secret_enc, secret_keys, oauth, expires_at, created_by)
      values (${st.workspace_id}, ${st.module_id}, ${input.provider}, ${input.label.slice(0, 120)}, 'oauth2', ${sql().json(meta as never)}, ${input.allowedHosts},
        ${enc(secret)}, ${Object.keys(secret)}, ${sql().json(cfg as never)}, ${tok.expiresAt}, ${st.principal_id}) returning id`;
    id = r!.id;
    await audit.log({ action: "core.connection.created", targetType: "connection", targetId: id, data: { provider: input.provider, label: input.label, authKind: "oauth2" } });
  }
  return back({ connection: id });
}
