/**
 * Stripe webhook signature check (docs: "Verify webhook signatures manually").
 * Header: `Stripe-Signature: t=<unix seconds>,v1=<hex hmac>[,v1=<hex hmac>...][,v0=...]`
 * Expected v1 = hex(HMAC-SHA256(endpoint_secret, `${t}.${rawBody}`)). Any matching v1 passes (Stripe sends
 * several during secret rotation); v0 entries are test-mode legacy and ignored. The raw body must be the exact
 * bytes received (do not re-serialise parsed JSON).
 * Tolerance: 300 s by default. Stripe's own libraries only reject old timestamps; this check also rejects
 * timestamps more than `toleranceSeconds` in the future (clock-skew guard).
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export type StripeSignatureResult =
  | { ok: true; timestamp: number }
  | { ok: false; reason: "malformed" | "no_signature" | "mismatch" | "expired" };

export function verifyStripeSignature(
  secret: string,
  header: string | null | undefined,
  rawBody: string | Uint8Array,
  nowSeconds: number,
  toleranceSeconds = 300,
): StripeSignatureResult {
  if (!secret || !header) return { ok: false, reason: "malformed" };
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t" && /^\d+$/.test(v)) t = Number(v);
    else if (k === "v1" && /^[0-9a-fA-F]{64}$/.test(v)) v1.push(v.toLowerCase());
  }
  if (t === null) return { ok: false, reason: "malformed" };
  if (v1.length === 0) return { ok: false, reason: "no_signature" };
  const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : Buffer.from(rawBody);
  const expected = createHmac("sha256", secret).update(`${t}.`, "utf8").update(body).digest();
  const match = v1.some((h) => {
    const got = Buffer.from(h, "hex");
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
  if (!match) return { ok: false, reason: "mismatch" };
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return { ok: false, reason: "expired" };
  return { ok: true, timestamp: t };
}
