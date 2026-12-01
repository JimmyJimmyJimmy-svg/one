/**
 * Dedupe + merge for contacts and companies. Pure.
 * Normalizers define identity (email for contacts, domain for companies); `mergeRecords` folds a duplicate into a
 * survivor without losing data and keeps opt-outs sticky (the earliest opt-out wins — never silently re-subscribe).
 */

export function normalizeEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const e = raw.trim().replace(/^mailto:/i, "").toLowerCase();
  return isValidEmail(e) ? e : null;
}

export function isValidEmail(e: string): boolean {
  // Pragmatic: one @, non-empty local part, dotted domain, no spaces. Full RFC 5322 is not the goal.
  return /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(e) && e.length <= 254;
}

/** "https://www.Acme.com/about" → "acme.com". Returns null for anything that is not a hostname. */
export function normalizeDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s.includes("@")) s = s.slice(s.lastIndexOf("@") + 1);
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/^www\./, "").replace(/\.$/, "");
  return /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(s) ? s : null;
}

/** Free-mail domains never imply a company. */
export const FREE_MAIL = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.ca", "hotmail.com", "outlook.com", "live.com", "msn.com",
  "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com", "gmx.com", "mail.com", "yandex.com", "zoho.com",
]);

export function companyDomainFromEmail(email: string | null | undefined): string | null {
  const e = normalizeEmail(email);
  if (!e) return null;
  const d = normalizeDomain(e);
  return d && !FREE_MAIL.has(d) ? d : null;
}

/**
 * Best-effort E.164. Numbers with a leading "+" or "00" keep their country code; 10-digit numbers get
 * `defaultCountryCode` (NANP default "1"); 11-digit numbers starting with 1 are NANP. Otherwise null.
 */
export function normalizePhone(raw: string | null | undefined, defaultCountryCode = "1"): string | null {
  if (!raw) return null;
  const s = raw.trim().replace(/\s*(ext\.?|x)\s*\d+$/i, "");
  const intl = s.startsWith("+") || s.startsWith("00");
  let digits = s.replace(/\D/g, "");
  if (s.startsWith("00")) digits = digits.slice(2);
  if (intl) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  if (digits.length === 10) return `+${defaultCountryCode}${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

export function normalizeName(raw: string | null | undefined): string {
  return (raw ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
}

const COMPANY_SUFFIX = /\b(inc|incorporated|ltd|limited|llc|llp|corp|corporation|co|company|gmbh|sa|plc|ulc)\b/g;
export function normalizeCompanyName(raw: string | null | undefined): string {
  return normalizeName(raw).replace(COMPANY_SUFFIX, "").replace(/\s+/g, " ").trim();
}

// ── Duplicate detection ─────────────────────────────────────────────────────────────────────────

export interface ContactLike {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  phone?: string | null;
  companyId?: string | null;
}

export interface CompanyLike {
  id: string;
  name: string;
  domain?: string | null;
}

export type MatchReason = "email" | "phone" | "name_company" | "domain" | "name";

export interface DuplicateGroup {
  key: string;
  reason: MatchReason;
  ids: string[];
}

function group<T extends { id: string }>(items: T[], reason: MatchReason, keyOf: (t: T) => string | null): DuplicateGroup[] {
  const m = new Map<string, string[]>();
  for (const it of items) {
    const k = keyOf(it);
    if (!k) continue;
    const arr = m.get(k);
    if (arr) arr.push(it.id); else m.set(k, [it.id]);
  }
  return [...m.entries()].filter(([, ids]) => ids.length > 1).map(([key, ids]) => ({ key, reason, ids }));
}

/** Strong matches (email, phone) and a weaker suggestion (same full name at the same company). */
export function findContactDuplicates(contacts: ContactLike[]): DuplicateGroup[] {
  return [
    ...group(contacts, "email", (c) => normalizeEmail(c.email)),
    ...group(contacts, "phone", (c) => normalizePhone(c.phone)),
    ...group(contacts, "name_company", (c) => {
      const n = normalizeName(`${c.firstName ?? ""} ${c.lastName ?? ""}`);
      return n && c.companyId ? `${n}|${c.companyId}` : null;
    }),
  ];
}

export function findCompanyDuplicates(companies: CompanyLike[]): DuplicateGroup[] {
  return [
    ...group(companies, "domain", (c) => normalizeDomain(c.domain)),
    ...group(companies, "name", (c) => normalizeCompanyName(c.name) || null),
  ];
}

// ── Merge ───────────────────────────────────────────────────────────────────────────────────────

export interface MergeResult<T> {
  merged: T;
  /** fields where both had different non-empty values; survivor's value kept, loser's listed for the timeline */
  conflicts: { field: string; kept: unknown; discarded: unknown }[];
}

const STICKY_EARLIEST = new Set(["emailOptOutAt", "smsOptOutAt", "telegramOptOutAt"]);
const KEEP_EARLIEST = new Set(["createdAt"]);
const KEEP_LATEST = new Set(["lastActivityAt", "updatedAt"]);
const NEVER_MERGE = new Set(["id", "workspaceId", "deletedAt"]);

function empty(v: unknown): boolean {
  return v === null || v === undefined || (typeof v === "string" && v.trim() === "");
}
function same(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (typeof a === "string" && typeof b === "string") return a.trim().toLowerCase() === b.trim().toLowerCase();
  return JSON.stringify(a) === JSON.stringify(b);
}
function minDate(a: unknown, b: unknown): unknown {
  if (a instanceof Date && b instanceof Date) return a < b ? a : b;
  return empty(a) ? b : a;
}
function maxDate(a: unknown, b: unknown): unknown {
  if (a instanceof Date && b instanceof Date) return a > b ? a : b;
  return empty(a) ? b : a;
}

/**
 * Fold `loser` into `survivor`. Survivor's non-empty values win; empty survivor fields are filled from loser;
 * `custom` objects merge key by key with the same rule; opt-out timestamps keep the earliest non-null.
 */
export function mergeRecords<T extends { id: string } & Record<string, unknown>>(survivor: T, loser: T): MergeResult<T> {
  const out: Record<string, unknown> = { ...survivor };
  const conflicts: MergeResult<T>["conflicts"] = [];
  const keys = new Set([...Object.keys(survivor), ...Object.keys(loser)]);
  for (const k of keys) {
    if (NEVER_MERGE.has(k)) continue;
    const a = survivor[k], b = loser[k];
    if (STICKY_EARLIEST.has(k) || KEEP_EARLIEST.has(k)) { out[k] = minDate(a, b); continue; }
    if (KEEP_LATEST.has(k)) { out[k] = maxDate(a, b); continue; }
    if (k === "custom" && a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a)) {
      const sub = mergePlain(a as Record<string, unknown>, b as Record<string, unknown>);
      out[k] = sub.merged;
      for (const c of sub.conflicts) conflicts.push({ ...c, field: `custom.${c.field}` });
      continue;
    }
    if (Array.isArray(a) && Array.isArray(b)) { out[k] = unionArrays(a, b); continue; }
    if (empty(a)) { if (!empty(b)) out[k] = b; continue; }
    if (!empty(b) && !same(a, b)) conflicts.push({ field: k, kept: a, discarded: b });
  }
  return { merged: out as T, conflicts };
}

function unionArrays(a: unknown[], b: unknown[]): unknown[] {
  const out = [...a];
  for (const x of b) if (!out.some((y) => same(x, y))) out.push(x);
  return out;
}

/** Custom-field merge: no reserved keys (a custom field may be called "id"); survivor wins; arrays union. */
function mergePlain(a: Record<string, unknown>, b: Record<string, unknown>) {
  const merged: Record<string, unknown> = { ...a };
  const conflicts: { field: string; kept: unknown; discarded: unknown }[] = [];
  for (const k of Object.keys(b)) {
    const x = a[k], y = b[k];
    if (Array.isArray(x) && Array.isArray(y)) merged[k] = unionArrays(x, y);
    else if (empty(x)) { if (!empty(y)) merged[k] = y; }
    else if (!empty(y) && !same(x, y)) conflicts.push({ field: k, kept: x, discarded: y });
  }
  return { merged, conflicts };
}

/** Survivor choice: the record with more filled fields; tie → older (createdAt), then lower id. */
export function pickSurvivor<T extends { id: string; createdAt?: Date } & Record<string, unknown>>(a: T, b: T): [T, T] {
  const filled = (r: T) => Object.values(r).filter((v) => !empty(v)).length;
  const fa = filled(a), fb = filled(b);
  if (fa !== fb) return fa > fb ? [a, b] : [b, a];
  const ta = a.createdAt?.getTime() ?? Infinity, tb = b.createdAt?.getTime() ?? Infinity;
  if (ta !== tb) return ta < tb ? [a, b] : [b, a];
  return a.id <= b.id ? [a, b] : [b, a];
}
