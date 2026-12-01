/**
 * In-process Twilio mock following the Twilio REST API reference, version 2010-04-01
 * (https://www.twilio.com/docs/sms/api/message-resource, /docs/voice/api/call-resource, /docs/iam/api/account):
 *  - Auth: HTTP Basic AccountSid:AuthToken; 401 { code: 20003, message: "Authenticate", more_info, status }.
 *  - GET /2010-04-01/Accounts/{Sid}.json -> { sid, friendly_name, status, type: "Trial" | "Full", ... }.
 *  - GET .../Messages.json and .../Calls.json: newest first; PageSize (1..1000, default 50), Page, PageToken;
 *    body { <list key>: [...], page, page_size, first_page_uri, next_page_uri | null, previous_page_uri, uri, start, end }.
 *  - Filters: Messages DateSent>=YYYY-MM-DD / DateSent<= / DateSent=, To, From; Calls StartTime>= / StartTime<=, To, From, Status.
 *  - Dates are RFC 2822 strings ("Mon, 05 Jan 2026 10:00:00 +0000"); price is a negative decimal string.
 *  - POST .../Messages.json form-encoded To, From | MessagingServiceSid, Body -> 201 message (status "queued").
 *  - Errors: { code, message, more_info, status }; 429 code 20429; 404 code 20404.
 * Unsure / check against a sandbox: whether DateSent also accepts full timestamps (we send day only); whether
 * 429 responses carry Retry-After (mock only when asked); PageToken format (opaque "PA..." here); whether
 * test credentials can read the Account resource (assumed: no, so testConnection needs live credentials);
 * the error code for invalid To numbers on send (21211 assumed).
 * Seed data is synthetic (555 numbers).
 */
import { json, type MockServer } from "../types.ts";

type Obj = Record<string, unknown>;

export interface TwilioMock extends MockServer {
  readonly accountSid: string;
  readonly authToken: string;
  readonly messages: Obj[];
  readonly calls_: Obj[];
  /** Per request: auth scheme + whether the credentials matched, and the form body (never the credentials). */
  readonly seen: { scheme: string | null; authOk: boolean; form: Record<string, string> | null }[];
  addMessage(m: Partial<Obj> & { date_sent: Date }): Obj;
  updateMessage(sid: string, patch: Obj, at?: Date): void;
}

export const rfc2822 = (d: Date) => d.toUTCString().replace("GMT", "+0000");

export function createMock(): TwilioMock {
  const accountSid = "AC" + "0123456789abcdef".repeat(2);
  const authToken = "mock_auth_token_0000000000000000";
  const baseUrl = "https://api.twilio.test";
  const acct = `/2010-04-01/Accounts/${accountSid}`;
  const calls: MockServer["calls"] = [];
  const seen: TwilioMock["seen"] = [];
  let failing: { status: number; n: number; retryAfter?: number } | null = null;
  let seq = 0;
  const sid = (p: string) => p + (++seq).toString(16).padStart(32, "0");
  const day = 86400_000;
  const base = Date.now() - 60 * day;

  const messages: Obj[] = [];
  const callsDb: Obj[] = [];
  const nums = ["+15555550100", "+15555550101", "+15555550102"];
  const ours = "+15555550199";
  const mkMessage = (p: Partial<Obj> & { date_sent: Date }): Obj => {
    const s = sid("SM");
    return {
      sid: s, account_sid: accountSid, api_version: "2010-04-01", body: "Hello from the mock", num_segments: "1", num_media: "0",
      direction: "outbound-api", from: ours, to: nums[0], status: "delivered", price: "-0.00790", price_unit: "USD",
      error_code: null, error_message: null, messaging_service_sid: null, uri: `${acct}/Messages/${s}.json`,
      ...p, date_created: rfc2822(p.date_sent), date_updated: rfc2822(p.date_sent), date_sent: rfc2822(p.date_sent),
    };
  };
  for (let i = 0; i < 7; i++) {
    const inbound = i % 3 === 1;
    messages.push(mkMessage({
      date_sent: new Date(base + i * day + i * 60_000),
      direction: inbound ? "inbound" : "outbound-api",
      from: inbound ? nums[i % 3] : ours, to: inbound ? ours : nums[i % 3],
      body: i === 2 ? "A".repeat(250) : `Synthetic message ${i}`,
      status: inbound ? "received" : i === 5 ? "undelivered" : "delivered",
    }));
  }
  for (let i = 0; i < 5; i++) {
    const s = sid("CA");
    const start = new Date(base + i * day + 3600_000);
    callsDb.push({
      sid: s, account_sid: accountSid, from: i % 2 ? nums[i % 3] : ours, to: i % 2 ? ours : nums[i % 3],
      direction: i % 2 ? "inbound" : "outbound-api", status: i === 4 ? "no-answer" : "completed",
      start_time: rfc2822(start), end_time: rfc2822(new Date(start.getTime() + 61_000 * i)), duration: String(61 * i),
      date_created: rfc2822(start), date_updated: rfc2822(new Date(start.getTime() + 61_000 * i)), price: "-0.0140", price_unit: "USD",
      uri: `${acct}/Calls/${s}.json`,
    });
  }

  const err = (status: number, code: number, message: string, headers: Record<string, string> = {}) =>
    json(status, { code, message, more_info: `https://www.twilio.com/docs/errors/${code}`, status }, headers);
  // Lists are newest first by creation time; a filter on a missing date (queued message) never matches.
  const byNewest = (rows: Obj[]) => [...rows].sort((a, b) => Date.parse(String(b.date_created)) - Date.parse(String(a.date_created)));
  const ymd = (v: unknown) => { const t = typeof v === "string" ? Date.parse(v) : NaN; return Number.isNaN(t) ? "" : new Date(t).toISOString().slice(0, 10); };

  function listPage(url: URL, rows: Obj[], listKey: string, dateKey: string, filterName: string, allowed: string[]): Response {
    const q = url.searchParams;
    for (const k of q.keys()) if (!allowed.includes(k)) return err(400, 20001, `Invalid parameter: ${k}`);
    const size = q.has("PageSize") ? Number(q.get("PageSize")) : 50;
    if (!Number.isInteger(size) || size < 1 || size > 1000) return err(400, 20001, "PageSize must be between 1 and 1000");
    let list = byNewest(rows);
    const ge = q.get(`${filterName}>`), le = q.get(`${filterName}<`), eq = q.get(filterName);
    for (const v of [ge, le, eq]) if (v !== null && !/^\d{4}-\d{2}-\d{2}$/.test(v)) return err(400, 20001, `Invalid ${filterName}`);
    if (ge) list = list.filter((r) => ymd(r[dateKey]) !== "" && ymd(r[dateKey]) >= ge);
    if (le) list = list.filter((r) => ymd(r[dateKey]) !== "" && ymd(r[dateKey]) <= le);
    if (eq) list = list.filter((r) => ymd(r[dateKey]) === eq);
    for (const k of ["To", "From", "Status"]) {
      const v = q.get(k);
      if (v !== null) list = list.filter((r) => r[k.toLowerCase()] === v);
    }
    const page = q.has("Page") ? Number(q.get("Page")) : 0;
    const token = q.get("PageToken");
    let start = page * size;
    if (token) {
      const i = list.findIndex((r) => `PA${String(r.sid)}` === token);
      if (i < 0) return err(400, 20001, "Invalid PageToken");
      start = i + 1;
    }
    const data = list.slice(start, start + size);
    const keep = new URLSearchParams();
    for (const [k, v] of q) if (k !== "Page" && k !== "PageToken") keep.append(k, v);
    const mk = (extra: Record<string, string>) => {
      const p = new URLSearchParams(keep);
      for (const [k, v] of Object.entries(extra)) p.set(k, v);
      return `${url.pathname}?${p.toString()}`;
    };
    const last = data[data.length - 1];
    const next = start + size < list.length && last ? mk({ Page: String(page + 1), PageToken: `PA${String(last.sid)}` }) : null;
    return json(200, {
      [listKey]: data, page, page_size: size, start, end: start + Math.max(0, data.length - 1),
      first_page_uri: mk({ Page: "0" }), next_page_uri: next, previous_page_uri: page > 0 ? mk({ Page: String(page - 1) }) : null,
      uri: `${url.pathname}${url.search}`,
    });
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => { query[k] = v; });
    calls.push({ method: req.method, path: url.pathname, query });
    let form: Record<string, string> | null = null;
    if (req.method === "POST") { form = {}; new URLSearchParams(await req.text()).forEach((v, k) => { form![k] = v; }); }
    const authz = req.headers.get("authorization");
    const [scheme, enc] = (authz ?? "").split(" ");
    let authOk = false;
    if (scheme === "Basic" && enc) { try { authOk = atob(enc) === `${accountSid}:${authToken}`; } catch { authOk = false; } }
    seen.push({ scheme: scheme || null, authOk, form });

    if (failing && failing.n > 0) {
      failing.n--;
      const h: Record<string, string> = failing.retryAfter !== undefined ? { "retry-after": String(failing.retryAfter) } : {};
      if (failing.status === 429) return err(429, 20429, "Too Many Requests", h);
      if (failing.status === 401) return err(401, 20003, "Authenticate", h);
      return err(failing.status, 20500, "Internal Server Error", h);
    }
    if (!authOk) return err(401, 20003, "Authenticate", { "www-authenticate": 'Basic realm="Twilio API"' });
    const p = url.pathname;
    if (!p.startsWith(acct)) return err(404, 20404, `The requested resource ${p} was not found`);
    if (req.method === "GET" && p === `${acct}.json`) {
      return json(200, { sid: accountSid, friendly_name: "Mock Dental Clinic", status: "active", type: "Full", owner_account_sid: accountSid, date_created: rfc2822(new Date(base)) });
    }
    if (req.method === "GET" && p === `${acct}/Messages.json`) {
      return listPage(url, messages, "messages", "date_sent", "DateSent", ["PageSize", "Page", "PageToken", "To", "From", "DateSent", "DateSent>", "DateSent<"]);
    }
    if (req.method === "GET" && p === `${acct}/Calls.json`) {
      return listPage(url, callsDb, "calls", "start_time", "StartTime", ["PageSize", "Page", "PageToken", "To", "From", "Status", "StartTime", "StartTime>", "StartTime<", "ParentCallSid"]);
    }
    if (req.method === "POST" && p === `${acct}/Messages.json`) {
      const f = form ?? {};
      if (!f.To) return err(400, 21604, "A 'To' phone number is required.");
      if (!f.From && !f.MessagingServiceSid) return err(400, 21603, "A 'From' phone number is required.");
      if (!f.Body) return err(400, 21602, "Message body is required.");
      if (!/^\+[1-9]\d{6,14}$/.test(f.To)) return err(400, 21211, `The 'To' number ${f.To} is not a valid phone number.`);
      const m = mkMessage({ date_sent: new Date(), to: f.To, from: f.From ?? null, messaging_service_sid: f.MessagingServiceSid ?? null, body: f.Body, status: "queued" });
      m.date_sent = null; // queued messages have no date_sent yet
      messages.push(m);
      return json(201, m);
    }
    return err(404, 20404, `The requested resource ${p} was not found`);
  }

  return {
    baseUrl, handle, calls, seen, accountSid, authToken, messages, calls_: callsDb,
    failNext(status, n = 1, retryAfterSeconds) { failing = { status, n, retryAfter: retryAfterSeconds }; },
    addMessage(m) { const x = mkMessage(m); messages.push(x); return x; },
    updateMessage(s, patch, at = new Date()) {
      const m = messages.find((x) => x.sid === s);
      if (!m) throw new Error(`mock: no message ${s}`);
      Object.assign(m, patch, { date_updated: rfc2822(at) });
    },
  };
}
