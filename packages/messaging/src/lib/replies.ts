/**
 * Contract 1.3.0 (W4), pure part: which messages wait for a person's reply (Home "Needs your attention") and how
 * questions to people move (admin "Business health"). No I/O; server/health.ts feeds rows in.
 *
 * A "question" = a message that names a person (an @mention of them by someone else). It is answered when that person
 * replies in the thread (the thread it was asked in, or the thread under the asking message), or posts at the same
 * channel top level a message that names nobody or names the asker (a message asking someone else is a new ask, not
 * an answer), or reacts to one of the asking messages (an acknowledgement: nothing left to reply to). Moves:
 *   null -> waiting        asked
 *   waiting -> waiting     asked again (nudged) at least NUDGE_GAP after the previous ask (a quick burst is one ask)
 *   waiting -> answered    the person replied
 *   waiting -> unanswered  no reply LOST_DAYS after the last ask (lost)
 *   unanswered -> answered a late reply within LATE_DAYS of the first ask (revived)
 * After answered/unanswered, a new ask starts a new question. Chat questions have no owner reassignment: the
 * person named stays the owner (ownerFrom = ownerTo), nothing is invented.
 */
import type { AttentionItem, FlowDefinition, FlowOpenRecord, FlowTransition } from "@one/contract";

export const QUESTION = "messaging.question";
export const NUDGE_GAP_MS = 60 * 60_000;
export const STALE_DAYS = 1;
export const LOST_DAYS = 5;
export const LATE_DAYS = 14;
/** How far before a range start the moves inside it can have begun. */
export const LOOKBACK_DAYS = LATE_DAYS + 1;
/** Attention only looks this far back: older unanswered messages are not "now". */
export const ATTENTION_DAYS = 14;
const DAY = 86_400_000;

export const FLOW_DEFINITIONS: FlowDefinition[] = [{
  recordType: QUESTION,
  label: "Question to a teammate",
  pluralLabel: "Questions to teammates",
  states: [
    { key: "waiting", label: "Waiting for a reply", kind: "open", staleAfterDays: STALE_DAYS },
    { key: "answered", label: "Answered", kind: "done" },
    { key: "unanswered", label: "Never answered", kind: "lost" },
  ],
}];

export interface ChatRow {
  id: string;
  channelId: string;
  threadRootId: string | null;
  authorId: string;
  mentions: string[];
  at: Date;
}

/** Record id = where it was asked + the asking message + the person asked: "<channel>.<threadRoot|->.<message>.<person>". */
export const questionId = (r: { channelId: string; threadRootId: string | null; id: string }, principalId: string) =>
  `${r.channelId}.${r.threadRootId ?? "-"}.${r.id}.${principalId}`;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const QID = new RegExp(`^(${UUID})\\.(${UUID}|-)\\.(${UUID})\\.(${UUID})$`, "i");
export function parseQuestionId(id: string): { channelId: string; threadRootId: string | null; messageId: string; principalId: string } | null {
  const m = QID.exec(id);
  return m ? { channelId: m[1]!, threadRootId: m[2] === "-" ? null : m[2]!, messageId: m[3]!, principalId: m[4]! } : null;
}

const place = (r: { channelId: string; threadRootId: string | null }) => r.threadRootId ?? `c:${r.channelId}`;

interface Q { id: string; messageId: string; who: string; places: Set<string>; asks: Set<string>; firstAsk: number; lastAsk: number; state: "waiting" | "unanswered"; askedBy: string; channelId: string }

/** Does message r (by q.who) answer q? Thread replies always do; top-level posts only when they ask nobody else. */
function answers(r: ChatRow, q: Q): boolean {
  if (r.authorId !== q.who || r.channelId !== q.channelId || !q.places.has(place(r))) return false;
  return !!r.threadRootId || r.mentions.length === 0 || r.mentions.includes(q.askedBy);
}

/**
 * Replays the rows (any order; sorted here) into question moves. `isPerson(id)` = a human member (agents answer by
 * themselves and are not asked questions here). `now` closes questions whose LOST_DAYS passed without a reply.
 */
export interface ReactionRow { messageId: string; principalId: string; at: Date }

export function replayQuestions(rows: ChatRow[], isPerson: (id: string) => boolean, now: number, reactions: ReactionRow[] = []): { moves: FlowTransition[]; open: FlowOpenRecordDraft[] } {
  type Ev = { at: Date; id: string; row?: ChatRow; reaction?: ReactionRow };
  const events: Ev[] = [...rows.map((r) => ({ at: r.at, id: r.id, row: r })), ...reactions.map((x) => ({ at: x.at, id: `~${x.messageId}.${x.principalId}`, reaction: x }))];
  const sorted = events.sort((a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id));
  const moves: FlowTransition[] = [];
  let live: Q[] = []; // waiting, or unanswered and still revivable by a late reply
  const mv = (q: Q, from: string | null, to: string, at: number) =>
    moves.push({ recordType: QUESTION, recordId: q.id, from, to, at: new Date(at).toISOString(), ownerFrom: from === null ? null : q.who, ownerTo: q.who });
  const tick = (t: number) => {
    for (const q of live) if (q.state === "waiting" && q.lastAsk + LOST_DAYS * DAY <= t) { q.state = "unanswered"; mv(q, "waiting", "unanswered", q.lastAsk + LOST_DAYS * DAY); }
    live = live.filter((q) => q.state === "waiting" || q.firstAsk + LATE_DAYS * DAY >= t);
  };

  for (const ev of sorted) {
    const t = ev.at.getTime();
    tick(t);
    if (ev.reaction) {
      const x = ev.reaction;
      const done = live.filter((q) => q.who === x.principalId && q.asks.has(x.messageId));
      for (const q of done) mv(q, q.state, "answered", t);
      if (done.length) live = live.filter((q) => !done.includes(q));
      continue;
    }
    const r = ev.row!;
    // 1. The author's message answers what waits for them here (late answers revive).
    const done = live.filter((q) => answers(r, q));
    for (const q of done) mv(q, q.state, "answered", t);
    if (done.length) live = live.filter((q) => !done.includes(q));
    // 2. Each person it names is asked, or nudged when a question to them is already waiting here.
    for (const who of new Set(r.mentions)) {
      if (who === r.authorId || !isPerson(who)) continue;
      const here = live.filter((q) => q.who === who && q.channelId === r.channelId && q.places.has(place(r)));
      const waiting = here.find((q) => q.state === "waiting");
      if (waiting) {
        if (t - waiting.lastAsk >= NUDGE_GAP_MS) mv(waiting, "waiting", "waiting", t);
        waiting.lastAsk = t;
        waiting.asks.add(r.id);
        continue;
      }
      live = live.filter((q) => !here.includes(q)); // a fresh ask replaces a lost one here
      const places = new Set([place(r), ...(r.threadRootId ? [] : [r.id])]);
      const n: Q = { id: questionId(r, who), messageId: r.id, who, places, asks: new Set([r.id]), firstAsk: t, lastAsk: t, state: "waiting", askedBy: r.authorId, channelId: r.channelId };
      live.push(n);
      mv(n, null, "waiting", t);
    }
  }
  tick(now);
  // Expiry moves are dated lastAsk + LOST_DAYS, after later events in the loop: order by time for capping.
  moves.sort((a, b) => a.at.localeCompare(b.at));
  const open = live.filter((q) => q.state === "waiting")
    .map((q) => ({ recordId: q.id, messageId: q.messageId, ownerId: q.who, askedBy: q.askedBy, channelId: q.channelId, since: new Date(q.firstAsk).toISOString() }))
    .sort((a, b) => a.since.localeCompare(b.since));
  return { moves, open };
}

export interface FlowOpenRecordDraft { recordId: string; messageId: string; ownerId: string; askedBy: string; channelId: string; since: string }

/** Moves with at in [from, to), newest 5,000 kept (contract), returned oldest first. */
export function inRange(moves: FlowTransition[], from: string, to: string, cap = 5000): FlowTransition[] {
  const f = Date.parse(from), t = Date.parse(to);
  const x = moves.filter((m) => { const a = Date.parse(m.at); return a >= f && a < t; });
  return x.length > cap ? x.slice(x.length - cap) : x;
}

export function openRecord(d: FlowOpenRecordDraft, name: (id: string) => string, channelName: string): FlowOpenRecord {
  return { recordType: QUESTION, recordId: d.recordId, state: "waiting", since: d.since, ownerId: d.ownerId, title: `${name(d.askedBy)} asked ${name(d.ownerId)} in #${channelName}` };
}

/* ───────── attention ───────── */

const ACKS = new Set(["ok", "okay", "okey", "k", "kk", "ok thanks", "okay thanks", "ok thank you", "okay thank you", "thanks", "thank you", "thanks a lot", "thank you so much", "thx", "ty", "tysm", "cheers", "got it", "got it thanks", "sounds good", "sounds great", "cool", "great", "perfect", "noted", "will do", "sure", "yep", "yup", "nice", "awesome", "done", "on it", "np", "no problem", "all good", "makes sense", "understood", "roger"]);

/** A short message that only acknowledges (no question, no request): "Okay", "Thanks!", "👍". Plain text in. */
export function isAcknowledgement(text: string): boolean {
  if (text.includes("?")) return false;
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, " ").replace(/'/g, "").replace(/\s+/g, " ").trim();
  return words === "" ? text.trim() !== "" : ACKS.has(words);
}

export interface WaitingRow {
  id: string;
  channelId: string;
  threadRootId: string | null;
  authorId: string;
  body: string;
  at: Date;
  channelKind: "public" | "private" | "dm" | "group_dm";
  channelName: string | null;
  mentioned: boolean;
}

/**
 * One item per place (DM conversation, thread, or channel message) that waits for my reply, oldest wait first
 * inside a place (waitingSince = the earliest unanswered message there). Rows are already unanswered (the query
 * excludes places I posted in later and messages I reacted to). At most 10.
 * The item names ONE message: author, quote and waitingSince all come from the earliest unanswered ask (W4-2 M3:
 * "Waiting 9 days" next to a message that arrived today read as false). A bare acknowledgement ("Okay", "Thanks",
 * an emoji) asks for nothing: it neither starts a wait nor appears as the quote.
 */
export function attentionFromRows(rows: WaitingRow[], opts: { name: (id: string) => string; isPerson: (id: string) => boolean; text: (body: string) => string; href: (r: WaitingRow) => string }): AttentionItem[] {
  const byPlace = new Map<string, { first: WaitingRow; n: number }>();
  for (const r of [...rows].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    if (!opts.isPerson(r.authorId)) continue;
    if (isAcknowledgement(opts.text(r.body))) continue;
    // Same places as the replay: a DM, a thread, or a channel's top level (a nudge there is the same question).
    const k = r.channelKind === "dm" ? `c:${r.channelId}` : place(r);
    const g = byPlace.get(k);
    if (g) g.n++; else byPlace.set(k, { first: r, n: 1 });
  }
  return [...byPlace.values()]
    .sort((a, b) => a.first.at.getTime() - b.first.at.getTime())
    .slice(0, 10)
    .map(({ first, n }) => {
      const who = opts.name(first.authorId);
      const dm = first.channelKind === "dm";
      const where = first.channelKind === "public" || first.channelKind === "private" ? ` in #${first.channelName}` : first.channelKind === "group_dm" ? " in a group message" : "";
      const title = dm ? `Reply to ${who}` : first.threadRootId ? `${who} mentioned you in a thread${where}` : `${who} mentioned you${where}`;
      const quote = opts.text(first.body);
      return {
        id: dm ? `dm:${first.channelId}` : `mention:${place(first)}`,
        kind: dm ? "message" : "mention",
        title,
        detail: quote ? (n > 1 ? `${n} messages · “${quote}”` : `“${quote}”`) : n > 1 ? `${n} messages` : null,
        href: opts.href(first),
        action: { label: "Reply" },
        waitingSince: first.at.toISOString(),
      } satisfies AttentionItem;
    });
}
