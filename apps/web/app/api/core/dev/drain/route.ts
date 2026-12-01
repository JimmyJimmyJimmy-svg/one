import { config, runDueJobs, tickCron, channels, privilegedSql as sql } from "@/lib/one";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Staging/test only (ONE_DEV_TOOLS=true + CRON_SECRET bearer): run due jobs now (drainJobs in tests).
 * ?workspace=<slug> limits the cron tick and the job claim to one workspace, so module suites stay independent.
 */
export async function POST(req: Request) {
  if (!config.devTools()) return new Response("Not found", { status: 404 });
  const secret = config.cronSecret();
  if (!secret || !channels.safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return new Response("Unauthorized", { status: 401 });
  const slug = new URL(req.url).searchParams.get("workspace");
  let wsId: string | undefined;
  if (slug) {
    const [w] = await sql()<{ id: string }[]>`select id from one.workspaces where slug = ${slug}`;
    if (!w) return Response.json({ error: "unknown workspace" }, { status: 404 });
    wsId = w.id;
  }
  const enqueued = await tickCron(new Date(), wsId);
  let ran = 0, failed = 0, more = false;
  const t0 = Date.now();
  for (let i = 0; i < 10; i++) {
    // Time budget: an unscoped drain on a shared backlog must answer before the function limit; more=true says so.
    if (Date.now() - t0 > 25_000) { more = true; break; }
    const r = await runDueJobs(25, wsId, { anyOrigin: true });
    ran += r.ran; failed += r.failed;
    if (r.ran === 0) break;
    if (i === 9) more = true;
  }
  return Response.json({ enqueued, ran, failed, more, workspace: slug ?? null });
}
