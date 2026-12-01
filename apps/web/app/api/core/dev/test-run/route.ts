import { config, channels, openAiTestRun, endAiTestRun } from "@/lib/one";

export const dynamic = "force-dynamic";

/**
 * Staging/test only (ONE_DEV_TOOLS=true + CRON_SECRET bearer). Opens or ends a test run: while one is open, AI calls
 * behave as on a server without an AI key (no spend), unless the run is live: then they count against the tests' share of
 * the daily allowance (half by default) and stop there, keeping the rest for people.
 * Body: {"action":"start","label":"...","minutes":90,"workspace":"<slug, optional>","live":false} -> {id, expiresAt, live}
 *       {"action":"end","id":"..."} -> {ended}
 */
export async function POST(req: Request) {
  if (!config.devTools()) return new Response("Not found", { status: 404 });
  const secret = config.cronSecret();
  if (!secret || !channels.safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return new Response("Unauthorized", { status: 401 });
  const b = (await req.json().catch(() => null)) as { action?: string; label?: string; minutes?: number; workspace?: string; id?: string; live?: boolean } | null;
  if (b?.action === "start") return Response.json(await openAiTestRun(String(b.label ?? "test run"), Number(b.minutes ?? 90), b.workspace ?? null, b.live === true));
  if (b?.action === "end" && typeof b.id === "string" && /^[0-9a-f-]{36}$/i.test(b.id)) return Response.json({ ended: await endAiTestRun(b.id) });
  return new Response("Bad request", { status: 400 });
}
