/**
 * CSV / Excel import and export for every record type, over ctx.records (contract 1.3.0). Server-only.
 * Import: read file -> pick sheet -> guess mapping -> map + validate -> dry run -> import in batches (core splits by the
 * module's batchSize) -> per-row results + an errors spreadsheet. Export: page through ctx.records.list.
 */
import type { Records, RecordFieldDefinition, RecordRef, RecordTypeInfo, RecordUpsertResult, RecordFieldValue } from "@one/contract";
import { parseCsvLines, rowsToObjects, toCsv, TabularError, TABLE_LIMITS } from "../tabular/csv.ts";
import { isXlsx, readXlsx, writeXlsx } from "../tabular/xlsx.ts";
import { checkDuplicates, checkIdentity, guessDayFirst, guessMapping, identityLabels, mapRows, norm, orList, splitsFullName, type ColumnGuess, type MappedRow } from "../tabular/mapping.ts";
import { missingImportOptions } from "../sync/engine.ts";
import { gzipSync, gunzipSync } from "node:zlib";

export const MAX_IMPORT_ROWS = TABLE_LIMITS.maxRows - 1;
const dec = new TextDecoder("utf-8", { fatal: false });

/** `lines[i]` = line (CSV) or sheet row (Excel) of `records[i]` as the person sees it in their file. */
export interface ParsedFile { sheets: string[]; sheet: string | null; header: string[]; records: Record<string, string>[]; lines?: number[] }

/** Parse an uploaded file (CSV or XLSX, sniffed by content). Throws TabularError with a plain message. */
export function parseUpload(bytes: Uint8Array, opts: { sheet?: string } = {}): ParsedFile {
  if (bytes.length === 0) throw new TabularError("The file is empty.");
  let rows: string[][], lines: number[] | undefined, sheets: string[] = [], sheet: string | null = null;
  if (isXlsx(bytes)) {
    const all = readXlsx(bytes);
    sheets = all.map((s) => s.name);
    const pick = opts.sheet ? all.find((s) => s.name === opts.sheet) : all.find((s) => s.rows.length > 1) ?? all[0];
    if (!pick) throw new TabularError(opts.sheet ? `The workbook has no sheet named "${opts.sheet}".` : "The workbook has no sheets.");
    rows = pick.rows; lines = pick.lines; sheet = pick.name;
  } else {
    const text = dec.decode(bytes);
    if (text.includes("\u0000")) throw new TabularError("This file is not a CSV or Excel file.");
    ({ rows, lines } = parseCsvLines(text));
  }
  const { header, records } = rowsToObjects(rows);
  if (header.length === 0) throw new TabularError("The file has no header row. The first row must name the columns.");
  if (records.length === 0) throw new TabularError("The file has a header row but no data rows.");
  if (records.length > MAX_IMPORT_ROWS) throw new TabularError(`The file has ${records.length.toLocaleString("en")} rows. Import up to ${MAX_IMPORT_ROWS.toLocaleString("en")} at a time.`);
  return { sheets, sheet, header, records, lines: lines?.slice(1, records.length + 1) };
}

/**
 * A parsed file kept next to the upload (parsed once). Cells are stored in header order, so
 * the JSON holds each header name once. Reading it back needs no CSV or workbook parsing.
 */
export function packParsed(file: ParsedFile): Uint8Array {
  const rows = file.records.map((r) => file.header.map((h) => r[h] ?? ""));
  return gzipSync(new TextEncoder().encode(JSON.stringify({ v: 1, sheets: file.sheets, sheet: file.sheet, header: file.header, rows, lines: file.lines ?? null })));
}

/** packParsed's bytes back to a ParsedFile; null when they are not a kept parse (then parse the upload again). */
export function unpackParsed(bytes: Uint8Array): ParsedFile | null {
  let o: { v?: unknown; sheets?: unknown; sheet?: unknown; header?: unknown; rows?: unknown; lines?: unknown };
  try { o = JSON.parse(new TextDecoder().decode(gunzipSync(bytes, { maxOutputLength: 256 * 1024 * 1024 }))); } catch { return null; }
  if (!o || o.v !== 1 || !Array.isArray(o.header) || !Array.isArray(o.rows) || !Array.isArray(o.sheets)) return null;
  const header = o.header as string[];
  const records = (o.rows as string[][]).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
  return { sheets: o.sheets as string[], sheet: typeof o.sheet === "string" ? o.sheet : null, header, records, ...(Array.isArray(o.lines) ? { lines: o.lines as number[] } : {}) };
}

type Checked = MappedRow & { copyOf?: number };

/** Map + validate every row, then the whole-file checks: rows that name nothing, lines repeated in the file. */
function checkRows(file: ParsedFile, type: RecordTypeInfo, mapping: Record<string, string | null>, dayFirst: boolean, after = false): { rows: Checked[]; copies: number } {
  const rows: Checked[] = mapRows(file.records, mapping, type.fields, { dayFirst, ...(file.lines ? { lines: file.lines } : {}) });
  checkIdentity(rows, type.fields, { after });
  const copies = checkDuplicates(rows, type);
  return { rows, copies };
}

/** What a person calls the record on a line: "Alice Martin", "Acme Bakery", "Invoice INV-0012", "ann@x.test". */
export function recordName(type: Pick<RecordTypeInfo, "label">, f: Readonly<Record<string, RecordFieldValue>>): string | null {
  const s = (k: string) => (typeof f[k] === "string" && (f[k] as string).trim() ? (f[k] as string).trim() : null);
  const person = [s("first_name"), s("last_name")].filter(Boolean).join(" ") || null;
  const named = s("full_name") ?? person ?? s("name") ?? s("title");
  if (named) return named;
  const code = s("number") ?? s("code") ?? s("sku") ?? s("reference");
  if (code) return `${type.label} ${code}`;
  return s("email") ?? s("domain");
}

export interface ImportPreview {
  guesses: ColumnGuess[];
  dayFirst: boolean;
  /** First rows as they will be imported, with problems. */
  sample: { row: number; fields: Record<string, RecordFieldValue>; errors: string[]; notes: string[]; copyOf?: number }[];
  invalidRows: number;
  /** Lines that repeat an earlier line exactly: not sent, counted as unchanged. */
  copies: number;
  /** Every line with a problem or a note across the whole file (first 50), so a duplicate on line 600 shows at check. */
  issues: { row: number; message: string; fix: boolean }[];
  missingRequired: string[];
  /** Required batch options (e.g. the audience's consent choice) not chosen yet: the import is blocked until set. */
  missingOptions: string[];
  /** Plain warnings that do not block the import (no column goes to a name: design B M8). */
  warnings: string[];
}

/** People-like types (first + last name): warn when no column goes to a name, before anyone imports nameless records. */
export function nameWarnings(type: Pick<RecordTypeInfo, "fields" | "pluralLabel">, used: ReadonlySet<string | null>): string[] {
  const hasNameFields = type.fields.some((f) => f.key === "first_name" && !f.readOnly) && type.fields.some((f) => f.key === "last_name" && !f.readOnly);
  if (!hasNameFields || ["first_name", "last_name", "full_name"].some((k) => used.has(k))) return [];
  const many = type.pluralLabel.toLowerCase();
  const pick = `Choose the column with names above${splitsFullName(type.fields) ? " (a column with full names can go to \"Full name\")" : ""}.`;
  return [used.has("email")
    ? `No column goes to a name, so these ${many} will be saved without names and shown by their email. ${pick}`
    : `No column goes to a name or an email, so these ${many} will have no name. ${pick}`];
}

export function previewImport(file: ParsedFile, type: RecordTypeInfo, mapping?: Record<string, string | null>, opts: { dayFirst?: boolean; options?: Record<string, RecordFieldValue> } = {}): ImportPreview {
  const guesses = guessMapping(file.header, type.fields);
  const map = mapping ?? Object.fromEntries(guesses.map((g) => [g.column, g.field]));
  const dateCols = Object.entries(map).filter(([, f]) => type.fields.find((x) => x.key === f)?.type === "date").map(([c]) => c);
  const dayFirst = opts.dayFirst ?? guessDayFirst(file.records.slice(0, 200).flatMap((r) => dateCols.map((c) => r[c] ?? "")));
  const { rows: mapped, copies } = checkRows(file, type, map, dayFirst);
  const used = new Set(Object.values(map).filter(Boolean));
  const ident = identityLabels(type.fields);
  const identMapped = !ident.length || type.fields.some((f) => ident.includes(f.label) && used.has(f.key));
  return {
    guesses, dayFirst,
    sample: mapped.slice(0, 10),
    invalidRows: mapped.filter((m) => m.errors.length).length,
    copies,
    issues: mapped.filter((m) => m.errors.length || m.notes.length).slice(0, 50)
      .map((m) => ({ row: m.row, message: [...m.errors, ...m.notes].join(" "), fix: m.errors.length > 0 })),
    // A type with no required field still needs one column that names the record (design B M8).
    missingRequired: [...type.fields.filter((f) => f.required && !f.readOnly && !used.has(f.key)).map((f) => f.label), ...(identMapped ? [] : [orList(ident)])],
    missingOptions: missingImportOptions(type, opts.options),
    warnings: nameWarnings(type, used),
  };
}

export interface ImportOutcome {
  counts: Record<RecordUpsertResult["results"][number]["status"] | "invalid", number>;
  createdIds: string[];
  /**
   * Line messages, by line. `fix: true` = the row was not saved and belongs in the problems file; `fix: false` = it was
   * saved (or was a plain copy) and the line only says something about it.
   */
  problems: { row: number; message: string; fix: boolean }[];
  /** The records added or updated, by name (first 50), so the check and the result say "Alice Martin", not only counts. */
  saved: { row: number; name: string; status: "created" | "updated" }[];
}

const period = (m: string) => (/[.!?]$/.test(m.trim()) ? m.trim() : `${m.trim()}.`);

/** Run (or dry-run) an import. Rows that fail validation never reach the module. */
export async function runImport(records: Pick<Records, "upsert">, file: ParsedFile, type: RecordTypeInfo, mapping: Record<string, string | null>, opts: { dryRun?: boolean; dayFirst?: boolean; mode?: "create_or_update" | "create_only" | "update_only"; chunk?: number; options?: Record<string, RecordFieldValue> } = {}): Promise<ImportOutcome> {
  const missingOpts = missingImportOptions(type, opts.options);
  if (missingOpts.length) throw new Error(`Choose ${missingOpts.join(", ")} before importing.`);
  const { rows: mapped } = checkRows(file, type, mapping, opts.dayFirst ?? false, !(opts.dryRun ?? false));
  const counts: ImportOutcome["counts"] = { created: 0, updated: 0, unchanged: 0, archived: 0, skipped: 0, conflict: 0, error: 0, needs_review: 0, invalid: 0 };
  const problems: ImportOutcome["problems"] = [];
  const saved: ImportOutcome["saved"] = [];
  const createdIds: string[] = [];
  const dry = opts.dryRun ?? false;
  const byRow = new Map(mapped.map((m) => [m.row, m]));
  const valid = mapped.filter((m) => {
    if (m.errors.length === 0) {
      if (m.notes.length) problems.push({ row: m.row, message: m.notes.join(" "), fix: false });
      // A plain copy of an earlier line: the first line already brings it in (same count in the trial run and the import).
      if (m.copyOf !== undefined) { counts.unchanged++; return false; }
      return true;
    }
    counts.invalid++; problems.push({ row: m.row, message: m.errors.join(" "), fix: true });
    return false;
  });
  const chunk = opts.chunk ?? 1000;
  for (let i = 0; i < valid.length; i += chunk) {
    const part = valid.slice(i, i + chunk);
    const res = await records.upsert(type.ref, { source: { provider: "spreadsheet", connectionId: null, kind: "import" }, rows: part.map((m) => ({ key: `row:${m.row}`, fields: m.fields })), mode: opts.mode ?? "create_or_update", dryRun: dry, ...(opts.options && Object.keys(opts.options).length ? { options: opts.options } : {}) });
    for (const r of res.results) {
      counts[r.status] = (counts[r.status] ?? 0) + 1;
      if (r.status === "created" && r.id) createdIds.push(r.id);
      const row = Number(r.key.slice(4));
      const name = recordName(type, byRow.get(row)?.fields ?? {});
      const kept = r.conflicts?.length ? `Kept the value already in One for: ${r.conflicts.map((c) => type.fields.find((f) => f.key === c.field)?.label ?? c.field).join(", ")}.` : null;
      if (r.status === "created" || r.status === "updated") {
        const who = name ?? `The ${type.label.toLowerCase()} on line ${row}`;
        if (saved.length < 50) saved.push({ row, name: who, status: r.status });
        // The line names the record it is about, then what the app said (design B M9: "Company "Acme Bakery" will be
        // added" alone read as if the company were the record imported). Mixed rows (one field filled, another kept)
        // carry conflicts without a message: report those too.
        if (r.message || kept) {
          const verb = r.status === "created" ? (dry ? "will be added" : "added") : (dry ? "will be updated" : "updated");
          problems.push({ row, message: [`${who} ${verb}.`, r.message ? period(r.message) : null, kept].filter(Boolean).join(" "), fix: false });
        }
      } else if (r.status === "error" || r.status === "skipped" || r.status === "conflict" || r.status === "needs_review") {
        const why = [r.message ? period(r.message) : null, kept].filter(Boolean).join(" ") || (dry ? "It would not be saved." : "It was not saved.");
        problems.push({ row, message: name ? `${name}: ${why}` : why, fix: true });
      }
    }
  }
  problems.sort((a, b) => a.row - b.row);
  saved.sort((a, b) => a.row - b.row);
  return { counts, createdIds, problems, saved };
}

/** The original rows that had problems, with an extra "Problem" column, as CSV (re-importable after fixing). */
/** Only rows that were not saved (`fix`); lines that were saved with a note are not in it (check A n10). */
export function errorsCsv(file: ParsedFile, problems: { row: number; message: string; fix?: boolean }[]): string {
  const index = new Map((file.lines ?? file.records.map((_, i) => i + 2)).map((line, i) => [line, i]));
  const byRow = new Map<number, string[]>();
  for (const p of problems) if (p.fix !== false) byRow.set(p.row, [...(byRow.get(p.row) ?? []), p.message]);
  const rows = [...byRow.entries()].sort((a, b) => a[0] - b[0]).map(([row, msgs]) => [...file.header.map((h) => file.records[index.get(row) ?? -1]?.[h] ?? ""), msgs.join(" ")]);
  return toCsv([...file.header, "Problem"], rows);
}

/** True when the import has rows to put in a problems file (the service should only make the file then). */
export const hasRowsToFix = (problems: readonly { fix?: boolean }[]) => problems.some((p) => p.fix !== false);

export type ExportFormat = "csv" | "xlsx";

/**
 * Export every row the caller can read. Columns = chosen keys (default: all fields) with labels as headers. Values are
 * written as people read them and as import reads them back (check A m8): a choice by its label ("Void", not "void"),
 * yes/no as "Yes"/"No", and a link to another record by that record's name (a customer, an account) instead of its id.
 * A link that cannot be named (no access to that list, record gone) keeps its id.
 */
export async function exportRecords(records: Pick<Records, "list">, type: RecordTypeInfo, format: ExportFormat, opts: { columns?: string[]; pageSize?: number; maxRows?: number } = {}): Promise<{ bytes: Uint8Array; contentType: string; fileName: string; rows: number }> {
  const cols = (opts.columns?.length ? opts.columns : type.fields.map((f) => f.key)).filter((k) => type.fields.some((f) => f.key === k));
  const defs = cols.map((k) => type.fields.find((f) => f.key === k)!);
  const header = defs.map((f) => f.label ?? f.key);
  const out: RecordFieldValue[][] = [];
  let cursor: string | null = null;
  const max = opts.maxRows ?? 200_000;
  do {
    const page = await records.list(type.ref as RecordRef, { cursor, limit: opts.pageSize ?? 500 });
    for (const r of page.rows) {
      out.push(defs.map((f) => {
        const v = r.fields[f.key] ?? null;
        // money = integer minor units of the row's currency (contract doc, 1.3.1 request #1): show as a decimal amount
        if (typeof v === "number" && f.type === "money") return v / 10 ** currencyExponent(r.fields.currency);
        // a choice by its label; also a text field that lists its choices (a payment's method: "bank" -> "Bank transfer")
        if (f.options?.length && typeof v === "string") return f.options.find((o) => o.value === v)?.label ?? v;
        if (f.type === "boolean" && typeof v === "boolean") return v ? "Yes" : "No";
        return v;
      }));
      if (out.length >= max) break;
    }
    cursor = out.length >= max ? null : page.nextCursor;
  } while (cursor);
  await nameReferences(records, defs, out);
  const keep = sameAsLink(defs, out);
  if (keep.length < defs.length) {
    header.splice(0, header.length, ...keep.map((i) => header[i]!));
    for (let r = 0; r < out.length; r++) out[r] = keep.map((i) => out[r]![i]!);
  }
  const stamp = new Date().toISOString().slice(0, 10);
  const base = `${type.pluralLabel.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${stamp}`;
  if (format === "xlsx") {
    return { bytes: writeXlsx([{ name: type.pluralLabel, header, rows: out }]), contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", fileName: `${base}.xlsx`, rows: out.length };
  }
  return { bytes: new TextEncoder().encode(toCsv(header, out)), contentType: "text/csv; charset=utf-8", fileName: `${base}.csv`, rows: out.length };
}

/** The name a linked record is shown by in an export (its name is a match key, so the file imports back). */
export function referenceName(f: Readonly<Record<string, RecordFieldValue>>): string | null {
  const s = (k: string) => (typeof f[k] === "string" && (f[k] as string).trim() ? (f[k] as string).trim() : null);
  return s("name") ?? s("full_name") ?? ([s("first_name"), s("last_name")].filter(Boolean).join(" ") || null) ?? s("email") ?? s("title") ?? s("number") ?? s("code");
}

/**
 * Columns to keep: a "<Link> name" text column (an invoice's "Customer name" next to "Customer") is left out when it
 * says the same as the named link on every row (check A m8: two columns with one value). Where the link could not be
 * named and the name column has text, both are kept.
 */
export function sameAsLink(defs: readonly RecordFieldDefinition[], rows: readonly RecordFieldValue[][]): number[] {
  const t = (v: RecordFieldValue | undefined) => (v === null || v === undefined ? "" : String(v).trim().toLowerCase());
  const drop = new Set<number>();
  defs.forEach((f, i) => {
    if (f.type !== "string" && f.type !== "text") return;
    const link = defs.findIndex((g) => g.type === "reference" && norm(`${g.label} name`) === norm(f.label));
    if (link < 0) return;
    if (rows.every((r) => t(r[i]) === "" || t(r[i]) === t(r[link]))) drop.add(i);
  });
  return defs.map((_, i) => i).filter((i) => !drop.has(i));
}

/** Replace reference ids in `rows` (in place) by the linked records' names, looked up 200 ids at a time per list. */
async function nameReferences(records: Pick<Records, "list">, defs: RecordFieldDefinition[], rows: RecordFieldValue[][]): Promise<void> {
  const refCols = defs.map((f, i) => (f.type === "reference" && f.reference ? { i, target: f.reference } : null)).filter((x): x is { i: number; target: string } => !!x);
  for (const target of new Set(refCols.map((c) => c.target))) {
    const colIdx = refCols.filter((c) => c.target === target).map((c) => c.i);
    const ids = [...new Set(rows.flatMap((r) => colIdx.map((i) => r[i])).filter((v): v is string => typeof v === "string" && v !== ""))];
    const names = new Map<string, string>();
    try {
      for (let k = 0; k < ids.length; k += 200) {
        const chunk = ids.slice(k, k + 200);
        const page = await records.list(target as RecordRef, { cursor: null, limit: chunk.length, ids: chunk });
        for (const r of page.rows) { const n = referenceName(r.fields); if (n) names.set(r.id, n); }
      }
    } catch { /* no access to the linked list: ids stay */ }
    for (const r of rows) for (const i of colIdx) { const v = r[i]; if (typeof v === "string" && names.has(v)) r[i] = names.get(v)!; }
  }
}

const ZERO_DECIMAL = new Set(["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);
const THREE_DECIMAL = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);
/** ISO 4217 minor-unit exponent (default 2). */
export function currencyExponent(currency: unknown): number {
  const c = typeof currency === "string" ? currency.toUpperCase() : "";
  return ZERO_DECIMAL.has(c) ? 0 : THREE_DECIMAL.has(c) ? 3 : 2;
}
