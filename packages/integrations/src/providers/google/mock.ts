/**
 * In-process Google mock following the published references:
 *  - People API v1 (https://developers.google.com/people/api/rest/v1/people.connections/list):
 *    GET /v1/people/me/connections personFields (required), pageSize 1..1000 (default 100), pageToken,
 *    requestSyncToken, syncToken -> { connections, nextPageToken, nextSyncToken (last page only), totalPeople,
 *    totalItems }. With syncToken only changed people are returned; deleted ones as
 *    { resourceName, etag, metadata: { deleted: true } }. Page tokens are bound to the original params.
 *    Expired sync token -> 400 FAILED_PRECONDITION with ErrorInfo reason EXPIRED_SYNC_TOKEN.
 *    GET /v1/people/me?personFields=... for the signed-in user.
 *  - Calendar API v3 (https://developers.google.com/calendar/api/v3/reference/events/list):
 *    GET /calendar/v3/calendars/primary/events maxResults (default 250, max 2500), pageToken, syncToken,
 *    updatedMin, showDeleted, singleEvents, timeMin/timeMax/orderBy (rejected together with syncToken).
 *    Cancelled events hidden unless showDeleted/updatedMin/syncToken. Expired token -> 410 fullSyncRequired.
 *  - Gmail API v1 (https://developers.google.com/gmail/api/reference/rest/v1/users.messages):
 *    GET /gmail/v1/users/me/messages maxResults (default 100, max 500), pageToken, q (only "after:<epoch>"
 *    understood here), includeSpamTrash -> { messages: [{id, threadId}] (omitted when empty), nextPageToken,
 *    resultSizeEstimate }; GET /gmail/v1/users/me/profile -> { emailAddress, messagesTotal, threadsTotal, historyId }
 *    (users.getProfile; gmail.metadata is among its scopes); GET .../messages/{id}?format=metadata&metadataHeaders=... -> headers filtered.
 *    No snippet: the Format reference says metadata "Returns only email message ID, labels, and email headers"
 *    (threadId, internalDate, historyId, sizeEstimate kept as assumed-present; check on a real account).
 *  - Auth: Bearer access token; 401 UNAUTHENTICATED. Errors { error: { code, message, status, errors?, details? } };
 *    403 rateLimitExceeded / userRateLimitExceeded are rate limits; 403 insufficientPermissions is a scope gap.
 * Unsure / check against real accounts: People expired-token HTTP status (docs name reason EXPIRED_SYNC_TOKEN;
 * we assume 400 FAILED_PRECONDITION, the client also accepts 410); whether People sync omits nextPageToken
 * handling differences; Gmail "after:" inclusivity (client overlaps one second); whether Calendar returns
 * nextSyncToken when updatedMin is used (mock: no); Retry-After presence on 429 (mock only when asked);
 * singleEvents expansion limits for endless recurring events (not modelled: seed has no recurrences).
 * Seed data is synthetic.
 */
import { json, type MockServer } from "../types.ts";

type Obj = Record<string, unknown>;

export interface GoogleMock extends MockServer {
  readonly accessToken: string;
  readonly people: Obj[];
  readonly events: Obj[];
  readonly mail: Obj[];
  /** Per request: auth scheme and whether the token matched (never the token). */
  readonly seen: { scheme: string | null; authOk: boolean }[];
  /** Next n requests fail with a Google error body carrying this reason (e.g. "rateLimitExceeded"). */
  failNextWith(status: number, reason: string, n?: number): void;
  addContact(p: Obj): Obj;
  updateContact(resourceName: string, patch: Obj): void;
  deleteContact(resourceName: string): void;
  addEvent(e: Obj): Obj;
  updateEvent(id: string, patch: Obj): void;
  cancelEvent(id: string): void;
  addMail(m: { from: string; to: string; subject: string; at: Date; labels?: string[] }): Obj;
  /** Invalidate every sync token issued so far. */
  expireSyncTokens(): void;
}

const STATUS_NAME: Record<number, string> = { 400: "INVALID_ARGUMENT", 401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED", 404: "NOT_FOUND", 410: "GONE", 429: "RESOURCE_EXHAUSTED", 500: "INTERNAL", 503: "UNAVAILABLE" };

export function createMock(): GoogleMock {
  const accessToken = "ya29.mock-access-token-0000";
  const baseUrl = "https://googleapis.test";
  const calls: MockServer["calls"] = [];
  const seen: GoogleMock["seen"] = [];
  let failing: { status: number; n: number; retryAfter?: number; reason?: string } | null = null;
  let version = 0;
  let expiredBelow = 0;
  let seq = 0;
  const day = 86400_000;
  const base = Date.now() - 30 * day;
  const stamp = () => new Date().toISOString();

  const people: Obj[] = [];
  const tombstones: Obj[] = [];
  const events: Obj[] = [];
  const mail: Obj[] = [];

  const mkPerson = (given: string, family: string, email: string, extra: Obj = {}, at = stamp()): Obj => {
    const id = `c${(++seq).toString().padStart(6, "0")}`;
    return {
      resourceName: `people/${id}`, etag: `%E${seq}`, _v: ++version,
      metadata: { sources: [{ type: "CONTACT", id, etag: `#${seq}`, updateTime: at }], objectType: "PERSON" },
      names: [{ metadata: { primary: true, source: { type: "CONTACT", id } }, displayName: `${given} ${family}`, givenName: given, familyName: family }],
      emailAddresses: [{ metadata: { primary: true }, value: email, type: "work" }],
      ...extra,
    };
  };
  const seedNames = [["Ada", "Example"], ["Ben", "Sample"], ["Cleo", "Demo"], ["Dev", "Placeholder"], ["Eve", "Fixture"], ["Finn", "Mockup"], ["Gia", "Stub"]] as const;
  seedNames.forEach(([g, f], i) => {
    people.push(mkPerson(g, f, `${g.toLowerCase()}@example.test`, i === 0 ? {
      phoneNumbers: [{ value: "(416) 555-0100", canonicalForm: "+14165550100", metadata: { primary: true } }, { value: "416-555-0101" }],
      emailAddresses: [{ value: "ada.home@example.test" }, { metadata: { primary: true }, value: "ada@example.test" }],
      organizations: [{ name: "Example Works", title: "Director", metadata: { primary: true } }],
      biographies: [{ value: "Met at the synthetic trade show", contentType: "TEXT_PLAIN" }],
    } : {}, new Date(base + i * day).toISOString()));
  });

  const mkEvent = (e: Obj, at = stamp()): Obj => {
    const id = `ev${(++seq).toString(36).padStart(8, "0")}`;
    return { kind: "calendar#event", id, etag: `"${seq}"`, status: "confirmed", iCalUID: `${id}@google.com`, created: at, updated: at, organizer: { email: "owner@example.test", self: true }, _v: ++version, ...e };
  };
  for (let i = 0; i < 7; i++) {
    const d = new Date(base + i * day);
    const ymd = d.toISOString().slice(0, 10);
    events.push(mkEvent(i === 3
      ? { summary: "Offsite (all day)", start: { date: ymd }, end: { date: new Date(d.getTime() + day).toISOString().slice(0, 10) } }
      : {
        summary: `Synthetic meeting ${i}`, location: i === 1 ? "Room 1" : undefined, hangoutLink: i === 2 ? "https://meet.google.com/abc-defg-hij" : undefined,
        start: { dateTime: `${ymd}T09:00:00-05:00`, timeZone: "America/Toronto" }, end: { dateTime: `${ymd}T09:30:00-05:00`, timeZone: "America/Toronto" },
        attendees: [{ email: "owner@example.test", organizer: true, responseStatus: "accepted" }, { email: i === 2 ? "ada@example.test" : `guest${i}@example.test`, responseStatus: "needsAction" }, { email: "room-1@resource.calendar.example.test", resource: true }],
      }, new Date(base + i * day).toISOString()));
  }

  // Check A4 n21: one UPCOMING meeting with Ada that has a typed place AND a Meet link, so the CRM page can be checked
  // for when, where and how to join (the seeded ones are all in the past). Three days from when the host starts.
  {
    const up = new Date(Date.now() + 3 * day);
    const ymd = up.toISOString().slice(0, 10);
    events.push(mkEvent({
      summary: "Project review with Ada", location: "Example Works, 100 King St W, Toronto",
      hangoutLink: "https://meet.google.com/xyz-uvwt-rst",
      conferenceData: { entryPoints: [{ entryPointType: "video", uri: "https://meet.google.com/xyz-uvwt-rst", label: "meet.google.com/xyz-uvwt-rst" }], conferenceSolution: { name: "Google Meet" } },
      start: { dateTime: `${ymd}T15:00:00-05:00`, timeZone: "America/Toronto" }, end: { dateTime: `${ymd}T15:45:00-05:00`, timeZone: "America/Toronto" },
      attendees: [{ email: "owner@example.test", organizer: true, self: true, responseStatus: "accepted" }, { email: "ada@example.test", responseStatus: "accepted" }],
    }, new Date(base + 7 * day).toISOString()));
  }

  const mkMail = (m: { from: string; to: string; subject: string; at: Date; labels?: string[] }): Obj => {
    const id = (0x18c0000000 + ++seq).toString(16);
    return {
      id, threadId: seq % 2 ? id : (0x18c0000000 + seq - 1).toString(16), labelIds: m.labels ?? ["INBOX", "UNREAD"],
      historyId: String(1000 + seq), internalDate: String(m.at.getTime()), sizeEstimate: 2048,
      payload: { mimeType: "multipart/alternative", headers: [
        { name: "Delivered-To", value: "owner@example.test" }, { name: "From", value: m.from }, { name: "To", value: m.to },
        { name: "Subject", value: m.subject }, { name: "Date", value: m.at.toUTCString().replace("GMT", "+0000") }, { name: "Message-ID", value: `<${id}@mail.example.test>` },
      ] },
    };
  };
  for (let i = 0; i < 7; i++) {
    const out = i % 3 === 2;
    mail.push(mkMail({
      from: out ? "Owner <owner@example.test>" : i === 0 ? "Ada Example <ada@example.test>" : `"Sample, Ben" <ben${i}@example.test>`,
      to: out ? `guest${i}@example.test, "Doe, J" <j.doe@example.test>` : "owner@example.test",
      subject: `Synthetic thread ${i}`, at: new Date(base + i * day), labels: out ? ["SENT"] : ["INBOX"],
    }));
  }

  const gErr = (status: number, message: string, extra: Obj = {}, headers: Record<string, string> = {}) =>
    json(status, { error: { code: status, message, status: STATUS_NAME[status] ?? "UNKNOWN", ...extra } }, headers);
  const tok = (o: Obj) => btoa(JSON.stringify(o));
  const untok = (s: string): Obj | null => { try { return JSON.parse(atob(s)) as Obj; } catch { return null; } };
  const clean = (o: Obj): Obj => Object.fromEntries(Object.entries(o).filter(([k, v]) => !k.startsWith("_") && v !== undefined));

  function pageOf<T>(rows: T[], q: URLSearchParams, sizeKey: string, def: number, max: number, bind: string): { data: T[]; next: string | null } | Response {
    const raw = q.get(sizeKey);
    const size = raw === null ? def : Number(raw);
    if (!Number.isInteger(size) || size < 1 || size > max) return gErr(400, `Invalid ${sizeKey}`);
    let start = 0;
    const pt = q.get("pageToken");
    if (pt) {
      const t = untok(pt);
      if (!t || t.b !== bind || typeof t.o !== "number") return gErr(400, "Request contains an invalid argument. pageToken does not match the original request.");
      start = t.o;
    }
    return { data: rows.slice(start, start + size), next: start + size < rows.length ? tok({ o: start + size, b: bind }) : null };
  }

  function people_list(url: URL): Response {
    const q = url.searchParams;
    const allowed = ["personFields", "pageSize", "pageToken", "requestSyncToken", "syncToken", "sortOrder", "sources"];
    for (const k of q.keys()) if (!allowed.includes(k)) return gErr(400, `Invalid JSON payload received. Unknown name "${k}"`);
    const fields = q.get("personFields");
    if (!fields) return gErr(400, "personFields mask is required. Please specify one or more valid paths.");
    const st = q.get("syncToken");
    let rows: Obj[];
    if (st) {
      const v = Number(/^psync_(\d+)$/.exec(st)?.[1] ?? NaN);
      if (!Number.isFinite(v)) return gErr(400, "Request contains an invalid argument.");
      if (v < expiredBelow) {
        return gErr(400, "Sync token is expired. Clear local cache and retry call without the sync token.", {
          status: "FAILED_PRECONDITION", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "EXPIRED_SYNC_TOKEN", domain: "people.googleapis.com" }],
        });
      }
      rows = [...people, ...tombstones].filter((p) => Number(p._v) > v).sort((a, b) => Number(a._v) - Number(b._v));
    } else rows = [...people];
    const pg = pageOf(rows, q, "pageSize", 100, 1000, `${fields}|${q.get("pageSize")}|${st ?? ""}|${q.get("requestSyncToken") ?? ""}`);
    if (pg instanceof Response) return pg;
    const mask = new Set(fields.split(","));
    const shown = pg.data.map((p) => {
      if ((p.metadata as Obj).deleted) return clean(p);
      return Object.fromEntries(Object.entries(p).filter(([k]) => k === "resourceName" || k === "etag" || mask.has(k)));
    });
    const body: Obj = { connections: shown, totalPeople: people.length, totalItems: rows.length };
    if (pg.next) body.nextPageToken = pg.next;
    else if (st || q.get("requestSyncToken") === "true") body.nextSyncToken = `psync_${version}`;
    return json(200, body);
  }

  function calendar_list(url: URL): Response {
    const q = url.searchParams;
    const allowed = ["maxResults", "pageToken", "syncToken", "updatedMin", "showDeleted", "singleEvents", "timeMin", "timeMax", "orderBy", "q", "timeZone"];
    for (const k of q.keys()) if (!allowed.includes(k)) return gErr(400, `Invalid parameter: ${k}`);
    const st = q.get("syncToken");
    if (st && ["updatedMin", "timeMin", "timeMax", "orderBy", "q"].some((k) => q.has(k))) {
      return gErr(400, "Sync token cannot be combined with the requested parameters.", { errors: [{ domain: "global", reason: "invalid", message: "Invalid sync token parameters" }] });
    }
    let rows: Obj[];
    if (st) {
      const v = Number(/^csync_(\d+)$/.exec(st)?.[1] ?? NaN);
      if (!Number.isFinite(v)) return gErr(400, "Invalid sync token value.", { errors: [{ domain: "global", reason: "invalid" }] });
      if (v < expiredBelow) {
        return gErr(410, "Sync token is no longer valid, a full sync is required.", { errors: [{ domain: "global", reason: "fullSyncRequired", message: "Sync token is no longer valid, a full sync is required." }] });
      }
      rows = events.filter((e) => Number(e._v) > v);
    } else {
      const um = q.get("updatedMin");
      if (um && Number.isNaN(Date.parse(um))) return gErr(400, "Bad Request", { errors: [{ domain: "global", reason: "badRequest" }] });
      rows = events.filter((e) => (um ? Date.parse(String(e.updated)) >= Date.parse(um) : e.status !== "cancelled" || q.get("showDeleted") === "true"));
    }
    const pg = pageOf(rows, q, "maxResults", 250, 2500, `${st ?? ""}|${q.get("updatedMin") ?? ""}|${q.get("singleEvents") ?? ""}|${q.get("maxResults")}`);
    if (pg instanceof Response) return pg;
    const body: Obj = { kind: "calendar#events", summary: "owner@example.test", timeZone: "America/Toronto", updated: stamp(), items: pg.data.map((e) => (e.status === "cancelled" ? { kind: "calendar#event", id: e.id, etag: e.etag, status: "cancelled", updated: e.updated } : clean(e))) };
    if (pg.next) body.nextPageToken = pg.next;
    else if (!q.has("updatedMin")) body.nextSyncToken = `csync_${version}`;
    return json(200, body);
  }

  function gmail_list(url: URL): Response {
    const q = url.searchParams;
    const allowed = ["maxResults", "pageToken", "q", "labelIds", "includeSpamTrash"];
    for (const k of q.keys()) if (!allowed.includes(k)) return gErr(400, `Invalid parameter: ${k}`);
    let rows = [...mail].sort((a, b) => Number(b.internalDate) - Number(a.internalDate));
    if (q.get("includeSpamTrash") !== "true") rows = rows.filter((m) => !(m.labelIds as string[]).some((l) => l === "TRASH" || l === "SPAM"));
    const query = q.get("q");
    // One asks only for gmail.metadata, and Google refuses q under that scope.
    if (query) return gErr(403, "Metadata scope does not support 'q' parameter", { errors: [{ domain: "global", reason: "forbidden", message: "Metadata scope does not support 'q' parameter" }] });
    const pg = pageOf(rows, q, "maxResults", 100, 500, `${query ?? ""}|${q.get("maxResults")}`);
    if (pg instanceof Response) return pg;
    const body: Obj = { resultSizeEstimate: rows.length };
    if (pg.data.length) body.messages = pg.data.map((m) => ({ id: m.id, threadId: m.threadId }));
    if (pg.next) body.nextPageToken = pg.next;
    return json(200, body);
  }

  function gmail_get(url: URL, id: string): Response {
    const m = mail.find((x) => x.id === id);
    if (!m) return gErr(404, "Requested entity was not found.", { errors: [{ domain: "global", reason: "notFound" }] });
    const format = url.searchParams.get("format") ?? "full";
    if (format !== "metadata") return gErr(400, "Mock serves format=metadata only");
    const want = new Set(url.searchParams.getAll("metadataHeaders").map((h) => h.toLowerCase()));
    const payload = m.payload as { headers: { name: string; value: string }[] } & Obj;
    return json(200, { ...m, payload: { ...payload, headers: want.size ? payload.headers.filter((h) => want.has(h.name.toLowerCase())) : payload.headers } });
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => { query[k] = query[k] === undefined ? v : `${query[k]},${v}`; });
    calls.push({ method: req.method, path: url.pathname, query });
    const [scheme, token] = (req.headers.get("authorization") ?? "").split(" ");
    const authOk = scheme === "Bearer" && token === accessToken;
    seen.push({ scheme: scheme || null, authOk });

    if (failing && failing.n > 0) {
      failing.n--;
      const { status, retryAfter, reason } = failing;
      const h: Record<string, string> = retryAfter !== undefined ? { "retry-after": String(retryAfter) } : {};
      if (reason) return gErr(status, `Mock failure: ${reason}`, { errors: [{ domain: "usageLimits", reason, message: reason }] }, h);
      if (status === 401) return gErr(401, "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.", {}, h);
      if (status === 429) return gErr(429, "Resource has been exhausted (e.g. check quota).", {}, h);
      if (status === 403) return gErr(403, "Rate Limit Exceeded", { errors: [{ domain: "usageLimits", reason: "rateLimitExceeded", message: "Rate Limit Exceeded" }] }, h);
      return gErr(status, "Backend Error", {}, h);
    }
    if (!authOk) {
      return gErr(401, "Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.", {}, { "www-authenticate": 'Bearer realm="https://accounts.google.com/"' });
    }
    if (req.method !== "GET") return gErr(405, "Method not allowed in mock");
    const p = url.pathname;
    if (p === "/v1/people/me") {
      if (!url.searchParams.get("personFields")) return gErr(400, "personFields mask is required.");
      return json(200, { resourceName: "people/me0001", etag: "%Eme", names: [{ metadata: { primary: true }, displayName: "Owner Example" }], emailAddresses: [{ metadata: { primary: true }, value: "owner@example.test" }] });
    }
    if (p === "/v1/people/me/connections") return people_list(url);
    if (p === "/calendar/v3/calendars/primary/events") return calendar_list(url);
    if (p === "/gmail/v1/users/me/profile") return json(200, { emailAddress: "owner@example.test", messagesTotal: mail.length, threadsTotal: mail.length, historyId: String(version) });
    if (p === "/gmail/v1/users/me/messages") return gmail_list(url);
    const gm = /^\/gmail\/v1\/users\/me\/messages\/([^/]+)$/.exec(p);
    if (gm) return gmail_get(url, decodeURIComponent(gm[1]!));
    return gErr(404, "Requested entity was not found.");
  }

  const touchPerson = (p: Obj) => {
    p._v = ++version;
    p.etag = `%E${version}`;
    const src = ((p.metadata as Obj).sources as Obj[])[0]!;
    src.updateTime = stamp();
  };

  return {
    baseUrl, handle, calls, seen, accessToken, people, events, mail,
    failNext(status, n = 1, retryAfterSeconds) { failing = { status, n, retryAfter: retryAfterSeconds }; },
    failNextWith(status, reason, n = 1) { failing = { status, n, reason }; },
    addContact(p) {
      const x = mkPerson(String(p.given ?? "New"), String(p.family ?? "Person"), String(p.email ?? "new@example.test"));
      people.push(x);
      return x;
    },
    updateContact(rn, patch) {
      const x = people.find((p) => p.resourceName === rn);
      if (!x) throw new Error(`mock: no person ${rn}`);
      Object.assign(x, patch);
      touchPerson(x);
    },
    deleteContact(rn) {
      const i = people.findIndex((p) => p.resourceName === rn);
      if (i < 0) throw new Error(`mock: no person ${rn}`);
      people.splice(i, 1);
      tombstones.push({ resourceName: rn, etag: `%E${version + 1}`, _v: ++version, metadata: { deleted: true, sources: [{ type: "CONTACT", updateTime: stamp() }] } });
    },
    addEvent(e) { const x = mkEvent(e); events.push(x); return x; },
    updateEvent(id, patch) {
      const x = events.find((e) => e.id === id);
      if (!x) throw new Error(`mock: no event ${id}`);
      Object.assign(x, patch, { updated: stamp(), _v: ++version });
    },
    cancelEvent(id) {
      const x = events.find((e) => e.id === id);
      if (!x) throw new Error(`mock: no event ${id}`);
      Object.assign(x, { status: "cancelled", updated: stamp(), _v: ++version });
    },
    addMail(m) { const x = mkMail(m); mail.push(x); return x; },
    expireSyncTokens() { expiredBelow = ++version; },
  };
}
