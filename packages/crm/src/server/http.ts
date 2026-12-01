/** API helpers: typed errors -> HTTP status, JSON body parsing, small validators. */
import { AIGateClosedError, ModuleInactiveError, PermissionDeniedError } from "@one/contract";
import { PERMISSIONS } from "./perm.ts";
import { AI_COMING_TEXT } from "@one/ui";

export class HttpError extends Error {
  readonly status: number;
  readonly details?: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.details = details;
    this.name = "HttpError";
  }
}
export const notFound = (what = "Not found") => new HttpError(404, what);
export const badRequest = (message: string, details?: unknown) => new HttpError(400, message, details);
export const conflict = (message: string) => new HttpError(409, message);
export const json = (data: unknown, status = 200) => Response.json(data, { status });

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  let v: unknown;
  try { v = await req.json(); } catch { throw badRequest("Send a JSON body."); }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badRequest("Send a JSON object.");
  return v as Record<string, unknown>;
}

/** Form or JSON body flattened to strings (public pages post forms). */
export async function readForm(req: Request): Promise<Record<string, string>> {
  const type = req.headers.get("content-type") ?? "";
  const out: Record<string, string> = {};
  if (type.includes("application/json")) {
    const v = await req.json().catch(() => ({}));
    if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (typeof x === "string" || typeof x === "boolean") out[k] = String(x);
    return out;
  }
  const fd = await req.formData().catch(() => null);
  if (fd) for (const [k, x] of fd.entries()) if (typeof x === "string") out[k] = x;
  return out;
}

export async function handle(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message, details: e.details }, e.status);
    // Readable sentence for people (checker 9 J7: raw "Missing permission: crm.records.delete"); key kept for agents.
    if (e instanceof PermissionDeniedError) return json({ error: permissionDeniedText(e.permission), code: e.code, permission: e.permission }, 403);
    // Plan-closed: the platform's one wording (no internal feature key); daily_limit keeps the gate's own text.
    if (e instanceof AIGateClosedError) return json({ error: e.reason === "daily_limit" ? e.message : AI_COMING_TEXT, code: e.code, reason: e.reason, feature: e.feature }, e.reason === "daily_limit" ? 429 : 402);
    if (e instanceof ModuleInactiveError) return json({ error: e.message, code: e.code }, 409);
    const pg = e as { code?: string; constraint_name?: string };
    if (pg && pg.code === "23505") return json({ error: "That already exists.", constraint: pg.constraint_name }, 409);
    if (pg && pg.code === "23503") return json({ error: "A linked record does not exist." }, 400);
    if (pg && (pg.code === "23514" || pg.code === "22P02")) return json({ error: "Some values are not valid." }, 400);
    throw e;
  }
}

// ── validators ──────────────────────────────────────────────────────────────────────────────────
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
export function uuid(v: unknown, field: string): string {
  if (!isUuid(v)) throw badRequest(`${field} must be an id.`);
  return v;
}
export function optUuid(v: unknown, field: string): string | null {
  if (v === null || v === undefined || v === "") return null;
  return uuid(v, field);
}
export function str(v: unknown, field: string, max = 500): string {
  if (typeof v !== "string" || !v.trim()) throw badRequest(`${field} is required.`);
  if (v.length > max) throw badRequest(`${field} is too long.`);
  return v.trim();
}
export function optStr(v: unknown, max = 5000): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") throw badRequest("Expected text.");
  if (v.length > max) throw badRequest("Text is too long.");
  const t = v.trim();
  return t === "" ? null : t;
}
export function optInt(v: unknown, field: string, min = 0, max = Number.MAX_SAFE_INTEGER): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${field} must be a whole number.`);
  return n;
}
/** "1,250.50" / 1250.5 -> 125050 cents. */
export function optMoneyCents(v: unknown, field: string): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/[,\s$€£]/g, ""));
  if (!Number.isFinite(n) || n < 0 || n > 1e13) throw badRequest(`${field} must be an amount.`);
  return Math.round(n * 100);
}
export function oneOf<T extends string>(v: unknown, allowed: readonly T[], field: string, fallback?: T): T {
  if ((v === undefined || v === null || v === "") && fallback !== undefined) return fallback;
  if (typeof v !== "string" || !(allowed as readonly string[]).includes(v)) throw badRequest(`${field} must be one of ${allowed.join(", ")}.`);
  return v as T;
}
export const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

/** "You don't have permission to delete records. Ask a workspace admin." from the permission's own label. */
export function permissionDeniedText(key: string): string {
  const label = PERMISSIONS.find((p) => p.key === key)?.label;
  return label ? `You don't have permission for this (${label.charAt(0).toLowerCase() + label.slice(1)}). Ask a workspace admin.`
    : "You don't have permission for this. Ask a workspace admin.";
}
