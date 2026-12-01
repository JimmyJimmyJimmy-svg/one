import { channels, rateLimit, clientIp } from "@/lib/one";

export const dynamic = "force-dynamic";

type ResendEvent = { type?: string; created_at?: string; data?: { email_id?: string; to?: string[]; from?: string; subject?: string; cc?: string[]; bounce?: { message?: string }; failed?: { reason?: string } } };

const STATUS: Record<string, "delivered" | "bounced" | "complained" | "failed"> = {
  "email.delivered": "delivered", "email.bounced": "bounced", "email.complained": "complained", "email.failed": "failed",
};

/**
 * Resend webhooks (signed, Svix format; secret RESEND_WEBHOOK_SECRET): delivery feedback -> core.email.delivery,
 * received mail (email.received) -> core.channel.channels. Retries are deduped by svix-id.
 */
export async function POST(req: Request) {
  if (!(await rateLimit(`wh:resend:${(await clientIp()) ?? "?"}`, 600, 60))) return new Response("Too many requests", { status: 429 });
  const body = await req.text();
  if (body.length > 1_000_000) return new Response("Too large", { status: 413 });
  if (!channels.verifySvix(process.env.RESEND_WEBHOOK_SECRET ?? "", req.headers, body)) return new Response("Bad signature", { status: 401 });
  let ev: ResendEvent;
  try { ev = JSON.parse(body) as ResendEvent; } catch { return new Response("Bad JSON", { status: 400 }); }
  const out = await channels.onceForReceipt("resend", req.headers.get("svix-id")!, () => handle(ev));
  return Response.json(out ?? { ok: true, duplicate: true });
}

async function handle(ev: ResendEvent): Promise<Record<string, unknown>> {
  const d = ev.data ?? {};
  const status = ev.type ? STATUS[ev.type] : undefined;
  if (status && d.email_id) {
    const n = await channels.publishDelivery({ providerId: d.email_id }, status, d.bounce?.message ?? d.failed?.reason ?? null, d.to);
    return { ok: true, published: n };
  }
  if (ev.type === "email.received" && d.email_id) {
    // The webhook carries metadata only; the body is fetched from the receiving API.
    const full = (await fetch(`https://api.resend.com/emails/receiving/${encodeURIComponent(d.email_id)}`, {
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY ?? ""}` },
    }).then((r) => {
      // Throwing releases the receipt so Resend's retry fetches the body again (never publish an empty message).
      if (!r.ok) throw new Error(`receiving API ${r.status}`);
      return r.json();
    })) as { text?: string; html?: string; headers?: Record<string, string>; from?: string; to?: string[]; cc?: string[]; subject?: string } | null;
    const routed = await channels.routeInboundEmail({
      from: full?.from ?? d.from ?? "", to: full?.to ?? d.to ?? [], cc: full?.cc ?? d.cc ?? [], subject: full?.subject ?? d.subject ?? null,
      text: full?.text ?? "", html: full?.html ?? null, headers: full?.headers ?? {}, providerId: d.email_id, receivedAt: ev.created_at,
    });
    return { ok: true, routed: !!routed };
  }
  return { ok: true, ignored: ev.type ?? null };
}
