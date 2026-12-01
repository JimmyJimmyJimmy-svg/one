/**
 * Stripe client: lists customers, invoices (with lines), charges (-> payment), subscriptions and products
 * (with their default price) as NeutralRecords. Pinned to Stripe-Version 2024-06-20 (see mock.ts for the
 * reference notes and the fields that moved in later "basil" versions).
 *
 * Backfill: GET /v1/<objects>?limit=N&starting_after=<last id>, newest first, until has_more=false.
 * Incremental: Stripe list endpoints have no "updated since" filter (only created[gte]), so changes come from
 * GET /v1/events?type=<group>.*&created[gte]=<since>. Events are kept 30 days; when `since` is older than that
 * the client falls back to a full backfill. Real-time updates belong to webhooks (webhook.ts); events are the
 * catch-up path. Each changed object is re-read (GET /v1/<objects>/{id}) so every page carries current state; a
 * deleted object (deleted:true stub or 404) comes back with deleted:true.
 */
import {
  ProviderError, classifyHttpError, plainMessage,
  type ClientFactory, type HttpFn, type NeutralKind, type NeutralLine, type NeutralRecord, type PageRequest,
  type PageResult, type ProviderAuth, type ProviderClient, type ProviderWriter, type FieldValue,
} from "../types.ts";

export const STRIPE_API_VERSION = "2024-06-20";
const NAME = "Stripe";
const EVENT_RETENTION_SECONDS = 30 * 24 * 3600;
const KINDS = ["customer", "invoice", "payment", "subscription", "product"] as const satisfies readonly NeutralKind[];
type StripeKind = (typeof KINDS)[number];

type Obj = Record<string, unknown>;

interface KindSpec {
  path: string;
  extra: [string, string][];
  /** Event group for `type=<group>.*` and the data.object.object value to keep. */
  eventType: string;
  objectName: string;
}

const SPECS: Record<StripeKind, KindSpec> = {
  customer: { path: "/v1/customers", extra: [], eventType: "customer.*", objectName: "customer" },
  invoice: { path: "/v1/invoices", extra: [], eventType: "invoice.*", objectName: "invoice" },
  payment: { path: "/v1/charges", extra: [], eventType: "charge.*", objectName: "charge" },
  // Without status=all Stripe omits canceled subscriptions.
  subscription: { path: "/v1/subscriptions", extra: [["status", "all"]], eventType: "customer.subscription.*", objectName: "subscription" },
  product: { path: "/v1/products", extra: [["expand[]", "data.default_price"]], eventType: "product.*", objectName: "product" },
};

interface Cursor { m: "list" | "events"; after: string | null; t0: number }

function encodeCursor(c: Cursor): string {
  return btoa(JSON.stringify(c)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function decodeCursor(s: string): Cursor {
  try {
    const raw = JSON.parse(atob(s.replace(/-/g, "+").replace(/_/g, "/"))) as Partial<Cursor>;
    if ((raw.m === "list" || raw.m === "events") && typeof raw.t0 === "number") {
      return { m: raw.m, after: typeof raw.after === "string" ? raw.after : null, t0: raw.t0 };
    }
  } catch { /* fall through */ }
  throw new ProviderError("invalid", "The saved Stripe sync position could not be read. Start a full sync.", { status: null });
}

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const int = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null);
const iso = (sec: unknown): string | null => (typeof sec === "number" ? new Date(sec * 1000).toISOString() : null);
const day = (sec: unknown): string | null => (typeof sec === "number" ? new Date(sec * 1000).toISOString().slice(0, 10) : null);
const cur = (v: unknown): string | null => (typeof v === "string" ? v.toUpperCase() : null);
const idOf = (v: unknown): string | null => (typeof v === "string" ? v : isObj(v) ? str(v.id) : null);

function setIf(f: Record<string, FieldValue>, k: string, v: FieldValue | undefined): void {
  if (v !== null && v !== undefined) f[k] = v;
}

function mapCustomer(o: Obj): NeutralRecord {
  const f: Record<string, FieldValue> = {};
  setIf(f, "name", str(o.name));
  setIf(f, "email", str(o.email));
  setIf(f, "phone", str(o.phone));
  setIf(f, "currency", cur(o.currency));
  setIf(f, "notes", str(o.description));
  const a = isObj(o.address) ? o.address : null;
  if (a) {
    const line = [str(a.line1), str(a.line2)].filter(Boolean).join(", ");
    setIf(f, "address", line || null);
    setIf(f, "city", str(a.city));
    setIf(f, "region", str(a.state));
    setIf(f, "postal_code", str(a.postal_code));
    setIf(f, "country", str(a.country));
  }
  return { kind: "customer", externalId: String(o.id), updatedAt: null, deleted: o.deleted === true || undefined, fields: f };
}

function mapLine(l: Obj): NeutralLine {
  const price = isObj(l.price) ? l.price : null;
  const taxes = Array.isArray(l.tax_amounts) ? l.tax_amounts : [];
  const tax = taxes.reduce<number>((s, t) => s + (isObj(t) ? int(t.amount) ?? 0 : 0), 0);
  return {
    description: str(l.description),
    quantity: typeof l.quantity === "number" ? l.quantity : null,
    unitAmountCents: price ? int(price.unit_amount) : null,
    amountCents: int(l.amount) ?? 0,
    itemExternalId: price ? idOf(price.product) ?? str(price.id) : null,
    taxCents: taxes.length ? tax : null,
  };
}

const INVOICE_STATUS: Record<string, string> = { draft: "draft", open: "open", paid: "paid", void: "void", uncollectible: "void" };

function mapInvoice(o: Obj, lines: Obj[]): NeutralRecord {
  const f: Record<string, FieldValue> = {};
  setIf(f, "number", str(o.number));
  setIf(f, "counterparty_external_id", idOf(o.customer));
  setIf(f, "counterparty_name", str(o.customer_name));
  setIf(f, "issue_date", day(o.effective_at ?? o.created));
  setIf(f, "due_date", day(o.due_date));
  setIf(f, "currency", cur(o.currency));
  setIf(f, "subtotal_cents", int(o.subtotal));
  setIf(f, "tax_cents", int(o.tax));
  setIf(f, "total_cents", int(o.total));
  setIf(f, "balance_cents", int(o.amount_remaining));
  setIf(f, "status", INVOICE_STATUS[String(o.status)] ?? null);
  return { kind: "invoice", externalId: String(o.id), updatedAt: null, deleted: o.deleted === true || undefined, fields: f, lines: lines.map(mapLine) };
}

function mapCharge(o: Obj): NeutralRecord {
  const f: Record<string, FieldValue> = {};
  setIf(f, "amount_cents", int(o.amount));
  setIf(f, "currency", cur(o.currency));
  setIf(f, "date", day(o.created));
  const pmd = isObj(o.payment_method_details) ? o.payment_method_details : null;
  setIf(f, "method", pmd ? str(pmd.type) : null);
  setIf(f, "counterparty_external_id", idOf(o.customer));
  const inv = idOf(o.invoice);
  f.applied_to = inv ? [inv] : [];
  setIf(f, "status", str(o.status));
  setIf(f, "refunded_cents", int(o.amount_refunded));
  return { kind: "payment", externalId: String(o.id), updatedAt: null, fields: f };
}

function mapSubscription(o: Obj): NeutralRecord {
  const f: Record<string, FieldValue> = {};
  setIf(f, "customer_external_id", idOf(o.customer));
  setIf(f, "status", str(o.status));
  const items = isObj(o.items) && Array.isArray(o.items.data) ? (o.items.data as unknown[]).filter(isObj) : [];
  const first = items[0];
  const firstPrice = first && isObj(first.price) ? first.price : null;
  if (firstPrice) {
    setIf(f, "plan_name", str(firstPrice.nickname) ?? idOf(firstPrice.product));
    setIf(f, "currency", cur(firstPrice.currency));
    const rec = isObj(firstPrice.recurring) ? firstPrice.recurring : null;
    setIf(f, "interval", rec ? str(rec.interval) : null);
  }
  let total = 0;
  for (const it of items) {
    const p = isObj(it.price) ? it.price : null;
    total += (p ? int(p.unit_amount) ?? 0 : 0) * (typeof it.quantity === "number" ? it.quantity : 1);
  }
  if (items.length) f.amount_cents = total;
  // 2024-06-20 has current_period_end on the subscription; basil versions moved it to each item.
  setIf(f, "current_period_end", iso(o.current_period_end ?? (first ? first.current_period_end : undefined)));
  return { kind: "subscription", externalId: String(o.id), updatedAt: null, fields: f };
}

function mapProduct(o: Obj): NeutralRecord {
  const f: Record<string, FieldValue> = {};
  setIf(f, "name", str(o.name));
  setIf(f, "description", str(o.description));
  const p = isObj(o.default_price) ? o.default_price : null;
  if (p) {
    setIf(f, "unit_price_cents", int(p.unit_amount));
    setIf(f, "currency", cur(p.currency));
  }
  if (typeof o.active === "boolean") f.active = o.active;
  return { kind: "product", externalId: String(o.id), updatedAt: null, deleted: o.deleted === true || undefined, fields: f };
}

function clean(r: NeutralRecord): NeutralRecord {
  if (r.deleted === undefined) delete r.deleted;
  return r;
}

function formEncode(params: [string, string][]): string {
  return params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
}

export const createStripeClient = ((auth: ProviderAuth, http: HttpFn, opts?: { baseUrl?: string }): ProviderClient & ProviderWriter => {
  const base = (opts?.baseUrl ?? "https://api.stripe.com").replace(/\/$/, "");
  const key = auth.kind === "api_key" ? auth.apiKey : auth.kind === "oauth2" ? auth.accessToken : null;
  const connectAccount = auth.kind === "api_key" ? auth.accountId : undefined;
  const sandbox = key !== null && /^(sk|rk)_test_/.test(key);

  async function call(method: "GET" | "POST", path: string, params: [string, string][], idempotencyKey?: string): Promise<Obj> {
    if (!key) throw new ProviderError("auth", plainMessage("auth", NAME), { status: null });
    const headers: Record<string, string> = { authorization: `Bearer ${key}`, "stripe-version": STRIPE_API_VERSION };
    if (connectAccount) headers["stripe-account"] = connectAccount;
    let url = base + path;
    let body: string | undefined;
    if (method === "GET") {
      if (params.length) url += "?" + formEncode(params);
    } else {
      headers["content-type"] = "application/x-www-form-urlencoded";
      if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
      body = formEncode(params);
    }
    let res: Response;
    try {
      res = await http(new Request(url, { method, headers, body }));
    } catch {
      throw new ProviderError("unavailable", plainMessage("unavailable", NAME), { status: null });
    }
    if (res.ok) {
      try { return (await res.json()) as Obj; } catch {
        throw new ProviderError("unknown", plainMessage("unknown", NAME), { status: res.status });
      }
    }
    const err = classifyHttpError(NAME, res.status, res.headers);
    let type = "", code = "";
    try {
      const b = (await res.json()) as Obj;
      if (isObj(b.error)) { type = String(b.error.type ?? ""); code = String(b.error.code ?? ""); }
    } catch { /* body only used for classification */ }
    if (code === "resource_missing") throw new ProviderError("not_found", plainMessage("not_found", NAME), { status: res.status });
    if (res.status === 400 && code === "rate_limit") throw new ProviderError("rate_limited", plainMessage("rate_limited", NAME), { status: res.status, retryAfterSeconds: err.retryAfterSeconds ?? 30 });
    if (type === "authentication_error" && err.code !== "auth") throw new ProviderError("auth", plainMessage("auth", NAME), { status: res.status });
    throw err;
  }

  async function fullLines(inv: Obj): Promise<Obj[]> {
    const embedded = isObj(inv.lines) ? inv.lines : null;
    const lines = embedded && Array.isArray(embedded.data) ? (embedded.data as unknown[]).filter(isObj) : [];
    if (!embedded || embedded.has_more !== true || typeof inv.id !== "string") return lines;
    let after = lines.length ? String(lines[lines.length - 1]!.id) : null;
    for (let guard = 0; guard < 1000; guard++) {
      const p: [string, string][] = [["limit", "100"]];
      if (after) p.push(["starting_after", after]);
      const page = await call("GET", `/v1/invoices/${encodeURIComponent(inv.id)}/lines`, p);
      const data = Array.isArray(page.data) ? (page.data as unknown[]).filter(isObj) : [];
      lines.push(...data);
      if (page.has_more !== true || data.length === 0) break;
      after = String(data[data.length - 1]!.id);
    }
    return lines;
  }

  async function mapObject(kind: StripeKind, o: Obj): Promise<NeutralRecord> {
    switch (kind) {
      case "customer": return clean(mapCustomer(o));
      case "invoice": return clean(mapInvoice(o, o.deleted === true ? [] : await fullLines(o)));
      case "payment": return clean(mapCharge(o));
      case "subscription": return clean(mapSubscription(o));
      case "product": return clean(mapProduct(o));
    }
  }

  async function fetchPage(req: PageRequest): Promise<PageResult> {
    if (!(KINDS as readonly string[]).includes(req.kind)) {
      throw new ProviderError("invalid", `Stripe does not provide ${req.kind} records.`, { status: null });
    }
    const kind = req.kind as StripeKind;
    const spec = SPECS[kind];
    const limit = String(Math.max(1, Math.min(100, Math.floor(req.pageSize) || 10)));
    const nowSec = Math.floor(Date.now() / 1000);
    const c: Cursor = req.cursor ? decodeCursor(req.cursor) : (() => {
      const sinceSec = req.since ? Math.floor(Date.parse(req.since) / 1000) : NaN;
      const useEvents = Number.isFinite(sinceSec) && nowSec - sinceSec < EVENT_RETENTION_SECONDS;
      return { m: useEvents ? "events" : "list", after: null, t0: nowSec } as Cursor;
    })();

    if (c.m === "list") {
      const p: [string, string][] = [["limit", limit], ...spec.extra];
      if (c.after) p.push(["starting_after", c.after]);
      const page = await call("GET", spec.path, p);
      const data = Array.isArray(page.data) ? (page.data as unknown[]).filter(isObj) : [];
      const records: NeutralRecord[] = [];
      for (const o of data) records.push(await mapObject(kind, o));
      const more = page.has_more === true && data.length > 0;
      return more
        ? { records, nextCursor: encodeCursor({ m: "list", after: String(data[data.length - 1]!.id), t0: c.t0 }) }
        : { records, nextCursor: null, watermark: new Date(c.t0 * 1000).toISOString() };
    }

    const sinceSec = req.since ? Math.floor(Date.parse(req.since) / 1000) : 0;
    const p: [string, string][] = [["limit", limit], ["type", spec.eventType], ["created[gte]", String(sinceSec)]];
    if (c.after) p.push(["starting_after", c.after]);
    const page = await call("GET", "/v1/events", p);
    const events = Array.isArray(page.data) ? (page.data as unknown[]).filter(isObj) : [];
    // Events only say WHICH objects changed; snapshots in older events would overwrite newer state when pages
    // are applied in order, so the current object is retrieved instead (same result whichever page it lands on).
    const seen = new Set<string>();
    const records: NeutralRecord[] = [];
    for (const ev of events) {
      const obj = isObj(ev.data) && isObj(ev.data.object) ? ev.data.object : null;
      if (!obj || obj.object !== spec.objectName || typeof obj.id !== "string" || seen.has(obj.id)) continue;
      seen.add(obj.id);
      let current: Obj;
      try {
        current = await call("GET", `${spec.path}/${encodeURIComponent(obj.id)}`, kind === "product" ? [["expand[]", "default_price"]] : []);
      } catch (e) {
        if (!(e instanceof ProviderError && e.code === "not_found")) throw e;
        current = { ...obj, deleted: true };
      }
      if (String(ev.type ?? "").endsWith(".deleted") && kind !== "subscription") current = { ...current, deleted: true };
      const r = await mapObject(kind, current);
      r.updatedAt = iso(ev.created);
      records.push(r);
    }
    const more = page.has_more === true && events.length > 0;
    return more
      ? { records, nextCursor: encodeCursor({ m: "events", after: String(events[events.length - 1]!.id), t0: c.t0 }) }
      : { records, nextCursor: null, watermark: new Date(c.t0 * 1000).toISOString() };
  }

  return {
    provider: "stripe",
    name: NAME,
    kinds: KINDS,
    async testConnection() {
      const acct = await call("GET", "/v1/account", []);
      const settings = isObj(acct.settings) && isObj(acct.settings.dashboard) ? acct.settings.dashboard : null;
      const profile = isObj(acct.business_profile) ? acct.business_profile : null;
      const label = (settings && str(settings.display_name)) ?? (profile && str(profile.name)) ?? str(acct.email) ?? String(acct.id ?? "Stripe account");
      return { account: sandbox ? `${label} (sandbox)` : label, sandbox, accountId: str(acct.id) ?? null };
    },
    fetchPage,
    /** Creates (or, with externalId, updates) a Stripe customer. idempotencyKey -> Idempotency-Key header. */
    async push(record, idempotencyKey) {
      if (record.kind !== "customer" && record.kind !== "contact" && record.kind !== "company") {
        throw new ProviderError("invalid", `Stripe cannot receive ${record.kind} records from One yet.`, { status: null });
      }
      const f = record.fields;
      const s = (k: string): string | null => (typeof f[k] === "string" && f[k] !== "" ? (f[k] as string) : null);
      const p: [string, string][] = [];
      const name = s("name") ?? s("full_name") ?? ([s("first_name"), s("last_name")].filter(Boolean).join(" ") || null);
      if (name) p.push(["name", name]);
      for (const [k, sk] of [["email", "email"], ["phone", "phone"], ["notes", "description"]] as const) {
        const v = s(k); if (v) p.push([sk, v]);
      }
      for (const [k, sk] of [["address", "line1"], ["city", "city"], ["region", "state"], ["postal_code", "postal_code"], ["country", "country"]] as const) {
        const v = s(k); if (v) p.push([`address[${sk}]`, v]);
      }
      const path = record.externalId ? `/v1/customers/${encodeURIComponent(record.externalId)}` : "/v1/customers";
      const out = await call("POST", path, p, idempotencyKey);
      return { externalId: String(out.id) };
    },
  };
}) satisfies ClientFactory;

export const stripeClientFactory: ClientFactory = createStripeClient;
