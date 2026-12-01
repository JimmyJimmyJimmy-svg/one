/**
 * CSV import mapping + export. Pure.
 * parse → guess mapping → map rows (validate + normalize) → plan against existing records (create / update / skip)
 * → error rows. Export escapes spreadsheet formulas.
 */
import { companyDomainFromEmail, normalizeDomain, normalizeEmail, normalizePhone } from "./dedupe.ts";

// ── RFC 4180 parse / serialize ──────────────────────────────────────────────────────────────────

export class CsvError extends Error {}

/** Throws CsvError on an unclosed quoted field (instead of swallowing the rest of the file). */
export function parseCsv(text: string, delimiter?: string): string[][] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const d = delimiter ?? sniffDelimiter(src);
  const rows: string[][] = [];
  let row: string[] = [], field = "", inQ = false, i = 0;
  while (i < src.length) {
    const ch = src[i] as string;
    if (inQ) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQ = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"' && field === "") { inQ = true; i++; continue; }
    if (ch === d) { row.push(field); field = ""; i++; continue; }
    if (ch === "\r" || ch === "\n") {
      row.push(field); field = "";
      rows.push(row); row = [];
      if (ch === "\r" && src[i + 1] === "\n") i++;
      i++; continue;
    }
    field += ch; i++;
  }
  if (inQ) throw new CsvError(`unclosed quote in row ${rows.length + 1}`);
  if (field !== "" || row.length > 0) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

/** Counts candidate delimiters outside quotes on the first record; tie → comma. */
function sniffDelimiter(text: string): string {
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (ch === '"') { inQ = !inQ; continue; }
    if (inQ) continue;
    if (ch === "\n" || ch === "\r") break;
    if (ch in counts) counts[ch] = (counts[ch] as number) + 1;
  }
  let best = ",";
  for (const d of [";", "\t"]) if ((counts[d] as number) > (counts[best] as number)) best = d;
  return best;
}

/** Formula-injection guard: text cells starting with = + - @ (or tab/CR) are prefixed with ' unless purely numeric. */
export function escapeCell(value: unknown): string {
  let s = value === null || value === undefined ? "" : value instanceof Date ? value.toISOString() : String(value);
  // Purely numeric-looking text (phone numbers like +14165550100, -5) cannot call functions: left as-is.
  if (typeof value !== "number" && /^[=+\-@\t\r]/.test(s) && !/^[+-]?\d[\d\s().-]*$/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(header: string[], rows: unknown[][]): string {
  return [header, ...rows].map((r) => r.map(escapeCell).join(",")).join("\r\n") + "\r\n";
}

// ── Mapping ─────────────────────────────────────────────────────────────────────────────────────

export type ImportEntity = "contact" | "company";

export const TARGET_FIELDS: Record<ImportEntity, string[]> = {
  contact: ["first_name", "last_name", "full_name", "email", "phone", "title", "company_name", "company_domain", "timezone", "lifecycle", "telegram_username", "notes"],
  company: ["name", "domain", "industry", "size_band", "website", "phone", "description"],
};

const ALIASES: Record<string, string[]> = {
  first_name: ["first name", "firstname", "first", "given name", "prenom", "prénom"],
  last_name: ["last name", "lastname", "last", "surname", "family name", "nom"],
  full_name: ["name", "full name", "contact name", "contact"],
  email: ["email", "e-mail", "email address", "e-mail address", "mail", "work email"],
  phone: ["phone", "phone number", "mobile", "cell", "telephone", "tel", "mobile phone", "work phone"],
  title: ["title", "job title", "position", "role"],
  company_name: ["company", "company name", "organization", "organisation", "account", "account name", "employer"],
  company_domain: ["company domain", "domain", "website", "company website", "url"],
  timezone: ["timezone", "time zone", "tz"],
  lifecycle: ["lifecycle", "lifecycle stage", "status", "type"],
  telegram_username: ["telegram", "telegram username"],
  notes: ["notes", "note", "comments", "description"],
  name: ["name", "company", "company name", "organization", "organisation", "account name"],
  domain: ["domain", "company domain", "website domain"],
  industry: ["industry", "sector", "vertical"],
  size_band: ["size", "employees", "company size", "headcount", "employee count"],
  website: ["website", "url", "web", "homepage"],
  description: ["description", "about", "notes"],
};

const norm = (h: string) => h.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[_\-.]+/g, " ").replace(/\s+/g, " ").trim();

/** Header index → target field (or null = ignore). Each target is used at most once; exact alias beats partial. */
export function guessMapping(headers: string[], entity: ImportEntity): (string | null)[] {
  const targets = TARGET_FIELDS[entity];
  const used = new Set<string>();
  const out: (string | null)[] = headers.map(() => null);
  const score = (h: string, t: string) => {
    const nh = norm(h);
    if (nh === norm(t)) return 3;
    const al = (ALIASES[t] ?? []).map(norm);
    if (al.includes(nh)) return 2;
    return 0;
  };
  const pairs: { i: number; t: string; s: number }[] = [];
  headers.forEach((h, i) => targets.forEach((t) => { const s = score(h, t); if (s > 0) pairs.push({ i, t, s }); }));
  // Stable order: best score, then the target's own priority, then leftmost column.
  pairs.sort((a, b) => b.s - a.s || targets.indexOf(a.t) - targets.indexOf(b.t) || a.i - b.i);
  for (const p of pairs) {
    if (out[p.i] !== null || used.has(p.t)) continue;
    out[p.i] = p.t; used.add(p.t);
  }
  // Website column mapped as company_domain for contacts is fine; for companies, if both website & domain exist the
  // domain column keeps `domain` and website keeps `website` thanks to exact matches.
  return out;
}

// ── Row mapping + validation ────────────────────────────────────────────────────────────────────

export interface RowError { row: number; field: string | null; message: string }

export interface MappedContact {
  row: number; // 1-based data row (header excluded)
  firstName: string | null; lastName: string | null; email: string | null; phone: string | null;
  title: string | null; companyName: string | null; companyDomain: string | null; timezone: string | null;
  lifecycle: string | null; telegramUsername: string | null; notes: string | null;
}

export interface MappedCompany {
  row: number; name: string; domain: string | null; industry: string | null; sizeBand: string | null;
  website: string | null; phone: string | null; description: string | null;
}

const LIFECYCLES = new Set(["lead", "prospect", "customer", "partner", "other"]);
const clean = (v: string | undefined) => { const s = (v ?? "").trim(); return s === "" ? null : s; };

function pick(row: string[], mapping: (string | null)[], field: string): string | null {
  const i = mapping.indexOf(field);
  return i < 0 ? null : clean(row[i]);
}

export function mapContactRows(rows: string[][], mapping: (string | null)[]): { ok: MappedContact[]; errors: RowError[] } {
  const ok: MappedContact[] = [], errors: RowError[] = [];
  rows.forEach((r, idx) => {
    const row = idx + 1;
    let first = pick(r, mapping, "first_name"), last = pick(r, mapping, "last_name");
    const full = pick(r, mapping, "full_name");
    if (!first && !last && full) {
      const parts = full.split(/\s+/);
      first = parts[0] ?? null; last = parts.length > 1 ? parts.slice(1).join(" ") : null;
    }
    const rawEmail = pick(r, mapping, "email");
    const email = normalizeEmail(rawEmail);
    if (rawEmail && !email) { errors.push({ row, field: "email", message: `invalid email "${rawEmail}"` }); return; }
    const rawPhone = pick(r, mapping, "phone");
    const phone = normalizePhone(rawPhone);
    if (rawPhone && !phone) { errors.push({ row, field: "phone", message: `unrecognized phone "${rawPhone}"` }); return; }
    if (!email && !phone && !first && !last) { errors.push({ row, field: null, message: "row needs a name, email or phone" }); return; }
    let lifecycle = pick(r, mapping, "lifecycle");
    if (lifecycle) {
      lifecycle = lifecycle.toLowerCase();
      if (!LIFECYCLES.has(lifecycle)) { errors.push({ row, field: "lifecycle", message: `unknown lifecycle "${lifecycle}"` }); return; }
    }
    const rawDomain = pick(r, mapping, "company_domain");
    ok.push({
      row, firstName: first, lastName: last, email, phone,
      title: pick(r, mapping, "title"), companyName: pick(r, mapping, "company_name"),
      companyDomain: normalizeDomain(rawDomain) ?? companyDomainFromEmail(email),
      timezone: pick(r, mapping, "timezone"), lifecycle,
      telegramUsername: pick(r, mapping, "telegram_username")?.replace(/^@/, "") ?? null, notes: pick(r, mapping, "notes"),
    });
  });
  return { ok, errors };
}

export function mapCompanyRows(rows: string[][], mapping: (string | null)[]): { ok: MappedCompany[]; errors: RowError[] } {
  const ok: MappedCompany[] = [], errors: RowError[] = [];
  rows.forEach((r, idx) => {
    const row = idx + 1;
    const name = pick(r, mapping, "name");
    if (!name) { errors.push({ row, field: "name", message: "company name is required" }); return; }
    const rawDomain = pick(r, mapping, "domain");
    const website = pick(r, mapping, "website");
    const domain = normalizeDomain(rawDomain) ?? normalizeDomain(website);
    if (rawDomain && !normalizeDomain(rawDomain)) { errors.push({ row, field: "domain", message: `invalid domain "${rawDomain}"` }); return; }
    const rawPhone = pick(r, mapping, "phone");
    ok.push({
      row, name, domain, industry: pick(r, mapping, "industry"), sizeBand: pick(r, mapping, "size_band"),
      website, phone: normalizePhone(rawPhone) ?? rawPhone, description: pick(r, mapping, "description"),
    });
  });
  return { ok, errors };
}

// ── Import plan (dedupe against existing + within file) ─────────────────────────────────────────

export type DedupeMode = "skip" | "update" | "create";

export interface PlanItem<T> { row: number; op: "create" | "update" | "skip"; existingId: string | null; data: T }

/**
 * `existing` maps identity key (email for contacts, domain for companies) → record id.
 * Rows without an identity key are always created. A repeated key inside the file merges into the first row
 * (later non-empty values fill empty ones) and is reported as a duplicate row.
 */
export function planImport<T extends { row: number }>(
  items: T[], keyOf: (t: T) => string | null, existing: Map<string, string>, mode: DedupeMode,
): { plan: PlanItem<T>[]; inFileDuplicates: number[] } {
  const plan: PlanItem<T>[] = [];
  const firstByKey = new Map<string, PlanItem<T>>();
  const inFileDuplicates: number[] = [];
  for (const it of items) {
    const key = keyOf(it);
    if (key && mode !== "create") {
      const prior = firstByKey.get(key);
      if (prior) {
        inFileDuplicates.push(it.row);
        const merged = { ...prior.data } as Record<string, unknown>;
        for (const [k, v] of Object.entries(it)) if (k !== "row" && (merged[k] === null || merged[k] === undefined) && v !== null) merged[k] = v;
        prior.data = merged as T;
        continue;
      }
    }
    const existingId = key ? existing.get(key) ?? null : null;
    const op: PlanItem<T>["op"] = existingId === null || mode === "create" ? "create" : mode === "update" ? "update" : "skip";
    const item: PlanItem<T> = { row: it.row, op, existingId: op === "create" ? null : existingId, data: it };
    plan.push(item);
    if (key) firstByKey.set(key, item);
  }
  return { plan, inFileDuplicates };
}

export function countPlan(plan: PlanItem<unknown>[], errors: RowError[]) {
  return {
    created: plan.filter((p) => p.op === "create").length,
    updated: plan.filter((p) => p.op === "update").length,
    skipped: plan.filter((p) => p.op === "skip").length,
    errors: errors.length,
  };
}

/** Downloadable error file: original columns + an "error" column. */
export function errorCsv(header: string[], rows: string[][], errors: RowError[]): string {
  const byRow = new Map<number, string[]>();
  for (const e of errors) {
    const arr = byRow.get(e.row) ?? [];
    arr.push(e.message);
    byRow.set(e.row, arr);
  }
  const out = [...byRow.entries()].sort((a, b) => a[0] - b[0]).map(([row, msgs]) => [...(rows[row - 1] ?? []), msgs.join("; ")]);
  return toCsv([...header, "error"], out);
}
