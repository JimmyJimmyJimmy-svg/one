import { channels, clientIp, rateLimit } from "@/lib/one";

export const dynamic = "force-dynamic";

/** Telegram bot webhook for one workspace (registered from Settings; per-workspace secret header). */
export async function POST(req: Request, { params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  if (!/^[0-9a-f-]{36}$/.test(ws)) return new Response("Not found", { status: 404 });
  if (!(await rateLimit(`wh:tg:${(await clientIp()) ?? "?"}`, 600, 60))) return new Response("Too many requests", { status: 429 });
  const raw = await req.text();
  if (raw.length > 1_000_000) return new Response("Too large", { status: 413 });
  let update: Parameters<typeof channels.handleTelegramUpdate>[2] | null = null;
  try { update = JSON.parse(raw); } catch { /* fall through */ }
  if (!update) return new Response("Bad request", { status: 400 });
  return new Response(null, { status: await channels.handleTelegramUpdate(ws, req.headers, update) });
}
