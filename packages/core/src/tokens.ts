import { createHmac, timingSafeEqual } from "node:crypto";
import type { Tokens } from "@one/contract";

const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");

/** HMAC-SHA256 tokens bound to workspace + module + scope, with expiry. */
export function tokensFor(workspaceId: string, moduleId: string, secret: string): Tokens {
  const mac = (body: string) => createHmac("sha256", secret).update(`one-token:v1:${body}`).digest();
  return {
    sign(payload, { scope, expiresInSeconds }) {
      const body = b64(JSON.stringify({ w: workspaceId, m: moduleId, s: scope, e: Math.floor(Date.now() / 1000) + expiresInSeconds, p: payload }));
      return `${body}.${b64(mac(body))}`;
    },
    verify(token, scope) {
      const [body, sig] = token.split(".");
      if (!body || !sig) return null;
      const expected = mac(body);
      const got = Buffer.from(sig, "base64url");
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
      // Canonical encoding only: a 43-char base64url HMAC has 2 spare bits in its last char, so several strings decode
      // to the same MAC. Rejecting non-canonical forms keeps one token = one string (dedupe / rate limits by string).
      if (b64(got) !== sig) return null;
      try {
        const t = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { w: string; m: string; s: string; e: number; p: never };
        if (t.w !== workspaceId || t.m !== moduleId || t.s !== scope || t.e < Date.now() / 1000) return null;
        return t.p;
      } catch {
        return null;
      }
    },
  };
}
