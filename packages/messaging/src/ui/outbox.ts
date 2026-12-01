"use client";
import { useSyncExternalStore } from "react";
import { moduleFetch } from "@one/core/client";
import { AI_ASK_LABEL, AI_COMING_TEXT, toast } from "@one/ui";
import type { AttachmentView, MessageView, PersonView, PostResult } from "../lib/views";
import { announcePosted } from "./realtime";

/**
 * Messages the user has sent, kept outside any component (W2 checker 4: a message box that was busy or got replaced
 * mid-send dropped or merged messages). Enter hands the message here and the box is empty again at once; the message
 * shows in its conversation as "Sending…" until the server confirms it, or stays there as "Not sent" with Retry.
 * Each carries a key (`key`) the server uses to post it at most once, so a retry or a resend never makes a copy.
 *
 * W2 checker 5: messages waiting their turn were lost when the tab closed. Now: one request per conversation at a
 * time carries every message waiting there (in order; the server posts each at most once by its key), with
 * keepalive. When the page goes away, one last keepalive request per conversation carries everything unconfirmed.
 * Unconfirmed messages are also kept in localStorage per tab: after a reload, or when a closed tab's messages are
 * found (on opening the chat, or by an open tab when the other one closes), they show again and the ones still
 * sending are sent again. While any is sending, leaving the page asks first.
 */
export type Outgoing = {
  key: string;
  ws: string;
  channelId: string;
  rootId: string | null;
  alsoInChannel: boolean;
  body: string;
  mentionNames: Record<string, string>;
  attachments: AttachmentView[];
  author: PersonView;
  createdAt: string;
  status: "sending" | "failed";
  error?: string;
  /** "#general" or a person's name, for the not-sent notice. */
  label: string;
  /** Draft key of the box it came from, for "Edit" (text goes back there). */
  draftKey: string;
  picked: [string, string][];
};

const KEEP_CONFIRMED_MS = 5 * 60_000;
/** No answer within this time (plus a little per carried message): shown as not sent (Retry is safe). */
const SEND_TIMEOUT_MS = 30_000;
const TIMEOUT_PER_CARRIED_MS = 10_000;
/** Earlier unconfirmed messages carried by one request (the server takes up to 10), and their size cap. */
const CARRY_MAX = 10;
const CARRY_BYTES = 16_000;
/** Browsers refuse keepalive requests beyond 64 KB in flight per page; stay well below. */
const KEEPALIVE_BUDGET = 48_000;
/** Storage: one entry per tab. A tab's id lives in its sessionStorage (survives a reload) and is held as a Web Lock
 *  while the page is open: an entry whose lock nobody holds belongs to a closed tab and is taken over. */
const STORE = "one-chat-outbox:";
const OLD_STORE = "one-chat-outbox";
const TAB_LOCK = "one-chat-tab:";
/** Without Web Locks: another tab's entry is taken over when closed, or not refreshed for this long. */
const ORPHAN_MS = 3 * 60_000;
const HEARTBEAT_MS = 30_000;
const RELOAD_GRACE_MS = 20_000;
/** A message found unsent this long after it was written is not posted any more: it comes back as "Not sent". */
const STALE_SEND_MS = 10 * 60_000;
const FORGET_MS = 7 * 24 * 3600_000;
let pending: Outgoing[] = [];
let confirmed: { channelId: string; at: number; m: MessageView }[] = [];
let keepaliveBytes = 0;
const subs = new Set<() => void>();
let tabId: string | null = null;
/** True once this tab owns its id and has read the stored entries; nothing is written before. */
let ready = false;
const locks = (): LockManager | null => (typeof navigator !== "undefined" && navigator.locks ? navigator.locks : null);

/** This tab's id, held as a lock for the page's life. A duplicated tab copies sessionStorage: it gets a new id. */
async function claimTab(): Promise<string> {
  let id: string | null = null;
  try { id = sessionStorage.getItem("one-chat-tab"); } catch { /* storage off */ }
  const lm = locks();
  for (let i = 0; i < 3; i++) {
    id ??= newKey();
    if (!lm) break;
    const got = await new Promise<boolean>((resolve) => {
      // Granted: held until the page goes away (the callback's promise never settles).
      lm.request(TAB_LOCK + id, { ifAvailable: true }, (lock) => {
        resolve(!!lock);
        return lock ? new Promise<void>(() => undefined) : undefined;
      }).catch(() => resolve(false));
    });
    if (got) break;
    id = null;
  }
  try { sessionStorage.setItem("one-chat-tab", id!); } catch { /* storage off */ }
  return id!;
}

type Stored = { at: number; closed?: boolean; items: Outgoing[] };
function save(closed = false) {
  if (!ready || !tabId) return;
  try {
    if (pending.length) localStorage.setItem(STORE + tabId, JSON.stringify({ at: Date.now(), closed, items: pending } satisfies Stored));
    else localStorage.removeItem(STORE + tabId);
  } catch { /* storage full or off: the in-memory copy still works */ }
}
const sending = () => pending.some((p) => p.status === "sending");
const askBeforeLeaving = (e: BeforeUnloadEvent) => {
  if (!sending()) return;
  e.preventDefault();
  e.returnValue = "";
};
let asking = false;
const emit = () => {
  save();
  // Leave-page prompt only while something is sending (an idle listener can keep some browsers from caching the page).
  if (typeof window !== "undefined" && sending() !== asking) {
    asking = !asking;
    if (asking) window.addEventListener("beforeunload", askBeforeLeaving); else window.removeEventListener("beforeunload", askBeforeLeaving);
  }
  for (const s of subs) s();
};
const subscribe = (cb: () => void) => { subs.add(cb); return () => { subs.delete(cb); }; };
/** Random, URL-safe, unique per message (the server accepts [A-Za-z0-9_-]{8,64}). */
function newKey() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return `m${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
}

function timeoutSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === "function") return AbortSignal.timeout(ms);
  const c = new AbortController();
  setTimeout(() => c.abort(new DOMException("Timed out", "TimeoutError")), ms);
  return c.signal;
}

/**
 * When the chat opens: show what this tab (before a reload) or a closed tab did not get confirmed, and send again
 * what was still sending (in the same order; the key makes a resend of one that already landed harmless). Messages
 * written more than a few minutes ago come back as "Not sent" instead of being posted out of context. Only for the
 * person signed in now: storage outlives sign-out, and another person's messages must never be posted as theirs.
 * While the chat is open, entries of tabs closed meanwhile are taken over the same way.
 */
let me: string | null = null;
export function resumeFor(who: string) {
  if (me || typeof window === "undefined") return;
  me = who;
  window.addEventListener("pagehide", () => { save(true); flushOnLeave(); });
  window.addEventListener("pageshow", (e) => { if (e.persisted) save(); });
  void (async () => {
    tabId = await claimTab();
    await adopt();
    ready = true;
    emit();
    window.addEventListener("storage", (e) => {
      // Another tab closing marks its entry; its lock goes a moment later.
      if (e.key?.startsWith(STORE) && e.key !== STORE + tabId && e.newValue?.includes('"closed":true')) {
        setTimeout(() => void adopt(), RELOAD_GRACE_MS + 1000);
      }
    });
    setInterval(() => { if (pending.length) save(); void adopt(); }, HEARTBEAT_MS);
  })();
}

async function adopt() {
  const lm = locks();
  if (lm) await lm.request("one-chat-outbox-adopt", () => adoptNow(lm)).catch(() => adoptNow(null));
  else await adoptNow(null);
}

async function adoptNow(lm: LockManager | null) {
  if (!me || !tabId) return;
  const found: Outgoing[] = [];
  const now = Date.now();
  const own = STORE + tabId;
  const mineOf = (items: unknown) => (Array.isArray(items) ? (items as Outgoing[]).filter((p) => p?.key && p?.author?.id === me) : []);
  try {
    const held = lm ? new Set(((await lm.query()).held ?? []).map((l) => l.name)) : null;
    const old = sessionStorage.getItem(OLD_STORE);
    if (old) {
      sessionStorage.removeItem(OLD_STORE);
      try { found.push(...mineOf(JSON.parse(old))); } catch { /* broken */ }
    }
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k?.startsWith(STORE)) continue;
      let st: Stored | null = null;
      try { st = JSON.parse(localStorage.getItem(k) ?? "null") as Stored; } catch { /* broken entry */ }
      const items = Array.isArray(st?.items) ? st!.items : [];
      if (!st || !items.length || now - (st.at ?? 0) > FORGET_MS) { localStorage.removeItem(k); continue; }
      const open = held ? held.has(TAB_LOCK + k.slice(STORE.length)) : !st.closed && now - st.at < ORPHAN_MS;
      if (k !== own && open) continue; // another open tab
      // Just closed may be a reload still starting up: give that page time to take its own entry back.
      if (k !== own && st.closed && now - st.at < RELOAD_GRACE_MS) continue;
      const mine = mineOf(items);
      const rest = items.filter((p) => !mine.includes(p));
      if (!mine.length && k !== own) continue; // someone else's: leave it for them
      found.push(...mine);
      // Someone else's messages stay stored for them (out of this tab's own entry, which this tab rewrites).
      if (rest.length) localStorage.setItem(k === own ? STORE + newKey() : k, JSON.stringify({ ...st, closed: true, items: rest }));
      if (!rest.length || k === own) localStorage.removeItem(k);
    }
  } catch { /* storage off */ }
  const seen = new Set(pending.map((p) => p.key));
  const add = found
    .filter((p) => !seen.has(p.key) && !!seen.add(p.key))
    .map((p): Outgoing => (p.status === "sending" && now - Date.parse(p.createdAt) > STALE_SEND_MS ? { ...p, status: "failed", error: "The page closed before it went out." } : p))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (!add.length) { save(); return; }
  pending = [...add, ...pending];
  emit();
  for (const p of add) if (p.status === "sending") post(p);
}

function payload(p: Outgoing) {
  return { body: p.body, threadRootId: p.rootId, alsoInChannel: p.alsoInChannel, attachmentIds: p.attachments.map((a) => a.id), clientKey: p.key };
}

function confirm(channelId: string, m: MessageView, key: string) {
  const now = Date.now();
  confirmed = [...confirmed.filter((c) => now - c.at < KEEP_CONFIRMED_MS && c.m.id !== m.id), { channelId, at: now, m }];
  pending = pending.filter((p) => p.key !== key);
  announcePosted(channelId, m);
}

/** Keys in a request that has not answered yet; channels with such a request. */
const inFlight = new Set<string>();
/** Requests that got no answer, per message key. */
const tried = new Map<string, number>();
const NO_ANSWER = "No answer from the server.";
const busy = new Set<string>();

/** Up to CARRY_MAX + 1 messages / CARRY_BYTES, oldest first, as one request body (last = the message, rest = earlier). */
function body(items: Outgoing[]): { data: string; sent: Outgoing[] } {
  const sent: Outgoing[] = [];
  let bytes = 0;
  for (const p of items) {
    bytes += JSON.stringify(payload(p)).length;
    if (sent.length && (sent.length > CARRY_MAX || bytes > CARRY_BYTES)) break;
    sent.push(p);
  }
  const last = sent[sent.length - 1]!;
  const earlier = sent.slice(0, -1).map(payload);
  return { data: JSON.stringify({ ...payload(last), ...(earlier.length ? { earlier } : {}) }), sent };
}

/**
 * Send what is waiting in this conversation. One request per conversation at a time (posts to one channel queue
 * on the server; many at once tie up its connections); it carries every message waiting, in order.
 */
function post(item: Outgoing) {
  const ch = item.channelId;
  if (busy.has(ch)) return; // goes with the next request when the current one answers
  const waiting = pending.filter((p) => p.channelId === ch && p.status === "sending" && !inFlight.has(p.key));
  if (!waiting.length) return;
  const { data, sent } = body(waiting);
  const last = sent[sent.length - 1]!;
  busy.add(ch);
  for (const p of sent) inFlight.add(p.key);
  const size = new TextEncoder().encode(data).length;
  // keepalive: closing the page does not cancel the post. Over the browser's budget it goes without (the page-close
  // request and storage cover it).
  const keepalive = keepaliveBytes + size < KEEPALIVE_BUDGET;
  if (keepalive) keepaliveBytes += size;
  void (async () => {
    try {
      const r = await moduleFetch<PostResult>(last.ws, "messaging", `channels/${ch}/messages`, {
        method: "POST", body: data, keepalive, signal: timeoutSignal(SEND_TIMEOUT_MS + (sent.length - 1) * TIMEOUT_PER_CARRIED_MS),
      });
      for (const c of r.carried ?? []) confirm(ch, c.message, c.clientKey);
      confirm(ch, r.message, last.key);
      for (const p of sent) tried.delete(p.key);
      // Earlier ones already there (landed through an earlier attempt or the page-close request): done.
      const there = new Set(r.alreadyPosted ?? []);
      pending = pending.filter((p) => !(there.has(p.key) && sent.some((x) => x.key === p.key)));
      // Any carried one the server skipped (it failed there): reported as not sent.
      const missed = new Set(sent.map((p) => p.key).filter((k) => pending.some((p) => p.key === k && p.status === "sending")));
      if (missed.size) pending = pending.map((p) => (missed.has(p.key) ? { ...p, status: "failed", error: "Could not send." } : p));
      emit();
      if (missed.size) toast(`Not sent to ${last.label}`, { description: "Your message is kept there with a Retry button.", tone: "danger", durationMs: 8000 });
      if (r.notice === "ai_off") toast(AI_COMING_TEXT, { description: `Your message was sent to the people here; agents don't reply yet. ${AI_ASK_LABEL} in Settings > AI.`, tone: "warning", durationMs: 7000 });
      if (r.notice === "ai_limit") toast("Today's AI allowance is used up", { description: "Your message was sent. Agents reply again after 00:00 UTC.", tone: "warning", durationMs: 7000 });
      if (r.notice === "agent_no_permission") toast("Your role can't ask agents for help", { description: "Ask an admin to allow it.", tone: "warning" });
    } catch (e) {
      const err = e as Error;
      const error = err.name === "TimeoutError" || err.name === "AbortError" ? NO_ANSWER : err.message || "Could not send.";
      const keys = new Set(sent.map((p) => p.key));
      // No answer: the server may still be posting them. They stay first in line and go again with the next request
      // (the key makes that harmless and keeps the order); after 3 tries they show as not sent.
      if (error === NO_ANSWER) {
        const tries = (tried.get(last.key) ?? 0) + 1;
        if (tries < 3) { for (const k of keys) tried.set(k, tries); return; }
      }
      for (const k of keys) tried.delete(k);
      if (pending.some((p) => keys.has(p.key) && p.status === "sending")) {
        pending = pending.map((p) => (keys.has(p.key) && p.status === "sending" ? { ...p, status: "failed", error } : p));
        emit();
        toast(`Not sent to ${last.label}`, { description: `${error} Your message is kept there with a Retry button.`, tone: "danger", durationMs: 8000 });
      }
    } finally {
      if (keepalive) keepaliveBytes -= size;
      for (const p of sent) inFlight.delete(p.key);
      busy.delete(ch);
      const next = pending.find((p) => p.channelId === ch && p.status === "sending" && !inFlight.has(p.key));
      if (next) post(next);
    }
  })();
}

/**
 * The page is going away (tab closed, reload, navigation): one last keepalive request per conversation with every
 * message not confirmed yet, including ones in a request still on its way (the key makes those harmless; carrying
 * them keeps the order). The browser finishes it after the page is gone.
 */
function flushOnLeave() {
  const byChannel = new Map<string, Outgoing[]>();
  for (const p of pending) if (p.status === "sending") byChannel.set(p.channelId, [...(byChannel.get(p.channelId) ?? []), p]);
  let budget = KEEPALIVE_BUDGET - keepaliveBytes;
  for (const [ch, items] of byChannel) {
    // The oldest unconfirmed first (same start as the request in flight, so the two can't reorder each other);
    // what doesn't fit stays stored and goes when the chat opens again.
    const { data } = body(items);
    const size = new TextEncoder().encode(data).length;
    if (size > budget) continue;
    budget -= size;
    void moduleFetch(items[0]!.ws, "messaging", `channels/${ch}/messages`, { method: "POST", body: data, keepalive: true }).catch(() => undefined);
  }
}

export function sendMessage(o: Omit<Outgoing, "key" | "createdAt" | "status">) {
  resumeFor(o.author.id);
  const item: Outgoing = { ...o, key: newKey(), createdAt: new Date().toISOString(), status: "sending" };
  pending = [...pending, item];
  emit();
  post(item);
}

export function retry(key: string) {
  const item = pending.find((p) => p.key === key);
  if (!item || item.status !== "failed") return;
  const again: Outgoing = { ...item, status: "sending", error: undefined };
  pending = pending.map((p) => (p.key === key ? again : p));
  emit();
  post(again);
}

/** The message with this key is on the server (seen in a conversation): a "not sent" copy of it is stale. */
export function landed(keys: Set<string>) {
  if (dropLanded(keys)) emit();
}
function dropLanded(keys: Set<string>): boolean {
  if (!pending.some((p) => p.status === "failed" && keys.has(p.key))) return false;
  pending = pending.filter((p) => !(p.status === "failed" && keys.has(p.key)));
  return true;
}

export function discard(key: string) {
  pending = pending.filter((p) => p.key !== key);
  emit();
}

/** A not-sent message back into its box for editing (only if that box is empty; otherwise nothing is lost). */
export function editAgain(key: string): boolean {
  const item = pending.find((p) => p.key === key);
  if (!item || item.status !== "failed") return false;
  try {
    if (sessionStorage.getItem(item.draftKey)) return false;
    const saved = JSON.stringify({ text: decodeForBox(item.body, item.picked), picked: item.picked });
    sessionStorage.setItem(item.draftKey, saved);
    window.dispatchEvent(new CustomEvent(RESTORE_EVENT, { detail: { draftKey: item.draftKey, saved } }));
  } catch {
    return false;
  }
  discard(key);
  return true;
}
export const RESTORE_EVENT = "one-chat-draft-restore";
/** "<@id>" back to the "@Name" the user picked. */
function decodeForBox(body: string, picked: [string, string][]) {
  let s = body;
  for (const [label, id] of picked) s = s.split(`<@${id}>`).join(label);
  return s;
}


const none: Outgoing[] = [];
const cache = new Map<string, { src: Outgoing[]; out: Outgoing[] }>();
/** Messages of this conversation (channel view: rootId null; a thread: its root id) not confirmed yet. */
export function useOutgoing(channelId: string, rootId: string | null): Outgoing[] {
  const k = `${channelId}:${rootId ?? ""}`;
  return useSyncExternalStore(subscribe, () => {
    const c = cache.get(k);
    if (c && c.src === pending) return c.out;
    const out = pending.filter((p) => p.channelId === channelId && (rootId ? p.rootId === rootId : !p.rootId || p.alsoInChannel));
    const v = out.length ? out : none;
    cache.set(k, { src: pending, out: c && same(c.out, v) ? c.out : v });
    return cache.get(k)!.out;
  }, () => none);
}
const same = (a: Outgoing[], b: Outgoing[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Posts confirmed recently in this conversation (to merge into a page snapshot that may predate them). */
export function recentlyPosted(channelId: string): MessageView[] {
  const now = Date.now();
  return confirmed.filter((c) => c.channelId === channelId && now - c.at < KEEP_CONFIRMED_MS).map((c) => c.m);
}

const recentCache = new Map<string, { src: typeof confirmed; out: MessageView[] }>();
const noMessages: MessageView[] = [];
/** Live version of recentlyPosted (for the stand-in shown while a conversation opens). */
export function useRecentlyPosted(channelId: string): MessageView[] {
  return useSyncExternalStore(subscribe, () => {
    const c = recentCache.get(channelId);
    if (c && c.src === confirmed) return c.out;
    const list = recentlyPosted(channelId).filter((m) => !m.threadRootId || m.alsoInChannel);
    const out = list.length ? list : noMessages;
    recentCache.set(channelId, { src: confirmed, out });
    return out;
  }, () => noMessages);
}

