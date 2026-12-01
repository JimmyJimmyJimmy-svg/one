/**
 * /api/w/<ws>/crm/<...path> — everything the UI can do, callable by people (cookie) and agents (bearer).
 * /api/public/<ws>/crm/<...path> — token-authenticated unsubscribe + signing.
 */
import type { ModuleContext } from "@one/contract";
import * as A from "./agreements.ts";
import * as AU from "./automations.ts";
import * as D from "./deals.ts";
import { badRequest, handle, HttpError, json, readForm, readJson } from "./http.ts";
import * as I from "./insights.ts";
import * as O from "./outreach.ts";
import * as R from "./records.ts";
import * as RT from "./record-types.ts";
import * as OFF from "./offline.ts";

type Route = (req: Request, ctx: ModuleContext, p: string[], url: URL) => Promise<unknown>;
const q = (url: URL, k: string) => url.searchParams.get(k);

const ROUTES: Record<string, Partial<Record<string, Route>>> = {
  // records
  "contacts": { GET: (_r, c, _p, u) => R.listContacts(c, { q: q(u, "q"), companyId: q(u, "companyId") }), POST: async (r, c) => R.createContact(c, await readJson(r)) },
  "contacts/merge": { POST: async (r, c) => { const b = await readJson(r); return R.mergeContacts(c, String(b.survivorId), String(b.loserId)); } },
  "contacts/:id": { GET: (_r, c, p) => R.getContact(c, p[1]!), PATCH: async (r, c, p) => R.updateContact(c, p[1]!, await readJson(r)), DELETE: (_r, c, p) => R.deleteContact(c, p[1]!) },
  "contacts/:id/restore-permission": { POST: (_r, c, p) => R.restoreConsent(c, p[1]!) },
  "contacts/:id/timeline": { GET: (_r, c, p) => R.timeline(c, { contactId: p[1]! }) },
  "contacts/:id/telegram-link": { POST: (_r, c, p) => O.telegramConnectLink(c, p[1]!) },
  "companies": { GET: (_r, c, _p, u) => R.listCompanies(c, { q: q(u, "q") }), POST: async (r, c) => R.createCompany(c, await readJson(r)) },
  "companies/:id": { GET: (_r, c, p) => R.getCompany(c, p[1]!), PATCH: async (r, c, p) => R.updateCompany(c, p[1]!, await readJson(r)), DELETE: (_r, c, p) => R.deleteCompany(c, p[1]!) },
  "companies/:id/timeline": { GET: (_r, c, p) => R.timeline(c, { companyId: p[1]! }) },
  "imports/archived": { GET: (_r, c) => RT.listArchived(c) },
  "imports/archived/:id/restore": { POST: (_r, c, p) => RT.restoreArchived(c, p[2]!) },
  "relationships": { POST: async (r, c) => R.addRelationship(c, await readJson(r)) },
  // pipeline
  "pipelines": { GET: (_r, c) => D.listPipelines(c), POST: async (r, c) => D.savePipeline(c, await readJson(r)) },
  "board": { GET: (_r, c, _p, u) => D.board(c, q(u, "pipeline"), { ownerId: q(u, "owner") }) },
  "deals": { POST: async (r, c) => D.createDeal(c, await readJson(r)) },
  "deals/:id": { GET: (_r, c, p) => D.getDeal(c, p[1]!), PATCH: async (r, c, p) => D.updateDeal(c, p[1]!, await readJson(r)), DELETE: (_r, c, p) => D.deleteDeal(c, p[1]!) },
  "deals/:id/move": { POST: async (r, c, p) => D.moveDealTo(c, p[1]!, await readJson(r)) },
  "deals/:id/timeline": { GET: (_r, c, p) => R.timeline(c, { dealId: p[1]! }) },
  "activities": { POST: async (r, c) => D.logActivity(c, await readJson(r)) },
  "tasks": { GET: (_r, c, _p, u) => D.listTasks(c, { mine: q(u, "mine") !== "0", includeDone: q(u, "done") === "1" }) },
  "tasks/:id/complete": { POST: async (r, c, p) => D.completeTask(c, p[1]!, (await readJson(r)).done !== false) },
  // outreach
  "templates": { GET: (_r, c, _p, u) => O.listTemplates(c, q(u, "kind")), POST: async (r, c) => O.saveTemplate(c, await readJson(r)) },
  "templates/:id": { DELETE: (_r, c, p) => O.archiveTemplate(c, p[1]!) },
  "sequences": { GET: (_r, c) => O.listSequences(c), POST: async (r, c) => O.saveSequence(c, await readJson(r)) },
  "sequences/:id": { GET: (_r, c, p) => O.getSequence(c, p[1]!) },
  "sequences/:id/status": { POST: async (r, c, p) => O.setSequenceStatus(c, p[1]!, String((await readJson(r)).status)) },
  "enroll": { POST: async (r, c) => O.enroll(c, await readJson(r)) },
  "enrollments/:id/:action": { POST: (_r, c, p) => O.setEnrollmentStatus(c, p[1]!, p[2]!) },
  "messages": { POST: async (r, c) => O.sendMessage(c, await readJson(r)) },
  "offline": { GET: (_r, c) => OFF.listOfflineItems(c), POST: (_r, c) => OFF.markOfflineReviewed(c) },
  "inbox": { GET: (_r, c, _p, u) => O.listInbox(c, q(u, "state") ?? "open") },
  "inbox/:id": { GET: (_r, c, p) => O.getThread(c, p[1]!), POST: async (r, c, p) => O.setInboxState(c, p[1]!, await readJson(r)) },
  "ai/write": { POST: async (r, c) => I.writeAssist(c, await readJson(r)) },
  // automations
  "automations": { GET: (_r, c) => AU.listAutomations(c), POST: async (r, c) => AU.saveAutomation(c, await readJson(r)) },
  "automations/:id": { GET: (_r, c, p) => AU.getAutomation(c, p[1]!), DELETE: (_r, c, p) => AU.deleteAutomation(c, p[1]!) },
  "automations/:id/toggle": { POST: async (r, c, p) => AU.toggleAutomation(c, p[1]!, (await readJson(r)).enabled === true) },
  // agreements
  "agreements": { GET: (_r, c) => A.listAgreements(c), POST: async (r, c) => A.createAgreement(c, await readJson(r)) },
  "agreements/:id": { GET: (_r, c, p) => A.getAgreement(c, p[1]!), PATCH: async (r, c, p) => A.updateAgreement(c, p[1]!, await readJson(r)) },
  "agreements/:id/acknowledge": { POST: (_r, c, p) => A.acknowledgeLegal(c, p[1]!) },
  "agreements/:id/send": { POST: async (r, c, p) => A.sendAgreement(c, p[1]!, await readJson(r)) },
  "agreements/:id/void": { POST: (_r, c, p) => A.voidAgreement(c, p[1]!) },
  "agreements/:id/ai-draft": { POST: async (r, c, p) => A.aiDraftAgreement(c, p[1]!, String((await readJson(r)).instructions ?? "")) },
  "agreements/:id/ai-review": { POST: (_r, c, p) => A.aiReviewAgreement(c, p[1]!) },
  // insights
  "research": { POST: async (r, c) => I.research(c, await readJson(r)) },
  "research/:id/accept": { POST: async (r, c, p) => I.acceptResearch(c, p[1]!, ((await readJson(r)).fields as string[]) ?? []) },
  "reports": { GET: (_r, c, _p, u) => I.reports(c, { pipelineId: q(u, "pipeline"), days: Number(q(u, "days") ?? 90) || 90 }) },
  "import": { POST: async (r, c) => R.importCsv(c, await readJson(r)) },
};

function match(path: string[]): { key: string; params: string[] } | null {
  for (const key of Object.keys(ROUTES)) {
    const parts = key.split("/");
    if (parts.length !== path.length) continue;
    if (parts.every((seg, i) => seg.startsWith(":") || seg === path[i])) return { key, params: path };
  }
  return null;
}

export async function api(req: Request, { ctx, path }: { ctx: ModuleContext; path: string[] }): Promise<Response> {
  return handle(async () => {
    const url = new URL(req.url);
    if (path[0] === "export" && path[1] && req.method === "GET") {
      const entity = path[1] === "companies" ? "company" : path[1] === "deals" ? "deal" : "contact";
      const csv = await R.exportCsv(ctx, entity);
      return new Response(csv, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${path[1]}-${new Date().toISOString().slice(0, 10)}.csv"` } });
    }
    const m = match(path);
    if (!m) throw new HttpError(404, "Unknown CRM endpoint.");
    const fn = ROUTES[m.key]![req.method];
    if (!fn) throw new HttpError(405, `${req.method} is not supported here.`);
    const out = await fn(req, ctx, m.params, url);
    return json(out ?? { ok: true }, req.method === "POST" && !m.key.includes(":") && m.key !== "import" && m.key !== "research" ? 201 : 200);
  });
}

// ── Public (no sign-in; token-verified) ─────────────────────────────────────────────────────────

const ipOf = (req: Request) => req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || null;

export async function publicApi(req: Request, { ctx, path }: { ctx: ModuleContext; path: string[] }): Promise<Response> {
  return handle(async () => {
    if (req.method !== "POST") throw new HttpError(405, "Use POST.");
    const [kind, token] = path;
    if (!token) throw badRequest("Missing token.");
    const wantsJson = (req.headers.get("accept") ?? "").includes("application/json");
    const back = (status: string) => wantsJson ? json({ ok: true, status }) : new Response(null, { status: 303, headers: { location: ctx.publicHref(kind!, token) + `?done=${status}` } });
    if (kind === "unsubscribe") {
      // Verify first; a valid signed token is proof enough. Only failed attempts count against the IP: one-click POSTs
      // arrive from a few shared mailbox-provider IPs and must not be dropped (checker M2).
      const v = ctx.tokens.verify<{ c: string; ch: string }>(token, "unsub");
      if (!v) {
        if (!(await ctx.rateLimit(`unsub-bad:${ipOf(req) ?? "?"}`, 30, 600))) throw new HttpError(429, "Too many attempts. Try again later.");
        throw new HttpError(403, "This unsubscribe link is not valid.");
      }
      if (!(await ctx.rateLimit(`unsub:${v.c}`, 20, 600))) throw new HttpError(429, "Too many attempts. Try again later.");
      const oneClick = !wantsJson && (await req.clone().text().catch(() => "")).includes("List-Unsubscribe=One-Click");
      const sys = await ctx.elevate("verified unsubscribe link");
      const channel = v.ch === "sms" || v.ch === "telegram" ? v.ch : "email";
      await sys.db.tx((sql) => R.optOut(sql, sys, v.c, channel, "Clicked unsubscribe"));
      return oneClick ? json({ ok: true, status: "unsubscribed" }) : back("unsubscribed"); // RFC 8058 senders expect 2xx (L6)
    }
    if (kind === "sign") {
      const form = await readForm(req);
      const r = await A.respondToAgreement(ctx, token, form, { ip: ipOf(req), userAgent: req.headers.get("user-agent") });
      return back(r.status);
    }
    throw new HttpError(404, "Not found.");
  });
}
