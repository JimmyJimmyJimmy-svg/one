import { getModule, publicModuleContext } from "@/lib/one";
import { hostedSiteOnWrongHost } from "@/lib/sites-host";

type P = { params: Promise<{ ws: string; module: string; path?: string[] }> };

/** Public module API (webhooks, forms, unsubscribe). The module authenticates the caller. */
async function handle(req: Request, { params }: P) {
  const p = await params;
  const mod = getModule(p.module);
  if (!mod?.publicApi) return Response.json({ error: "Not found" }, { status: 404 });
  if (hostedSiteOnWrongHost(mod.id, p.path?.[0], req.headers.get("host"))) return Response.json({ error: "Not found" }, { status: 404 });
  const ctx = await publicModuleContext(p.ws, mod.id);
  if (!ctx) return Response.json({ error: "Not found" }, { status: 404 });
  try {
    return await mod.publicApi(req, { ctx, path: p.path ?? [] });
  } catch (e) {
    console.error(`[public:${mod.id}]`, e);
    return Response.json({ error: "Internal error" }, { status: 500 });
  }
}
export { handle as GET, handle as POST, handle as PUT, handle as PATCH, handle as DELETE };
