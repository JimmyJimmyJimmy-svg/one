import { config, privilegedSql, channels } from "@/lib/one";

export const dynamic = "force-dynamic";

/**
 * Staging/test only (ONE_DEV_TOOLS=true + CRON_SECRET bearer): recent server errors recorded by onRequestError.
 * Filters: ?digest=<digest> | ?workspace=<slug> | ?path=<prefix, e.g. /w/demo/erp> ; ?limit (max 100).
 */
export async function POST(req: Request) {
  if (!config.devTools()) return new Response("Not found", { status: 404 });
  const secret = config.cronSecret();
  if (!secret || !channels.safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return new Response("Unauthorized", { status: 401 });
  const u = new URL(req.url).searchParams;
  const digest = u.get("digest"), slug = u.get("workspace"), path = u.get("path");
  const limit = Math.min(Math.max(Number(u.get("limit")) || 20, 1), 100);
  const rows = await privilegedSql()`
    select e.at, e.digest, e.method, e.path, e.route_path, e.route_type, e.message, e.stack, e.origin
    from one.request_errors e left join one.workspaces w on w.id = e.workspace_id
    where (${digest}::text is null or e.digest = ${digest})
      and (${slug}::text is null or w.slug = ${slug})
      and (${path}::text is null or e.path like ${(path ?? "").replace(/[\\%_]/g, "\\$&") + "%"})
    order by e.at desc limit ${limit}`;
  return Response.json({ errors: rows });
}
