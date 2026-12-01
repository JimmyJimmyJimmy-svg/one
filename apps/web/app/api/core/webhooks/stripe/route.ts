import { aiBilling, rateLimit, clientIp } from "@/lib/one";

export const dynamic = "force-dynamic";

/**
 * Stripe webhooks for paid AI (secret ONE_STRIPE_WEBHOOK_SECRET). Events: checkout.session.completed (card saved),
 * invoice.paid, invoice.payment_failed. Signature checked over the raw body (five-minute tolerance); each event id once.
 */
export async function POST(req: Request) {
  if (!(await rateLimit(`wh:stripe:${(await clientIp()) ?? "?"}`, 600, 60))) return new Response("Too many requests", { status: 429 });
  const body = await req.text();
  if (body.length > 1_000_000) return new Response("Too large", { status: 413 });
  const r = await aiBilling.handleWebhook(body, req.headers.get("stripe-signature"));
  return Response.json(r.body, { status: r.status });
}
