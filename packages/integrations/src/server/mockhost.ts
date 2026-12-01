/**
 * TEST-ONLY provider host for end-to-end runs where no provider sandbox account exists yet.
 * Served from One's own public routes, so the whole real path runs over HTTPS on a public host: core's OAuth begin
 * (PKCE S256) -> provider authorize -> core callback -> core token exchange -> vault -> ctx.connections.fetch with
 * refresh-before-expiry and refresh-on-401 -> provider API (the spec-based QuickBooks mock) -> sync -> ERP records.
 *
 * OFF unless env ONE_INTEGRATIONS_MOCKS=1 (never set in production). Data is synthetic. Routes (publicApi):
 *   GET  mock/oauth/authorize   ?client_id&redirect_uri&state&code_challenge&code_challenge_method=S256
 *   POST mock/oauth/token       authorization_code (checks PKCE + client auth) | refresh_token
 *   ANY  mock/api/quickbooks/*  QuickBooks API v3 (needs a live access token issued above)
 *   ANY  mock/api/xero/*        Xero: /connections (one demo organisation) + /api.xro/2.0/* (spec-based Xero mock)
 *   POST mock/api/wave          Wave GraphQL (spec-based Wave mock)
 *   GET  mock/api/google/*      Google People v1 / Calendar v3 / Gmail v1 (spec-based Google mock, one host)
 * Access tokens live 30 s on purpose: core must refresh before the first API call (expiring within 60 s) and again
 * later, so both refresh paths are exercised. Every token is a stateless HMAC-signed value (serverless-safe).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ModuleContext } from "@one/contract";

export const MOCK_CLIENT_ID = "one-mock-client";
export const MOCK_CLIENT_SECRET = "one-mock-secret-0f3a9c";
export const MOCK_REALM = "9341453051234567";
export const ACCESS_TTL_SECONDS = 30;
/** Providers the test host can stand in for (sign-in providers with a spec-based mock). */
export const MOCK_PROVIDERS = ["quickbooks", "xero", "wave", "google"] as const;
export const isMockProvider = (p: string): p is (typeof MOCK_PROVIDERS)[number] => (MOCK_PROVIDERS as readonly string[]).includes(p);

/** On only with BOTH the flag and a signing secret (checker: no forgeable default key). */
export const mocksEnabled = () => process.env.ONE_INTEGRATIONS_MOCKS === "1" && (process.env.ONE_INTEGRATIONS_MOCKS_SECRET ?? "").length >= 16;
const key = () => process.env.ONE_INTEGRATIONS_MOCKS_SECRET ?? "";
const b64 = (s: string) => Buffer.from(s).toString("base64url");
const unb64 = (s: string) => Buffer.from(s, "base64url").toString();
const mac = (s: string) => createHmac("sha256", key()).update(s).digest("base64url");

export function signToken(kind: "code" | "at" | "rt", claims: Record<string, unknown>): string {
  const body = b64(JSON.stringify({ k: kind, n: randomBytes(6).toString("hex"), ...claims }));
  return `${kind}.${body}.${mac(`${kind}.${body}`)}`;
}

export function readToken(kind: "code" | "at" | "rt", token: string | null | undefined, now = Date.now()): Record<string, any> | null {
  if (!token) return null;
  const [k, body, sig] = token.split(".");
  if (k !== kind || !body || !sig) return null;
  const want = mac(`${k}.${body}`);
  const a = Buffer.from(want), b = Buffer.from(sig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const c = JSON.parse(unb64(body));
    if (typeof c.exp === "number" && c.exp * 1000 < now) return null;
    return c;
  } catch { return null; }
}

const j = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function clientAuth(req: Request, form: URLSearchParams): boolean {
  const h = req.headers.get("authorization");
  if (h?.startsWith("Basic ")) {
    const [id, sec] = Buffer.from(h.slice(6), "base64").toString().split(":");
    return id === MOCK_CLIENT_ID && sec === MOCK_CLIENT_SECRET;
  }
  return form.get("client_id") === MOCK_CLIENT_ID && form.get("client_secret") === MOCK_CLIENT_SECRET;
}

const s256 = (v: string) => createHash("sha256").update(v).digest("base64url");

/** Pure handler (unit-testable). `selfBase` = absolute URL of ".../mock" on this host. */
export async function handleMock(req: Request, rest: string[], now = Date.now()): Promise<Response> {
  const [area, sub, ...tail] = rest;
  const exp = (s: number) => Math.floor(now / 1000) + s;
  if (area === "oauth" && sub === "authorize" && req.method === "GET") {
    const u = new URL(req.url);
    const redirect = u.searchParams.get("redirect_uri"), state = u.searchParams.get("state"), challenge = u.searchParams.get("code_challenge");
    if (u.searchParams.get("client_id") !== MOCK_CLIENT_ID) return j({ error: "invalid_client" }, 400);
    // Only One's own OAuth callback (no open redirect).
    if (!redirect || !/^https:\/\/[^/?#]+\/api\/oauth\/callback$/.test(redirect)) return j({ error: "invalid_request", error_description: "redirect_uri" }, 400);
    // Same host as this test host (no redirect to another site with a code).
    const own = new Set([u.host, req.headers.get("x-forwarded-host"), req.headers.get("host")].filter((h): h is string => !!h).map((h) => h.split(",")[0]!.trim().toLowerCase()));
    if (!own.has(new URL(redirect).host.toLowerCase())) return j({ error: "invalid_request", error_description: "redirect_uri host" }, 400);
    if (!state || !challenge || u.searchParams.get("code_challenge_method") !== "S256") return j({ error: "invalid_request", error_description: "PKCE S256 required" }, 400);
    const code = signToken("code", { ch: challenge, ru: redirect, exp: exp(300) });
    const to = new URL(redirect);
    to.searchParams.set("code", code); to.searchParams.set("state", state); to.searchParams.set("realmId", MOCK_REALM);
    return new Response(null, { status: 302, headers: { location: to.toString() } });
  }
  if (area === "oauth" && sub === "token" && req.method === "POST") {
    const form = new URLSearchParams(await req.text());
    if (!clientAuth(req, form)) return j({ error: "invalid_client" }, 401);
    const grant = form.get("grant_type");
    let rtClaims: Record<string, unknown>;
    if (grant === "authorization_code") {
      const c = readToken("code", form.get("code"), now);
      if (!c) return j({ error: "invalid_grant", error_description: "code" }, 400);
      if (form.get("redirect_uri") !== c.ru) return j({ error: "invalid_grant", error_description: "redirect_uri mismatch" }, 400);
      const v = form.get("code_verifier");
      if (!v || s256(v) !== c.ch) return j({ error: "invalid_grant", error_description: "PKCE verifier" }, 400);
      rtClaims = { gen: 1 };
    } else if (grant === "refresh_token") {
      const r = readToken("rt", form.get("refresh_token"), now);
      if (!r) return j({ error: "invalid_grant", error_description: "refresh_token" }, 400);
      rtClaims = { gen: (Number(r.gen) || 1) + 1 };
    } else return j({ error: "unsupported_grant_type" }, 400);
    return j({ token_type: "bearer", access_token: signToken("at", { ...rtClaims, exp: exp(ACCESS_TTL_SECONDS) }), expires_in: ACCESS_TTL_SECONDS, refresh_token: signToken("rt", { ...rtClaims, exp: exp(86400 * 100) }), x_refresh_token_expires_in: 8640000 });
  }
  if (area === "api" && sub && isMockProvider(sub)) {
    const bearer = req.headers.get("authorization")?.replace(/^Bearer /, "");
    const at = readToken("at", bearer, now);
    if (!at) {
      if (sub === "quickbooks") return new Response(JSON.stringify({ fault: { error: [{ message: "message=AuthenticationFailed; errorCode=003200; statusCode=401", detail: "Token expired", code: "3200" }], type: "AUTHENTICATION" } }), { status: 401, headers: { "content-type": "application/json" } });
      return j(sub === "xero" ? { Type: null, Title: "Unauthorized", Status: 401, Detail: "TokenExpired: token expired" }
        : sub === "google" ? { error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } }
        : { errors: [{ message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } }] }, 401);
    }
    const u = new URL(req.url);
    let mock: { baseUrl: string; handle(r: Request): Promise<Response> }, token: string, target: string;
    if (sub === "quickbooks") {
      const m = await import("../providers/quickbooks/mock.ts");
      mock = m.createMock(); token = m.QBO_MOCK_TOKEN; target = `${mock.baseUrl}/${tail.join("/")}${u.search}`;
    } else if (sub === "xero") {
      const m = await import("../providers/xero/mock.ts");
      // The organisations this sign-in shared (real: GET https://api.xero.com/connections).
      if (tail.join("/") === "connections" && req.method === "GET") {
        return j([{ id: "c0c0c0c0-0000-4000-8000-000000000001", tenantId: m.XERO_MOCK_TENANT, tenantType: "ORGANISATION", tenantName: "Demo Company (NZ)" }]);
      }
      mock = m.createMock(); token = m.XERO_MOCK_TOKEN; target = `${mock.baseUrl}/${tail.join("/")}${u.search}`;
    } else if (sub === "google") {
      const m = await import("../providers/google/mock.ts");
      const g = m.createMock();
      mock = g; token = g.accessToken; target = `${g.baseUrl}/${tail.join("/")}${u.search}`;
    } else {
      const m = await import("../providers/wave/mock.ts");
      mock = m.createMock(); token = m.WAVE_MOCK_TOKEN; target = mock.baseUrl;
    }
    const headers = new Headers(req.headers);
    headers.set("authorization", `Bearer ${token}`);
    const res = await mock.handle(new Request(target, { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.text() }));
    const out = new Headers(res.headers);
    out.set("x-mock-token-generation", String(at.gen ?? 1));
    return new Response(res.body, { status: res.status, headers: out });
  }
  return j({ error: "not_found" }, 404);
}

/** publicApi entry: path ["mock", ...]. 404 unless mocks are enabled. */
export async function mockPublicApi(req: Request, _ctx: ModuleContext, rest: string[]): Promise<Response> {
  if (!mocksEnabled()) return j({ ok: false, message: "Unknown address." }, 404);
  return handleMock(req, rest);
}

/** Connector overrides in mock mode: OAuth endpoints + API base on this host. */
export function mockOverrides(ctx: Pick<ModuleContext, "publicHref">, provider = "quickbooks"): { authorizeUrl: string; tokenUrl: string; apiBase: string; host: string } {
  const base = ctx.publicHref("mock");
  return { authorizeUrl: `${base}/oauth/authorize`, tokenUrl: `${base}/oauth/token`, apiBase: `${base}/api/${provider}`, host: new URL(base).hostname };
}
