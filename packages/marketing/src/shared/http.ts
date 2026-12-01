/** Small API helpers shared by all areas. FROZEN for the wave (parent-owned). */
import { PermissionDeniedError, AIGateClosedError, ModuleInactiveError } from "@one/contract";

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly details?: unknown) {
    super(message);
    this.name = "HttpError";
  }
}

export const json = (data: unknown, status = 200) => Response.json(data, { status });
export const notFound = (what = "Not found") => new HttpError(404, what);
export const badRequest = (message: string, details?: unknown) => new HttpError(400, message, details);

/** Parse a JSON object body; 400 on anything else. */
export async function body<T = Record<string, unknown>>(req: Request): Promise<T> {
  let v: unknown;
  try {
    v = await req.json();
  } catch {
    throw badRequest("Send a JSON body.");
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw badRequest("Send a JSON object.");
  return v as T;
}

/** Form-encoded or JSON body as a flat record (public forms). Repeated keys become arrays. */
export async function flatBody(req: Request): Promise<Record<string, unknown>> {
  const type = req.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    try {
      const v = await req.json();
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  const out: Record<string, unknown> = {};
  try {
    const fd = await req.formData();
    for (const [k, v] of fd.entries()) {
      if (typeof v !== "string") continue;
      const prev = out[k];
      out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
    }
  } catch {
    /* empty */
  }
  return out;
}

/** Wrap a handler: HttpError -> its status; contract errors keep their meaning; others rethrow (core -> 500). */
export async function handle(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message, details: e.details }, e.status);
    if (e instanceof PermissionDeniedError) return json({ error: e.message, code: e.code }, 403);
    if (e instanceof AIGateClosedError) return json({ error: e.message, code: e.code, reason: e.reason }, e.reason === "daily_limit" ? 429 : 402);
    if (e instanceof ModuleInactiveError) return json({ error: e.message, code: e.code }, 409);
    throw e;
  }
}

export function method(req: Request, allowed: string[]): void {
  if (!allowed.includes(req.method)) throw new HttpError(405, `Use ${allowed.join(" or ")}.`);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
export function uuidParam(v: string | undefined): string {
  if (!isUuid(v)) throw notFound();
  return v;
}

/** Client IP for rate limiting/visitor hash (Vercel sets x-forwarded-for). Never stored. */
export function clientIp(req: Request): string {
  return (req.headers.get("x-forwarded-for") ?? "").split(",")[0]!.trim() || req.headers.get("x-real-ip") || "0.0.0.0";
}
