"use client";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useRealtime, type RealtimeMessage } from "@one/core/client";

type Listener = { topics: string[]; cb: (m: RealtimeMessage) => void };
const Ctx = createContext<{ add: (l: Listener) => () => void } | null>(null);

/** One live connection per chat page: every component registers its topics here (core allows 50 per stream). */
export function ChatRealtime({ ws, children }: { ws: string; children: React.ReactNode }) {
  const listeners = useRef(new Set<Listener>());
  const [topics, setTopics] = useState<string[]>([]);
  const recompute = useCallback(() => {
    const all = new Set<string>();
    for (const l of listeners.current) for (const t of l.topics) all.add(t);
    // Direct signals for the open conversation first, then the rest, capped at 50.
    const list = [...all].sort((a, b) => Number(b.startsWith("messaging:typing:")) - Number(a.startsWith("messaging:typing:"))).slice(0, 50);
    setTopics((prev) => (prev.length === list.length && prev.every((t) => list.includes(t)) ? prev : list));
  }, []);
  const add = useCallback((l: Listener) => {
    listeners.current.add(l);
    recompute();
    return () => {
      listeners.current.delete(l);
      recompute();
    };
  }, [recompute]);
  useRealtime(ws, topics, (m) => {
    for (const l of listeners.current) if (l.topics.includes(m.channel)) l.cb(m);
  });
  const value = useMemo(() => ({ add }), [add]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Subscribe to chat signals through the page's shared connection. */
export function useChatSignals<T = unknown>(topics: string[], cb: (m: RealtimeMessage<T>) => void) {
  const hub = useContext(Ctx);
  const ref = useRef(cb);
  ref.current = cb;
  const key = topics.join(",");
  useEffect(() => {
    if (!hub || !key) return;
    return hub.add({ topics: key.split(","), cb: (m) => ref.current(m as RealtimeMessage<T>) });
  }, [hub, key]);
}

/**
 * Posts that resolve after the message box that sent them was replaced (e.g. the user sent from the chat home
 * while the click-through to the channel page was still loading) still reach whichever conversation is on screen.
 */
type PostedListener = (m: import("../lib/views").MessageView) => void;
const posted = new Map<string, Set<PostedListener>>();
export function announcePosted(channelId: string, m: import("../lib/views").MessageView) {
  for (const l of posted.get(channelId) ?? []) l(m);
}
export function usePosted(channelId: string, cb: PostedListener) {
  const ref = useRef(cb);
  ref.current = cb;
  useEffect(() => {
    const l: PostedListener = (m) => ref.current(m);
    const set = posted.get(channelId) ?? new Set();
    set.add(l);
    posted.set(channelId, set);
    return () => {
      set.delete(l);
      if (!set.size) posted.delete(channelId);
    };
  }, [channelId]);
}
