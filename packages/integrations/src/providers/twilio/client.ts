/**
 * Twilio client (REST API 2010-04-01): SMS/MMS messages and voice calls as NeutralRecords, plus sending SMS.
 *
 * Auth: HTTP Basic AccountSid:AuthToken (ProviderAuth kind "basic", username = Account SID "AC..."). API-key auth
 * (SK... sid + secret) also works with Basic, but then the Account SID is needed separately: pass
 * { kind: "api_key", apiKey: "<SKsid>:<secret>", accountId: "AC..." }.
 * Paging: first page ?PageSize=N, then follow next_page_uri (relative) until it is null.
 * Incremental: Messages filter DateSent>=YYYY-MM-DD and Calls filter StartTime>=YYYY-MM-DD (day granularity, UTC);
 * the client then drops records whose sent/updated time is before `since`. Status changes on messages sent
 * before `since` (e.g. delivered, failed) are NOT visible this way; use status-callback webhooks (webhook.ts).
 * Sending: Twilio has no idempotency key. A retried POST can send a second SMS, so the caller must record the
 * idempotency key -> message SID before retrying and never resend a key that already has a SID.
 */
import {
  ProviderError, classifyHttpError, plainMessage,
  type ClientFactory, type FieldValue, type HttpFn, type NeutralKind, type NeutralRecord, type PageRequest,
  type PageResult, type ProviderAuth, type ProviderClient, type ProviderWriter,
} from "../types.ts";

const NAME = "Twilio";
const KINDS = ["message", "call"] as const satisfies readonly NeutralKind[];
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
/** Twilio dates are RFC 2822 ("Tue, 05 Jan 2026 10:00:00 +0000"). */
const iso = (v: unknown): string | null => {
  if (typeof v !== "string" || !v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};
const later = (a: string | null, b: string | null) => (a && b ? (a > b ? a : b) : a ?? b);

function direction(v: unknown): "inbound" | "outbound" | null {
  const s = str(v);
  return s === null ? null : s.startsWith("inbound") ? "inbound" : "outbound";
}

function setIf(f: Record<string, FieldValue>, k: string, v: FieldValue | null | undefined): void {
  if (v !== null && v !== undefined) f[k] = v;
}

function mapMessage(m: Obj): NeutralRecord {
  const f: Record<string, FieldValue> = { channel: "sms" };
  const from = str(m.from), to = str(m.to);
  setIf(f, "from", from);
  f.to = to ? [to] : [];
  const body = str(m.body);
  setIf(f, "snippet", body === null ? null : body.length > 200 ? body.slice(0, 199) + "…" : body);
  setIf(f, "body", body);
  const sent = iso(m.date_sent) ?? iso(m.date_created);
  setIf(f, "sent_at", sent);
  // SMS has no thread id; the pair of numbers is the conversation.
  if (from && to) f.thread_external_id = `sms:${[from, to].sort().join("|")}`;
  setIf(f, "direction", direction(m.direction));
  setIf(f, "status", str(m.status));
  return { kind: "message", externalId: String(m.sid), updatedAt: later(iso(m.date_updated), sent), fields: f };
}

function mapCall(c: Obj): NeutralRecord {
  const f: Record<string, FieldValue> = {};
  setIf(f, "from", str(c.from));
  setIf(f, "to", str(c.to));
  const started = iso(c.start_time);
  setIf(f, "started_at", started);
  const d = str(c.duration);
  setIf(f, "duration_seconds", d !== null && /^\d+$/.test(d) ? Number(d) : null);
  setIf(f, "direction", direction(c.direction));
  setIf(f, "status", str(c.status));
  return { kind: "call", externalId: String(c.sid), updatedAt: later(iso(c.date_updated), started), fields: f };
}

export const createTwilioClient = ((auth: ProviderAuth, http: HttpFn, opts?: { baseUrl?: string }): ProviderClient & ProviderWriter => {
  const base = (opts?.baseUrl ?? "https://api.twilio.com").replace(/\/$/, "");
  let user: string | null = null, pass: string | null = null, accountSid: string | null = null;
  if (auth.kind === "basic") { user = auth.username; pass = auth.password; accountSid = auth.username; }
  else if (auth.kind === "api_key" && auth.accountId) {
    const i = auth.apiKey.indexOf(":");
    if (i > 0) { user = auth.apiKey.slice(0, i); pass = auth.apiKey.slice(i + 1); accountSid = auth.accountId; }
  }
  const acctPath = () => `/2010-04-01/Accounts/${encodeURIComponent(accountSid ?? "")}`;

  async function call(method: "GET" | "POST", pathAndQuery: string, form?: [string, string][]): Promise<Obj> {
    if (!user || !pass || !accountSid || !/^AC[0-9a-fA-F]{32}$/.test(accountSid)) {
      throw new ProviderError("auth", plainMessage("auth", NAME), { status: null });
    }
    const headers: Record<string, string> = { authorization: `Basic ${btoa(`${user}:${pass}`)}`, accept: "application/json" };
    let body: string | undefined;
    if (form) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = form.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
    }
    let res: Response;
    try { res = await http(new Request(base + pathAndQuery, { method, headers, body })); } catch {
      throw new ProviderError("unavailable", plainMessage("unavailable", NAME), { status: null });
    }
    if (res.ok) {
      try { return (await res.json()) as Obj; } catch { throw new ProviderError("unknown", plainMessage("unknown", NAME), { status: res.status }); }
    }
    const err = classifyHttpError(NAME, res.status, res.headers);
    let code: number | null = null;
    try { const b = (await res.json()) as Obj; code = typeof b.code === "number" ? b.code : null; } catch { /* classification only */ }
    // 20003 = authentication failure (Twilio sometimes answers 401 for an unknown account too).
    if (code === 20003 && err.code !== "auth") throw new ProviderError("auth", plainMessage("auth", NAME), { status: res.status });
    if (code === 20429 && err.code !== "rate_limited") throw new ProviderError("rate_limited", plainMessage("rate_limited", NAME), { status: res.status, retryAfterSeconds: 30 });
    if (code === 21211 || code === 21606 || code === 21408 || code === 21610 || code === 21614) {
      // invalid To / From not capable / region not enabled / unsubscribed recipient / not a mobile number
      throw new ProviderError("invalid", "Twilio could not send this text to that number. Check the number and that it has not opted out.", { status: res.status });
    }
    throw err;
  }

  async function fetchPage(req: PageRequest): Promise<PageResult> {
    if (req.kind !== "message" && req.kind !== "call") {
      throw new ProviderError("invalid", `Twilio does not provide ${req.kind} records.`, { status: null });
    }
    const resource = req.kind === "message" ? "Messages" : "Calls";
    const listKey = req.kind === "message" ? "messages" : "calls";
    let path: string;
    if (req.cursor) {
      // next_page_uri is relative to the API host; accept only this account's list resource.
      if (!req.cursor.startsWith(`${acctPath()}/${resource}.json?`)) {
        throw new ProviderError("invalid", "The saved Twilio sync position could not be read. Start a full sync.", { status: null });
      }
      path = req.cursor;
    } else {
      const q = new URLSearchParams({ PageSize: String(Math.max(1, Math.min(1000, Math.floor(req.pageSize) || 50))) });
      if (req.since) {
        const d = new Date(req.since);
        if (Number.isNaN(d.getTime())) throw new ProviderError("invalid", "The saved Twilio sync time could not be read. Start a full sync.", { status: null });
        q.set(req.kind === "message" ? "DateSent>" : "StartTime>", d.toISOString().slice(0, 10)); // -> DateSent>=YYYY-MM-DD
      }
      path = `${acctPath()}/${resource}.json?${q.toString()}`;
    }
    const page = await call("GET", path);
    const rows = Array.isArray(page[listKey]) ? (page[listKey] as unknown[]).filter(isObj) : [];
    let records = rows.map(req.kind === "message" ? mapMessage : mapCall);
    if (req.since) {
      const since = new Date(req.since).toISOString();
      records = records.filter((r) => r.updatedAt !== null && r.updatedAt >= since);
    }
    return { records, nextCursor: str(page.next_page_uri) };
  }

  return {
    provider: "twilio",
    name: NAME,
    kinds: KINDS,
    async testConnection() {
      const a = await call("GET", `${acctPath()}.json`);
      const label = str(a.friendly_name) ?? String(a.sid ?? "Twilio account");
      const trial = a.type === "Trial";
      return { account: trial ? `${label} (trial)` : label, sandbox: trial, accountId: str(a.sid) ?? null };
    },
    fetchPage,
    /**
     * Sends one SMS: fields.to (first number) , fields.from (number or MG... Messaging Service SID),
     * fields.body (or fields.snippet). idempotencyKey is NOT sent (Twilio has none): dedupe before calling.
     */
    async push(record, _idempotencyKey) {
      if (record.kind !== "message") throw new ProviderError("invalid", `Twilio cannot receive ${record.kind} records from One.`, { status: null });
      const f = record.fields;
      const to = Array.isArray(f.to) ? f.to[0] : typeof f.to === "string" ? f.to : undefined;
      const from = typeof f.from === "string" ? f.from : undefined;
      const body = typeof f.body === "string" ? f.body : typeof f.snippet === "string" ? f.snippet : undefined;
      if (!to || !from || !body) throw new ProviderError("invalid", "A text needs a recipient, a sending number and a message.", { status: null });
      const form: [string, string][] = [["To", to], [from.startsWith("MG") ? "MessagingServiceSid" : "From", from], ["Body", body]];
      const out = await call("POST", `${acctPath()}/Messages.json`, form);
      return { externalId: String(out.sid) };
    },
  };
}) satisfies ClientFactory;

export const twilioClientFactory: ClientFactory = createTwilioClient;
