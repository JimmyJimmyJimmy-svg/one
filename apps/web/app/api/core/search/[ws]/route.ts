import { apiActor, searchWorkspace, hasPermission, getModule } from "@/lib/one";

export async function GET(req: Request, { params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await apiActor(req, ws);
  if (!actor) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const q = new URL(req.url).searchParams.get("q") ?? "";
  const hits = await searchWorkspace(actor.workspace.id, q, actor.principal.id, (p) => hasPermission(actor.permissions, p), { limit: 20 });
  return Response.json({ hits: hits.map((h) => ({ title: h.title, url: h.url, module: getModule(h.module)?.name ?? h.module, snippet: h.snippet ? h.snippet.replace(/[«»]/g, "") : h.snippet, type: h.type })) });
}
