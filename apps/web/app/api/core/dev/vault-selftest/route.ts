import { createHmac } from "node:crypto";
import { config, workspaces, buildContext, privilegedSql, channels, completeOAuth } from "@/lib/one";

export const dynamic = "force-dynamic";

/**
 * Staging/test only (dev tools + CRON_SECRET). End-to-end proof of the credential vault (contract 1.3.0/1.3.1) on a
 * throwaway workspace given by slug (never demo): create -> secret never readable -> header substitution reaches a
 * public echo server -> host / URL / body rules -> hmac -> OAuth begin + single-use state + wrong-person refusal ->
 * actingContext -> remove destroys the secret. Dummy secret values only.
 */
export async function POST(req: Request) {
  if (!config.devTools()) return new Response("Not found", { status: 404 });
  const secret = config.cronSecret();
  if (!secret || !channels.safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return new Response("Unauthorized", { status: 401 });
  const { slug } = (await req.json().catch(() => ({}))) as { slug?: string };
  if (!slug || slug === "demo") return Response.json({ error: "give a throwaway workspace slug (not demo)" }, { status: 400 });
  const ws = await workspaces.getWorkspaceBySlug(slug);
  if (!ws) return Response.json({ error: "no such workspace" }, { status: 404 });
  const ctx = buildContext(await workspaces.systemActor(ws.id), "crm");
  const SENT = `sk_test_${Date.now().toString(36)}_SENTINEL`;
  const checks: Record<string, unknown> = {};
  const fails = async (fn: () => Promise<unknown>) => { try { await fn(); return "no error"; } catch (e) { return (e as Error).message; } };

  const c = await ctx.connections.create({ provider: "selftest", label: "Vault self-test", authKind: "api_key", secret: { api_key: SENT, whsec: "whsec_dummy" }, allowedHosts: ["postman-echo.com"] });
  checks.summary_has_no_secret = !JSON.stringify(c).includes(SENT) && !JSON.stringify(await ctx.connections.list()).includes(SENT);
  checks.secret_keys = c.secretKeys;
  const [row] = await privilegedSql()<{ secret_enc: string }[]>`select secret_enc from one.connections where id = ${c.id}`;
  checks.encrypted_at_rest = !!row?.secret_enc && !row.secret_enc.includes(SENT) && row.secret_enc.startsWith("v1:");

  try {
    const res = await ctx.connections.fetch(c.id, new Request("https://postman-echo.com/headers", { headers: { authorization: "Bearer {{secret.api_key}}" } }));
    const j = (await res.json()) as { headers?: Record<string, string> };
    checks.header_substituted_at_provider = res.status === 200 && j.headers?.authorization === `Bearer ${SENT}`;
    const post = await ctx.connections.fetch(c.id, new Request("https://postman-echo.com/post", { method: "POST", headers: { "content-type": "application/json", "x-key": "{{secret.api_key}}" }, body: JSON.stringify({ hello: "world" }) }));
    const pj = (await post.json()) as { json?: { hello?: string } };
    checks.post_body_sent = post.status === 200 && pj.json?.hello === "world";
  } catch (e) {
    checks.header_substituted_at_provider = `network: ${(e as Error).message}`;
  }
  checks.other_host_refused = await fails(() => ctx.connections.fetch(c.id, new Request("https://httpbin.org/headers")));
  checks.http_refused = await fails(() => ctx.connections.fetch(c.id, new Request("http://postman-echo.com/headers")));
  checks.placeholder_in_url_refused = await fails(() => ctx.connections.fetch(c.id, new Request("https://postman-echo.com/get?k={{secret.api_key}}")));
  checks.placeholder_in_body_refused = await fails(() => ctx.connections.fetch(c.id, new Request("https://postman-echo.com/post", { method: "POST", body: "{{secret.api_key}}" })));
  checks.errors_never_contain_secret = ![checks.other_host_refused, checks.http_refused, checks.placeholder_in_url_refused, checks.placeholder_in_body_refused].some((m) => String(m).includes(SENT));
  const h = await ctx.connections.hmac(c.id, "whsec", "sha256", "payload");
  checks.hmac_matches = h.hex === createHmac("sha256", "whsec_dummy").update("payload").digest("hex");

  // Another module cannot see this connection.
  const other = buildContext(await workspaces.systemActor(ws.id), "erp");
  checks.module_scoped = (await other.connections.get(c.id)) === null && (await fails(() => other.connections.fetch(c.id, new Request("https://postman-echo.com/headers")))) !== "no error";

  // OAuth begin with a workspace app; callback refuses another person and the state is single-use.
  const app = await ctx.connections.create({ provider: "selftest-app", label: "App", authKind: "oauth_app", secret: { client_id: "cid_dummy", client_secret: "cs_dummy" }, allowedHosts: ["postman-echo.com"] });
  const { url } = await ctx.connections.beginOAuth({ provider: "selftest", label: "OAuth self-test", authorizeUrl: "https://postman-echo.com/get", tokenUrl: "https://postman-echo.com/post",
    scopes: ["read"], tokenAuth: "basic", app: { kind: "workspace", appConnectionId: app.id }, allowedHosts: ["postman-echo.com"], returnTo: `/w/${slug}/settings` });
  const u = new URL(url);
  checks.oauth_url = u.searchParams.get("code_challenge_method") === "S256" && !!u.searchParams.get("code_challenge") && u.searchParams.get("client_id") === "cid_dummy" && !url.includes("cs_dummy");
  const state = u.searchParams.get("state")!;
  const wrong = await completeOAuth(new URLSearchParams({ state, code: "x" }), "00000000-0000-0000-0000-000000000000");
  checks.oauth_wrong_person_refused = wrong.redirect.includes("oauth_error");
  const again = await completeOAuth(new URLSearchParams({ state, code: "x" }), ctx.principal.id);
  checks.oauth_state_single_use = again.redirect.includes("expired");

  const acting = await ctx.connections.actingContext(c.id);
  checks.acting_as_creator = acting.principal.id === ctx.principal.id;

  await ctx.connections.remove(c.id);
  await ctx.connections.remove(app.id);
  const [gone] = await privilegedSql()<{ secret_enc: string | null; status: string }[]>`select secret_enc, status from one.connections where id = ${c.id}`;
  checks.remove_destroys_secret = gone?.secret_enc === null && gone.status === "disconnected";
  checks.fetch_after_remove_refused = await fails(() => ctx.connections.fetch(c.id, new Request("https://postman-echo.com/headers")));
  const [audit] = await privilegedSql()<{ n: number; leak: number }[]>`select count(*)::int n, count(*) filter (where data::text like ${"%" + SENT + "%"})::int leak
    from one.audit_log where workspace_id = ${ws.id} and action like 'core.connection.%'`;
  checks.audited = audit!.n >= 4;
  checks.audit_has_no_secret = audit!.leak === 0;
  const ok = Object.entries(checks).every(([k, v]) => k === "secret_keys" || v === true || (typeof v === "string" && !k.startsWith("header") && v !== "no error"));
  return Response.json({ ok, checks });
}
