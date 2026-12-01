/**
 * Google client: Contacts (People API v1), Calendar events (Calendar API v3, primary calendar) and Gmail
 * messages (Gmail API v1, metadata only) as NeutralRecords. One OAuth access token (Bearer) covers all three;
 * the scopes granted decide which kinds work (a missing scope -> "permission").
 *
 * Incremental sync:
 *  - contact: People connections with requestSyncToken=true; the last page's nextSyncToken is returned as the
 *    watermark ("people-sync:<token>"). Passing it back as `since` lists only changes, deleted contacts carry
 *    metadata.deleted -> deleted:true. Tokens expire (7 days per Google); an expired token throws
 *    GoogleResyncRequiredError (code "invalid", resync = true): the caller must clear `since` and backfill.
 *    An ISO `since` (no token yet) lists everything and keeps contacts whose source updateTime >= since.
 *  - event: same with Calendar nextSyncToken ("calendar-sync:<token>", 410 Gone -> resync). An ISO `since` uses
 *    updatedMin + showDeleted. singleEvents=true expands recurring events into instances; cancelled -> deleted.
 *  - message: newest first, stopping at the first message older than the floor (gmail.metadata refuses q, so no
 *    "after:" search): previous run start minus one second, or GMAIL_BACKFILL_DAYS on the first run. Drafts are
 *    left out. Gmail's history API (startHistoryId) would also report deletions; not used yet, so deleted mail is
 *    not propagated. Each list page costs one GET per message (format=metadata), so pages are capped at 100.
 */
import {
  ProviderError, classifyHttpError, plainMessage,
  type ClientFactory, type FieldValue, type HttpFn, type NeutralKind, type NeutralRecord, type PageRequest,
  type PageResult, type ProviderAuth, type ProviderClient,
} from "../types.ts";

const NAME = "Google";
const KINDS = ["contact", "event", "message"] as const satisfies readonly NeutralKind[];
const PERSON_FIELDS = "names,emailAddresses,phoneNumbers,organizations,biographies,metadata";
const PEOPLE_SYNC = "people-sync:";
const CAL_SYNC = "calendar-sync:";
/** First Gmail run brings in this many days of mail; later runs only what is newer. */
export const GMAIL_BACKFILL_DAYS = 90;
type Obj = Record<string, unknown>;

/** The saved sync position expired; clear `since` for this kind and run a full backfill. */
export class GoogleResyncRequiredError extends ProviderError {
  readonly resync = true as const;
  readonly kind: NeutralKind;
  constructor(kind: NeutralKind, status: number | null) {
    const what = kind === "contact" ? "contacts" : kind === "event" ? "calendar" : "mail";
    super("invalid", `Google ${what} needs a full re-sync because the saved sync position expired. Run a full sync to catch up.`, { status });
    this.name = "GoogleResyncRequiredError";
    this.kind = kind;
  }
}
export const isResyncRequired = (e: unknown): e is GoogleResyncRequiredError => e instanceof GoogleResyncRequiredError;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const isoOf = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};
const isIsoTime = (s: string) => /^\d{4}-\d{2}-\d{2}T/.test(s) && !Number.isNaN(Date.parse(s));

function setIf(f: Record<string, FieldValue>, k: string, v: FieldValue | null | undefined): void {
  if (v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0 && k !== "to")) f[k] = v;
}

interface Cursor { p: string | null; s?: string; u?: string; f?: string; t0: number }
function encodeCursor(c: Cursor): string {
  return btoa(JSON.stringify(c)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function decodeCursor(s: string): Cursor {
  try {
    const c = JSON.parse(atob(s.replace(/-/g, "+").replace(/_/g, "/"))) as Cursor;
    if (typeof c.t0 === "number") return c;
  } catch { /* fall through */ }
  throw new ProviderError("invalid", "The saved Google sync position could not be read. Start a full sync.", { status: null });
}

const primaryFirst = (xs: Obj[]) => [...xs].sort((a, b) => Number(isPrimary(b)) - Number(isPrimary(a)));
const isPrimary = (x: Obj) => isObj(x.metadata) && x.metadata.primary === true;

function mapPerson(p: Obj): NeutralRecord {
  const meta = isObj(p.metadata) ? p.metadata : {};
  const f: Record<string, FieldValue> = {};
  const name = primaryFirst(arr(p.names))[0];
  if (name) {
    setIf(f, "first_name", str(name.givenName));
    setIf(f, "last_name", str(name.familyName));
    setIf(f, "full_name", str(name.displayName) ?? ([str(name.givenName), str(name.familyName)].filter(Boolean).join(" ") || null));
  }
  const emails = primaryFirst(arr(p.emailAddresses)).map((e) => str(e.value)).filter((x): x is string => x !== null);
  setIf(f, "email", emails[0] ?? null);
  setIf(f, "emails", emails);
  const phones = primaryFirst(arr(p.phoneNumbers)).map((e) => str(e.canonicalForm) ?? str(e.value)).filter((x): x is string => x !== null);
  setIf(f, "phone", phones[0] ?? null);
  setIf(f, "phones", phones);
  const org = primaryFirst(arr(p.organizations))[0];
  if (org) { setIf(f, "company_name", str(org.name)); setIf(f, "title", str(org.title)); }
  setIf(f, "notes", str(primaryFirst(arr(p.biographies))[0]?.value));
  const times = arr(meta.sources).map((s) => isoOf(s.updateTime)).filter((x): x is string => x !== null).sort();
  const r: NeutralRecord = { kind: "contact", externalId: String(p.resourceName), updatedAt: times.at(-1) ?? null, fields: f };
  if (meta.deleted === true) r.deleted = true;
  return r;
}

function calTime(t: unknown): { value: string | null; allDay: boolean } {
  if (!isObj(t)) return { value: null, allDay: false };
  if (typeof t.dateTime === "string") return { value: isoOf(t.dateTime), allDay: false };
  if (typeof t.date === "string") return { value: t.date, allDay: true };
  return { value: null, allDay: false };
}

/**
 * The meeting's video link (Meet hangoutLink, else conferenceData's video entry point), sent as video_link (Home's
 * "Join"; crm checks the host). https links only; the description is never read.
 */
export function videoLink(e: Obj): string | null {
  const cd = isObj(e.conferenceData) ? e.conferenceData : null;
  const video = cd ? arr(cd.entryPoints).find((p) => p.entryPointType === "video") : undefined;
  for (const u of [str(e.hangoutLink), video ? str(video.uri) : null]) if (u && /^https:\/\/[^\s]+$/i.test(u)) return u;
  return null;
}

function mapEvent(e: Obj): NeutralRecord {
  const f: Record<string, FieldValue> = {};
  const start = calTime(e.start), end = calTime(e.end);
  setIf(f, "title", str(e.summary));
  setIf(f, "start", start.value);
  setIf(f, "end", end.value);
  if (start.value) f.all_day = start.allDay;
  setIf(f, "location", str(e.location));
  setIf(f, "video_link", videoLink(e)); // own field, always sent; location stays the typed place
  setIf(f, "attendees", arr(e.attendees).filter((a) => a.resource !== true).map((a) => str(a.email)).filter((x): x is string => x !== null));
  setIf(f, "organizer_email", isObj(e.organizer) ? str(e.organizer.email) : null);
  setIf(f, "status", str(e.status));
  // The connecting member's own answer (attendee marked self); lets CRM leave declined invitations off Home.
  const self = arr(e.attendees).find((a) => a.self === true);
  setIf(f, "my_response", self ? str(self.responseStatus) : null);
  // The connected account's own address on this event (History says "you", never the email).
  const org = isObj(e.organizer) ? e.organizer : null;
  const mine = self ? str(self.email) : org && org.self === true ? str(org.email) : null;
  setIf(f, "my_email", mine ? mine.toLowerCase() : null);
  const r: NeutralRecord = { kind: "event", externalId: String(e.id), updatedAt: isoOf(e.updated), fields: f };
  if (e.status === "cancelled") r.deleted = true;
  return r;
}

/** Split an RFC 5322 address list ("A <a@x>, \"B, Jr\" <b@x>, c@x") into bare addresses. */
export function parseAddresses(v: string | null): string[] {
  if (!v) return [];
  const out: string[] = [];
  let cur = "", quoted = false, angle = false;
  for (const ch of v) {
    if (ch === '"' && !angle) quoted = !quoted;
    else if (ch === "<" && !quoted) angle = true;
    else if (ch === ">" && !quoted) angle = false;
    if (ch === "," && !quoted && !angle) { out.push(cur); cur = ""; } else cur += ch;
  }
  out.push(cur);
  return out.map((part) => {
    const m = /<([^>]+)>/.exec(part);
    return (m ? m[1]! : part).trim().replace(/^"|"$/g, "").toLowerCase();
  }).filter((a) => a.includes("@"));
}

function mapGmail(m: Obj, mailbox: string | null = null): NeutralRecord {
  const headers = new Map<string, string>();
  for (const h of arr(isObj(m.payload) ? m.payload.headers : undefined)) {
    const n = str(h.name), val = typeof h.value === "string" ? h.value : null;
    if (n && val !== null && !headers.has(n.toLowerCase())) headers.set(n.toLowerCase(), val);
  }
  const labels = Array.isArray(m.labelIds) ? m.labelIds.map(String) : [];
  const ms = typeof m.internalDate === "string" && /^\d+$/.test(m.internalDate) ? Number(m.internalDate) : null;
  const sent = ms !== null ? new Date(ms).toISOString() : isoOf(headers.get("date"));
  const f: Record<string, FieldValue> = { channel: "email" };
  setIf(f, "from", parseAddresses(headers.get("from") ?? null)[0] ?? null);
  f.to = parseAddresses(headers.get("to") ?? null);
  setIf(f, "subject", headers.get("subject") ?? null);
  setIf(f, "snippet", str(m.snippet));
  setIf(f, "sent_at", sent);
  setIf(f, "thread_external_id", str(m.threadId));
  setIf(f, "my_email", mailbox); // the connected mailbox
  f.direction = labels.includes("SENT") ? "outbound" : "inbound";
  const r: NeutralRecord = { kind: "message", externalId: String(m.id), updatedAt: sent, fields: f };
  if (labels.includes("TRASH")) r.deleted = true;
  return r;
}

const RATE_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "RATE_LIMIT_EXCEEDED", "quotaExceeded", "dailyLimitExceeded"]);
const RESYNC_REASONS = new Set(["EXPIRED_SYNC_TOKEN", "fullSyncRequired"]);

export const createGoogleClient = ((auth: ProviderAuth, http: HttpFn, opts?: { baseUrl?: string }): ProviderClient => {
  const override = opts?.baseUrl?.replace(/\/$/, "");
  const hosts = {
    people: override ?? "https://people.googleapis.com",
    calendar: override ?? "https://www.googleapis.com",
    gmail: override ?? "https://gmail.googleapis.com",
  };
  const token = auth.kind === "oauth2" ? auth.accessToken : null;

  async function get(host: keyof typeof hosts, path: string, params: [string, string][], kind: NeutralKind | null, allow404 = false): Promise<Obj | null> {
    if (!token) throw new ProviderError("auth", plainMessage("auth", NAME), { status: null });
    const qs = params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
    let res: Response;
    try {
      res = await http(new Request(`${hosts[host]}${path}${qs ? "?" + qs : ""}`, { headers: { authorization: `Bearer ${token}`, accept: "application/json" } }));
    } catch {
      throw new ProviderError("unavailable", plainMessage("unavailable", NAME), { status: null });
    }
    if (res.ok) {
      try { return (await res.json()) as Obj; } catch { throw new ProviderError("unknown", plainMessage("unknown", NAME), { status: res.status }); }
    }
    if (allow404 && res.status === 404) return null;
    const base = classifyHttpError(NAME, res.status, res.headers);
    const reasons = new Set<string>();
    let gStatus = "";
    try {
      const b = (await res.json()) as Obj;
      const e = isObj(b.error) ? b.error : {};
      gStatus = String(e.status ?? "");
      for (const x of arr(e.errors)) if (typeof x.reason === "string") reasons.add(x.reason);
      for (const x of arr(e.details)) if (typeof x.reason === "string") reasons.add(x.reason);
    } catch { /* classification only */ }
    if (kind && (res.status === 410 || [...reasons].some((r) => RESYNC_REASONS.has(r)))) throw new GoogleResyncRequiredError(kind, res.status);
    if (res.status === 429 || gStatus === "RESOURCE_EXHAUSTED" || [...reasons].some((r) => RATE_REASONS.has(r))) {
      const daily = reasons.has("dailyLimitExceeded");
      throw new ProviderError("rate_limited", plainMessage("rate_limited", NAME), { status: res.status, retryAfterSeconds: base.retryAfterSeconds && base.code === "rate_limited" ? base.retryAfterSeconds : daily ? 3600 : 30 });
    }
    throw base;
  }

  async function contacts(req: PageRequest, c: Cursor): Promise<PageResult> {
    const p: [string, string][] = [["personFields", PERSON_FIELDS], ["pageSize", String(Math.max(1, Math.min(1000, req.pageSize || 100)))]];
    if (c.s) p.push(["syncToken", c.s]); else p.push(["requestSyncToken", "true"]);
    if (c.p) p.push(["pageToken", c.p]);
    const page = (await get("people", "/v1/people/me/connections", p, "contact"))!;
    let records = arr(page.connections).map(mapPerson);
    if (c.f) { const since = c.f; records = records.filter((r) => r.deleted || (r.updatedAt !== null && r.updatedAt >= since)); }
    const next = str(page.nextPageToken);
    if (next) return { records, nextCursor: encodeCursor({ ...c, p: next }) };
    const sync = str(page.nextSyncToken);
    return { records, nextCursor: null, watermark: sync ? PEOPLE_SYNC + sync : new Date(c.t0 * 1000).toISOString() };
  }

  async function events(req: PageRequest, c: Cursor): Promise<PageResult> {
    const p: [string, string][] = [["maxResults", String(Math.max(1, Math.min(2500, req.pageSize || 250)))], ["singleEvents", "true"]];
    if (c.s) p.push(["syncToken", c.s]);
    else if (c.u) p.push(["updatedMin", c.u], ["showDeleted", "true"]);
    if (c.p) p.push(["pageToken", c.p]);
    const page = (await get("calendar", "/calendar/v3/calendars/primary/events", p, "event"))!;
    const records = arr(page.items).map(mapEvent);
    const next = str(page.nextPageToken);
    if (next) return { records, nextCursor: encodeCursor({ ...c, p: next }) };
    const sync = str(page.nextSyncToken);
    return { records, nextCursor: null, watermark: sync ? CAL_SYNC + sync : new Date(c.t0 * 1000).toISOString() };
  }

  // gmail.metadata (the only mail scope we ask for) refuses q, so there is no "after:" search: the list comes newest
  // first and a run stops at the first message older than its floor (last run's start minus a second, or
  // GMAIL_BACKFILL_DAYS on the first run, so connecting never pulls a whole mailbox).
  // The connected mailbox address (users.getProfile, allowed under gmail.metadata), read once per client.
  // A failure here never stops mail: rows then go without my_email.
  let mailbox: Promise<string | null> | null = null;
  const mailboxOf = () => (mailbox ??= get("gmail", "/gmail/v1/users/me/profile", [], null)
    .then((b) => { const a = b ? str(b.emailAddress) : null; return a && a.includes("@") ? a.toLowerCase() : null; })
    .catch(() => null));

  async function messages(req: PageRequest, c: Cursor): Promise<PageResult> {
    const floor = c.u ? Date.parse(c.u) - 1000 : c.t0 * 1000 - GMAIL_BACKFILL_DAYS * 86400_000;
    const p: [string, string][] = [["maxResults", String(Math.max(1, Math.min(100, req.pageSize || 50)))]];
    if (c.p) p.push(["pageToken", c.p]);
    const page = (await get("gmail", "/gmail/v1/users/me/messages", p, "message"))!;
    const me = await mailboxOf();
    const ids = arr(page.messages).map((m) => str(m.id)).filter((x): x is string => x !== null);
    const records: NeutralRecord[] = [];
    let older = false;
    for (let i = 0; i < ids.length && !older; i += 10) {
      const batch = await Promise.all(ids.slice(i, i + 10).map((id) => get("gmail", `/gmail/v1/users/me/messages/${encodeURIComponent(id)}`, [
        ["format", "metadata"], ["metadataHeaders", "From"], ["metadataHeaders", "To"], ["metadataHeaders", "Subject"], ["metadataHeaders", "Date"],
      ], "message", true)));
      for (const m of batch) {
        if (!m) continue; // 404: deleted between list and get
        const r = mapGmail(m, me);
        const at = typeof r.fields.sent_at === "string" ? Date.parse(r.fields.sent_at) : NaN;
        if (!Number.isNaN(at) && at < floor) { older = true; continue; }
        if (Array.isArray(m.labelIds) && m.labelIds.includes("DRAFT")) continue; // not sent yet
        records.push(r);
      }
    }
    const next = older ? null : str(page.nextPageToken);
    return next
      ? { records, nextCursor: encodeCursor({ ...c, p: next }) }
      : { records, nextCursor: null, watermark: new Date(c.t0 * 1000).toISOString() };
  }

  return {
    provider: "google",
    name: NAME,
    kinds: KINDS,
    async testConnection() {
      const me = (await get("people", "/v1/people/me", [["personFields", "names,emailAddresses"]], null))!;
      const email = primaryFirst(arr(me.emailAddresses)).map((e) => str(e.value)).find((x) => x !== null);
      const name = str(primaryFirst(arr(me.names))[0]?.displayName);
      return { account: email ?? name ?? "Google account", sandbox: false };
    },
    async fetchPage(req) {
      if (!(KINDS as readonly string[]).includes(req.kind)) {
        throw new ProviderError("invalid", `Google does not provide ${req.kind} records.`, { status: null });
      }
      let c: Cursor;
      if (req.cursor) c = decodeCursor(req.cursor);
      else {
        c = { p: null, t0: Math.floor(Date.now() / 1000) };
        const since = req.since;
        if (since) {
          const prefix = req.kind === "contact" ? PEOPLE_SYNC : req.kind === "event" ? CAL_SYNC : null;
          if (prefix && since.startsWith(prefix)) c.s = since.slice(prefix.length);
          else if (isIsoTime(since)) { if (req.kind === "contact") c.f = new Date(since).toISOString(); else c.u = new Date(since).toISOString(); }
          else throw new GoogleResyncRequiredError(req.kind, null); // a token from another kind / unknown format
        }
      }
      return req.kind === "contact" ? contacts(req, c) : req.kind === "event" ? events(req, c) : messages(req, c);
    },
  };
}) satisfies ClientFactory;

export const googleClientFactory: ClientFactory = createGoogleClient;
