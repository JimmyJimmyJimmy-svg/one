import { apiActor, fileForDownload, canSeeFile } from "@/lib/one";

export async function GET(req: Request, { params }: { params: Promise<{ ws: string; id: string }> }) {
  const { ws, id } = await params;
  const actor = await apiActor(req, ws);
  if (!actor) return new Response("Unauthorized", { status: 401 });
  if (!/^[0-9a-f-]{36}$/.test(id)) return new Response("Not found", { status: 404 });
  const f = await fileForDownload(actor.workspace.id, id);
  if (!f || (f.module_id !== "core" && !actor.workspace.activeModules.includes(f.module_id)) || !canSeeFile(f, actor.principal.id, actor.permissions))
    return new Response("Not found", { status: 404 });
  const data = await f.load();
  if (!data) return new Response("Not found", { status: 404 });
  const inline = /^(image\/(png|jpeg|gif|webp)|application\/pdf|text\/plain)$/.test(f.content_type);
  return new Response(new Uint8Array(data), {
    headers: {
      "content-type": f.content_type,
      "content-length": String(f.size),
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "cache-control": "private, max-age=300",
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
    },
  });
}
