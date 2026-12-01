import { createHmac, timingSafeEqual } from "node:crypto";

/** Svix-style webhook signature (Resend): "v1,<base64 hmac>" over `${id}.${timestamp}.${body}`, 5-minute tolerance. */
export function verifySvix(secret: string, headers: Headers, body: string, nowSeconds = Date.now() / 1000): boolean {
  const id = headers.get("svix-id"), ts = headers.get("svix-timestamp"), sig = headers.get("svix-signature");
  if (!id || !ts || !sig || !secret) return false;
  if (!/^\d+$/.test(ts) || Math.abs(nowSeconds - Number(ts)) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest();
  return sig.split(" ").some((part) => {
    const [v, b64] = part.split(",");
    if (v !== "v1" || !b64) return false;
    const got = Buffer.from(b64, "base64");
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}

/** Constant-time compare for shared-secret webhooks. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Telegram "/start <payload>" (optionally "/start@bot <payload>") -> payload, else null. */
export function telegramStartToken(text: string): string | null {
  return /^\/start(?:@\w+)?\s+(\S{1,64})/.exec(text)?.[1] ?? null;
}
