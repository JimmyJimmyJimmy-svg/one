/**
 * Outbound webhooks: payload envelope, signature header (Stripe-style, so existing verifiers and Zapier/Make code
 * work), retry schedule and auto-disable rule. Signing in production goes through ctx.connections.hmac on the
 * endpoint's webhook_secret connection (the secret never leaves core); delivery POSTs through ctx.connections.fetch
 * on that same connection with allowedHosts = [endpoint host], which applies core's public-host guard.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const SIGNATURE_HEADER = "One-Signature";
export const TOLERANCE_SECONDS = 300;
/** Seconds after the first attempt: 1 min, 5 min, 30 min, 2 h, 6 h, 12 h, 24 h, then give up. */
export const RETRY_AFTER = [60, 300, 1800, 7200, 21600, 43200, 86400];
export const DISABLE_AFTER_FAILING_DAYS = 3;

export interface WebhookEnvelope {
  id: string;
  type: string;
  created_at: string;
  workspace: string;
  data: unknown;
}

export function envelope(input: { eventId: string; type: string; createdAt: Date; workspaceSlug: string; data: unknown }): { body: string; json: WebhookEnvelope } {
  const json: WebhookEnvelope = { id: input.eventId, type: input.type, created_at: input.createdAt.toISOString(), workspace: input.workspaceSlug, data: input.data };
  return { body: JSON.stringify(json), json };
}

/** The exact bytes that are signed: "<unix seconds>.<raw body>". */
export const signedPayload = (t: number, body: string) => `${t}.${body}`;
export const signatureHeader = (t: number, hexes: string[]) => [`t=${t}`, ...hexes.map((h) => `v1=${h}`)].join(",");

/** Reference signer (tests, docs). Production uses ctx.connections.hmac. During rotation, sign with old and new. */
export function sign(secrets: string[], body: string, t: number): string {
  return signatureHeader(t, secrets.map((s) => createHmac("sha256", s).update(signedPayload(t, body)).digest("hex")));
}

/** Verifier receivers can copy; also used for our generic inbound webhooks. */
export function verifyOneSignature(secret: string, header: string | null, body: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  if (!header || !secret) return false;
  const parts = header.split(",").map((p) => p.trim().split("=") as [string, string | undefined]);
  const t = Number(parts.find(([k]) => k === "t")?.[1]);
  if (!Number.isInteger(t) || Math.abs(nowSeconds - t) > TOLERANCE_SECONDS) return false;
  const want = createHmac("sha256", secret).update(signedPayload(t, body)).digest();
  return parts.filter(([k]) => k === "v1").some(([, v]) => {
    if (!v || !/^[0-9a-f]{64}$/.test(v)) return false;
    return timingSafeEqual(Buffer.from(v, "hex"), want);
  });
}

export type DeliveryOutcome = { kind: "delivered" } | { kind: "retry"; nextAttemptAt: Date } | { kind: "gave_up" };

/** 2xx = delivered. 410 Gone = receiver asked us to stop (give up now). Everything else retries on the schedule. */
export function afterAttempt(attempt: number, status: number | null, firstAttemptAt: Date): DeliveryOutcome {
  if (status !== null && status >= 200 && status < 300) return { kind: "delivered" };
  if (status === 410) return { kind: "gave_up" };
  const offset = RETRY_AFTER[attempt - 1];
  if (offset === undefined) return { kind: "gave_up" };
  return { kind: "retry", nextAttemptAt: new Date(firstAttemptAt.getTime() + offset * 1000) };
}

/** Disable an endpoint that has failed continuously for 3 days (shown with the reason; the admin re-enables). */
export function shouldDisable(failingSince: Date | null, now: Date): boolean {
  return !!failingSince && now.getTime() - failingSince.getTime() >= DISABLE_AFTER_FAILING_DAYS * 86400_000;
}

/** Endpoint URL rule for the add-endpoint form (core's guard still decides at send time). */
export function validateEndpointUrl(raw: string): { ok: true; url: string; host: string } | { ok: false; message: string } {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return { ok: false, message: "Enter a full web address starting with https://" }; }
  if (u.protocol !== "https:") return { ok: false, message: "The address must start with https:// so events are sent encrypted." };
  if (u.username || u.password) return { ok: false, message: "Remove the user name and password from the address. We sign every request instead." };
  const h = u.hostname.toLowerCase().replace(/\.+$/, "");
  // Wildcard-DNS services map any IP into a name (e.g. 169.254.169.254.nip.io); refuse them up front.
  if (/(^|\.)(nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me)$/.test(h) || h === "metadata" || h.startsWith("metadata.")) {
    return { ok: false, message: "Use a public web address. Private and local addresses cannot receive events." };
  }
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":")) {
    return { ok: false, message: "Use a public web address. Private and local addresses cannot receive events." };
  }
  // A name with no dot (https://intranet/hook) is never a public address (design B m9: say so, not "use https://").
  if (!h.includes(".")) return { ok: false, message: "Use a public web address with a full domain name, for example https://hooks.example.com/one" };
  return { ok: true, url: u.toString(), host: h };
}

/** Host name as the network sees it: lower case, punycode (URL does that), no trailing dots, no port. */
function hostOf(v: string): string | null {
  const t = v.trim();
  if (!t) return null;
  try { return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`).hostname.toLowerCase().replace(/\.+$/, "") || null; } catch { return null; }
}

/**
 * True when an outgoing webhook address would reach One itself: same host as
 * the app, the public address or the hosted-sites host (any scheme or port: they all land on One), or a One public
 * API path on any host. `oneAddresses` may be full URLs or bare host names; empty entries are ignored.
 */
export function pointsAtOne(url: string, oneAddresses: (string | null | undefined)[]): boolean {
  const target = hostOf(url);
  if (!target) return false;
  // Decode first: /api/%70ublic/ reaches the same route.
  let path = new URL(url).pathname;
  try { path = decodeURIComponent(path); } catch { /* malformed escapes: test the raw path */ }
  if (/\/api\/public\//i.test(path)) return true;
  return oneAddresses.some((a) => !!a && hostOf(a) === target);
}
