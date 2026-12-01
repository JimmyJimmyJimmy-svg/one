/** Pure helpers of the credential vault (unit-tested; no I/O, no secrets kept). */
export class VaultError extends Error {
  constructor(message: string) { super(message); this.name = "VaultError"; }
}
const PLACEHOLDER = /\{\{\s*(secret\.([A-Za-z0-9_]+)|basic\(\s*([A-Za-z0-9_]+)\s*,\s*([A-Za-z0-9_]+)\s*\))\s*\}\}/g;
export const ANY_PLACEHOLDER = /\{\{[^}]*\}\}/;

const hostOk = (pattern: string) => /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(pattern);
export function hostAllowed(host: string, allowed: string[]): boolean {
  const h = host.toLowerCase();
  return allowed.some((p) => (p.startsWith("*.") ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}
export function cleanHosts(hosts: string[]): string[] {
  const out = [...new Set((hosts ?? []).map((h) => String(h).trim().toLowerCase()).filter(Boolean))];
  const bad = out.find((h) => !hostOk(h));
  if (bad) throw new VaultError(`"${bad}" is not a valid host name.`);
  return out;
}
export function cleanSecret(secret: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(secret ?? {})) {
    if (!/^[A-Za-z0-9_]{1,64}$/.test(k)) throw new VaultError("Secret field names may use letters, digits and _ only.");
    if (typeof v !== "string" || v.length > 16_000) throw new VaultError("A secret value is missing or too long.");
    out[k] = v;
  }
  return out;
}
/** Replace {{secret.k}} / {{basic(a,b)}} in a header value. Unknown keys fail without naming any value. */
export function substitute(value: string, secret: Record<string, string>): string {
  return value.replace(PLACEHOLDER, (_m, _all, key: string | undefined, a: string | undefined, b: string | undefined) => {
    if (key) {
      if (!(key in secret)) throw new VaultError(`This connection has no secret field "${key}".`);
      return secret[key]!;
    }
    if (!(a! in secret) || !(b! in secret)) throw new VaultError("This connection is missing a field used for basic sign-in.");
    return Buffer.from(`${secret[a!]}:${secret[b!]}`).toString("base64");
  });
}

