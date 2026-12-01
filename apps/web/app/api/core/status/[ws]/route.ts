import { apiActor, backgroundLagSeconds } from "@/lib/one";

/** Shell status for a signed-in member: how far background work (deliveries, emails, agent replies) is behind. */
export async function GET(req: Request, { params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await apiActor(req, ws);
  if (!actor) return Response.json({ error: "Unauthorized" }, { status: 401 });
  const lagSeconds = await backgroundLagSeconds(actor.workspace.id);
  return Response.json({ lagSeconds }, { headers: { "cache-control": "no-store" } });
}
