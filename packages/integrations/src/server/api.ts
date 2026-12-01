/**
 * /api/w/<ws>/integrations/... — browser (session) and agent (bearer) callers. Routing + body parsing only; every
 * permission check is inside service.ts. Responses: JSON { ...data } or { error } with a plain message.
 *
 *   GET    connections                         list
 *   GET    connections/:id                     detail (streams, runs, conflicts count)
 *   POST   connect/:provider                   API key / Basic connect   {apiKey | accountSid+authToken, label?}
 *   POST   connect/:provider/oauth             begin sign-in             {ownApp?, appConnectionId?, sandbox?, reconnectId?}
 *   POST   connect/:provider/finish            after redirect            {connectionId, flags}
 *   GET    connect/:provider/apps              saved own-app credentials (names only)
 *   DELETE connect/:provider/apps/:id          remove saved own-app credentials
 *   POST   connections/:id/reconnect           new key                   {apiKey | accountSid+authToken}
 *   POST   connections/:id/sync                run now                   {streamId?}
 *   POST   connections/:id/pause | resume
 *   POST   connections/:id/disconnect          {deleteImported}
 *   PATCH  connections/:id/streams/:sid        {enabled?, intervalMinutes?, conflictPolicy?, options?}
 *   POST   connections/:id/inbound             {scheme, signingSecret?}  -> {url} shown once (Stripe: secret may come later)
 *   PATCH  connections/:id/inbound             {signingSecret}           Stripe step 2: the whsec_ shown after adding the address
 *   GET    conflicts[?connection=]             open differences
 *   POST   conflicts/:id                       {choice: keep_one | take_incoming}
 *   GET    files/types?purpose=import|export
 *   POST   files/imports                       multipart: file, recordRef
 *   GET    files/imports                       recent
 *   GET    files/imports/:id
 *   PATCH  files/imports/:id                   {sheet?, mapping?, dayFirst?, options?} -> preview
 *   POST   files/imports/:id/run               {dryRun, mode?}
 *   POST   files/imports/:id/undo
 *   GET    files/export/:ref?format=csv|xlsx&columns=a,b   file download
 *   GET    webhooks                            endpoints + recent deliveries
 *   GET    webhooks/events                     events you can send
 *   POST   webhooks                            {url, events, description?} -> {id, secret} shown once
 *   PATCH  webhooks/:id                        {enabled?, events?, description?}
 *   POST   webhooks/:id/rotate                 -> {secret} shown once
 *   POST   webhooks/:id/test
 *   DELETE webhooks/:id
 *   GET    hooks                               generic receiving addresses (no URL: shown once at creation)
 *   POST   hooks                               {scheme, recordRef, signingSecret?} -> {url} shown once; JSON posted there becomes records
 *   DELETE hooks/:id
 *   GET    telegram                            workspace bot {connected, botUsername, canEdit} (core, contract 1.3.8)
 *   POST   telegram                            {token} -> {botUsername, warning?}; core checks permission + token
 *   DELETE telegram                            remove the bot token
 */
import { MAX_FILE_BYTES, type ModuleContext } from "@one/contract";
import * as S from "./service.ts";
import { sendTestEvent } from "../webhooks/delivery.ts";
import { WEBHOOK_EVENTS } from "../webhooks/events.ts";
import { telegramRoute } from "./telegram.ts";

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

async function body(req: Request): Promise<Record<string, any>> {
  const t = await req.text();
  if (t.length > 200_000) throw new S.HttpError(413, "The request is too large.");
  if (!t) return {};
  try { const v = JSON.parse(t); return v && typeof v === "object" && !Array.isArray(v) ? v : {}; } catch { throw new S.HttpError(400, "The request was not valid JSON."); }
}

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const id = (v: string | undefined) => { if (!v || !UUID.test(v)) throw new S.HttpError(404, "That item no longer exists."); return v; };

export async function api(req: Request, { ctx, path }: { ctx: ModuleContext; path: string[] }): Promise<Response> {
  try {
    return await route(req, ctx, path);
  } catch (e) {
    if (e instanceof S.HttpError) return json({ error: e.message }, e.status);
    const code = (e as { code?: string })?.code;
    if (code === "PERMISSION_DENIED") return json({ error: "You do not have access to do this. Ask an admin." }, 403);
    if (code === "MODULE_INACTIVE") return json({ error: "The app these records belong to is turned off." }, 409);
    console.error("[integrations] api error", (e as Error)?.name, (e as Error)?.message?.slice(0, 200));
    return json({ error: "Something went wrong on our side. Try again in a minute." }, 500);
  }
}

async function route(req: Request, ctx: ModuleContext, path: string[]): Promise<Response> {
  const m = req.method;
  const [a, b, c, d] = path;
  const url = new URL(req.url);

  // Owner 2026-11-29: the Telegram bot card (server/telegram.ts; core keeps the token).
  if (a === "telegram" && !b && (m === "GET" || m === "POST" || m === "DELETE")) return json(await telegramRoute(ctx, m, m === "POST" ? await body(req) : {}));
  if (a === "connections" && !b && m === "GET") return json(await S.listConnections(ctx));
  if (a === "connections" && b) {
    const cid = id(b);
    if (!c && m === "GET") return json(await S.connectionDetail(ctx, cid));
    if (c === "reconnect" && m === "POST") {
      const x = await body(req);
      const conn = await S.connectionDetail(ctx, cid);
      return json(await S.connectWithKey(ctx, conn.provider, { apiKey: str(x.apiKey), accountSid: str(x.accountSid), authToken: str(x.authToken) }, { reconnectId: cid }));
    }
    if (c === "sync" && m === "POST") { const x = await body(req); return json(await S.syncNow(ctx, cid, x.streamId ? id(str(x.streamId)) : undefined)); }
    if (c === "pause" && m === "POST") return json(await S.setPaused(ctx, cid, true));
    if (c === "resume" && m === "POST") return json(await S.setPaused(ctx, cid, false));
    if (c === "disconnect" && m === "POST") { const x = await body(req); return json(await S.disconnect(ctx, cid, { deleteImported: x.deleteImported === true })); }
    if (c === "streams" && d && m === "PATCH") {
      const x = await body(req);
      return json(await S.updateStream(ctx, cid, id(d), {
        ...(typeof x.enabled === "boolean" ? { enabled: x.enabled } : {}),
        ...(x.intervalMinutes !== undefined ? { intervalMinutes: Number(x.intervalMinutes) } : {}),
        ...(x.conflictPolicy !== undefined ? { conflictPolicy: x.conflictPolicy } : {}),
        ...(x.options && typeof x.options === "object" ? { options: x.options } : {}),
      }));
    }
    if (c === "inbound" && m === "PATCH") { const x = await body(req); return json(await S.setInboundSecret(ctx, cid, String(x.signingSecret ?? ""))); }
    if (c === "inbound" && m === "POST") { const x = await body(req); return json(await S.createInboundHook(ctx, { connectionId: cid, scheme: x.scheme, signingSecret: str(x.signingSecret) }), 201); }
  }

  if (a === "connect" && b) {
    if (!c && m === "POST") { const x = await body(req); return json(await S.connectWithKey(ctx, b, { apiKey: str(x.apiKey), accountSid: str(x.accountSid), authToken: str(x.authToken), label: str(x.label) }), 201); }
    if (c === "oauth" && m === "POST") {
      const x = await body(req);
      const own = x.ownApp && typeof x.ownApp === "object" ? { clientId: String(x.ownApp.clientId ?? ""), clientSecret: String(x.ownApp.clientSecret ?? "") } : null;
      return json(await S.beginOAuth(ctx, b, { ownApp: own, appConnectionId: x.appConnectionId ? id(str(x.appConnectionId)) : null, sandbox: x.sandbox === true, reconnectId: x.reconnectId ? id(str(x.reconnectId)) : null, label: str(x.label), mock: x.mock === true }));
    }
    if (c === "finish" && m === "POST") { const x = await body(req); return json(await S.finishOAuth(ctx, b, id(str(x.connectionId)), /^(live|sandbox|mock)(~[0-9a-f-]{36})?$/.test(str(x.flags) ?? "") ? str(x.flags)! : "live")); }
    if (c === "apps" && m === "GET") return json(await S.savedApps(ctx, b));
    if (c === "apps" && d && m === "DELETE") return json(await S.removeSavedApp(ctx, b, id(d)));
  }

  if (a === "conflicts") {
    if (!b && m === "GET") { const q = url.searchParams.get("connection"); return json(await S.listConflicts(ctx, q ? { connectionId: id(q) } : {})); }
    if (b && m === "POST") { const x = await body(req); return json(await S.resolveConflict(ctx, id(b), x.choice)); }
  }

  if (a === "files") {
    if (b === "types" && m === "GET") return json(await S.importableTypes(ctx, url.searchParams.get("purpose") === "export" ? "export" : "import"));
    if (b === "imports" && !c && m === "GET") return json(await S.recentImports(ctx));
    if (b === "imports" && !c && m === "POST") {
      const len = Number(req.headers.get("content-length") ?? 0);
      if (len > MAX_FILE_BYTES + 64 * 1024) throw new S.HttpError(413, "The file is larger than 4 MB. Split it into smaller files.");
      let form: FormData;
      try { form = await req.formData(); } catch { throw new S.HttpError(400, "Choose a file to upload."); }
      const f = form.get("file");
      const ref = form.get("recordRef");
      if (!(f instanceof Blob) || typeof ref !== "string") throw new S.HttpError(400, "Choose a file and what it contains.");
      if (f.size > MAX_FILE_BYTES) throw new S.HttpError(413, "The file is larger than 4 MB. Split it into smaller files.");
      return json(await S.startImport(ctx, { recordRef: ref, fileName: (f as File).name ?? "import.csv", bytes: new Uint8Array(await f.arrayBuffer()) }), 201);
    }
    if (b === "imports" && c) {
      const iid = id(c);
      if (!d && m === "GET") return json(await S.getImport(ctx, iid));
      if (!d && m === "PATCH") { const x = await body(req); return json(await S.updateImport(ctx, iid, { sheet: str(x.sheet), mapping: x.mapping && typeof x.mapping === "object" ? x.mapping : undefined, dayFirst: typeof x.dayFirst === "boolean" ? x.dayFirst : undefined, options: x.options && typeof x.options === "object" ? x.options : undefined })); }
      if (d === "run" && m === "POST") { const x = await body(req); return json(await S.runImportNow(ctx, iid, { dryRun: x.dryRun !== false, mode: x.mode })); }
      if (d === "undo" && m === "POST") return json(await S.undoImport(ctx, iid));
    }
    if (b === "export" && c && m === "GET") {
      const fmt = url.searchParams.get("format") === "xlsx" ? "xlsx" : "csv";
      const cols = url.searchParams.get("columns")?.split(",").map((s) => s.trim()).filter(Boolean);
      const out = await S.exportFile(ctx, c, fmt, cols);
      return new Response(new Blob([out.bytes as Uint8Array<ArrayBuffer>]), { headers: { "content-type": out.contentType, "content-disposition": `attachment; filename="${out.fileName}"`, "cache-control": "no-store" } });
    }
  }

  if (a === "webhooks") {
    if (!b && m === "GET") return json(await S.listEndpoints(ctx));
    if (b === "events" && m === "GET") return json(WEBHOOK_EVENTS);
    if (!b && m === "POST") { const x = await body(req); return json(await S.createEndpoint(ctx, { url: String(x.url ?? ""), events: Array.isArray(x.events) ? x.events.map(String) : [], description: str(x.description) }), 201); }
    if (b) {
      const wid = id(b);
      if (!c && m === "PATCH") { const x = await body(req); return json(await S.updateEndpoint(ctx, wid, { ...(typeof x.enabled === "boolean" ? { enabled: x.enabled } : {}), ...(Array.isArray(x.events) ? { events: x.events.map(String) } : {}), ...(x.description !== undefined ? { description: String(x.description) } : {}) })); }
      if (!c && m === "DELETE") return json(await S.deleteEndpoint(ctx, wid));
      if (c === "rotate" && m === "POST") return json(await S.rotateEndpointSecret(ctx, wid));
      if (c === "test" && m === "POST") {
        const r = await sendTestEvent(ctx, wid);
        // Check A m10: an unknown (or other workspace's) address is a 404, not a failed send.
        return r.missing ? json({ ok: false, message: "This address no longer exists." }, 404) : json(r);
      }
    }
  }

  if (a === "hooks" && !b && m === "GET") return json(await S.listInboundHooks(ctx));
  if (a === "hooks" && !b && m === "POST") { const x = await body(req); return json(await S.createInboundHook(ctx, { connectionId: null, scheme: x.scheme, signingSecret: str(x.signingSecret), recordRef: str(x.recordRef) ?? null, options: x.options && typeof x.options === "object" && !Array.isArray(x.options) ? x.options as Record<string, string | number | boolean | null> : {} }), 201); }
  if (a === "hooks" && b && m === "DELETE") return json(await S.deleteInboundHook(ctx, id(b)));

  throw new S.HttpError(404, "Unknown address.");
}
