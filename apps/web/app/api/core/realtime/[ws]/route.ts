import { apiActor, realtimeSince, realtimeHead, getModule, buildContext } from "@/lib/one";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const WINDOW_MS = 25_000; // the browser reconnects with Last-Event-ID afterwards
const POLL_MS = 1_200;
const LONG_POLL_MS = 8_000; // poll mode with wait=1: answer as soon as a new event lands, else after this
const LONG_POLL_CHECK_MS = 400;
const AUTH_TTL_MS = 15_000; // leaving a channel stops its events within this long
const authCache = new Map<string, number>();

/**
 * Server-Sent Events. "user:<own id>" is private; "<module>:<key>" requires the module's authorizeChannel
 * (default: any member). Workspace isolation is enforced by the query.
 */
export async function GET(req: Request, { params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await apiActor(req, ws);
  if (!actor) return new Response("Unauthorized", { status: 401 });
  const url = new URL(req.url);
  const requested = (url.searchParams.get("channels") ?? "").split(",").map((c) => c.trim()).filter(Boolean).slice(0, 50);
  // Checked in parallel; a positive answer is reused for AUTH_TTL_MS per (member, channel) so a polling client does
  // not pay one module check per channel every 2 s (staging: poll 3.1 s, most of it these checks).
  const now = Date.now();
  const allowed = await Promise.all(requested.map(async (c) => {
    if (c.startsWith("user:")) return c === `user:${actor.principal.id}`;
    const i = c.indexOf(":");
    const mod = i > 0 ? getModule(c.slice(0, i)) : undefined;
    if (!mod || !actor.workspace.activeModules.includes(mod.id)) return false;
    if (!mod.authorizeChannel) return true;
    const k = `${actor.workspace.id}|${actor.principal.id}|${c}`;
    if ((authCache.get(k) ?? 0) > now) return true;
    const ok = await mod.authorizeChannel(c.slice(i + 1), buildContext(actor, mod.id)).catch(() => false);
    if (ok) { if (authCache.size > 20_000) authCache.clear(); authCache.set(k, now + AUTH_TTL_MS); }
    return ok;
  }));
  const channels = requested.filter((_, i) => allowed[i]);
  if (!channels.length) return new Response("No permitted channels", { status: 403 });
  // Every subscriber also gets rows from the last 40 s (realtimeSince): rows committed out of id order, and events
  // written between the page's render and the client subscribing (5 s+ behind a buffering proxy). The client dedupes
  // per subscription across remounts, so a replayed event fires at most once per page. (W2: skipping the replay for
  // new subscribers lost the mark-read event that clears a chat badge.)
  let cursor = req.headers.get("last-event-id") || url.searchParams.get("after") || (await realtimeHead(actor.workspace.id));
  if (!/^\d+$/.test(cursor)) cursor = "0";
  // Poll mode (client fallback when a proxy buffers the stream, e.g. a quick tunnel or a corporate proxy): one answer now.
  // wait=1 (long poll): hold the answer until a row newer than the cursor exists (rows from the replay window alone
  // do not end the wait), up to LONG_POLL_MS. Behind a buffering proxy this delivers in ~0.4 s instead of 2 s + a poll.
  if (url.searchParams.get("mode") === "poll") {
    const until = url.searchParams.get("wait") === "1" && url.searchParams.has("after") ? Date.now() + LONG_POLL_MS : 0;
    let rows = await realtimeSince(actor.workspace.id, channels, BigInt(cursor));
    while (Date.now() < until && !req.signal.aborted && !rows.some((r) => BigInt(r.id) > BigInt(cursor))) {
      await new Promise((res) => setTimeout(res, LONG_POLL_CHECK_MS));
      rows = await realtimeSince(actor.workspace.id, channels, BigInt(cursor));
    }
    let next = cursor;
    for (const r of rows) if (BigInt(r.id) > BigInt(next)) next = r.id;
    return Response.json({ cursor: next, events: rows.map((r) => ({ id: r.id, channel: r.channel, data: r.data })) }, { headers: { "cache-control": "no-store" } });
  }
  const enc = new TextEncoder();
  const seen = new Set<string>();
  const stream = new ReadableStream({
    async start(controller) {
      const end = Date.now() + WINDOW_MS;
      // Named "hello" first: a client that never sees it (buffering proxy) switches to poll mode with this cursor.
      controller.enqueue(enc.encode(`retry: 1000\nevent: hello\ndata: ${JSON.stringify({ cursor })}\n\n`));
      try {
        while (Date.now() < end && !req.signal.aborted) {
          const rows = await realtimeSince(actor.workspace.id, channels, BigInt(cursor));
          let sent = 0;
          for (const r of rows) {
            if (seen.has(r.id) || (BigInt(r.id) <= BigInt(cursor) && r.at.getTime() < Date.now() - 40000)) continue;
            seen.add(r.id);
            if (BigInt(r.id) > BigInt(cursor)) cursor = r.id;
            controller.enqueue(enc.encode(`id: ${cursor}\ndata: ${JSON.stringify({ id: r.id, channel: r.channel, data: r.data })}\n\n`));
            sent++;
          }
          if (seen.size > 2000) seen.clear();
          if (!sent) controller.enqueue(enc.encode(`: ping\n\n`));
          await new Promise((res) => setTimeout(res, POLL_MS));
        }
      } catch {
        /* client went away */
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" } });
}
