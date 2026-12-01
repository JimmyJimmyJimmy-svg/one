/**
 * Twilio request validation (docs: "Webhooks security", X-Twilio-Signature).
 * Signature = base64(HMAC-SHA1(auth_token, url + concat(sorted POST params as key+value))).
 *  - url: the full URL Twilio called, including scheme, host, path and query string, exactly as configured.
 *  - params: form-encoded POST body fields, sorted by key (byte order); a repeated key contributes each value,
 *    values sorted, as key+value pairs. For GET callbacks pass {} (the params are already in the URL).
 *  - Twilio's helper libraries also retry with/without the default port (:443/:80) because some proxies
 *    rewrite it; this function does the same.
 *  - JSON-bodied webhooks are signed differently (bodySHA256 query param) and are not covered here.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export type TwilioParams = Record<string, string | readonly string[]>;

export function computeTwilioSignature(authToken: string, url: string, params: TwilioParams): string {
  let data = url;
  for (const key of Object.keys(params).sort()) {
    const v = params[key];
    const values = typeof v === "string" ? [v] : [...(v ?? [])].sort();
    for (const value of values) data += key + value;
  }
  return createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

function urlVariants(url: string): string[] {
  const m = /^(https?):\/\/([^/?#]*)(.*)$/i.exec(url);
  if (!m) return [url];
  const [, scheme, authority, rest] = m as unknown as [string, string, string, string];
  const def = scheme.toLowerCase() === "https" ? "443" : "80";
  const host = authority.replace(new RegExp(`:${def}$`), "");
  return [...new Set([url, `${scheme}://${host}${rest}`, /:\d+$/.test(host) ? url : `${scheme}://${host}:${def}${rest}`])];
}

export function verifyTwilioSignature(authToken: string, url: string, params: TwilioParams, header: string | null | undefined): boolean {
  if (!authToken || !header) return false;
  const got = Buffer.from(header, "utf8");
  return urlVariants(url).some((u) => {
    const expected = Buffer.from(computeTwilioSignature(authToken, u, params), "utf8");
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}
