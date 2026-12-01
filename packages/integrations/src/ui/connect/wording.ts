/**
 * Pure wording helpers for the connection, catalogue, review and Developers pages (no React, no "use client":
 * server and client components both import these, and unit tests run them directly).
 * Design B M3, M7, m5, m9, m12; check A2 n7, n8.
 */
import { ago } from "../format.ts";

const n = (x: number) => x.toLocaleString("en");
export const plural = (count: number, one: string, many = `${one}s`) => `${n(count)} ${count === 1 ? one : many}`;

/** "12 new, 3 updated, 1 problem, 4 waiting" (zero parts left out; "No changes" when all zero). */
export function countsText(c: Record<string, number> | null | undefined): string {
  const created = c?.created ?? 0, updated = c?.updated ?? 0, waiting = c?.waiting ?? 0;
  // Check B4 n19: rows with a problem that are tried again are the "waiting" rows; count them once, as waiting.
  const errors = Math.max(0, (c?.errors ?? 0) - waiting);
  const parts = [created ? `${created.toLocaleString("en")} new` : "", updated ? `${updated.toLocaleString("en")} updated` : "", errors ? plural(errors, "problem") : "",
    waiting ? `${waiting.toLocaleString("en")} waiting` : ""].filter(Boolean);
  return parts.length ? parts.join(", ") : "No changes";
}

/* ───────── sync problems on a stream (M3) ───────── */

/** Heading of a stream's problem list, plus a short second line with the totals. Null when nothing waits. */
export function problemSummary(s: { failedCount: number; retryingCount: number }): { title: string; detail: string } | null {
  const total = s.failedCount + s.retryingCount;
  if (!total) return null;
  const parts = [
    s.retryingCount ? `${plural(s.retryingCount, "row")} ${s.retryingCount === 1 ? "is" : "are"} tried again on each sync` : "",
    s.failedCount ? `${plural(s.failedCount, "row")} could not be brought in` : "",
  ].filter(Boolean);
  return { title: total === 1 ? "One row needs attention" : "Some rows need attention", detail: parts.join(" · ") };
}

/** "Tried 3 times" only when it tells the reader something (more than one try). */
export function attemptsText(attempts: number): string | null {
  return attempts >= 2 ? `Tried ${n(attempts)} times` : null;
}

/** Where a problem message points the reader, so the page can link it. Split into text and link parts. */
export type MessagePart = { text: string } | { link: "currencies"; text: string };

/**
 * Display form of a row problem from the destination app: the place "Settings > Currencies" is named in full
 * (it lives in Operations) and becomes a link; internal asides such as "(not sent yet)" are dropped.
 */
export function problemParts(message: string): MessagePart[] {
  const m = message
    .replace(/\s*\(not sent yet\)/gi, "")
    .replace(/^Waiting for which invoices or bills this payment pays$/i, "Waiting to learn which invoices or bills this payment is for. It comes in once they do.");
  const match = /\(?(?:Operations > )?Settings > Currencies\)?/.exec(m);
  if (!match) return [{ text: m }];
  const before = m.slice(0, match.index), after = m.slice(match.index + match[0].length);
  const paren = match[0].startsWith("(");
  return [
    { text: before + (paren ? "(" : "") },
    { link: "currencies", text: "Operations > Settings > Currencies" },
    { text: (paren ? ")" : "") + after },
  ].filter((p) => p.text !== "");
}

/* ───────── disconnect summary (M7, n8) ───────── */

export interface KeptGroup { reason: string; count: number; examples?: string[]; outcome?: "voided" | "archived" | "kept" }

/** Notes and meetings/emails that went with removed people (check A4 n17b: they count as removed). */
export const alsoCount = (a: { notes: number; meetingsAndEmails: number } | undefined) => (a?.notes ?? 0) + (a?.meetingsAndEmails ?? 0);

/** "7 removed, 12 voided, 2 archived and 12 kept." (zero parts left out). */
export function disconnectHeadline(r: { removed: number; kept: readonly KeptGroup[]; alsoRemoved?: { notes: number; meetingsAndEmails: number } }): string {
  const sum = (o: string) => r.kept.filter((k) => (k.outcome ?? "kept") === o).reduce((a, k) => a + k.count, 0);
  const removed = r.removed + alsoCount(r.alsoRemoved);
  const parts = [
    removed ? `${n(removed)} removed` : "",
    sum("voided") ? `${n(sum("voided"))} voided` : "",
    sum("archived") ? `${n(sum("archived"))} archived` : "",
    sum("kept") ? `${n(sum("kept"))} kept` : "",
  ].filter(Boolean);
  const total = removed + r.kept.reduce((a, k) => a + k.count, 0);
  if (!total) return "There were no records from this connection to remove.";
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0]!;
  return `Of ${plural(total, "record")} this connection brought in: ${list}.`;
}

/** Check B3 n12: groups that read the same once worded for the reader (erp's two "Used by ... in One" reasons) are one
 * group: counts add, examples join. Order of first appearance is kept. */
export function mergeGroups<T extends KeptGroup>(groups: readonly T[]): (T & { text: string })[] {
  const out = new Map<string, T & { text: string }>();
  for (const g of groups) {
    const text = reportReason(g.reason, 2);
    const key = `${g.outcome ?? "kept"}|${text}`;
    const cur = out.get(key);
    if (!cur) { out.set(key, { ...g, examples: [...(g.examples ?? [])], text }); continue; }
    cur.count += g.count;
    cur.examples = [...(cur.examples ?? []), ...(g.examples ?? [])];
  }
  return [...out.values()].map((g) => ({ ...g, text: reportReason(g.reason, g.count) }));
}

/** Report wording for the destination app's reasons (they arrive phrased per record, sometimes as instructions). */
const REASONS: [RegExp, (count: number) => string][] = [
  [/^It was in the books, so it was voided/i, (c) => `${c === 1 ? "It was" : "They were"} already in your books, so ${c === 1 ? "it was" : "they were"} voided (reversed) instead of deleted. Your books keep the trail.`],
  [/^Draft, never in the books, so it was voided\.?$/i, (c) => `${c === 1 ? "A draft" : "Drafts"} that never reached your books, so ${c === 1 ? "it was" : "they were"} voided (cancelled) instead of deleted.`],
  [/^Used by (entries or documents|documents or products) in One, so it was archived instead of deleted\.?$/i, (c) => `Still used by documents, entries or products in One, so ${c === 1 ? "it was" : "they were"} archived instead of deleted.`],
  [/^Draft voided\.?$/i, (c) => `${c === 1 ? "A draft" : "Drafts"} that never reached your books, voided.`],
  [/^Used on documents or stock in One; archive it instead\.?$/i, (c) => `Still used on documents or stock in One, so ${c === 1 ? "it was" : "they were"} kept.`],
  [/^Has invoices, bills or payments in One; remove those first\.?$/i, (c) => `${c === 1 ? "It has" : "They have"} invoices, bills or payments in One, so ${c === 1 ? "it was" : "they were"} kept.`],
  [/^Has payments in One; undo the payments first\.?$/i, (c) => `${c === 1 ? "It has" : "They have"} payments recorded in One, so ${c === 1 ? "it was" : "they were"} kept.`],
  [/^Changed in One after it was brought in, so kept\.?$/i, (c) => `Changed in One after ${c === 1 ? "it was" : "they were"} brought in, so kept.`],
];
export function reportReason(reason: string, count: number): string {
  for (const [re, say] of REASONS) if (re.test(reason.trim())) return say(count);
  return count === 1 ? reason : pluralReason(reason);
}

/** A per-record reason read for a group (check B2 M7: "9 records ... so it was archived"). */
export function pluralReason(reason: string): string {
  return reason
    .replace(/\b(I|i)t was\b/g, (_m, i: string) => (i === "I" ? "They were" : "they were"))
    .replace(/\b(I|i)t has\b/g, (_m, i: string) => (i === "I" ? "They have" : "they have"))
    .replace(/\b(I|i)t is\b/g, (_m, i: string) => (i === "I" ? "They are" : "they are"))
    .replace(/\bIts\b/g, "Their").replace(/\bits\b/g, "their")
    .replace(/^Draft,/, "Drafts,");
}

const KIND_WORDS = new Set(["invoice", "bill", "payment", "account", "customer", "supplier", "vendor", "product", "item", "tax rate", "draft", "credit note", "contact", "company", "record"]);

/** Examples that identify a record: duplicates ("Payment, Payment") and bare kind words ("Invoice") are dropped. */
export function usefulExamples(examples: readonly string[] | undefined): string[] {
  const list = (examples ?? []).map((x) => x.trim()).filter(Boolean);
  const seen = new Map<string, number>();
  for (const x of list) seen.set(x, (seen.get(x) ?? 0) + 1);
  return [...seen.entries()].filter(([x, c]) => c === 1 && !KIND_WORDS.has(x.toLowerCase())).map(([x]) => x);
}

/* ───────── catalogue card (m2 brackets, m12 "never synced") ───────── */

/** Provider account name without the "(demo company)" / "(sandbox)" tag: test data gets its own badge. */
export function accountName(account: string | null | undefined, sandbox: boolean): string | null {
  const a = (account ?? "").trim();
  if (!a) return null;
  return sandbox ? a.replace(/\s*\((demo company|sandbox|test data|test company)\)\s*$/i, "").trim() || a : a;
}

/** "Demo Company (NZ) · synced 5 minutes ago" / "… · never synced". */
export function syncedLine(account: string | null, lastSyncedAt: string | null | undefined, now = Date.now()): string {
  const when = lastSyncedAt ? `synced ${ago(lastSyncedAt, now)}` : "never synced";
  return account ? `${account} · ${when}` : when.charAt(0).toUpperCase() + when.slice(1);
}

/* ───────── currency warning (n7) ───────── */

const MONEY: [string, string][] = [["erp.invoice", "invoices"], ["erp.bill", "bills"], ["erp.payment", "payments"], ["erp.credit_note", "credit notes"]];

/** "Invoices and payments" for the money records this connection's streams actually bring in; null when none. */
export function moneyKinds(streams: readonly { recordRef: string | null; enabled?: boolean }[]): string | null {
  const refs = new Set(streams.filter((s) => s.enabled !== false).map((s) => s.recordRef));
  const kinds = MONEY.filter(([ref]) => refs.has(ref)).map(([, w]) => w);
  if (!kinds.length) return null;
  const text = kinds.length > 1 ? `${kinds.slice(0, -1).join(", ")} and ${kinds[kinds.length - 1]}` : kinds[0]!;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Check B2 n1: is anything still waiting for an exchange rate? Rows waiting name the rate in their message; once the
 * money lists have synced with none waiting, the rate is there and the page says so calmly instead of asking for it.
 * null = not known yet (no money list has synced).
 */
export function rateStillNeeded(streams: readonly { recordRef: string | null; enabled?: boolean; lastSuccessAt?: string | null; retrying?: readonly { message: string }[]; failed?: readonly { message: string }[] }[]): boolean | null {
  const moneyRefs = new Set(MONEY.map(([ref]) => ref));
  const money = streams.filter((s) => s.enabled !== false && s.recordRef && moneyRefs.has(s.recordRef));
  if (money.some((s) => [...(s.retrying ?? []), ...(s.failed ?? [])].some((r) => /exchange rate/i.test(r.message)))) return true;
  return money.some((s) => s.lastSuccessAt) ? false : null;
}

/* ───────── review page (m5) ───────── */

/** Card title for a record with differences: its name from its app, else a name or code among the differing fields. */
export function reviewTitle(items: readonly { recordName: string | null; recordLabel: string; field: string; one: unknown; incoming: unknown }[]): string {
  const first = items[0];
  if (!first) return "";
  if (first.recordName) return first.recordName;
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null);
  const name = items.find((i) => i.field === "name");
  const code = items.find((i) => i.field === "code" || i.field === "number");
  const nm = name ? text(name.one) ?? text(name.incoming) : null;
  const cd = code ? text(code.one) ?? text(code.incoming) : null;
  if (nm && cd) return `${first.recordLabel} ${cd} · ${nm}`;
  if (nm) return nm;
  if (cd) return `${first.recordLabel} ${cd}`;
  return first.recordLabel;
}

/* ───────── Developers: add-an-address form (m9) ───────── */

/**
 * Quick check in the browser before the server's full check (outbound.ts validateEndpointUrl). The message names
 * the actual cause: a missing https://, a local address, or text that is not a web address.
 */
export function quickUrlProblem(raw: string): string | null {
  const v = raw.trim();
  if (!v) return "Enter the web address your tool gave you, for example https://hooks.example.com/one";
  let u: URL;
  try { u = new URL(v); } catch { return /^https?:\/\//i.test(v) ? "This is not a complete web address. Check it and try again." : "Enter a full web address starting with https://"; }
  if (u.protocol !== "https:") return "The address must start with https:// so events are sent encrypted.";
  const h = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":")) {
    return "Use a public web address. One cannot send events to this computer or to an address on a private network.";
  }
  if (!h.includes(".")) return "Use a public web address with a full domain name, for example https://hooks.example.com/one";
  return null;
}
