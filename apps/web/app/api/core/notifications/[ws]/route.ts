import { apiActor, getModule, privilegedSql } from "@/lib/one";

/** Shell notifications panel: the signed-in member's latest notifications, one query. */
export async function GET(req: Request, { params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await apiActor(req, ws);
  if (!actor) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const rows = await privilegedSql()<{ id: string; title: string; body: string | null; link: string | null; read_at: Date | null; created_at: Date; module_id: string }[]>`
    select id, title, body, link, read_at, created_at, module_id from one.notifications
    where workspace_id = ${actor.workspace.id} and recipient_id = ${actor.principal.id} order by created_at desc limit 50`;
  const items = rows.map((r) => ({ id: r.id, title: r.title, body: r.body, link: r.link, read: r.read_at !== null, at: r.created_at.toISOString(), app: getModule(r.module_id)?.name ?? null }));
  return Response.json({ items }, { headers: { "cache-control": "no-store" } });
}

/** Mark read: {"id": "<uuid>"} for one, {} for all. Only the member's own notifications. */
export async function POST(req: Request, { params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await apiActor(req, ws);
  if (!actor) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const body = (await req.json().catch(() => ({}))) as { id?: unknown };
  const sql = privilegedSql();
  if (body.id !== undefined) {
    if (typeof body.id !== "string" || !/^[0-9a-f-]{36}$/i.test(body.id)) return Response.json({ error: "Bad id" }, { status: 400 });
    await sql`update one.notifications set read_at = now() where id = ${body.id} and workspace_id = ${actor.workspace.id} and recipient_id = ${actor.principal.id} and read_at is null`;
  } else {
    await sql`update one.notifications set read_at = now() where workspace_id = ${actor.workspace.id} and recipient_id = ${actor.principal.id} and read_at is null`;
  }
  const [row] = await sql<{ n: number }[]>`select count(*)::int as n from one.notifications where workspace_id = ${actor.workspace.id} and recipient_id = ${actor.principal.id} and read_at is null`;
  return Response.json({ ok: true, unread: row?.n ?? 0 }, { headers: { "cache-control": "no-store" } });
}
