import { runDueJobs, tickCron, prune, config, channels } from "@/lib/one";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Called by Vercel Cron (Authorization: Bearer CRON_SECRET) or an external ticker. */
export async function GET(req: Request) {
  const secret = config.cronSecret();
  if (!secret || !channels.safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return new Response("Unauthorized", { status: 401 });
  const t0 = Date.now();
  const enqueued = await tickCron();
  // Up to 125 jobs (as before), claimed one at a time in lanes of a quarter of the DB pool; claiming stops 40 s after
  // the request started so started jobs can finish inside maxDuration (they run to the end; there is no job timeout).
  const { ran, failed } = await runDueJobs(125, undefined, { lanes: "pool", deadlineMs: Math.max(1_000, 40_000 - (Date.now() - t0)) });
  await prune();
  return Response.json({ enqueued, ran, failed });
}
