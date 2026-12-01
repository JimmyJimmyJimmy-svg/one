import { PermissionDeniedError, AIGateClosedError, ModuleInactiveError } from "@one/contract";
import { apiActor, getModule, buildContext, allPermissions } from "@/lib/one";

type P = { params: Promise<{ ws: string; module: string; path?: string[] }> };
const json = (status: number, body: unknown) => Response.json(body, { status });

/** Module API surface: browsers (session cookie) and agents (Bearer one_agent_...). */
async function handle(req: Request, { params }: P) {
  const p = await params;
  const mod = getModule(p.module);
  if (!mod?.api) return json(404, { error: "Not found" });
  const actor = await apiActor(req, p.ws);
  if (!actor) return json(401, { error: "Not signed in or not a member of this workspace" });
  if (!actor.workspace.activeModules.includes(mod.id)) return json(404, { error: `${mod.name} is turned off in this workspace` });
  try {
    return await mod.api(req, { ctx: buildContext(actor, mod.id), path: p.path ?? [] });
  } catch (e) {
    // Plain sentence from the permission's own label, same for every app.
    if (e instanceof PermissionDeniedError || (e instanceof Error && e.name === "PermissionDeniedError")) {
      const key = (e as { permission?: string }).permission;
      const label = key ? allPermissions().find((d) => d.key === key)?.label : undefined;
      const error = label ? `You don't have permission for this (${label.charAt(0).toLowerCase()}${label.slice(1)}). Ask a workspace admin.` : "You don't have permission for this. Ask a workspace admin.";
      return json(403, { error, code: (e as { code?: string }).code ?? "PERMISSION_DENIED", permission: key });
    }
    if (e instanceof AIGateClosedError) return json(e.reason === "daily_limit" ? 429 : 402, { error: e.message, code: e.code, reason: e.reason });
    if (e instanceof ModuleInactiveError) return json(409, { error: e.message, code: e.code });
    console.error(`[api:${mod.id}]`, e);
    return json(500, { error: "Internal error" });
  }
}
export { handle as GET, handle as POST, handle as PUT, handle as PATCH, handle as DELETE };
