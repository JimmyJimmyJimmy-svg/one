/**
 * Pure helpers for chat text. No imports: unit-tested with `node --test --experimental-strip-types`.
 *
 * Message body format: plain markdown (see @one/ui renderMarkdown) plus mention tokens:
 *   <@principal-uuid>   a person or an agent
 *   @channel / @here    everyone in the channel / everyone active now
 */

const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
export const MENTION_RE = new RegExp(`<@(${UUID})>`, "g");
export const MAX_BODY = 8000;

/** Remove fenced code blocks and inline code so mentions/links inside code are ignored. */
export function stripCode(body: string): string {
  return body.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`\n]*`/g, " ");
}

export interface ParsedMentions {
  ids: string[];
  flags: ("channel" | "here")[];
}

export function parseMentions(body: string): ParsedMentions {
  const text = stripCode(body);
  const ids = new Set<string>();
  for (const m of text.matchAll(MENTION_RE)) ids.add(m[1]!.toLowerCase());
  const flags = new Set<"channel" | "here">();
  for (const m of text.matchAll(/(^|[^\w@<])@(channel|here|everyone)\b/g)) flags.add(m[2] === "here" ? "here" : "channel");
  return { ids: [...ids], flags: [...flags] };
}

/** Stable key for a direct conversation between a set of principals (order-independent, deduped). */
export function dmKey(ids: string[]): string {
  return [...new Set(ids.map((i) => i.toLowerCase()))].sort().join(",");
}

export function slugify(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/^#/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/** Channel names: 1-60 chars after slugging. Returns an error message or null. */
export function channelNameError(name: string): string | null {
  const s = slugify(name);
  if (!s) return "Use letters or numbers in the name.";
  if (s.length < 2) return "Use at least 2 characters.";
  return null;
}

/** First few http(s) URLs outside code, for link previews. */
export function extractUrls(body: string, max = 3): string[] {
  const out: string[] = [];
  for (const m of stripCode(body).matchAll(/\bhttps?:\/\/[^\s<>()"'`]+[^\s<>()"'`.,;:!?]/gi)) {
    if (!out.includes(m[0])) out.push(m[0]);
    if (out.length >= max) break;
  }
  return out;
}

/** Replace mention tokens with readable "@Name" (for notifications, search titles, AI context). */
export function plainText(body: string, nameOf: (id: string) => string | undefined): string {
  return body.replace(MENTION_RE, (_m, id: string) => `@${nameOf(id.toLowerCase()) ?? "someone"}`);
}

export function snippet(text: string, max = 140): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/* ───────── search query ───────── */

export interface SearchQuery {
  text: string;
  from: string[]; // names or ids as typed (resolved by the caller)
  in: string[]; // channel slugs (without #)
  hasFile: boolean;
  hasLink: boolean;
  before: string | null; // YYYY-MM-DD
  after: string | null;
}

export function parseSearchQuery(q: string): SearchQuery {
  const out: SearchQuery = { text: "", from: [], in: [], hasFile: false, hasLink: false, before: null, after: null };
  const rest: string[] = [];
  const tokens = q.match(/(\w+:"[^"]*"|\w+:\S+|"[^"]*"|\S+)/g) ?? [];
  for (const raw of tokens) {
    const m = raw.match(/^(from|in|has|before|after|on):(.*)$/i);
    if (!m) {
      rest.push(raw.replace(/^"|"$/g, ""));
      continue;
    }
    const key = m[1]!.toLowerCase();
    const val = m[2]!.replace(/^"|"$/g, "").trim();
    if (!val) continue;
    if (key === "from") out.from.push(val.replace(/^@/, ""));
    else if (key === "in") out.in.push(val.replace(/^#/, "").toLowerCase());
    else if (key === "has") {
      if (/^(file|files|attachment)$/i.test(val)) out.hasFile = true;
      else if (/^(link|links|url)$/i.test(val)) out.hasLink = true;
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(val)) {
      if (key === "before") out.before = val;
      else if (key === "after") out.after = val;
      else {
        out.after = val;
        out.before = nextDay(val);
      }
    }
  }
  out.text = rest.join(" ").trim();
  return out;
}

function nextDay(d: string): string {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}

/** Postgres to_tsquery (simple config) with prefix match on every word; null when there is no text. */
export function toTsQuery(text: string): string | null {
  const words = text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 8);
  if (!words.length) return null;
  return words.map((w) => `${w}:*`).join(" & ");
}

/* ───────── link previews ───────── */

export interface PageMeta {
  title: string | null;
  description: string | null;
  image: string | null;
  siteName: string | null;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function metaContent(html: string, keys: string[]): string | null {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const name = tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1]?.toLowerCase();
    if (!name || !keys.includes(name)) continue;
    const content = tag.match(/\bcontent\s*=\s*"([^"]*)"/i)?.[1] ?? tag.match(/\bcontent\s*=\s*'([^']*)'/i)?.[1];
    if (content && content.trim()) return decodeEntities(content.trim());
  }
  return null;
}

/** Extract OpenGraph / basic metadata from an HTML document head. */
export function parsePageMeta(html: string, baseUrl: string): PageMeta {
  const head = html.slice(0, 200_000);
  const clip = (s: string | null, n: number) => (s ? (s.length > n ? `${s.slice(0, n - 1)}…` : s) : null);
  const title = metaContent(head, ["og:title", "twitter:title"]) ?? (head.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ? decodeEntities(head.match(/<title[^>]*>([^<]*)<\/title>/i)![1]!.trim()) : null);
  let image = metaContent(head, ["og:image", "og:image:url", "twitter:image"]);
  if (image) {
    try {
      const u = new URL(image, baseUrl);
      image = u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
    } catch {
      image = null;
    }
  }
  return {
    title: clip(title || null, 200),
    description: clip(metaContent(head, ["og:description", "description", "twitter:description"]), 300),
    image,
    siteName: clip(metaContent(head, ["og:site_name"]), 80),
  };
}

/* ───────── agent protocol ───────── */

/**
 * The agent answers either with plain text (final reply) or with exactly one tool request:
 *   <tool name="crm.create_deal">{"title":"…"}</tool>
 * optionally preceded by a short sentence for the humans.
 */
export type AgentStep = { type: "reply"; text: string } | { type: "tool"; tool: string; input: unknown; text: string } | { type: "invalid"; text: string; error: string };

export function parseAgentStep(output: string): AgentStep {
  const m = output.match(/<tool\s+name\s*=\s*"([a-z][a-z0-9-]*\.[a-z0-9_.-]+)"\s*>([\s\S]*?)<\/tool>/i);
  if (!m) return { type: "reply", text: output.trim() };
  const before = output.slice(0, m.index).trim();
  const raw = m[2]!.trim();
  try {
    const input = raw ? JSON.parse(raw) : {};
    if (input === null || typeof input !== "object" || Array.isArray(input)) return { type: "invalid", text: before, error: "Tool input must be a JSON object." };
    return { type: "tool", tool: m[1]!, input, text: before };
  } catch {
    return { type: "invalid", text: before, error: "Tool input was not valid JSON." };
  }
}

/* ───────── payload helpers ───────── */

/** Read the first present string field among candidate keys (event payload names differ across modules). */
export function pickId(payload: unknown, keys: string[]): string | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  for (const k of keys) {
    const v = p[k];
    if (typeof v === "string" && v) return v;
  }
  return null;
}

/** Unicode emoji only (no :custom: names, no markup), 1-32 chars. */
export function isEmoji(s: string): boolean {
  if (!s || s.length > 32) return false;
  return /^(\p{Extended_Pictographic}|\p{Regional_Indicator}|[‍️⃣\u{1F3FB}-\u{1F3FF}#*0-9])+$/u.test(s) && /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(s);
}

/** "crm.create_contact" -> "Create contact": tool ids are never shown to a person. */
export function toolLabel(tool: string): string {
  const name = (tool.split(".").pop() ?? tool).replace(/[_-]+/g, " ").trim();
  return name ? name[0]!.toUpperCase() + name.slice(1) : "Action";
}

/** How long a typing signal shows. */
export const TYPING_MS = 6000;
/**
 * When a typing signal was sent (on this tab's clock), or null when it is already stale (a replay after reconnecting:
 * checker 7 saw "Sam is typing…" with nobody typing). `sentAt` is the server's clock. `offset` is the smallest
 * (now - sentAt) this tab has seen: clock difference plus the fastest delivery. Age is measured against it, so a
 * client clock that runs fast or slow by any amount neither hides live signals nor passes old replays.
 * Returns [sentAtLocal, newOffset].
 */
export function typingSince(sentAt: number | undefined, now: number, offset: number | null = null): [number | null, number | null] {
  if (typeof sentAt !== "number" || !Number.isFinite(sentAt)) return [now, offset];
  const lag = now - sentAt;
  const next = offset === null ? lag : Math.min(offset, lag);
  const age = lag - next;
  return [age < TYPING_MS ? now - age : null, next];
}

/**
 * Does message m continue prev's group (no repeated name/avatar header)? Same author, same day, within 5 minutes,
 * neither a system line. Cards group with an earlier card from the same sender (app updates in a row read as one
 * block, design review 2026-11-28); a card after a text message keeps its header.
 */
export function groupsWith(prev: { author: { id: string }; kind: string; card?: unknown; createdAt: string } | undefined, m: { author: { id: string }; kind: string; card?: unknown; createdAt: string }): boolean {
  if (!prev || prev.author.id !== m.author.id || prev.kind === "system" || m.kind === "system") return false;
  if (m.card && !prev.card) return false;
  const a = new Date(prev.createdAt), b = new Date(m.createdAt);
  return a.toDateString() === b.toDateString() && b.getTime() - a.getTime() < 5 * 60_000;
}

/** "$0.00", "€0", "0.00 EUR", "CAD 0": a zero amount of money (a bare "0" is a real value and stays). */
const ZERO_MONEY = /^(?:[$€£¥]\s?0(?:[.,]0+)?|0(?:[.,]0+)?\s?[A-Z]{3}|[A-Z]{3}\s?0(?:[.,]0+)?|[A-Z]{1,3}\$\s?0(?:[.,]0+)?)$/;

/** Card fields worth showing: no empty values and no zero amounts ("Amount due $0.00" on a paid invoice). */
export function shownCardFields<T extends { label: string; value: string }>(fields: T[] | undefined): T[] {
  return (fields ?? []).filter((f) => { const v = String(f.value ?? "").trim(); return v && v !== "—" && v !== "-" && !ZERO_MONEY.test(v); });
}

/** The status pill repeats the event label ("Invoice paid" + "Paid"): show it only when it adds something. */
export function statusAddsInfo(verb: string | undefined, status: string | undefined): boolean {
  if (!status) return false;
  if (!verb) return true;
  return verb.trim().toLowerCase().split(/\s+/).pop() !== status.trim().toLowerCase();
}
