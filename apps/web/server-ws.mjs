// Production server option: Next (production) plus a WebSocket transport for realtime.
//
// Why: some reverse proxies and tunnels hold a streamed (SSE) response until it ends, so live updates arrive late in
// one burst, while WebSocket frames pass through at once. Use this server when the app sits behind such a proxy and
// build with NEXT_PUBLIC_ONE_REALTIME_WS=1. On this server the browser's useRealtime() connects to
//   GET /api/core/realtime-ws/<ws>?channels=...   (Upgrade: websocket)
// and this bridge feeds it from the existing realtime route over loopback (long-poll mode, no tunnel in between), with
// the browser's own cookies. Auth, channel checks, workspace isolation and cursors therefore stay in one place
// (app/api/core/realtime/[ws]/route.ts). Hosts without this server (plain `next start`, serverless) refuse the upgrade
// and the client uses SSE.
//
// Messages to the browser (JSON text): {"type":"hello","cursor"} once, then {"type":"events","events":[{id,channel,data}]}.
// Close codes before hello: 4401 / 4403 (route said 401 / 403), 4400 bad request, 1011 upstream error.
//
// Run from the apps/web dir: node --env-file=<env> server-ws.mjs   (HOST, PORT, default 127.0.0.1:3190; ONE_DIST_DIR as for
// next start). Put your reverse proxy (TLS) in front of it.
import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const next = require("next");
const { WebSocketServer } = require("next/dist/compiled/ws");

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 3190);
const PATH_RE = /^\/api\/core\/realtime-ws\/([^/?]+)$/;
const FORWARD = ["cookie", "authorization", "x-one-access", "x-vercel-protection-bypass", "user-agent", "x-forwarded-for"];
const PING_MS = 25_000; // keeps proxies with an idle limit (often ~100 s) and the browser's view of the socket alive

process.title = "next-server (one + realtime ws)"; // lets a process supervisor or watchdog find this server by name

// Server-action redirects re-fetch the target from this server. Next builds that URL from x-forwarded-proto (https,
// set by the proxy) + HOST:PORT, i.e. TLS to a plain-http socket ("failed to get redirect response").
// Next reads this override first (action-handler.js); it is the loopback origin, which is what it means.
process.env.__NEXT_PRIVATE_ORIGIN ??= `http://${HOST}:${PORT}`;
const app = next({ dev: false, dir: process.cwd(), hostname: HOST, port: PORT });
const handle = app.getRequestHandler();
await app.prepare();
const nextUpgrade = app.getUpgradeHandler ? app.getUpgradeHandler() : null;
const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });

const server = http.createServer((req, res) => handle(req, res));
server.on("upgrade", (req, socket, head) => {
  const u = new URL(req.url || "/", "http://local");
  const m = PATH_RE.exec(u.pathname);
  if (!m) return nextUpgrade ? nextUpgrade(req, socket, head) : socket.destroy();
  // Cross-site socket hijacking guard: a browser always sends Origin; it must be this host.
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").toLowerCase();
  const origin = req.headers.origin;
  if (origin) {
    let oh = "";
    try { oh = new URL(origin).host; } catch { /* malformed */ }
    if (oh !== host) { socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return socket.destroy(); }
  }
  wss.handleUpgrade(req, socket, head, (ws) => bridge(ws, req, m[1], u.searchParams));
});
server.listen(PORT, HOST, () => console.log(`${new Date().toISOString()} one server (realtime ws) on ${HOST}:${PORT}`));

function bridge(ws, req, wsSlug, q) {
  const channels = q.get("channels") || "";
  let cursor = /^\d+$/.test(q.get("after") || "") ? q.get("after") : null;
  const headers = { accept: "application/json", "x-forwarded-host": req.headers["x-forwarded-host"] || req.headers.host || "", "x-forwarded-proto": req.headers["x-forwarded-proto"] || "https" };
  for (const h of FORWARD) if (req.headers[h]) headers[h] = req.headers[h];
  const ac = new AbortController();
  let open = true, helloSent = false, alive = true, delivered = 0;
  const sentIds = new Set(); // the route replays the last 40 s on every answer; send each id once per socket
  const t0 = Date.now();
  const stop = () => {
    if (!open) return; open = false; ac.abort(); clearInterval(pinger);
    console.log(`${new Date().toISOString()} realtime-ws close ws=${wsSlug} channels=${channels.split(",").length} hello=${helloSent} events=${delivered} s=${Math.round((Date.now() - t0) / 1000)}`);
  };
  ws.on("close", stop);
  ws.on("error", stop);
  ws.on("pong", () => { alive = true; });
  const pinger = setInterval(() => { if (!alive) { ws.terminate(); return stop(); } alive = false; try { ws.ping(); } catch { stop(); } }, PING_MS);
  const send = (o) => { if (open && ws.readyState === 1) ws.send(JSON.stringify(o)); };
  const fail = (code, why) => { if (open) { try { ws.close(code, why); } catch { /* gone */ } } stop(); };
  // Resuming with a cursor: say hello now. The first loopback request is a long poll (up to 8 s) and the client gives
  // up on a socket without hello after 4 s, so a reconnect in a quiet workspace would never succeed (review 10:50Z).
  // Auth is still checked by that request; a refusal closes with 4401/4403 as before.
  if (cursor) { helloSent = true; send({ type: "hello", cursor }); }

  (async () => {
    let errors = 0;
    while (open) {
      const qs = `channels=${encodeURIComponent(channels)}&mode=poll${cursor ? `&after=${cursor}&wait=1` : ""}`;
      let res;
      try {
        res = await fetch(`http://${HOST}:${PORT}/api/core/realtime/${wsSlug}?${qs}`, { headers, signal: ac.signal, cache: "no-store" });
      } catch {
        if (!open) return;
        if (++errors >= 3) return fail(1011, "upstream unavailable");
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      if (res.status === 401 || res.status === 403 || res.status === 400) {
        await res.body?.cancel().catch(() => {});
        return fail(4000 + res.status, res.status === 401 ? "unauthorized" : res.status === 403 ? "forbidden" : "bad request");
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        if (++errors >= 3) return fail(1011, `upstream ${res.status}`);
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      errors = 0;
      let body;
      try { body = await res.json(); } catch {
        if (!open) return;
        if (++errors >= 3) return fail(1011, "upstream bad body");
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      if (!helloSent) { helloSent = true; send({ type: "hello", cursor: body.cursor }); }
      cursor = body.cursor;
      const fresh = (body.events ?? []).filter((e) => !sentIds.has(e.id));
      if (sentIds.size > 2000) sentIds.clear();
      for (const e of fresh) sentIds.add(e.id);
      if (fresh.length) { delivered += fresh.length; send({ type: "events", events: fresh }); }
    }
  })().catch(() => fail(1011, "bridge error"));
}
