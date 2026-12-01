/**
 * Column -> field mapping and per-type value normalisation, shared by CSV/Excel import and provider field mapping.
 * Works on the RecordFieldDefinition shape from the contract draft (swap the import for "@one/contract" at freeze).
 */
import type { RecordFieldDefinition, RecordFieldValue } from "@one/contract";

export const norm = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Generic aliases that apply to any record type (module aliases are added on top). */
const COMMON: Record<string, string[]> = {
  email: ["e mail", "email address", "e mail address", "mail", "mail address", "email addr", "primary email", "work email", "personal email", "business email", "contact email"],
  phone: ["phone number", "telephone", "tel", "mobile", "cell", "primary phone", "work phone"],
  first_name: ["first", "firstname", "given name", "forename"],
  last_name: ["last", "lastname", "surname", "family name"],
  full_name: ["name", "contact name", "contact", "full name", "display name", "person name", "your name"],
  name: ["company", "company name", "organization", "organisation", "account name", "business name", "customer name", "display name"],
  website: ["url", "web", "site", "homepage", "web site"],
  domain: ["company domain", "website domain"],
  title: ["job title", "position", "role"],
  notes: ["note", "comments", "description", "memo"],
  number: ["invoice number", "invoice no", "invoice", "doc number", "reference", "ref", "bill number"],
  due_date: ["due", "due on", "payment due"],
  issue_date: ["date", "invoice date", "issued", "txn date", "bill date"],
  total_cents: ["total", "amount", "total amount", "grand total"],
  currency: ["ccy", "currency code"],
  sku: ["item code", "product code", "code"],
};

export interface ColumnGuess { column: string; field: string | null; confidence: "exact" | "alias" | "none" }

/** "E-mail Address", "EmailAddress", "email_address" -> "emailaddress": spacing and punctuation do not matter. */
const compact = (s: string) => norm(s).replace(/ /g, "");
/** Words that qualify a header without changing what it holds ("Primary Email", "Work Phone", "Your Name"). */
const QUALIFIERS = new Set(["primary", "main", "work", "personal", "home", "your", "the"]);
const loose = (s: string) => compact(norm(s).split(" ").filter((w) => !QUALIFIERS.has(w)).join(" "));

/**
 * Each field is used at most once; exact key/label matches win over aliases; left-most column wins ties. Each pass
 * is tried as written, then ignoring spaces and punctuation, then without qualifier words (design B M8).
 */
export function guessMapping(columns: string[], fields: RecordFieldDefinition[]): ColumnGuess[] {
  const writable = fields.filter((f) => !f.readOnly);
  const keys = [norm, compact, loose];
  const exact = keys.map(() => new Map<string, string>()), alias = keys.map(() => new Map<string, string>());
  const add = (m: Map<string, string>, k: string, v: string) => { if (k && !m.has(k)) m.set(k, v); };
  for (const f of writable) keys.forEach((kf, n) => { add(exact[n]!, kf(f.key), f.key); add(exact[n]!, kf(f.label), f.key); });
  for (const f of writable) for (const a of [...(f.aliases ?? []), ...(COMMON[f.key] ?? [])]) keys.forEach((kf, n) => add(alias[n]!, kf(a), f.key));
  const taken = new Set<string>();
  const out: ColumnGuess[] = columns.map((c) => ({ column: c, field: null, confidence: "none" }));
  for (let n = 0; n < keys.length; n++) {
    for (const pass of ["exact", "alias"] as const) {
      out.forEach((g, i) => {
        if (g.field) return;
        const k = (pass === "exact" ? exact : alias)[n]!.get(keys[n]!(columns[i] as string));
        if (k && !taken.has(k)) { g.field = k; g.confidence = pass; taken.add(k); }
      });
    }
  }
  // A full-name column is the default only when no column already goes to a first or last name (design B M8).
  if (splitsFullName(fields)) {
    const own = out.some((g) => g.field === "first_name" || g.field === "last_name");
    for (const g of out) if (own && g.field === "full_name") { g.field = null; g.confidence = "none"; }
  }
  return out;
}

/** True when a type stores a person's name as first + last and takes a full name that is split into them (CRM contacts). */
export function splitsFullName(fields: readonly RecordFieldDefinition[]): boolean {
  const w = (k: string) => fields.some((f) => f.key === k && !f.readOnly);
  return w("first_name") && w("last_name") && w("full_name");
}

/** How the full-name target reads in the column list: "Full name (split into first and last)". */
export function targetLabel(f: RecordFieldDefinition, fields: readonly RecordFieldDefinition[]): string {
  return f.key === "full_name" && splitsFullName(fields) ? `${f.label} (split into first and last)` : f.label;
}

/**
 * "Alice Martin" -> Alice / Martin; "Mary Ann Lee" -> Mary Ann / Lee; "Cher" -> Cher / none; "Lovelace, Ada" -> Ada /
 * Lovelace (address-book exports). Same rule as CRM's own split, so the check shows what CRM stores.
 */
export function splitFullName(name: string): { first: string | null; last: string | null } {
  const comma = name.split(",").map((x) => x.trim());
  if (comma.length === 2 && comma[0] && comma[1]) return { first: comma[1], last: comma[0] };
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { first: null, last: null };
  if (parts.length === 1) return { first: parts[0]!, last: null };
  return { first: parts.slice(0, -1).join(" "), last: parts[parts.length - 1]! };
}

export interface NormalizeResult { value: RecordFieldValue; error: string | null }

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };

/** Accepts YYYY-MM-DD, YYYY/MM/DD, D Mon YYYY, Mon D YYYY, and DD/MM/YYYY or MM/DD/YYYY per `dayFirst`. */
export function parseDate(s: string, dayFirst = false): string | null {
  const t = s.trim();
  let y: number, m: number, d: number;
  let r = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/.exec(t);
  if (r) { y = +r[1]!; m = +r[2]!; d = +r[3]!; }
  else if ((r = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/.exec(t))) {
    const a = +r[1]!, b = +r[2]!; y = +r[3]!; if (y < 100) y += 2000;
    if (a > 12) { d = a; m = b; } else if (b > 12) { m = a; d = b; } else if (dayFirst) { d = a; m = b; } else { m = a; d = b; }
  } else if ((r = /^(\d{1,2})\s+([a-z]{3,9})\.?,?\s+(\d{4})$/i.exec(t))) { d = +r[1]!; m = MONTHS[r[2]!.toLowerCase().slice(0, r[2]!.toLowerCase().startsWith("sept") ? 4 : 3)] ?? 0; y = +r[3]!; }
  else if ((r = /^([a-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/i.exec(t))) { m = MONTHS[r[1]!.toLowerCase().slice(0, r[1]!.toLowerCase().startsWith("sept") ? 4 : 3)] ?? 0; d = +r[2]!; y = +r[3]!; }
  else return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (m < 1 || m > 12 || dt.getUTCDate() !== d || dt.getUTCMonth() !== m - 1) return null;
  return dt.toISOString().slice(0, 10);
}

/** "1,234.50", "$1 234,50", "(12.00)", "-12" -> integer cents. Decimal comma accepted when unambiguous. */
export function parseMoneyCents(s: string): number | null {
  let t = s.trim().replace(/[\s ]/g, "").replace(/^[A-Z]{3}|[A-Z]{3}$/g, "").replace(/[$€£¥₹]/g, "");
  let neg = false;
  if (/^\(.*\)$/.test(t)) { neg = true; t = t.slice(1, -1); }
  if (t.startsWith("-")) { neg = !neg; t = t.slice(1); }
  if (t.endsWith("-")) { neg = !neg; t = t.slice(0, -1); }
  if (!/^[\d.,']+$/.test(t)) return null;
  const lastDot = t.lastIndexOf("."), lastComma = t.lastIndexOf(",");
  t = t.replace(/'/g, ",");
  let intPart = t, frac = "", thousands: string | null = null;
  if (lastDot >= 0 && lastComma >= 0) { const dsep = lastDot > lastComma ? "." : ","; thousands = dsep === "." ? "," : "."; const i = t.lastIndexOf(dsep); intPart = t.slice(0, i); frac = t.slice(i + 1); }
  else {
    const sep = lastDot >= 0 ? "." : lastComma >= 0 ? "," : null;
    if (sep) {
      const parts = t.split(sep);
      if (parts.length > 2 || (sep === "," && (parts[1] ?? "").length === 3)) thousands = sep;
      else { intPart = parts[0] ?? ""; frac = parts[1] ?? ""; }
    }
  }
  if (thousands) {
    const groups = intPart.split(thousands);
    if (groups.some((g, i) => (i === 0 ? !/^\d{1,3}$/.test(g) : !/^\d{3}$/.test(g)))) return null;
    intPart = groups.join("");
  }
  if (!/^\d*$/.test(intPart) || !/^\d*$/.test(frac) || (intPart === "" && frac === "")) return null;
  const f = (frac + "000").slice(0, 3);
  const cents = Number(intPart || "0") * 100 + Number(f.slice(0, 2)) + (Number(f[2]) >= 5 ? 1 : 0);
  return neg ? -cents : cents;
}

export function normalizeValue(raw: string, f: RecordFieldDefinition, opts: { dayFirst?: boolean } = {}): NormalizeResult {
  const s = raw.trim();
  if (s === "") return f.required ? { value: null, error: `${f.label} is required.` } : { value: null, error: null };
  const bad = (what: string): NormalizeResult => ({ value: null, error: `${f.label}: "${s.slice(0, 60)}" is not ${what}.` });
  switch (f.type) {
    case "email": {
      const e = s.toLowerCase().replace(/^mailto:/, "");
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? { value: e, error: null } : bad("a valid email address");
    }
    case "phone": {
      const digits = s.replace(/[^\d+]/g, "");
      return digits.replace(/\D/g, "").length >= 7 ? { value: s.startsWith("+") ? "+" + digits.replace(/\D/g, "") : digits.replace(/\D/g, ""), error: null } : bad("a phone number");
    }
    case "url": {
      const u = /^https?:\/\//i.test(s) ? s : `https://${s}`;
      try { return { value: new URL(u).toString().replace(/\/$/, ""), error: null }; } catch { return bad("a web address"); }
    }
    case "number": {
      const n = Number(s.replace(/[\s,]/g, ""));
      return Number.isFinite(n) ? { value: n, error: null } : bad("a number");
    }
    case "money": {
      const c = parseMoneyCents(s);
      return c === null ? bad("an amount") : { value: c, error: null };
    }
    case "date": {
      const d = parseDate(s, opts.dayFirst);
      return d ? { value: d, error: null } : bad("a date (use YYYY-MM-DD)");
    }
    case "datetime": {
      const d = new Date(s);
      return Number.isNaN(d.getTime()) ? bad("a date and time") : { value: d.toISOString(), error: null };
    }
    case "boolean": {
      const v = s.toLowerCase();
      if (["yes", "y", "true", "1", "x", "on"].includes(v)) return { value: true, error: null };
      if (["no", "n", "false", "0", "off"].includes(v)) return { value: false, error: null };
      return bad("yes or no");
    }
    case "select": {
      const o = (f.options ?? []).find((x) => norm(x.value) === norm(s) || norm(x.label) === norm(s));
      return o ? { value: o.value, error: null } : bad(`one of: ${(f.options ?? []).map((x) => x.label).join(", ")}`);
    }
    case "list": return { value: s.split(/[;|\n]/).map((x) => x.trim()).filter(Boolean), error: null };
    default: return { value: s, error: null };
  }
}

/** errors block the row; notes do not (the row is saved without that value). */
export interface MappedRow { row: number; fields: Record<string, RecordFieldValue>; errors: string[]; notes: string[] }

/**
 * Apply a mapping (column -> field key or null) to object rows. `row` is the line in the file (`opts.lines[i]`, from the
 * parser); without it, data rows + 1 (header = row 1).
 */
export function mapRows(records: Record<string, string>[], mapping: Record<string, string | null>, fields: RecordFieldDefinition[], opts: { dayFirst?: boolean; lines?: readonly number[] } = {}): MappedRow[] {
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const required = fields.filter((f) => f.required && !f.readOnly);
  const split = splitsFullName(fields);
  return records.map((rec, i) => {
    const out: Record<string, RecordFieldValue> = {};
    const errors: string[] = [];
    const notes: string[] = [];
    for (const [col, key] of Object.entries(mapping)) {
      if (!key) continue;
      const f = byKey.get(key);
      if (!f || f.readOnly) continue;
      const r = normalizeValue(rec[col] ?? "", { ...f, required: false }, opts);
      // An unknown choice in an optional field does not cost the whole row (same rule as the receiving app):
      // the row is saved without that value and the line says so.
      if (r.error && f.type === "select" && !f.required) notes.push(`${r.error.replace(/\.$/, "")}, so it was left as it was.`);
      else if (r.error) errors.push(r.error);
      else if (r.value !== null) out[key] = r.value;
    }
    // A full name is split here, so the check and the result show the first and last name that will be stored. A first or
    // last name from its own column wins: the full name then adds nothing (design B M8).
    if (split && typeof out.full_name === "string") {
      if (!filled(out.first_name) && !filled(out.last_name)) {
        const n = splitFullName(out.full_name);
        if (n.first) out.first_name = n.first;
        if (n.last) out.last_name = n.last;
      }
      delete out.full_name;
    }
    for (const f of required) if (out[f.key] === undefined || out[f.key] === null) errors.push(`${f.label} is required.`);
    return { row: opts.lines?.[i] ?? i + 2, fields: out, errors, notes };
  });
}

const filled = (v: RecordFieldValue | undefined) => v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "") && !(Array.isArray(v) && v.length === 0);

/** Guess day-first dates from a sample: any first component > 12 -> day-first; any second > 12 -> month-first. */
export function guessDayFirst(samples: string[]): boolean {
  for (const s of samples) {
    const r = /^(\d{1,2})[-/.](\d{1,2})[-/.]\d{2,4}$/.exec(s.trim());
    if (!r) continue;
    if (+r[1]! > 12) return true;
    if (+r[2]! > 12) return false;
  }
  return false;
}

/* ───────────── whole-file checks (design B M8/M9, check A m6) ───────────── */

/** Fields that say which record a row is: match keys and name-like fields. */
const NAME_KEYS = ["full_name", "first_name", "last_name", "name", "title", "number", "code", "sku"];

/**
 * When a type has no required field (CRM contacts), a row still needs something that names it, or it would be saved
 * as a blank record. Returns those fields' labels, or [] when the type's required fields already do the job.
 */
export function identityLabels(fields: RecordFieldDefinition[]): string[] {
  const writable = fields.filter((f) => !f.readOnly);
  if (writable.some((f) => f.required)) return [];
  const ids = writable.filter((f) => NAME_KEYS.includes(f.key)).sort((a, b) => NAME_KEYS.indexOf(a.key) - NAME_KEYS.indexOf(b.key));
  return [...ids, ...writable.filter((f) => f.matchKey && !NAME_KEYS.includes(f.key))].map((f) => f.label);
}

/** "a", "a or b", "a, b or c". */
export function orList(items: string[]): string {
  return items.length <= 1 ? items[0] ?? "" : `${items.slice(0, -1).join(", ")} or ${items[items.length - 1]}`;
}

/** Marks rows that have none of the identity fields (in place). `after`: the import ran, so say the line was skipped. */
export function checkIdentity(rows: MappedRow[], fields: RecordFieldDefinition[], opts: { after?: boolean } = {}): void {
  const labels = identityLabels(fields);
  if (!labels.length) return;
  const keys = new Set(fields.filter((f) => labels.includes(f.label)).map((f) => f.key));
  // A split full name lands in first/last name, so those count for it.
  if (keys.has("full_name")) { keys.add("first_name"); keys.add("last_name"); }
  const words = orList(labels.map((l) => l.toLowerCase()));
  const what = opts.after ? "so it was skipped." : "so it will be skipped.";
  for (const r of rows) {
    if (r.errors.length) continue;
    if (![...keys].some((k) => filled(r.fields[k]))) r.errors.push(`This line has no ${words}, ${what}`);
  }
}

/** Key sets that find an existing record: the type's compound keys, else each match-key field on its own. */
export function matchKeySets(type: { fields: RecordFieldDefinition[]; matchKeys?: string[][] }): string[][] {
  if (type.matchKeys?.length) return type.matchKeys;
  return type.fields.filter((f) => f.matchKey && !f.readOnly).map((f) => [f.key]);
}

const keyText = (v: RecordFieldValue | undefined) => (v === undefined || v === null || v === "" ? null : (Array.isArray(v) ? v.join(";") : String(v)).trim().toLowerCase());

/**
 * Lines that find the same record as an earlier line of the file (same email, same invoice number...). A plain copy
 * (nothing new on it) is marked `copyOf` and is not sent; one with different details is a problem, because only one of
 * the two can win and the import cannot know which (design B M9: the duplicate used to turn silently into
 * "Unchanged" and the trial run counted it as a second new record). Mutates rows; returns how many copies.
 */
export function checkDuplicates(rows: (MappedRow & { copyOf?: number })[], type: { fields: RecordFieldDefinition[]; matchKeys?: string[][] }): number {
  const sets = matchKeySets(type);
  if (!sets.length) return 0;
  const label = (k: string) => type.fields.find((f) => f.key === k)?.label.toLowerCase() ?? k;
  const seen = sets.map(() => new Map<string, MappedRow>());
  let copies = 0;
  for (const r of rows) {
    if (r.errors.length) continue;
    let first: MappedRow | undefined, by: string[] | undefined;
    const ks = sets.map((set) => { const parts = set.map((k) => keyText(r.fields[k])); return parts.every((p) => p !== null) ? parts.join("\u0000") : null; });
    ks.forEach((k, n) => { if (!first && k !== null && seen[n]!.has(k)) { first = seen[n]!.get(k); by = sets[n]; } });
    if (first && by) {
      const same = Object.entries(r.fields).every(([k, v]) => keyText(first!.fields[k]) === keyText(v));
      const what = by.map(label).join(" and ");
      if (same) { r.copyOf = first.row; copies++; r.notes.push(`A copy of line ${first.row}, so it is not added again.`); }
      else r.errors.push(`Has the same ${what} as line ${first.row} but different details. Only line ${first.row} is imported. Put the details on one line and import it again.`);
      continue;
    }
    ks.forEach((k, n) => { if (k !== null && !seen[n]!.has(k)) seen[n]!.set(k, r); });
  }
  return copies;
}
