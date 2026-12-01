/**
 * Merge-field rendering for templates and reply matching for inbound messages. Pure.
 */

// ── Merge fields: {{contact.first_name}} or {{contact.first_name | "there"}} ─────────────────────

export interface RenderResult {
  text: string;
  missing: string[]; // fields with no value and no fallback (rendered as "")
  unknown: string[]; // fields not on the allow-list (rendered verbatim so authors notice in preview)
}

/** Only these roots may be referenced; nested lookups use own properties only (no prototype walking). */
export const MERGE_ROOTS = new Set(["contact", "company", "deal", "sender", "workspace", "agreement", "links"]);

const TOKEN = /\{\{\s*([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*)\s*(?:\|\s*"((?:[^"\\]|\\.)*)"\s*)?\}\}/gi;

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function lookup(data: Record<string, unknown>, path: string): unknown {
  let cur: unknown = data;
  for (const k of path.split(".")) {
    if (cur === null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, k)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

/**
 * Single pass: substituted values are never re-scanned, so a value containing "{{…}}" cannot inject fields.
 * `html: true` escapes values (and fallbacks) — the template body itself is trusted author content.
 */
const SAFE_SCHEME = /^(https?|mailto|tel):/i;
const ANY_SCHEME = /^\s*[a-z][a-z0-9+.-]*:/i;

/**
 * `singleLine: true` (subjects, SMS sender names, any header) collapses CR/LF/tab runs to one space.
 * In html mode, values carrying a URL scheme other than http(s)/mailto/tel (e.g. javascript:, data:) are dropped
 * and reported as missing, so `href="{{contact.website}}"` cannot become a script link.
 */
export function renderTemplate(template: string, data: Record<string, unknown>, opts: { html?: boolean; singleLine?: boolean } = {}): RenderResult {
  const missing: string[] = [], unknown: string[] = [];
  const text = template.replace(TOKEN, (whole, rawPath: string, fallback: string | undefined) => {
    const path = rawPath.toLowerCase();
    const root = path.split(".")[0] as string;
    if (!MERGE_ROOTS.has(root) || !path.includes(".")) { unknown.push(path); return whole; }
    const v = lookup(data, path);
    let out: string;
    if (v === null || v === undefined || (typeof v === "string" && v.trim() === "") || typeof v === "object" && !(v instanceof Date)) {
      if (fallback === undefined) { missing.push(path); out = ""; } else out = fallback.replace(/\\(.)/g, "$1");
    } else out = v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
    if (opts.html && ANY_SCHEME.test(out) && !SAFE_SCHEME.test(out.trim())) { missing.push(path); out = ""; }
    if (opts.singleLine) out = out.replace(/[\r\n\t]+/g, " ");
    return opts.html ? escapeHtml(out) : out;
  });
  return { text, missing: [...new Set(missing)], unknown: [...new Set(unknown)] };
}

/** Fields referenced by a template (for the merge-field picker / preview warnings). */
export function referencedFields(template: string): string[] {
  return [...new Set([...template.matchAll(TOKEN)].map((m) => (m[1] as string).toLowerCase()))];
}

// ── Reply matching ──────────────────────────────────────────────────────────────────────────────

export interface InboundMessage {
  channel: "email" | "sms" | "telegram";
  to?: string[]; // email recipients (To + Cc + Delivered-To)
  from?: string; // email address / E.164 number
  inReplyTo?: string | null;
  references?: string[]; // Message-IDs, oldest first
  telegramChatId?: string | number | null;
}

export interface ReplyIndex {
  /** reply token → enrollment id */
  enrollmentByToken: (token: string) => string | null;
  /** outbound provider Message-ID → { enrollmentId?, contactId?, threadKey } */
  outboundByMessageId: (messageId: string) => { enrollmentId: string | null; contactId: string | null; threadKey: string } | null;
  contactByEmail: (email: string) => string | null;
  contactByPhone: (e164: string) => string | null;
  contactByTelegramChat: (chatId: string) => string | null;
  /** most recent active enrollment for a contact on this channel (SMS / Telegram have no headers) */
  activeEnrollmentFor: (contactId: string, channel: InboundMessage["channel"]) => string | null;
}

export type ReplyMatch = {
  matchedBy: "token" | "in_reply_to" | "references" | "sender" | "telegram_chat" | "none";
  enrollmentId: string | null;
  contactId: string | null;
  threadKey: string | null;
};

const TOKEN_ADDR = /^reply\+([a-z0-9_-]{8,64})@/i;
const stripId = (id: string) => id.trim().replace(/^<|>$/g, "");

export function extractReplyToken(addresses: string[] | undefined): string | null {
  for (const a of addresses ?? []) {
    const m = TOKEN_ADDR.exec(a.trim().replace(/^.*<([^>]+)>.*$/, "$1"));
    if (m) return m[1] as string;
  }
  return null;
}

/** Order: plus-address token → In-Reply-To → References (newest first) → sender identity. */
export function matchReply(msg: InboundMessage, ix: ReplyIndex): ReplyMatch {
  const none: ReplyMatch = { matchedBy: "none", enrollmentId: null, contactId: null, threadKey: null };
  if (msg.channel === "email") {
    const fromEmail = msg.from ? msg.from.trim().replace(/^.*<([^>]+)>.*$/, "$1").toLowerCase() : null;
    const contactFromSender = fromEmail ? ix.contactByEmail(fromEmail) : null;
    const token = extractReplyToken(msg.to);
    if (token) {
      const en = ix.enrollmentByToken(token);
      if (en) return { matchedBy: "token", enrollmentId: en, contactId: contactFromSender, threadKey: null };
    }
    const viaId = (id: string | null | undefined, by: "in_reply_to" | "references"): ReplyMatch | null => {
      if (!id) return null;
      const o = ix.outboundByMessageId(stripId(id));
      return o ? { matchedBy: by, enrollmentId: o.enrollmentId, contactId: o.contactId ?? contactFromSender, threadKey: o.threadKey } : null;
    };
    const r1 = viaId(msg.inReplyTo, "in_reply_to");
    if (r1) return r1;
    for (const ref of [...(msg.references ?? [])].reverse()) {
      const r = viaId(ref, "references");
      if (r) return r;
    }
    if (contactFromSender) return { matchedBy: "sender", enrollmentId: ix.activeEnrollmentFor(contactFromSender, "email"), contactId: contactFromSender, threadKey: null };
    return none;
  }
  if (msg.channel === "sms") {
    const num = msg.from ? msg.from.replace(/[^\d+]/g, "") : "";
    const c = num ? ix.contactByPhone(num) : null;
    return c ? { matchedBy: "sender", enrollmentId: ix.activeEnrollmentFor(c, "sms"), contactId: c, threadKey: `sms:${num}` } : none;
  }
  const chat = msg.telegramChatId === null || msg.telegramChatId === undefined ? "" : String(msg.telegramChatId);
  const c = chat ? ix.contactByTelegramChat(chat) : null;
  return c ? { matchedBy: "telegram_chat", enrollmentId: ix.activeEnrollmentFor(c, "telegram"), contactId: c, threadKey: `telegram:${chat}` } : none;
}

/** Auto-replies (out of office, bounces) must not count as a human reply that stops a sequence. */
export function isAutoReply(headers: Record<string, string | undefined>, subject = ""): boolean {
  const h = (k: string) => (headers[k] ?? headers[k.toLowerCase()] ?? "").toLowerCase();
  if (h("Auto-Submitted") && h("Auto-Submitted") !== "no") return true;
  if (/auto_reply|autoreply|oof|vacation/.test(h("X-Autoreply") + h("X-Autorespond"))) return true;
  if (/bulk|junk|list|auto_reply/.test(h("Precedence"))) return true;
  return /^(auto(matic)? ?reply|out of (the )?office|ooo\b|absence|away from)/i.test(subject.trim());
}

/** URL-safe token (hex) for reply+<token>@ and signing links; caller supplies ≥16 random bytes (crypto). */
export function tokenFromBytes(bytes: Uint8Array): string {
  if (bytes.length < 16) throw new RangeError("need at least 16 random bytes");
  return [...bytes.slice(0, 32)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * per-person daily caps for sends a member starts by hand or through an agent (one window per workspace).
 * Starting values; core's workspace send caps still apply on top.
 */
export const SEND_LIMITS = { messagesPerDay: 500, agreementsPerDay: 50 } as const;
