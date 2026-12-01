/**
 * Contract 1.3.0 (W4): Home "Needs your attention" + admin "Business health" for CRM. Pure parts (no I/O); the
 * queries live in server/health.ts. Moves come from one_crm.record_moves (migration 0008, row triggers).
 * Plain words only on anything a person reads.
 */
import type { AttentionItem, FlowDefinition, FlowTransition } from "@one/contract";
import { addDays, zonedParts, zonedToInstant } from "./time.ts";

export const DEAL = "crm.deal";
export const TASK = "crm.task";
export const CONTACT = "crm.contact";

/**
 * Deal stages are per workspace (renamable, extra pipelines), but the contract's definitions are static. So: the
 * default stages get fixed keys (by name), every won stage reads as "won", every lost stage as "lost", and any other
 * open stage keeps its own name as key (core shows an undeclared key as its label). Stall times = default stages.
 */
export const DEFAULT_STAGE_KEYS: Record<string, string> = { "lead in": "lead_in", qualified: "qualified", proposal: "proposal", negotiation: "negotiation" };

export const FLOW_DEFINITIONS: FlowDefinition[] = [
  {
    recordType: DEAL, label: "Deal", pluralLabel: "Deals",
    states: [
      { key: "lead_in", label: "Lead in", kind: "open", staleAfterDays: 14 },
      { key: "qualified", label: "Qualified", kind: "open", staleAfterDays: 14 },
      { key: "proposal", label: "Proposal", kind: "open", staleAfterDays: 10 },
      { key: "negotiation", label: "Negotiation", kind: "open", staleAfterDays: 10 },
      { key: "won", label: "Won", kind: "done" },
      { key: "lost", label: "Lost", kind: "lost" },
    ],
  },
  {
    // Tasks wait for their due date, so they never count as stalled; overdue ones show on Home instead.
    recordType: TASK, label: "Task", pluralLabel: "Tasks",
    states: [
      { key: "open", label: "To do", kind: "open" },
      { key: "done", label: "Done", kind: "done" },
    ],
  },
  {
    // Leads may wait for months, so no stall time here; the deal pipeline carries that signal.
    recordType: CONTACT, label: "Contact", pluralLabel: "Contacts",
    states: [
      { key: "lead", label: "Lead", kind: "open" },
      { key: "prospect", label: "Prospect", kind: "open" },
      { key: "other", label: "Other", kind: "open" },
      { key: "customer", label: "Customer", kind: "done" },
      { key: "partner", label: "Partner", kind: "done" },
    ],
  },
];

export interface StageLite { id: string; name: string; kind: "open" | "won" | "lost" | string }

export function stageKey(s: StageLite): string {
  if (s.kind === "won") return "won";
  if (s.kind === "lost") return "lost";
  const name = s.name.trim();
  return DEFAULT_STAGE_KEYS[name.toLowerCase()] ?? (name || "open");
}

export interface MoveRow {
  record_type: string; record_id: string; from_state: string | null; to_state: string;
  owner_from: string | null; owner_to: string | null; amount_cents: number | string | null; at: Date | string;
}

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());

/**
 * Log rows -> contract moves. Deal states are stored as stage ids and mapped to keys here (a renamed stage renames
 * its history with it). A row whose stage no longer exists keeps going as "an earlier stage" rather than disappearing.
 */
export function toTransitions(rows: MoveRow[], stages: Map<string, StageLite>): FlowTransition[] {
  const key = (rt: string, st: string | null): string | null => {
    if (st === null || rt !== DEAL) return st;
    const s = stages.get(st);
    return s ? stageKey(s) : "An earlier stage";
  };
  return rows.map((r) => ({
    recordType: r.record_type, recordId: r.record_id, from: key(r.record_type, r.from_state), to: key(r.record_type, r.to_state)!, at: iso(r.at),
    ownerFrom: r.owner_from, ownerTo: r.owner_to,
    ...(r.amount_cents == null ? {} : { amountCents: Number(r.amount_cents) }),
  }));
}

/** First instant of tomorrow in `tz` (tasks due before it are overdue or due today). */
export function endOfToday(now: Date, tz: string): Date {
  const z = zonedParts(now, tz);
  const t = addDays(z.year, z.month, z.day, 1);
  return zonedToInstant(t.year, t.month, t.day, 0, 0, tz);
}

export interface AttnTask { id: string; subject: string | null; due_at: Date | string; deal_title: string | null; contact_name: string | null; company: string | null }
export interface AttnDeal { id: string; title: string; amount_cents: number | string | null; currency: string; company: string | null; stage: string }
/** One visible copy of a synced/imported meeting (crm.activity, type meeting); copies of one meeting share `group`. */
export interface AttnMeetingCopy {
  group: string; subject: string | null; occurred_at: Date | string; contact_id: string; contact_name: string | null; company: string | null;
  /** Stored participant emails (lowercase) and location, same on every copy of one meeting. */
  participants?: string[] | null; location?: string | null;
  /** Video call link sent apart from the location (a meeting can have a room and a Meet link). */
  video_link?: string | null;
  /** This copy came from my calendar and I said no: the whole meeting is left out (also a teammate's copy of it). */
  declined_by_me?: boolean;
}

/** Video-call hosts whose link may become the "Join" button (https only; anything else opens the contact). */
const JOIN_HOSTS = [/^meet\.google\.com$/, /(^|\.)zoom\.us$/, /^teams\.microsoft\.com$/, /^teams\.live\.com$/, /(^|\.)webex\.com$/];
export function joinLink(location: string | null | undefined): string | null {
  const m = /https:\/\/[^\s<>"']+/.exec(location ?? "");
  if (!m) return null;
  try { const u = new URL(m[0]); return JOIN_HOSTS.some((h) => h.test(u.hostname)) ? u.toString() : null; } catch { return null; }
}

/** First Join link among the copies: the separate video link wins, else a link typed in the location. */
const join = (copies: AttnMeetingCopy[]) => copies.map((c) => joinLink(c.video_link) ?? joinLink(c.location)).find(Boolean) ?? null;

/** Most meetings shown in the 10 (soonest first); the rest stays on the contact timelines. */
export const MEETINGS_MAX = 3;

/**
 * Meetings of this person starting soon, one item per meeting. Copies of one meeting (one per contact) collapse by
 * `group`; two members' copies of the same meeting (each connected their own calendar) collapse by start + subject +
 * participants (two different "Weekly 1:1" at 10:00 with different people stay apart).
 * Title = subject (else "Meeting with <first person>"); detail = the people from One (2 named, then "+N") and company.
 */
export function meetingItems(copies: AttnMeetingCopy[], href: { contact: (id: string) => string }): AttentionItem[] {
  const byMeeting = new Map<string, { start: string; subject: string; copies: AttnMeetingCopy[] }>();
  const groupKey = new Map<string, string>();
  const declined = new Set<string>();
  for (const c of [...copies].sort((a, b) => iso(a.occurred_at).localeCompare(iso(b.occurred_at)))) {
    const start = iso(c.occurred_at), subject = (c.subject ?? "").trim();
    const who = [...(c.participants ?? [])].sort().join(",");
    const k = groupKey.get(c.group) ?? (subject && who ? `${start}|${subject.toLowerCase()}|${who}` : `g:${c.group}`);
    groupKey.set(c.group, k);
    const m = byMeeting.get(k) ?? { start, subject, copies: [] };
    if (c.declined_by_me) declined.add(k);
    if (!m.copies.some((x) => x.contact_id === c.contact_id)) m.copies.push(c);
    byMeeting.set(k, m);
  }
  return [...byMeeting.entries()].filter(([k]) => !declined.has(k)).slice(0, MEETINGS_MAX).map(([, m]): AttentionItem => {
    const names = [...new Set(m.copies.map((c) => c.contact_name).filter((n): n is string => !!n))];
    const people = names.length > 2 ? `${names.slice(0, 2).join(", ")} +${names.length - 2}` : names.join(", ");
    const companies = [...new Set(m.copies.map((c) => c.company).filter((n): n is string => !!n))];
    const first = m.copies[0]!;
    return {
      id: `meeting:${first.group}`, kind: "meeting",
      title: m.subject || (names[0] ? `Meeting with ${names[0]}` : "Meeting"),
      detail: [people ? `With ${people}` : null, companies.length === 1 ? companies[0] : null].filter(Boolean).join(" · ") || null,
      href: href.contact(first.contact_id), dueAt: m.start,
      action: join(m.copies) ? { label: "Join", href: join(m.copies)! } : { label: "Open contact" },
    };
  });
}

/**
 * Up to 10: meetings of this person starting soon (max 3, see meetingItems), their tasks due today or overdue, then
 * their open deals with no next step (no open task).
 * Two of the slots are kept for deals when there are any (tasks would otherwise always fill the list).
 */
export function attentionItems(tasks: AttnTask[], deals: AttnDeal[], href: { deal: (id: string) => string; task: (id: string) => string }, meetings: AttentionItem[] = []): AttentionItem[] {
  const m = meetings.slice(0, MEETINGS_MAX);
  const keep = Math.min(2, deals.length);
  const t = tasks.slice(0, 10 - keep - m.length).map((x): AttentionItem => ({
    id: `task:${x.id}`, kind: "task", title: (x.subject ?? "").trim() || "Follow up",
    detail: [x.deal_title ?? x.contact_name, x.company].filter(Boolean).join(" · ") || null,
    // One row, one destination (W4-2 m1): title and button both open the task, highlighted in the Tasks list.
    href: href.task(x.id), action: { label: "Open task", href: href.task(x.id) }, dueAt: iso(x.due_at),
  }));
  const d = deals.slice(0, 10 - m.length - t.length).map((x): AttentionItem => ({
    id: `deal:${x.id}`, kind: "deal", title: x.title,
    detail: ["No next step planned", x.company, x.stage].filter(Boolean).join(" · "),
    href: href.deal(x.id), action: { label: "Add next step" },
    ...(x.amount_cents == null ? {} : { amountCents: Number(x.amount_cents), currency: x.currency }),
  }));
  return [...m, ...t, ...d];
}

/* ───────── demo loops (the health view must see every part move, not a flat forward funnel) ───────── */

export type DemoStep =
  | { deal: number; day: number; to: "next" | "back" | "lost" | "won" | "proposal" | "negotiation" }
  | { deal: number; day: number; handoff: "away" | "back" };

/**
 * Index = open demo deal (oldest first). Days are before now. This week: two deals bounce Proposal <-> Negotiation,
 * two are passed to a teammate and back, one is lost, one is lost and reopened, four move forward. The four weeks
 * before: eight forward moves (one ends Won) so "your usual week" exists. Two deals stay untouched (stalled).
 */
export const DEMO_STEPS: DemoStep[] = [
  { deal: 0, day: 6, to: "proposal" }, { deal: 0, day: 5, to: "negotiation" }, { deal: 0, day: 3, to: "proposal" }, { deal: 0, day: 1, to: "negotiation" },
  { deal: 1, day: 6, to: "negotiation" }, { deal: 1, day: 4, to: "proposal" }, { deal: 1, day: 2, to: "negotiation" }, { deal: 1, day: 1, to: "proposal" },
  { deal: 2, day: 5, handoff: "away" }, { deal: 2, day: 2, handoff: "back" },
  { deal: 3, day: 4, handoff: "away" }, { deal: 3, day: 1, handoff: "back" },
  { deal: 4, day: 2, to: "lost" },
  { deal: 5, day: 6, to: "lost" }, { deal: 5, day: 3, to: "proposal" },
  { deal: 6, day: 1, to: "next" }, { deal: 7, day: 2, to: "next" }, { deal: 8, day: 4, to: "next" }, { deal: 9, day: 5, to: "won" },
  { deal: 10, day: 30, to: "next" }, { deal: 11, day: 27, to: "next" }, { deal: 12, day: 23, to: "next" }, { deal: 13, day: 20, to: "next" },
  { deal: 14, day: 16, to: "next" }, { deal: 15, day: 13, to: "next" }, { deal: 16, day: 10, to: "next" }, { deal: 17, day: 9, to: "won" },
];
/** Two tasks: one done then reopened, one reopened then done again. One contact goes back and forth, one becomes a customer. */
export const DEMO_TASK_STEPS = [
  { task: 0, steps: [{ day: 4, to: "done" }, { day: 2, to: "open" }] },
  { task: 1, steps: [{ day: 5, to: "done" }, { day: 3, to: "open" }, { day: 1, to: "done" }] },
] as const;
export const DEMO_CONTACT_STEPS = [
  { lifecycle: "prospect", steps: [{ day: 20, from: "lead", to: "prospect" }, { day: 5, from: "prospect", to: "lead" }, { day: 2, from: "lead", to: "prospect" }] },
  { lifecycle: "customer", steps: [{ day: 25, from: "lead", to: "prospect" }, { day: 11, from: "prospect", to: "customer" }] },
] as const;

/** Resolve one deal step against a pipeline's stages (ordered by position). Returns the target stage. */
export function demoTarget(step: { to: string }, current: StageLite & { position: number }, stages: (StageLite & { position: number })[]): StageLite & { position: number } {
  const open = stages.filter((s) => s.kind === "open").sort((a, b) => a.position - b.position);
  const byName = (n: string) => open.find((s) => s.name.toLowerCase() === n) ?? open[Math.min(n === "proposal" ? 2 : 3, open.length - 1)]!;
  const won = stages.find((s) => s.kind === "won")!, lost = stages.find((s) => s.kind === "lost")!;
  if (step.to === "won") return won;
  if (step.to === "lost") return lost;
  if (step.to === "proposal" || step.to === "negotiation") return byName(step.to);
  const i = open.findIndex((s) => s.id === current.id);
  if (step.to === "back") return open[Math.max(0, i - 1)]!;
  return i < 0 || i + 1 >= open.length ? won : open[i + 1]!;
}

export interface DemoDeal { id: string; stageId: string; ownerId: string | null; amountCents: number | null }
export interface DemoMove { recordType: string; recordId: string; from: string; to: string; ownerFrom: string | null; ownerTo: string | null; amountCents: number | null; at: Date }
const DAY = 86_400_000;
/** Deterministic time `day` days before `now` (hour varies by k so moves do not share a timestamp). */
export const demoAgo = (now: number, day: number, k: number) => new Date(now - day * DAY + (k % 7) * 3_600_000 - 8 * 3_600_000);

/** Pure plan of the demo deal loops: dated moves (stage ids), stage-history rows and each touched deal's final state. */
export function planDemoDeals(deals: DemoDeal[], stages: (StageLite & { position: number })[], owner: string, people: string[], now: number) {
  // Handoffs go to a teammate other than the deal's own owner and back to that owner (checker H2).
  const mateFor = (o: string) => people.find((p) => p !== o) ?? null;
  const byId = new Map(stages.map((s) => [s.id, s]));
  const moves: DemoMove[] = [];
  const counts = { forward: 0, backSteps: 0, handoffs: 0, lost: 0, reopenedLost: 0, won: 0, stalledLeft: 0 };
  const state = new Map(deals.map((d) => [d.id, { stage: byId.get(d.stageId)!, at: null as Date | null, owner: d.ownerId ?? owner, home: d.ownerId ?? owner }]));
  for (const [k, st] of DEMO_STEPS.entries()) {
    const d = deals[st.deal];
    if (!d) continue;
    const cur = state.get(d.id)!;
    const at = demoAgo(now, st.day, k + st.deal);
    if ("handoff" in st) {
      const mate = mateFor(cur.home);
      if (!mate) continue;
      const from = st.handoff === "away" ? cur.home : mate, to = st.handoff === "away" ? mate : cur.home;
      moves.push({ recordType: DEAL, recordId: d.id, from: cur.stage.id, to: cur.stage.id, ownerFrom: from, ownerTo: to, amountCents: d.amountCents, at });
      counts.handoffs++;
      continue;
    }
    const target = demoTarget(st, cur.stage, stages);
    if (target.id === cur.stage.id) continue;
    if (cur.stage.kind === "lost") counts.reopenedLost++;
    else if (target.kind === "lost") counts.lost++;
    else if (target.kind === "won") counts.won++;
    else if (target.position < cur.stage.position) counts.backSteps++;
    else counts.forward++;
    moves.push({ recordType: DEAL, recordId: d.id, from: cur.stage.id, to: target.id, ownerFrom: cur.owner, ownerTo: cur.owner, amountCents: d.amountCents, at });
    state.set(d.id, { ...cur, stage: target, at });
  }
  const touched = new Set(DEMO_STEPS.map((s) => s.deal));
  counts.stalledLeft = deals.filter((_, i) => !touched.has(i)).length;
  const finals = deals.flatMap((d) => {
    const s = state.get(d.id)!;
    if (!s.at) return [];
    const status = s.stage.kind === "won" ? "won" : s.stage.kind === "lost" ? "lost" : "open";
    return [{ id: d.id, stageId: s.stage.id, status, at: s.at }];
  });
  return { moves, counts, finals };
}

/** A deal's stage move or owner handoff, in plain words (W4-2 M4). Pure (unit-tested). */
export interface DealMoveRow { owner_from?: string | null; owner_to?: string | null; from_name?: string | null; from_kind?: string | null; from_pos?: number | string | null; to_name?: string | null; to_kind?: string | null; to_pos?: number | string | null }
export function dealMoveText(m: DealMoveRow, name: (id: string) => string | undefined): { title: string; tone: "back" | "fwd" | "won" | "lost" | "owner" } {
  if (m.owner_from || m.owner_to) {
    return { title: `Owner changed from ${(m.owner_from ? name(m.owner_from) : undefined) ?? "a former member"} to ${(m.owner_to ? name(m.owner_to) : undefined) ?? "a former member"}`, tone: "owner" };
  }
  const to = m.to_name ?? "a removed stage";
  if (!m.from_name) return { title: `Created (stage: ${to})`, tone: "fwd" };
  const from = m.from_name ?? "a removed stage";
  if (m.from_kind && m.from_kind !== "open" && m.to_kind === "open") return { title: `Reopened: ${from} → ${to}`, tone: "back" };
  if (m.to_kind === "won") return { title: `Won (from ${from})`, tone: "won" };
  if (m.to_kind === "lost") return { title: `Lost (from ${from})`, tone: "lost" };
  if (m.from_pos != null && m.to_pos != null && Number(m.to_pos) < Number(m.from_pos)) return { title: `Moved back: ${from} → ${to}`, tone: "back" };
  return { title: `Moved forward: ${from} → ${to}`, tone: "fwd" };
}

