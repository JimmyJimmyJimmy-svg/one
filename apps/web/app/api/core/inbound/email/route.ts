import { channels, rateLimit, clientIp } from "@/lib/one";

export const dynamic = "force-dynamic";

/**
 * Provider-neutral inbound email (any forwarder: Cloudflare Email Worker, Postmark, Mailgun route, ...).
 * Auth: Authorization: Bearer <ONE_INBOUND_SECRET>. Body (JSON): { from, to: string[], cc?, subject?, text, html?,
 * headers?: Record<string,string>, providerId?, receivedAt? }. Routed by reply address or In-Reply-To.
 */
export async function POST(req: Request) {
  if (!(await rateLimit(`wh:inbound:${(await clientIp()) ?? "?"}`, 600, 60))) return new Response("Too many requests", { status: 429 });
  const secret = process.env.ONE_INBOUND_SECRET ?? "";
  if (!secret || !channels.safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return new Response("Unauthorized", { status: 401 });
  const raw = await req.text();
  if (raw.length > 1_000_000) return new Response("Too large", { status: 413 });
  let b: { from?: string; to?: string[] | string; cc?: string[]; subject?: string; text?: string; html?: string; headers?: Record<string, string>; providerId?: string; receivedAt?: string };
  try { b = JSON.parse(raw); } catch { return new Response("Bad JSON", { status: 400 }); }
  const from = b.from, to = b.to;
  if (!from || !to) return Response.json({ error: "from and to are required" }, { status: 400 });
  const run = () => channels.routeInboundEmail({
    from, to: Array.isArray(to) ? to : [to], cc: b.cc ?? [], subject: b.subject ?? null, text: b.text ?? "", html: b.html ?? null,
    headers: b.headers ?? {}, providerId: b.providerId ?? null, receivedAt: b.receivedAt,
  });
  // Dedupe on the provider id, else the message's own Message-ID.
  const dedupe = b.providerId ?? Object.entries(b.headers ?? {}).find(([k]) => k.toLowerCase() === "message-id")?.[1];
  if (!dedupe) return Response.json({ error: "providerId or a Message-ID header is required" }, { status: 400 });
  const r = await channels.onceForReceipt("inbound-email", dedupe, run);
  return Response.json(r === undefined ? { ok: true, duplicate: true } : { ok: true, routed: !!r });
}
