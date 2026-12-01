/**
 * JSON API: /api/w/<ws>/messaging/<path>. Same functions as the UI; callable by people (cookie) and agents (Bearer).
 * See API.md in this package for the route list.
 */
import type { ModuleContext } from "@one/contract";
import { MAX_FILE_BYTES } from "@one/contract";
import { isEmoji } from "../lib/text";
import * as s from "./service";
import { catchUp, confirmRun } from "./jobs";
import { AGENTS_MANAGE, agentActivity, agentChannels, messageAgent, setAgentChannels } from "./automations";

const ok = (body: unknown = { ok: true }, status = 200) => Response.json(body, { status });
const err = (status: number, error: string) => Response.json({ error }, { status });
const isId = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f-]{36}$/i.test(x);

async function body(req: Request): Promise<Record<string, unknown>> {
  if (req.method === "GET" || req.method === "DELETE") return {};
  const t = req.headers.get("content-type") ?? "";
  if (!t.includes("application/json")) return {};
  try {
    const b = await req.json();
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
  } catch {
    throw new s.ChatError(400, "Invalid JSON body.");
  }
}
const str = (v: unknown, name: string, max = 10_000) => {
  if (typeof v !== "string") throw new s.ChatError(400, `${name} is required.`);
  if (v.length > max) throw new s.ChatError(400, `${name} is too long.`);
  return v;
};
const optStr = (v: unknown, name: string, max = 10_000) => (v === undefined || v === null ? undefined : str(v, name, max));
const ids = (v: unknown) => (Array.isArray(v) ? v.filter(isId) : []);
const num = (v: string | null) => (v !== null && /^\d+$/.test(v) ? Number(v) : undefined);

export async function handleApi(req: Request, { ctx, path }: { ctx: ModuleContext; path: string[] }): Promise<Response> {
  try {
    return await route(req, ctx, path);
  } catch (e) {
    if (e instanceof s.ChatError) return err(e.status, e.message);
    throw e; // PermissionDenied / AIGateClosed / ModuleInactive -> mapped by core
  }
}

async function route(req: Request, ctx: ModuleContext, path: string[]): Promise<Response> {
  const m = req.method;
  const url = new URL(req.url);
  const [a, b, c, d] = path;
  const b0 = await body(req);

  if (a === "sidebar" && m === "GET") return ok(await s.sidebar(ctx));
  if (a === "members" && m === "GET") {
    const people = await s.People.load(ctx);
    const agents = new Set(s.chatAgents(people));
    return ok({ members: people.all().filter((x) => x.principal.kind === "user" || agents.has(x.principal.id)).map((x) => people.get(x.principal.id)) });
  }
  if (a === "activity" && m === "GET") return ok({ items: await s.activity(ctx) });
  if (a === "search" && m === "GET") return ok(await s.searchMessages(ctx, url.searchParams.get("q") ?? ""));
  if (a === "browse" && m === "GET") return ok({ channels: await s.browse(ctx, url.searchParams.get("q") ?? "") });
  if (a === "presence") {
    if (m === "POST" && b === "heartbeat") { await s.heartbeat(ctx); return ok(); }
    if (m === "POST" && b === "status") { await s.setStatus(ctx, { text: optStr(b0.text, "text", 100), emoji: optStr(b0.emoji, "emoji", 16), expiresInMinutes: typeof b0.expiresInMinutes === "number" ? b0.expiresInMinutes : null }); return ok(); }
    if (m === "GET") return ok({ presence: await s.presence(ctx, (url.searchParams.get("ids") ?? "").split(",")) });
  }
  if (a === "dm" && m === "POST") return ok(await s.openDm(ctx, ids(b0.with)));

  if (a === "channels") {
    if (!b && m === "POST") {
      const kind = b0.kind === "private" ? "private" : "public";
      return ok(await s.createChannel(ctx, { name: str(b0.name, "name", 80), kind, topic: optStr(b0.topic, "topic", 250), description: optStr(b0.description, "description", 1000), memberIds: ids(b0.memberIds) }), 201);
    }
    if (!isId(b)) return err(404, "Not found");
    if (!c && m === "GET") return ok(await s.messagesPage(ctx, b, { beforeSeq: num(url.searchParams.get("before")), afterSeq: num(url.searchParams.get("after")), aroundId: isId(url.searchParams.get("around")) ? url.searchParams.get("around")! : undefined, limit: num(url.searchParams.get("limit")) }));
    if (!c && m === "PATCH") {
      await s.updateChannel(ctx, b, { name: optStr(b0.name, "name", 80), topic: optStr(b0.topic, "topic", 250), description: optStr(b0.description, "description", 1000), archived: typeof b0.archived === "boolean" ? b0.archived : undefined });
      return ok();
    }
    if (c === "details" && m === "GET") return ok(await s.channelDetails(ctx, b));
    if (c === "messages" && m === "POST") {
      const one = (x: Record<string, unknown>): s.PostInput => ({
        channelId: b, body: optStr(x.body, "body", 8000) ?? "", threadRootId: isId(x.threadRootId) ? x.threadRootId : null,
        alsoInChannel: x.alsoInChannel === true, attachmentIds: ids(x.attachmentIds), unfurl: x.unfurl !== false,
        clientKey: typeof x.clientKey === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(x.clientKey) ? x.clientKey : null,
      });
      // `earlier`: messages the same tab sent to this channel just before, not confirmed yet (W2 checker 5: a tab
      // closed while posts waited their turn lost them). Posted first, in order, each at most once by its key.
      const main = one(b0);
      const earlier: s.PostInput[] = [];
      for (const x of Array.isArray(b0.earlier) ? (b0.earlier as unknown[]).slice(-10) : []) {
        if (!x || typeof x !== "object") continue;
        try { const e = one(x as Record<string, unknown>); if (e.clientKey && e.clientKey !== main.clientKey) earlier.push(e); } catch { /* bad item: skipped, its own request reports it */ }
      }
      const prior = earlier.length ? await s.postEarlier(ctx, earlier) : null;
      const r = await s.postMessage(ctx, main);
      return ok(prior ? { ...r, ...(prior.carried.length ? { carried: prior.carried } : {}), ...(prior.alreadyPosted.length ? { alreadyPosted: prior.alreadyPosted } : {}) } : r, 201);
    }
    if (c === "read" && m === "POST") { await s.markRead(ctx, b, typeof b0.seq === "number" ? b0.seq : 0); return ok(); }
    if (c === "join" && m === "POST") { await s.joinChannel(ctx, b); return ok(); }
    if (c === "leave" && m === "POST") { await s.removeMember(ctx, b, ctx.principal.id); return ok(); }
    if (c === "members" && m === "POST") return ok({ added: await s.addMembers(ctx, b, ids(b0.ids)) });
    if (c === "members" && isId(d) && m === "DELETE") { await s.removeMember(ctx, b, d); return ok(); }
    if (c === "prefs" && m === "POST") {
      await s.setPrefs(ctx, b, { notify: (["all", "mentions", "none"] as const).find((x) => x === b0.notify), muted: typeof b0.muted === "boolean" ? b0.muted : undefined, starred: typeof b0.starred === "boolean" ? b0.starred : undefined });
      return ok();
    }
    if (c === "typing" && m === "POST") {
      if (await s.canReadChannel(ctx, b) && (await ctx.rateLimit(`typing:${ctx.principal.id}`, 30, 60))) {
        await ctx.realtime.publish(`messaging:typing:${b}`, { who: ctx.principal.id, name: ctx.principal.name, rootId: isId(b0.rootId) ? b0.rootId : null, at: Date.now() }, { ephemeral: true });
      }
      return ok();
    }
    if (c === "files" && m === "POST") {
      if (!(await ctx.rateLimit(`upload:${ctx.principal.id}`, 30, 60))) return err(429, "Too many uploads. Wait a minute.");
      const form = await req.formData().catch(() => null);
      const f = form?.get("file");
      if (!f || typeof f === "string") return err(400, "Attach a file.");
      if (f.size > MAX_FILE_BYTES) return err(413, `Files can be up to ${Math.floor(MAX_FILE_BYTES / 1024 / 1024)} MB.`);
      return ok(await s.uploadAttachment(ctx, b, { name: f.name, contentType: f.type, data: new Uint8Array(await f.arrayBuffer()) }), 201);
    }
    if (c === "feeds" && m === "POST") { await s.addFeed(ctx, b, str(b0.eventType, "eventType", 100)); return ok(); }
    if (c === "catchup" && m === "POST") return ok({ summary: await catchUp(ctx, b, isId(b0.rootId) ? b0.rootId : undefined) });
  }

  if (a === "feeds" && isId(b) && m === "DELETE") { await s.removeFeed(ctx, b); return ok(); }

  if (a === "messages" && isId(b)) {
    if (!c && m === "GET") return ok({ message: await s.getMessage(ctx, b) });
    if (!c && m === "PATCH") return ok({ message: await s.editMessage(ctx, b, str(b0.body, "body", 8000)) });
    if (!c && m === "DELETE") { await s.deleteMessage(ctx, b); return ok(); }
    if (c === "thread" && m === "GET") return ok(await s.thread(ctx, b));
    if (c === "follow" && m === "POST") { await s.setThreadFollow(ctx, b, b0.following !== false); return ok(); }
    if (c === "reactions" && m === "POST") {
      const emoji = str(b0.emoji, "emoji", 32);
      if (!isEmoji(emoji)) return err(400, "Use a single emoji.");
      return ok({ message: await s.toggleReaction(ctx, b, emoji) });
    }
    if (c === "pin" && m === "POST") { await s.setPin(ctx, b, b0.pinned !== false); return ok(); }
  }

  if (a === "attachments" && isId(b) && m === "GET") {
    const f = await s.downloadAttachment(ctx, b);
    if (!f) return err(404, "File not found.");
    const inline = /^image\/(png|jpeg|gif|webp)$/.test(f.contentType);
    return new Response(f.data as unknown as BodyInit, { headers: {
      "content-type": inline ? f.contentType : "application/octet-stream",
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "cache-control": "private, max-age=300", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox",
    } });
  }

  if (a === "runs" && isId(b) && c === "confirm" && m === "POST") { await confirmRun(ctx, b, b0.approve === true, typeof b0.key === "string" ? b0.key : undefined); return ok(); }

  // v1.2.1 AI team surface (same functions core's AI team page calls through ctx.modules.call).
  if (a === "agents" && isId(b)) {
    if (c === "channels" && m === "GET") return ok({ channels: await agentChannels(ctx, { agentId: b }) });
    if (c === "channels" && m === "PUT") return ok(await setAgentChannels(ctx, { agentId: b, channelIds: ids(b0.channelIds) }));
    if (c === "activity" && m === "GET") return ok({ items: await agentActivity(ctx, { agentId: b, limit: num(url.searchParams.get("limit")) }) });
    // "Send a test automation message" for people who manage AI agents. An AI agent calling it is refused as a
    // loop by message_agent itself (a run messaging another agent run).
    if (c === "automation-test" && m === "POST") {
      if (ctx.principal.kind === "user") ctx.requirePermission(AGENTS_MANAGE);
      const r = await messageAgent(ctx, {
        agentId: b, text: str(b0.text, "text", 4000), requestedBy: ctx.principal.kind === "user" ? ctx.principal.id : null,
        correlationId: typeof b0.correlationId === "string" && b0.correlationId ? b0.correlationId.slice(0, 200) : `test-${crypto.randomUUID()}`,
        source: { module: "messaging", label: "Test automation message" },
        ...(b0.card && typeof b0.card === "object" ? { card: b0.card as never } : {}),
      });
      return ok(r, r.status === "sent" ? 201 : 200);
    }
  }
  // An automation run's state for its caller (runs/<id>): status, and whether messaging.agent.replied was sent.
  if (a === "runs" && isId(b) && !c && m === "GET") return ok(await s.runState(ctx, b));

  return err(404, "Not found");
}
