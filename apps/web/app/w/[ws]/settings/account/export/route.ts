import { admin, requireActor } from "@/lib/one";

/** GET ?what=me (your own data) | workspace (owners: the workspace's shared records). Downloads a JSON file. */
export async function GET(req: Request, { params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireActor(ws);
  const what = new URL(req.url).searchParams.get("what") === "workspace" ? "workspace" : "me";
  let body: unknown;
  try {
    body = what === "workspace" ? await admin.exportWorkspace(actor) : await admin.exportAccount(actor.user.id);
  } catch (e) {
    if (e instanceof admin.AdminError) return new Response(e.message, { status: 403 });
    throw e;
  }
  const day = new Date().toISOString().slice(0, 10);
  const name = what === "workspace" ? `one-${actor.workspace.slug}-${day}.json` : `one-my-data-${day}.json`;
  return new Response(JSON.stringify(body, null, 2), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="${name}"`,
      "cache-control": "no-store",
    },
  });
}
