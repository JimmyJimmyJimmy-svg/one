/**
 * Shared server helpers for every ERP area. Shared by every area: change it additively.
 * Rows from postgres.js: bigint and numeric columns arrive as strings, dates as Date. Convert with n()/day().
 */
import type { ModuleContext, Sql } from "@one/contract";
import { isIsoDay, type IsoDay } from "../domain/dates.ts";

/** A problem the user can fix. API -> 400 { error, issues }. Forms show the message (and field issues). */
export class UserError extends Error {
  readonly code = "INVALID";
  readonly issues: { path: string; message: string }[];
  constructor(message: string, issues: { path: string; message: string }[] = []) {
    super(message);
    this.issues = issues;
    this.name = "UserError";
  }
}

export class NotFoundError extends Error {
  readonly code = "NOT_FOUND";
  constructor(what = "Record") {
    super(`${what} not found`);
    this.name = "NotFoundError";
  }
}

/** bigint/numeric/null -> number (null stays null when allowNull). */
export function n(v: unknown): number {
  if (v === null || v === undefined || v === "") return 0;
  const x = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(x)) throw new Error(`not a number: ${String(v)}`);
  return x;
}
export function nOrNull(v: unknown): number | null {
  return v === null || v === undefined || v === "" ? null : n(v);
}

/** date column / Date / string -> "YYYY-MM-DD" (UTC calendar day as stored). */
export function day(v: unknown): IsoDay {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, 10);
  throw new Error(`not a date: ${String(v)}`);
}
export function dayOrNull(v: unknown): IsoDay | null {
  return v === null || v === undefined || v === "" ? null : day(v);
}

/** Today in the business time zone. */
export async function today(ctx: ModuleContext): Promise<IsoDay> {
  const tz = (await ctx.business()).timezone || "UTC";
  return todayIn(tz);
}
export function todayIn(tz: string, at = new Date()): IsoDay {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  } catch {
    return at.toISOString().slice(0, 10);
  }
}

/* ───────── input parsing (API JSON and form fields share these) ───────── */

export type Input = Record<string, unknown>;

export function str(i: Input, k: string, opts: { required?: boolean; max?: number; label?: string } = {}): string {
  const v = i[k];
  const s = v === undefined || v === null ? "" : String(v).trim();
  if (opts.required && !s) throw new UserError(`${opts.label ?? k} is required`, [{ path: k, message: "Required" }]);
  if (s.length > (opts.max ?? 5000)) throw new UserError(`${opts.label ?? k} is too long`, [{ path: k, message: "Too long" }]);
  return s;
}
export function strOrNull(i: Input, k: string, max = 5000): string | null {
  const s = str(i, k, { max });
  return s || null;
}
export function bool(i: Input, k: string, dflt = false): boolean {
  const v = i[k];
  if (v === undefined || v === null || v === "") return dflt;
  if (typeof v === "boolean") return v;
  return ["true", "on", "1", "yes"].includes(String(v).toLowerCase());
}
export function int(i: Input, k: string, opts: { dflt?: number; min?: number; max?: number; label?: string } = {}): number {
  const v = i[k];
  if (v === undefined || v === null || v === "") {
    if (opts.dflt !== undefined) return opts.dflt;
    throw new UserError(`${opts.label ?? k} is required`, [{ path: k, message: "Required" }]);
  }
  const x = Number(v);
  if (!Number.isInteger(x) || (opts.min !== undefined && x < opts.min) || (opts.max !== undefined && x > opts.max))
    throw new UserError(`${opts.label ?? k} must be a whole number${opts.min !== undefined ? ` from ${opts.min}` : ""}${opts.max !== undefined ? ` to ${opts.max}` : ""}`, [{ path: k, message: "Invalid" }]);
  return x;
}
export function dateField(i: Input, k: string, opts: { required?: boolean; label?: string } = {}): IsoDay | null {
  const s = str(i, k);
  if (!s) {
    if (opts.required) throw new UserError(`${opts.label ?? k} is required`, [{ path: k, message: "Required" }]);
    return null;
  }
  if (!isIsoDay(s)) throw new UserError(`${opts.label ?? k} must be a date (YYYY-MM-DD)`, [{ path: k, message: "Invalid date" }]);
  return s;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(s: unknown): s is string {
  return typeof s === "string" && UUID.test(s);
}
export function id(i: Input, k: string, opts: { required?: boolean; label?: string } = { required: true }): string {
  const s = str(i, k);
  if (!s) {
    if (opts.required !== false) throw new UserError(`${opts.label ?? k} is required`, [{ path: k, message: "Required" }]);
    return "";
  }
  if (!isUuid(s)) throw new UserError(`${opts.label ?? k} is not a valid id`, [{ path: k, message: "Invalid" }]);
  return s;
}
export function idOrNull(i: Input, k: string): string | null {
  return id(i, k, { required: false }) || null;
}
/** JSON array/object field: already parsed (API) or a JSON string (form hidden input). */
export function json<T>(i: Input, k: string, dflt: T): T {
  const v = i[k];
  if (v === undefined || v === null || v === "") return dflt;
  if (typeof v !== "string") return v as T;
  try {
    return JSON.parse(v) as T;
  } catch {
    throw new UserError(`${k} is not valid JSON`);
  }
}
export function currencyField(i: Input, k: string, dflt: string): string {
  const s = str(i, k).toUpperCase() || dflt;
  if (!/^[A-Z]{3}$/.test(s)) throw new UserError("Pick a 3-letter currency code", [{ path: k, message: "Invalid currency" }]);
  return s;
}

/** Run in the module transaction. Alias kept short because every op uses it. */
export function tx<T>(ctx: ModuleContext, fn: (sql: Sql) => Promise<T>): Promise<T> {
  return ctx.db.tx(fn);
}

/** Member names for display (users + agents). */
export async function memberNames(ctx: ModuleContext): Promise<Map<string, string>> {
  const ms = await ctx.members();
  return new Map(ms.map((m) => [m.principal.id, m.principal.name]));
}

/** Event idempotency: true the first time (workspace, subscription, event id) is seen in this transaction's commit. */
export async function firstDelivery(sql: Sql, ctx: ModuleContext, subscription: string, eventId: string): Promise<boolean> {
  const rows = await sql`insert into one_erp.processed_events (workspace_id, event_id, subscription) values (${ctx.workspace.id}, ${eventId}, ${subscription})
    on conflict do nothing returning event_id`;
  return rows.length > 0;
}

/* ───────── uploaded files (form File or API { name, contentType, base64 }) ───────── */

export interface UploadedFile {
  name: string;
  contentType: string;
  data: Uint8Array;
}

/** Read an uploaded file field. Forms send a File; agents send { name, contentType, base64 }. Empty -> null. */
export async function fileField(i: Input, k: string, opts: { maxBytes?: number } = {}): Promise<UploadedFile | null> {
  const v = i[k];
  const max = opts.maxBytes ?? 4 * 1024 * 1024;
  let out: UploadedFile | null = null;
  if (v && typeof v === "object" && "arrayBuffer" in v && typeof (v as Blob).arrayBuffer === "function") {
    const f = v as File;
    if (!f.size) return null;
    out = { name: f.name || "upload", contentType: f.type || "application/octet-stream", data: new Uint8Array(await f.arrayBuffer()) };
  } else if (v && typeof v === "object" && typeof (v as { base64?: unknown }).base64 === "string") {
    const o = v as { name?: string; contentType?: string; base64: string };
    out = { name: o.name || "upload", contentType: o.contentType || "application/octet-stream", data: new Uint8Array(Buffer.from(o.base64, "base64")) };
  } else if (typeof v === "string" && v && k.endsWith("Text")) {
    out = { name: "upload.txt", contentType: "text/plain", data: new TextEncoder().encode(v) };
  }
  if (out && out.data.byteLength > max) throw new UserError(`The file is too large (max ${Math.round(max / 1024 / 1024)} MB)`);
  return out;
}

/**
 * Money field: agents send `<k>Cents` (integer minor units); forms send `<k>` as a decimal string in major
 * units ("1,234.50" or "1234.50"). Returns minor units; null when both are empty and not required.
 */
export function moneyField(i: Input, k: string, currency: string, opts: { required?: boolean; label?: string; allowNegative?: boolean } = {}): number | null {
  const cents = i[`${k}Cents`];
  let v: number | null = null;
  if (cents !== undefined && cents !== null && cents !== "") {
    v = Number(cents);
    if (!Number.isSafeInteger(v)) throw new UserError(`${opts.label ?? k} must be a whole number of cents`, [{ path: k, message: "Invalid" }]);
  } else {
    const raw = str(i, k).replace(/[\s,]/g, "").replace(/^[^\d.-]+/, "");
    if (raw) {
      if (!/^-?\d*(\.\d*)?$/.test(raw) || raw === "." || raw === "-") throw new UserError(`${opts.label ?? k}: enter an amount like 120.50`, [{ path: k, message: "Invalid amount" }]);
      v = parseMajorUnits(raw, currency);
    }
  }
  if (v === null) {
    if (opts.required) throw new UserError(`${opts.label ?? k} is required`, [{ path: k, message: "Required" }]);
    return null;
  }
  if (!opts.allowNegative && v < 0) throw new UserError(`${opts.label ?? k} can't be negative`, [{ path: k, message: "Negative" }]);
  return v;
}

function parseMajorUnits(raw: string, currency: string): number {
  const exp = (EXP0.has(currency) ? 0 : EXP3.has(currency) ? 3 : 2);
  const neg = raw.startsWith("-");
  const [int = "0", frac = ""] = raw.replace("-", "").split(".");
  const kept = (frac + "000").slice(0, exp);
  let v = Number((int || "0") + kept);
  if (frac.length > exp && Number(frac[exp]) >= 5) v += 1;
  return neg ? -v : v;
}
const EXP0 = new Set(["BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "VND", "VUV", "XAF", "XOF", "XPF"]);
const EXP3 = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);

/**
 * A list and its side numbers in ONE statement. Each separate statement costs two round trips on staging (core runs
 * postgres.js with prepare:false, so parameterized statements are described first) and statements in one transaction
 * never pipeline, so a page that reads a list plus counts pays per statement. `extras` is a select list returning one
 * row (name its columns "_something" so they cannot shadow list columns); `main` is the list query with its own
 * order/limit, never awaited. List rows keep native postgres.js types; the extras row is returned separately.
 * `main` MUST have ORDER BY and LIMIT: the limit keeps Postgres from flattening the subquery, which is what makes
 * row_number() over () follow its order. Extras names must not exist as list columns (the list column would win).
 */
export async function listWith(sql: Sql, main: unknown, extras: unknown): Promise<{ rows: Record<string, unknown>[]; extra: Record<string, unknown> }> {
  const all = await sql`select e.*, x.* from (select ${extras}) e
    left join lateral (select row_number() over () as _n, m.* from (${main}) m) x on true order by x._n`;
  const extra = all[0] ?? {};
  return { rows: all.filter((r) => r._n != null), extra };
}
