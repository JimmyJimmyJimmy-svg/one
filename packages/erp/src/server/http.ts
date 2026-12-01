/**
 * API + public routing for the ERP module. Shared by every area: change it additively.
 *   GET  /api/w/<ws>/erp/ops                 -> list of ops (agent discovery)
 *   POST /api/w/<ws>/erp/ops/<op>            -> run op with JSON body      { ok, id, redirect, message, data }
 *   GET  /api/w/<ws>/erp/<read prefix>/...   -> area reads (JSON)
 *   ANY  /api/w/<ws>/erp/<raw prefix>/...    -> raw handlers (CSV, PDF)
 */
import type { ModuleContext } from "@one/contract";
import { matchRoute } from "./area.ts";
import { OPS, PUBLIC_API, RAW, READS } from "../registry.ts";
import { NotFoundError, UserError, type Input } from "./util.ts";

export const json = (status: number, body: unknown) => Response.json(body, { status });

function mapError(e: unknown): Response {
  if (e instanceof UserError) return json(400, { error: e.message, code: e.code, issues: e.issues });
  if (e instanceof NotFoundError) return json(404, { error: e.message, code: e.code });
  throw e; // PermissionDenied / AIGateClosed / ModuleInactive are mapped by the shell
}

export async function handleApi(req: Request, { ctx, path }: { ctx: ModuleContext; path: string[] }): Promise<Response> {
  try {
    if (path[0] === "ops") {
      if (path.length === 1 && req.method === "GET")
        return json(200, { ops: Object.entries(OPS).map(([name, op]) => ({ name, description: op.description, permission: op.permission, destructive: op.destructive ?? false })) });
      const op = OPS[path.slice(1).join("/")];
      if (!op) return json(404, { error: "Unknown op" });
      if (req.method !== "POST") return json(405, { error: "Use POST" });
      const body = (await req.json().catch(() => null)) as Input | null;
      if (!body || typeof body !== "object" || Array.isArray(body)) return json(400, { error: "Send a JSON object body" });
      if (op.permission) ctx.requirePermission(op.permission);
      const res = await op.run(ctx, body);
      return json(200, { ok: true, ...res });
    }
    const raw = matchRoute(RAW, path);
    if (raw && path.length > 0) return await raw.fn(req, { ctx, rest: raw.rest });
    if (req.method === "GET") {
      const read = matchRoute(READS, path);
      if (read && path.length > 0) return json(200, await read.fn({ ctx, rest: read.rest, query: new URL(req.url).searchParams }));
    }
    return json(404, { error: "Not found" });
  } catch (e) {
    return mapError(e);
  }
}

export async function handlePublicApi(req: Request, { ctx, path }: { ctx: ModuleContext; path: string[] }): Promise<Response> {
  try {
    const r = matchRoute(PUBLIC_API, path);
    if (!r || path.length === 0) return json(404, { error: "Not found" });
    return await r.fn(req, { ctx, rest: r.rest });
  } catch (e) {
    if (e instanceof UserError) return json(400, { error: e.message });
    if (e instanceof NotFoundError) return json(404, { error: e.message });
    console.error("[erp public api]", e);
    return json(500, { error: "Something went wrong" });
  }
}
