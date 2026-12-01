import { config, privilegedSql, channels } from "@/lib/one";

export const dynamic = "force-dynamic";

/** Staging/test only (ONE_DEV_TOOLS=true + CRON_SECRET bearer): read suppressed messages, e.g. magic links in e2e tests. */
export async function GET(req: Request) {
  if (!config.devTools()) return new Response("Not found", { status: 404 });
  const secret = config.cronSecret();
  if (!secret || !channels.safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return new Response("Unauthorized", { status: 401 });
  const to = new URL(req.url).searchParams.get("to") ?? "";
  if (!to.endsWith("@example.com")) return Response.json({ error: "only @example.com test recipients" }, { status: 400 });
  const rows = await privilegedSql()`select channel, recipient, subject, body, status, at from one.outbox where recipient = ${to.toLowerCase()} order by at desc limit 10`;
  return Response.json({ messages: rows });
}
