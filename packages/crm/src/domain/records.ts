/**
 * Contract 1.3.1 (W5) record types crm.contact / crm.company / crm.deal: field definitions and the pure rules the
 * server applies (value cleaning, three-way merge, row status, paging cursor). Behaviour as declared to
 * integrations 2026-11-28 (RECORD_TYPES_SHAPE_COMMENTS N1-N8).
 */
import type { RecordFieldDefinition, RecordFieldValue } from "@one/contract";
import { normalizeDomain, normalizeEmail, normalizePhone } from "./dedupe.ts";
import { splitName } from "./consent.ts";

export const LIFECYCLE_OPTIONS = [
  { value: "lead", label: "Lead" }, { value: "prospect", label: "Prospect" }, { value: "customer", label: "Customer" },
  { value: "partner", label: "Partner" }, { value: "other", label: "Other" },
];
export const CONSENT_OPTIONS = [
  { value: "express", label: "Subscribed" }, { value: "implied", label: "Existing customer" }, { value: "none", label: "No permission" },
];

export const CONTACT_FIELDS: RecordFieldDefinition[] = [
  { key: "first_name", label: "First name", type: "string", aliases: ["first name", "firstname", "given name"] },
  { key: "last_name", label: "Last name", type: "string", aliases: ["last name", "lastname", "surname", "family name"] },
  // m6 (integrations check A): one "Name" column. Split by splitName; a first or last name sent in the same row wins.
  { key: "full_name", label: "Full name", type: "string", aliases: ["name", "full name", "contact name"] },
  { key: "email", label: "Email", type: "email", matchKey: true, aliases: ["email address", "e-mail"] },
  { key: "phone", label: "Phone", type: "phone", aliases: ["phone number", "mobile", "telephone"] },
  { key: "title", label: "Job title", type: "string", aliases: ["job title", "position", "role"] },
  { key: "company", label: "Company", type: "reference", reference: "crm.company", createsMissing: true, aliases: ["company name", "organization", "organisation", "account"] },
  { key: "lifecycle", label: "Stage", type: "select", options: LIFECYCLE_OPTIONS, aliases: ["lifecycle", "lifecycle stage", "status", "type"] },
  { key: "timezone", label: "Time zone", type: "string", aliases: ["time zone", "tz"] },
  { key: "telegram_username", label: "Telegram", type: "string", aliases: ["telegram", "telegram username"] },
  { key: "notes", label: "Notes", type: "text", aliases: ["note", "comments", "description"] },
  { key: "email_opt_out", label: "Unsubscribed from email", type: "boolean", merge: "module", aliases: ["unsubscribed", "email opt out", "do not email"] },
  { key: "sms_opt_out", label: "Unsubscribed from texts", type: "boolean", merge: "module", aliases: ["sms opt out", "do not text"] },
  { key: "consent_basis", label: "Email permission", type: "select", options: CONSENT_OPTIONS, readOnly: true, merge: "module" },
];

export const COMPANY_FIELDS: RecordFieldDefinition[] = [
  { key: "name", label: "Name", type: "string", required: true, matchKey: true, aliases: ["company", "company name", "organization", "organisation", "account name"] },
  { key: "domain", label: "Domain", type: "url", matchKey: true, aliases: ["website domain", "company domain"] },
  { key: "industry", label: "Industry", type: "string" },
  { key: "size_band", label: "Size", type: "string", aliases: ["size", "employees", "company size"] },
  { key: "website", label: "Website", type: "url", aliases: ["url", "web"] },
  { key: "phone", label: "Phone", type: "phone" },
  { key: "address", label: "Address", type: "string" },
  { key: "description", label: "Description", type: "text", aliases: ["about", "notes"] },
];

export const DEAL_FIELDS: RecordFieldDefinition[] = [
  { key: "title", label: "Deal name", type: "string", required: true, aliases: ["deal", "deal name", "name", "title"] },
  { key: "pipeline", label: "Pipeline", type: "string" },
  { key: "stage", label: "Stage", type: "string", aliases: ["deal stage"] },
  { key: "status", label: "Status", type: "select", readOnly: true, options: [{ value: "open", label: "Open" }, { value: "won", label: "Won" }, { value: "lost", label: "Lost" }] },
  { key: "amount", label: "Amount", type: "money", aliases: ["value", "deal value", "amount"] },
  { key: "currency", label: "Currency", type: "string" },
  { key: "expected_close_on", label: "Expected close", type: "date", aliases: ["close date", "expected close date"] },
  { key: "company", label: "Company", type: "reference", reference: "crm.company", createsMissing: true, aliases: ["company name", "organization", "account"] },
  { key: "contact", label: "Contact", type: "reference", reference: "crm.contact", aliases: ["contact email", "primary contact", "person"] },
  { key: "lost_reason", label: "Lost reason", type: "text", readOnly: true },
];

/**
 * crm.activity (W5, integrations ask 2026-11-29T12:05Z): meetings and emails from a connected calendar / mailbox (or a
 * file), attached to the existing contacts among the participants. Metadata only: no message bodies or attachments.
 */
export const ACTIVITY_FIELDS: RecordFieldDefinition[] = [
  { key: "type", label: "Kind", type: "select", required: true, merge: "module", options: [{ value: "meeting", label: "Meeting" }, { value: "email", label: "Email" }], aliases: ["activity type"] },
  { key: "subject", label: "Subject", type: "string", merge: "module", aliases: ["title", "summary"] },
  { key: "body", label: "Preview", type: "text", merge: "module", aliases: ["snippet", "preview"] },
  { key: "occurred_at", label: "When", type: "datetime", merge: "module", aliases: ["date", "start", "sent", "sent at", "start time"] },
  { key: "ends_at", label: "Ends", type: "datetime", merge: "module", aliases: ["end", "end time"] },
  { key: "all_day", label: "All day", type: "boolean", merge: "module" },
  { key: "location", label: "Location", type: "string", merge: "module", aliases: ["where"] },
  { key: "video_link", label: "Video call link", type: "string", merge: "module", aliases: ["meeting link", "join link", "video link", "hangout link"] },
  { key: "direction", label: "Direction", type: "select", merge: "module", options: [{ value: "inbound", label: "Received" }, { value: "outbound", label: "Sent" }] },
  { key: "participants", label: "People", type: "list", merge: "module", aliases: ["attendees", "guests", "from", "to", "emails"] },
  { key: "thread_key", label: "Conversation", type: "string", merge: "module", aliases: ["thread", "thread id"] },
  { key: "status", label: "Status", type: "string", merge: "module" },
  // The answer of the member whose calendar it came from (not the viewer's). Used to hide meetings that member declined.
  { key: "my_response", label: "Your answer", type: "select", merge: "module", aliases: ["response", "rsvp", "response status"],
    options: [{ value: "accepted", label: "Going" }, { value: "declined", label: "Not going" }, { value: "tentative", label: "Maybe" }, { value: "needsAction", label: "Not answered" }] },
  // The address of the calendar or mailbox it came from (the connecting member's own account; B4 n21). History shows
  // that person as "you" (or by member name to teammates) instead of by email. Not used to find contacts.
  { key: "my_email", label: "Your address", type: "string", merge: "module", aliases: ["account email", "self email", "mailbox"] },
];

const RESPONSES: Record<string, "accepted" | "declined" | "tentative" | "needsAction"> = {
  accepted: "accepted", yes: "accepted", going: "accepted", declined: "declined", no: "declined", "not going": "declined",
  tentative: "tentative", maybe: "tentative", needsaction: "needsAction", "needs action": "needsAction", "not answered": "needsAction",
};
/** Calendar answer in its stored form; anything unknown = not stored. */
export function cleanResponse(v: RecordFieldValue | undefined): "accepted" | "declined" | "tentative" | "needsAction" | null {
  const raw = text(v, 40)?.toLowerCase().replace(/_/g, " ").trim();
  return raw ? RESPONSES[raw] ?? RESPONSES[raw.replace(/ /g, "")] ?? null : null;
}

/** The stable "no contact" skip message (integrations treat it as done, not retried). */
export const NO_CONTACT_FOR_ADDRESSES = "No contact in One for these addresses.";

/** Date and time: ISO with or without zone (no zone = UTC), or a plain date (= start of that day, UTC). */
export function cleanDateTime(v: RecordFieldValue | undefined): Clean<string | null> {
  const raw = text(v, 60);
  if (!raw) return ok(null);
  const s = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00Z` : /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(raw) ? `${raw.replace(" ", "T")}Z` : raw;
  const t = Date.parse(s);
  return Number.isNaN(t) ? no(`"${raw}" isn't a date and time (example: 2026-11-29T14:30:00Z)`) : ok(new Date(t).toISOString());
}

/** One email out of "ada@x.example", "Ada Lovelace <ada@x.example>" or "<ada@x.example>"; null when there is none. */
export function emailIn(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  const m = /<([^<>\s]+@[^<>\s]+)>/.exec(s);
  return normalizeEmail(m ? m[1]! : s);
}

/** Participant emails: a list, or one string split on commas / semicolons / new lines. Lowercased, deduped, max 100. */
export function participantEmails(v: RecordFieldValue | undefined): string[] {
  if (v === null || v === undefined) return [];
  const parts = Array.isArray(v) ? v : String(v).split(/[,;\n]+/);
  const out: string[] = [];
  for (const p of parts) { const e = emailIn(String(p)); if (e && !out.includes(e)) out.push(e); if (out.length >= 100) break; }
  return out;
}

/** Whitespace-collapsed lowercase name, for matching a contact written by name. */
export const nameKey = (s: string | null | undefined) => (s ?? "").trim().replace(/\s+/g, " ").toLowerCase();

// ── Value cleaning ──────────────────────────────────────────────────────────────────────────────

export type Clean<T> = { ok: true; value: T } | { ok: false; reason: string };
const ok = <T>(value: T): Clean<T> => ({ ok: true, value });
const no = (reason: string): Clean<never> => ({ ok: false, reason });

/** Text value: trimmed, empty = null, arrays joined, capped. */
export function text(v: RecordFieldValue | undefined, max: number): string | null {
  if (v === null || v === undefined) return null;
  const s = (Array.isArray(v) ? v.join(", ") : String(v)).trim();
  return s ? s.slice(0, max) : null;
}

export function cleanEmail(v: RecordFieldValue | undefined): Clean<string | null> {
  const raw = text(Array.isArray(v) ? v[0] ?? null : v, 254);
  if (!raw) return ok(null);
  const e = normalizeEmail(raw);
  return e ? ok(e) : no(`"${raw}" doesn't look like an email address`);
}

export function cleanPhone(v: RecordFieldValue | undefined): string | null {
  const raw = text(Array.isArray(v) ? v[0] ?? null : v, 40);
  return raw ? normalizePhone(raw) ?? raw : null;
}

export function cleanDomain(v: RecordFieldValue | undefined): Clean<string | null> {
  const raw = text(v, 253);
  if (!raw) return ok(null);
  const d = normalizeDomain(raw);
  return d ? ok(d) : no(`"${raw}" doesn't look like a domain (example: acme.com)`);
}

/** Opt-out flags: true / yes / 1 / y / unsubscribed count as true; anything else is false. */
export function cleanBool(v: RecordFieldValue | undefined): boolean | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  return ["true", "yes", "y", "1", "unsubscribed", "opted out", "x"].includes(String(v).trim().toLowerCase());
}

export function cleanLifecycle(v: RecordFieldValue | undefined): Clean<string | null> {
  const raw = text(v, 40);
  if (!raw) return ok(null);
  const k = raw.toLowerCase();
  const hit = LIFECYCLE_OPTIONS.find((o) => o.value === k || o.label.toLowerCase() === k);
  return hit ? ok(hit.value) : no(`Stage "${raw}" isn't one of ${LIFECYCLE_OPTIONS.map((o) => o.label).join(", ")}`);
}

/** Money = integer minor units (contract 1.3.1). Accepts an integer number or an integer string. */
export function cleanMoney(v: RecordFieldValue | undefined): Clean<number | null> {
  if (v === null || v === undefined || v === "") return ok(null);
  const n = typeof v === "number" ? v : /^-?\d+$/.test(String(v).trim()) ? Number(String(v).trim()) : NaN;
  if (!Number.isSafeInteger(n)) return no("Amount must be a whole number of cents");
  if (n < 0) return no("Amount can't be negative");
  return ok(n);
}

export function cleanCurrency(v: RecordFieldValue | undefined): Clean<string | null> {
  const raw = text(v, 10);
  if (!raw) return ok(null);
  const c = raw.toUpperCase();
  return /^[A-Z]{3}$/.test(c) ? ok(c) : no(`Currency "${raw}" must be a 3-letter code like USD`);
}

export function cleanDate(v: RecordFieldValue | undefined): Clean<string | null> {
  const raw = text(v, 40);
  if (!raw) return ok(null);
  const m = /^(\d{4}-\d{2}-\d{2})(?:$|[T ])/.exec(raw);
  if (!m || Number.isNaN(Date.parse(`${m[1]}T00:00:00Z`))) return no(`"${raw}" isn't a date (use YYYY-MM-DD)`);
  return ok(m[1]!);
}

// ── Three-way merge (N5) ────────────────────────────────────────────────────────────────────────

/** Comparable form: empty -> null, strings trimmed + case-folded for emails/domains by the caller. */
export function same(a: unknown, b: unknown): boolean {
  const n = (x: unknown) => (x === undefined || x === "" ? null : typeof x === "string" ? x.trim() : x);
  const x = n(a), y = n(b);
  if (x === null || y === null) return x === y;
  return String(x) === String(y);
}

export type FieldDecision = "write" | "unchanged" | "conflict";

/**
 * incoming vs One's current value vs what the caller wrote last time (previous):
 *   incoming == current -> unchanged; current == previous -> write; else conflict (One was edited).
 * No previous (first import, shared rule in integrations sync/engine.ts mergeFields): an empty One value is filled; a
 * different non-empty One value is a conflict under keep_one (integrations 2026-11-29: Google "Ben Sample" must not
 * silently rename "Benjamin Sample"). A blank incoming with no previous never blanks One's value (sparse file).
 * take_incoming always writes.
 */
export function decideField(incoming: unknown, current: unknown, previous: { has: boolean; value: unknown }, policy: "keep_one" | "take_incoming"): FieldDecision {
  if (same(incoming, current)) return "unchanged";
  const blank = incoming === null || incoming === undefined || incoming === "";
  // take_incoming (a person chose the incoming value, e.g. resolving a conflict) writes a blank too (checker M2).
  if (policy === "take_incoming") return "write";
  if (!previous.has) return blank ? "unchanged" : same(current, null) ? "write" : "conflict";
  return same(current, previous.value) ? "write" : "conflict";
}

export type RowStatus = "created" | "updated" | "unchanged" | "conflict";
export function rowStatus(written: number, conflicts: number): RowStatus {
  if (written > 0) return "updated";
  return conflicts > 0 ? "conflict" : "unchanged";
}

// ── Paging ──────────────────────────────────────────────────────────────────────────────────────

/** Stable order (updated_at, id); the cursor is the last row's pair, with updated_at as Postgres text (microseconds). */
export function encodeCursor(updatedAtText: string, id: string): string {
  return Buffer.from(`${updatedAtText}|${id}`, "utf8").toString("base64url");
}
export function decodeCursor(c: string | null | undefined): { at: string; id: string } | null {
  if (!c) return null;
  const s = Buffer.from(c, "base64url").toString("utf8");
  const i = s.indexOf("|");
  if (i < 0) return null;
  const at = s.slice(0, i), id = s.slice(i + 1);
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)?$/.test(at) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
  return { at, id };
}

/** Plain-language list: "a, b and c". */
export function listWords(xs: string[]): string {
  return xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

/**
 * Contact fields with full_name turned into first_name / last_name (the same rule as sign-up forms). Used when neither
 * a first nor a last name has text in the same fields; full_name itself is never stored.
 */
export function withFullName<T extends Record<string, RecordFieldValue> | undefined>(f: T): T {
  if (!f || !Object.prototype.hasOwnProperty.call(f, "full_name")) return f;
  const { full_name, ...rest } = f as Record<string, RecordFieldValue>;
  if (text(rest.first_name, 100) || text(rest.last_name, 100)) return rest as T;
  const s = splitName(text(full_name, 200));
  return { ...rest, first_name: s.firstName, last_name: s.lastName } as unknown as T;
}
