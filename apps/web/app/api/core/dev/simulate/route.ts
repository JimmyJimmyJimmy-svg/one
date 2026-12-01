import { aiGateState, buildContext, channels, config, privilegedSql, workspaces } from "@/lib/one";

export const dynamic = "force-dynamic";

/**
 * Staging/test only (ONE_DEV_TOOLS=true + CRON_SECRET bearer). Simulates provider callbacks:
 *  { kind: "inbound", workspace: "<slug>", channel: "email"|"sms"|"telegram", from, to?, token?, module?, subject?, text, chatId? }
 *     telegram text "/start t<code>" (from ctx.integrations.telegram.startLink) resolves token + module like production.
 *     email with a reply address in `to` is routed exactly like production (token resolved from the address).
 *  { kind: "delivery", messageId, status: "delivered"|"bounced"|"complained"|"failed", detail? }
 *  { kind: "payment", providerRef, status: "succeeded"|"failed"|"refunded" }
 *  { kind: "probe", workspace, to } -> as core: creates a test payment link, a reply address, and sends one email to
 *     `to` (an @example.com address) with that reply address; returns { payUrl, providerRef, replyAddress, messageId }
 *  { kind: "events", workspace, type? } -> last 20 events of the workspace (newest first)
 *  { kind: "ai", workspace } -> one tiny real completion through the AI gate (key, model, cap, metering), or the
 *     gate's refusal { code, reason }; plus today's usage. Costs ~20 tokens when the gate is open.
 *  { kind: "file", workspace, fileId? } -> where a file's bytes live ({ backend: "object" | "db" }); default = the logo
 */
export async function POST(req: Request) {
  if (!config.devTools()) return new Response("Not found", { status: 404 });
  const secret = config.cronSecret();
  if (!secret || !channels.safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return new Response("Unauthorized", { status: 401 });
  const b = (await req.json().catch(() => ({}))) as Record<string, string | undefined>;
  if (b.kind === "inbound") {
    const ws = b.workspace ? await workspaces.getWorkspaceBySlug(b.workspace) : null;
    if (!ws) return Response.json({ error: "workspace (slug) not found" }, { status: 404 });
    const channel = b.channel as "email" | "sms" | "telegram";
    if (!["email", "sms", "telegram"].includes(channel)) return Response.json({ error: "channel" }, { status: 400 });
    if (channel === "email" && b.to && !b.token) {
      const r = await channels.routeInboundEmail({ from: b.from ?? "", to: [b.to], subject: b.subject ?? null, text: b.text ?? "", html: null, headers: b.inReplyTo ? { "In-Reply-To": b.inReplyTo } : {}, providerId: `sim_${Date.now()}` });
      // Routed like production: the address (or In-Reply-To) decides the workspace, not the slug.
      return Response.json({ ok: !!r && r.workspaceId === ws.id, routedTo: r?.workspaceId ?? null, eventId: r?.eventId ?? null, token: r?.token ?? null });
    }
    let token = b.token ?? null, module = b.module ?? null;
    if (channel === "telegram" && !token) {
      const r = await channels.resolveStartPayload(ws.id, /^\/start(?:@\w+)?\s+(\S{1,64})/.exec(b.text ?? "")?.[1] ?? null);
      token = r.token; module = module ?? r.module;
    }
    const eventId = await channels.publishInbound(ws.id, {
      channel, module, from: b.from ?? "", to: b.to ?? "", token, subject: b.subject ?? null, text: b.text ?? "", html: null,
      headers: {}, providerId: `sim_${Date.now()}`, chatId: channel === "telegram" ? (b.chatId ?? "1000001") : null, receivedAt: new Date().toISOString(),
    });
    return Response.json({ ok: true, eventId });
  }
  if (b.kind === "delivery") {
    const status = b.status as "delivered" | "bounced" | "complained" | "failed";
    if (!b.messageId || !["delivered", "bounced", "complained", "failed"].includes(status)) return Response.json({ error: "messageId + status" }, { status: 400 });
    return Response.json({ ok: true, published: await channels.publishDelivery({ messageId: b.messageId }, status, b.detail ?? null) });
  }
  if (b.kind === "payment") {
    const status = b.status as "succeeded" | "failed" | "refunded";
    if (!b.providerRef || !["succeeded", "failed", "refunded"].includes(status)) return Response.json({ error: "providerRef + status" }, { status: 400 });
    return Response.json(await channels.settleTestPayment(b.providerRef, status));
  }
  if (b.kind === "ai" || b.kind === "file") {
    const ws = b.workspace ? await workspaces.getWorkspaceBySlug(b.workspace) : null;
    if (!ws) return Response.json({ error: "workspace (slug) not found" }, { status: 404 });
    if (b.kind === "file") {
      const [l] = b.fileId ? [{ id: b.fileId }] : await privilegedSql()<{ id: string }[]>`select (value #>> '{}') as id from one.settings where workspace_id = ${ws.id} and module_id = 'core' and key = 'logo_file_id'`;
      if (!l?.id || !/^[0-9a-f-]{36}$/i.test(l.id)) return Response.json({ error: "file not found" }, { status: 404 });
      const [f] = await privilegedSql()<{ storage_key: string | null; has_data: boolean }[]>`select storage_key, data is not null as has_data from one.files where id = ${l.id}::uuid and workspace_id = ${ws.id}`;
      if (!f) return Response.json({ error: "file not found" }, { status: 404 });
      return Response.json({ backend: f.storage_key ? "object" : "db", hasDbBytes: f.has_data });
    }
    const ctx = buildContext(await workspaces.systemActor(ws.id), "core", null);
    try {
      const r = await ctx.ai.complete({ feature: "core.enrichment", messages: [{ role: "user", content: "Reply with the single word OK." }], maxTokens: 5 });
      return Response.json({ ok: true, text: r.text, usage: r.usage, gate: await aiGateState(ws.id) });
    } catch (e) {
      const err = e as { code?: string; reason?: string; message?: string };
      return Response.json({ ok: false, code: err.code ?? null, reason: err.reason ?? null, error: err.message ?? String(e), gate: await aiGateState(ws.id) });
    }
  }
  if (b.kind === "probe" || b.kind === "events") {
    const ws = b.workspace ? await workspaces.getWorkspaceBySlug(b.workspace) : null;
    if (!ws) return Response.json({ error: "workspace (slug) not found" }, { status: 404 });
    if (b.kind === "events") {
      const rows = await privilegedSql()`select id, type, module_id, payload, occurred_at from one.events
        where workspace_id = ${ws.id} and (${b.type ?? null}::text is null or type = ${b.type ?? null}) order by occurred_at desc limit 20`;
      return Response.json({ events: rows });
    }
    if (!b.to?.endsWith("@example.com")) return Response.json({ error: "to must be an @example.com address" }, { status: 400 });
    const ctx = buildContext(await workspaces.systemActor(ws.id), "core", null);
    const link = await ctx.integrations.payments.createPaymentLink({ amountCents: 4200, currency: "USD", description: "Probe invoice", reference: `probe-${Date.now()}`, metadata: { probe: "1" } });
    const replyAddress = ctx.integrations.email.replyAddress(`probe-${Date.now()}`);
    const sent = await ctx.integrations.email.send({ to: [b.to], subject: "Probe", text: "Probe message", replyTo: replyAddress, tags: { probe: "1" } });
    return Response.json({ payUrl: link.url, providerRef: link.providerRef, replyAddress, messageId: sent.messageId ?? null });
  }
  return Response.json({ error: "kind must be inbound | delivery | payment | probe | events" }, { status: 400 });
}
