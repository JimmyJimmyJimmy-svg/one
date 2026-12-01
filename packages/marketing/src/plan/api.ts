/** JSON API handlers of the plan area (see the route list at the top of ./index.tsx). */
import type { ModuleContext } from "@one/contract";
import type { ApiHandler } from "../shared/types.ts";
import { PERM } from "../shared/types.ts";
import { badRequest, body, json, method, notFound, uuidParam } from "../shared/http.ts";
import type { ScopeType } from "../domain/analytics.ts";
import type { CampaignStatus } from "../domain/plan.ts";
import type { HypothesisStatus } from "../domain/plan.ts";
import { monthGrid } from "../domain/calendar.ts";
import * as svc from "./service.ts";
import { runStatsRollup } from "./rollup.ts";
import { CAMPAIGN_STATUSES, isYmd, SCOPES, addDaysYmd } from "./validate.ts";

const q = (req: Request, k: string) => new URL(req.url).searchParams.get(k);

const plan: ApiHandler = async (req, ctx, params) => {
  const [res, id, action, ...extra] = params;
  if (extra.length) throw notFound();
  if (!res) {
    method(req, ["GET"]);
    return json({ goals: await svc.listGoals(ctx, { includeArchived: q(req, "archived") === "1" }) });
  }
  if (res === "options" && !id) {
    method(req, ["GET"]);
    return json(await svc.pickerOptions(ctx));
  }
  if (res === "goals") {
    if (!id) {
      method(req, ["GET", "POST"]);
      if (req.method === "POST") return json(await svc.createGoal(ctx, await body(req)), 201);
      return json({ goals: await svc.listGoals(ctx, { includeArchived: q(req, "archived") === "1" }) });
    }
    if (action) throw notFound();
    const gid = uuidParam(id);
    method(req, ["GET", "PATCH"]);
    if (req.method === "PATCH") await svc.updateGoal(ctx, gid, await body(req));
    return json(await svc.getGoal(ctx, gid));
  }
  if (res === "hypotheses") {
    if (!id) {
      method(req, ["GET", "POST"]);
      if (req.method === "POST") {
        const { id: hid } = await svc.createHypothesis(ctx, await body(req));
        return json(await svc.getHypothesis(ctx, hid), 201);
      }
      const status = q(req, "status") as HypothesisStatus | null;
      return json({ hypotheses: await svc.listHypotheses(ctx, status && ["proposed", "running", "validated", "invalidated", "paused"].includes(status) ? { status } : {}) });
    }
    const hid = uuidParam(id);
    if (!action) {
      method(req, ["GET", "PATCH"]);
      if (req.method === "PATCH") return json(await svc.updateHypothesis(ctx, hid, await body(req)));
      return json(await svc.getHypothesis(ctx, hid));
    }
    method(req, ["POST"]);
    if (action === "start") return json(await svc.moveHypothesis(ctx, hid, "running"));
    if (action === "pause") return json(await svc.moveHypothesis(ctx, hid, "paused"));
    if (action === "decide") return json(await svc.decide(ctx, hid, await body(req)));
  }
  throw notFound();
};

async function readUpload(req: Request): Promise<{ file: { name: string; contentType: string; data: Uint8Array }; fields: Record<string, unknown> }> {
  const type = req.headers.get("content-type") ?? "";
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > svc.MAX_IMAGE_BYTES * 1.4 + 64_000) throw badRequest("Images can be at most 4 MB.", { field: "file" });
  if (type.includes("multipart/form-data")) {
    let fd: FormData;
    try {
      fd = await req.formData();
    } catch {
      throw badRequest("Send the image as a form upload.");
    }
    const f = fd.get("file");
    if (!f || typeof f === "string") throw badRequest("Choose an image to upload.", { field: "file" });
    const blob = f as File;
    if (blob.size > svc.MAX_IMAGE_BYTES) throw badRequest("Images can be at most 4 MB.", { field: "file" });
    const str = (k: string) => (typeof fd.get(k) === "string" ? (fd.get(k) as string) : undefined);
    return {
      file: { name: blob.name || "image", contentType: blob.type, data: new Uint8Array(await blob.arrayBuffer()) },
      fields: { title: str("title"), status: str("status"), body: { notes: str("notes") ?? "", alt: str("alt") ?? "" } },
    };
  }
  // Agents: JSON { name, contentType, dataBase64, title?, notes?, alt? } (keep under ~3 MB of image data).
  const b = await body<Record<string, unknown>>(req);
  if (typeof b.dataBase64 !== "string" || typeof b.contentType !== "string") throw badRequest("Send dataBase64 and contentType.", { field: "file" });
  const data = new Uint8Array(Buffer.from(b.dataBase64, "base64"));
  return {
    file: { name: typeof b.name === "string" ? b.name : "image", contentType: b.contentType, data },
    fields: { title: b.title, status: b.status, body: { notes: typeof b.notes === "string" ? b.notes : "", alt: typeof b.alt === "string" ? b.alt : "" } },
  };
}

const campaigns: ApiHandler = async (req, ctx, params) => {
  const [id, sub, assetId, ...extra] = params;
  if (extra.length) throw notFound();
  if (!id) {
    method(req, ["GET", "POST"]);
    if (req.method === "POST") return json(await svc.createCampaign(ctx, await body(req)), 201);
    const status = q(req, "status") as CampaignStatus | null;
    return json({ campaigns: await svc.listCampaigns(ctx, status && CAMPAIGN_STATUSES.includes(status) ? { status } : {}) });
  }
  const cid = uuidParam(id);
  if (!sub) {
    method(req, ["GET", "PATCH"]);
    if (req.method === "PATCH") await svc.updateCampaign(ctx, cid, await body(req));
    return json(await svc.campaignDetail(ctx, cid));
  }
  if (sub === "assets") {
    if (!assetId) {
      method(req, ["GET", "POST"]);
      if (req.method === "POST") return json(await svc.createAsset(ctx, cid, await body(req)), 201);
      await svc.getCampaign(ctx, cid);
      return json({ assets: await svc.listAssets(ctx, cid) });
    }
    if (assetId === "upload") {
      method(req, ["POST"]);
      ctx.requirePermission(PERM.campaign);
      const { file, fields } = await readUpload(req);
      return json(await svc.uploadImage(ctx, cid, file, fields), 201);
    }
    if (assetId === "generate") {
      method(req, ["POST"]);
      return json({ assets: await svc.generateVariants(ctx, cid, await body(req)) }, 201);
    }
    method(req, ["PATCH"]);
    return json(await svc.updateAsset(ctx, cid, uuidParam(assetId), await body(req)));
  }
  if (assetId) throw notFound();
  method(req, ["GET"]);
  if (sub === "emails") {
    await svc.getCampaign(ctx, cid);
    return json({ emails: await svc.campaignEmails(ctx, cid) });
  }
  if (sub === "pages") {
    await svc.getCampaign(ctx, cid);
    return json({ pages: await svc.campaignPages(ctx, cid) });
  }
  throw notFound();
};

/** Range: ?from=&to= (YYYY-MM-DD or ISO; to exclusive). Default: the current month grid. */
function calendarRange(req: Request): { from: string; to: string } {
  const f = q(req, "from");
  const t = q(req, "to");
  const asTs = (v: string | null) => (v && isYmd(v) ? `${v}T00:00:00.000Z` : v && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
  let from = asTs(f);
  let to = asTs(t);
  if (!from || !to) {
    const now = new Date();
    const grid = monthGrid(now.getUTCFullYear(), now.getUTCMonth() + 1);
    from = `${addDaysYmd(grid[0]!, -1)}T00:00:00.000Z`;
    to = `${addDaysYmd(grid[grid.length - 1]!, 2)}T00:00:00.000Z`;
  }
  if (to <= from) throw badRequest("The end of the range is before the start.");
  if (Date.parse(to) - Date.parse(from) > 400 * 86_400_000) throw badRequest("Ask for at most about a year at a time.");
  return { from, to };
}

const calendar: ApiHandler = async (req, ctx, params) => {
  const [id, action, ...extra] = params;
  if (extra.length) throw notFound();
  if (!id) {
    method(req, ["GET", "POST"]);
    if (req.method === "POST") return json(await svc.createCalendarItem(ctx, await body(req)), 201);
    const r = calendarRange(req);
    return json({ ...r, timeZone: await svc.timeZoneOf(ctx), items: await svc.listCalendar(ctx, r.from, r.to) });
  }
  const kid = uuidParam(id);
  if (action === "move") {
    method(req, ["POST"]);
    return json(await svc.moveCalendarItem(ctx, kid, await body(req)));
  }
  if (action) throw notFound();
  method(req, ["GET", "PATCH", "DELETE"]);
  if (req.method === "DELETE") {
    await svc.deleteCalendarItem(ctx, kid);
    return json({ ok: true });
  }
  if (req.method === "PATCH") return json(await svc.updateCalendarItem(ctx, kid, await body(req)));
  return json(await svc.getCalendarItem(ctx, kid));
};

const stats: ApiHandler = async (req, ctx: ModuleContext, params) => {
  const [action, ...extra] = params;
  if (extra.length) throw notFound();
  if (action === "rollup") {
    method(req, ["POST"]);
    ctx.requirePermission(PERM.plan);
    return json(await runStatsRollup(ctx));
  }
  if (action) throw notFound();
  method(req, ["GET"]);
  const scopeType = q(req, "scopeType") as ScopeType | null;
  if (!scopeType) {
    const days = Math.min(365, Math.max(1, Number(q(req, "days")) || 30));
    return json(await ctx.db.tx((sql) => svc.overviewTiles(sql, days)));
  }
  if (!SCOPES.some((s) => s.key === scopeType)) throw badRequest("scopeType must be campaign, page, site or send.");
  const ids = (q(req, "scopeIds") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const i of ids) uuidParam(i);
  const to = q(req, "to") ?? new Date().toISOString().slice(0, 10);
  const from = q(req, "from") ?? addDaysYmd(to, -29);
  if (!isYmd(from) || !isYmd(to) || to < from) throw badRequest("from and to must be dates (YYYY-MM-DD), from before to.");
  return json(await ctx.db.tx((sql) => svc.scopeStats(sql, scopeType, ids.length ? ids : undefined, from, to)));
};

export const planApi: Record<string, ApiHandler> = { plan, campaigns, calendar, stats };
