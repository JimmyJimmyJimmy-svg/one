"use client";
/**
 * @one/core/client — browser helpers. Safe to import from client components in modules.
 */
import { useEffect, useRef, useTransition } from "react";
import { useRouter } from "next/navigation";

export interface RealtimeMessage<T = unknown> {
  id: string;
  channel: string;
  data: T;
}

// Set at build time only where the server runs apps/web/server-ws.mjs. Other hosts (plain next start, serverless)
// never answer the upgrade, so without the flag the client goes straight to SSE, as before.
const WS_BUILT_IN = process.env.NEXT_PUBLIC_ONE_REALTIME_WS === "1";
const WS_REFUSED_KEY = "one.realtime.ws";
function wsKnownRefused(): boolean {
  try { return sessionStorage.getItem(WS_REFUSED_KEY) === "no"; } catch { return false; }
}
function wsRefused(): void {
  try { sessionStorage.setItem(WS_REFUSED_KEY, "no"); } catch { /* storage blocked: retried next mount */ }
}

/** Delivered ids per (workspace, channels), kept across remounts so a remounted subscriber never re-fires old events. */
const seenBySub = new Map<string, Set<string>>();

/**
 * Subscribe to workspace realtime channels. Transport, in order: a WebSocket (/api/core/realtime-ws/<ws>, only in builds
 * with NEXT_PUBLIC_ONE_REALTIME_WS=1: apps/web/server-ws.mjs, for proxies that hold SSE back), then SSE (GET /api/core/realtime/<ws>?channels=...), then long
 * polling if the stream is held by a buffering proxy (no "hello" within 5 s; the server answers when an event lands,
 * else after ~8 s; 2 s back-off on errors). If the WebSocket never says hello (4 s), the tab remembers and uses SSE. Same channels and checks on every transport; reconnects resume from the last event id
 * and duplicates are filtered. Channel names: "<module>:<key>" or "user:<id>".
 * Treat messages as "something changed" signals: refetch through your permissioned API or router.refresh().
 */
export function useRealtime<T = unknown>(workspaceSlug: string, channels: string[], onMessage: (m: RealtimeMessage<T>) => void) {
  const cb = useRef(onMessage);
  cb.current = onMessage;
  const key = channels.slice().sort().join(",");
  useEffect(() => {
    if (!key) return;
    // Delivery is at-least-once across reconnects: dedupe here, shared by every mount of the same subscription.
    const subKey = `${workspaceSlug}|${key}`;
    let seen = seenBySub.get(subKey);
    if (!seen) { seen = new Set<string>(); seenBySub.set(subKey, seen); }
    const deliver = (m: { id: string; channel: string; data: T }) => {
      if (seen!.has(m.id)) return;
      if (seen!.size > 5000) seen!.clear();
      seen!.add(m.id);
      cb.current({ id: m.id, channel: m.channel, data: m.data });
    };
    const base = `/api/core/realtime/${encodeURIComponent(workspaceSlug)}?channels=${encodeURIComponent(key)}`;
    let cursor: string | null = null;
    let stopped = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    let es: EventSource | null = null;
    let ws: WebSocket | null = null;
    let wsTimer: ReturnType<typeof setTimeout> | undefined;

    // Current transport on <html data-one-realtime="ws|sse|poll"> (last subscription to change it): tests and checkers.
    const mark = (t: string) => { if (!stopped) document.documentElement.dataset.oneRealtime = t; };
    // A proxy that buffers the stream (quick tunnels, some corporate proxies) holds even the first event: poll instead.
    const poll = async () => {
      if (stopped) return;
      mark("poll");
      try {
        // Long poll once a cursor is known: the server answers when a new event lands (or after ~8 s).
        const res = await fetch(`${base}&mode=poll${cursor ? `&after=${cursor}&wait=1` : ""}`, { cache: "no-store" });
        if (res.ok) {
          const b = (await res.json()) as { cursor: string; events: { id: string; channel: string; data: T }[] };
          cursor = b.cursor;
          for (const m of b.events) deliver(m);
          if (!stopped) pollTimer = setTimeout(poll, 50);
          return;
        }
      } catch {
        /* offline: try again */
      }
      if (!stopped) pollTimer = setTimeout(poll, 2000);
    };
    const startSse = () => {
      if (stopped) return;
      // Resume from the WebSocket's cursor if it got one (SSE takes it as ?after=).
      es = new EventSource(cursor ? `${base}&after=${cursor}` : base);
      es.addEventListener("hello", (e) => {
        clearTimeout(fallback);
        mark("sse");
        try { cursor = (JSON.parse((e as MessageEvent).data) as { cursor: string }).cursor; } catch { /* keep null */ }
      });
      es.onmessage = (e) => {
        try {
          const m = JSON.parse(e.data) as { id: string; channel: string; data: T };
          cursor = m.id;
          deliver(m);
        } catch {
          /* ignore malformed */
        }
      };
      fallback = setTimeout(() => { es?.close(); void poll(); }, 5000);
    };

    // WebSocket first, unless this tab already learned the host refuses it. A socket that drops after "hello"
    // reconnects (1 s, then 2 s, ...); 3 drops in a row without a hello, or none at all, hand over to SSE.
    let wsFails = 0;
    const startWs = () => {
      if (stopped) return;
      let hello = false, opened = false;
      const loc = window.location;
      const url = `${loc.protocol === "https:" ? "wss:" : "ws:"}//${loc.host}/api/core/realtime-ws/${encodeURIComponent(workspaceSlug)}?channels=${encodeURIComponent(key)}${cursor ? `&after=${cursor}` : ""}`;
      let sock: WebSocket;
      try { sock = new WebSocket(url); } catch { wsRefused(); startSse(); return; }
      ws = sock;
      sock.onopen = () => { opened = true; };
      const giveUp = setTimeout(() => { if (!hello) sock.close(); }, 4000);
      sock.onmessage = (e) => {
        try {
          const m = JSON.parse(String(e.data)) as { type: string; cursor?: string; events?: { id: string; channel: string; data: T }[] };
          if (m.type === "hello") { hello = true; wsFails = 0; mark("ws"); clearTimeout(giveUp); if (m.cursor) cursor = m.cursor; return; }
          if (m.type === "events") for (const ev of m.events ?? []) { if (!cursor || BigInt(ev.id) > BigInt(cursor)) cursor = ev.id; deliver(ev); }
        } catch {
          /* ignore malformed */
        }
      };
      sock.onclose = (e) => {
        clearTimeout(giveUp);
        if (stopped || ws !== sock) return;
        ws = null;
        // 4400/4401/4403: the realtime route refused this request. SSE gets the same answer, but keeps the old behaviour.
        if (!hello && e.code >= 4400 && e.code < 4500) { startSse(); return; }
        if (!hello && ++wsFails >= (cursor ? 3 : 1)) {
          // Never even opened on its first try: this host has no WebSocket transport. (Opened but slow to say hello is
          // not remembered: the next mount tries again.)
          if (!cursor && !opened) wsRefused();
          startSse();
          return;
        }
        if (hello) wsFails = 0;
        wsTimer = setTimeout(startWs, Math.min(1000 * 2 ** Math.max(0, wsFails - 1), 8000));
      };
    };
    if (WS_BUILT_IN && typeof WebSocket !== "undefined" && !wsKnownRefused()) startWs();
    else startSse();
    return () => {
      stopped = true;
      clearTimeout(fallback); clearTimeout(pollTimer); clearTimeout(wsTimer);
      es?.close();
      const s = ws; ws = null; s?.close();
    };
  }, [workspaceSlug, key]);
}

/**
 * Refresh the page's server data when any of these channels signal a change, coalesced: while a refresh is in flight,
 * further signals only mark it stale, and one more refresh runs when it lands. Use this instead of calling
 * router.refresh() per message: a burst of N events otherwise queues N full page renders back to back, and the page
 * shows none of them until the last one finishes (W2: a won deal fans out to several apps' events).
 */
export function useLiveRefresh(workspaceSlug: string, channels: string[]) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const stale = useRef(false);
  const busy = useRef(false);
  busy.current = pending;
  const refresh = () => {
    if (busy.current) { stale.current = true; return; }
    busy.current = true;
    start(() => router.refresh());
  };
  useRealtime(workspaceSlug, channels, refresh);
  useEffect(() => {
    if (!pending && stale.current) { stale.current = false; refresh(); }
  }, [pending]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Call a module API route: /api/w/<ws>/<module>/<path>. Throws on non-2xx with the server's message. */
export async function moduleFetch<T = unknown>(workspaceSlug: string, moduleId: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/w/${encodeURIComponent(workspaceSlug)}/${moduleId}/${path.replace(/^\//, "")}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body as T;
}
