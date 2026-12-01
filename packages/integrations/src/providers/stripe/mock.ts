/**
 * In-process Stripe mock following the Stripe API reference (https://docs.stripe.com/api) for
 * Stripe-Version 2024-06-20:
 *  - Auth: `Authorization: Bearer sk_test_...` (401 invalid_request_error otherwise; real Stripe echoes a masked
 *    key in the message, mirrored here so tests prove the client never repeats it).
 *  - Lists: { object:"list", url, has_more, data } newest first; limit 1..100 (default 10); starting_after /
 *    ending_before cursors; created[gt|gte|lt|lte]; expand[]; unknown params -> 400 parameter_unknown.
 *  - /v1/subscriptions omits canceled unless status=all; /v1/customers omits deleted customers.
 *  - GET /v1/<objects>/{id}: deleted customers/products return { id, object, deleted:true }; others 404.
 *  - Invoices embed the first 10 lines with has_more, full list at /v1/invoices/{id}/lines.
 *  - /v1/events?type=<name or prefix.*>&created[gte]; events carry data.object snapshots.
 *  - Errors: { error: { type, code?, message, param? } }; 429 code rate_limit.
 *  - POST /v1/customers form-encoded, Idempotency-Key replay returns the first response.
 * Unsure / check against a sandbox: whether 429 includes Retry-After (mock only sends it when asked);
 * exact 401 body for a missing vs. wrong key; `invoice.tax` and `charge.invoice` exist in 2024-06-20 but were
 * removed/moved in 2025 "basil" versions (total_taxes, InvoicePayment); events retention is 30 days;
 * whether /v1/products without `active` returns archived products (assumed yes).
 * Seed data is synthetic.
 */
import { json, type MockServer } from "../types.ts";

type Obj = Record<string, unknown>;
export type StripeCollection = "customer" | "invoice" | "charge" | "subscription" | "product" | "price";

export interface StripeMock extends MockServer {
  readonly secretKey: string;
  /** Live (non-deleted) objects per collection, oldest first. */
  readonly db: Record<StripeCollection, Obj[]>;
  /** Per request: auth scheme, Stripe-Version, Idempotency-Key and form body (never the key itself). */
  readonly seen: { scheme: string | null; stripeVersion: string | null; idempotencyKey: string | null; form: Record<string, string> | null }[];
  update(collection: StripeCollection, id: string, patch: Obj): void;
  remove(collection: StripeCollection, id: string): void;
  add(collection: StripeCollection, obj: Obj): Obj;
}

const EVENT_PREFIX: Record<StripeCollection, string> = {
  customer: "customer", invoice: "invoice", charge: "charge", subscription: "customer.subscription", product: "product", price: "price",
};
const PATHS: Record<string, StripeCollection> = {
  "/v1/customers": "customer", "/v1/invoices": "invoice", "/v1/charges": "charge",
  "/v1/subscriptions": "subscription", "/v1/products": "product", "/v1/prices": "price",
};
const COMMON = ["limit", "starting_after", "ending_before", "created[gt]", "created[gte]", "created[lt]", "created[lte]", "expand[]"];
const ALLOWED: Record<string, string[]> = {
  "/v1/customers": [...COMMON, "email"],
  "/v1/invoices": [...COMMON, "customer", "status", "subscription", "collection_method"],
  "/v1/charges": [...COMMON, "customer", "payment_intent"],
  "/v1/subscriptions": [...COMMON, "customer", "price", "status"],
  "/v1/products": [...COMMON, "active", "ids[]"],
  "/v1/prices": [...COMMON, "active", "product", "currency", "type"],
  "/v1/events": [...COMMON, "type", "types[]", "delivery_success"],
  "/v1/lines": ["limit", "starting_after", "ending_before", "expand[]"],
};

const err = (status: number, type: string, message: string, extra: Obj = {}, headers: Record<string, string> = {}) =>
  json(status, { error: { type, message, ...extra } }, { "request-id": "req_mock", ...headers });

export function createMock(opts: { secretKey?: string } = {}): StripeMock {
  const secretKey = opts.secretKey ?? "sk_test_mock_key_not_real";
  const baseUrl = "https://api.stripe.test";
  const now = () => Math.floor(Date.now() / 1000);
  const t0 = now() - 90 * 86400;
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}_${String(++seq).padStart(6, "0")}MOCK`;
  const db: Record<StripeCollection, Obj[]> = { customer: [], invoice: [], charge: [], subscription: [], product: [], price: [] };
  const deleted: Obj[] = [];
  const events: Obj[] = [];
  const calls: MockServer["calls"] = [];
  const seen: StripeMock["seen"] = [];
  const idem = new Map<string, Obj>();
  let failing: { status: number; n: number; retryAfter?: number } | null = null;

  const emit = (collection: StripeCollection, verb: string, obj: Obj, at: number) => {
    events.push({ id: nextId("evt"), object: "event", api_version: "2024-06-20", created: at, type: `${EVENT_PREFIX[collection]}.${verb}`, data: { object: structuredClone(obj) }, livemode: false });
  };
  const insert = (collection: StripeCollection, obj: Obj, at: number): Obj => {
    db[collection].push(obj);
    emit(collection, "created", obj, at);
    return obj;
  };

  // ---- synthetic seed -------------------------------------------------------------------------------------
  const people = [
    ["Ada Example", "ada@example.test", "Toronto", "ON", "M5V 1A1"], ["Ben Sample", "ben@example.test", "Ottawa", "ON", "K1P 1B1"],
    ["Cleo Demo", "cleo@example.test", "Vancouver", "BC", "V6B 1C1"], ["Dev Placeholder", "dev@example.test", "Calgary", "AB", "T2P 1D1"],
    ["Eve Fixture", "eve@example.test", "Halifax", "NS", "B3H 1E1"], ["Finn Mockup", "finn@example.test", "Montreal", "QC", "H2X 1F1"],
    ["Gia Stub", "gia@example.test", "Regina", "SK", "S4P 1G1"],
  ] as const;
  people.forEach(([name, email, city, state, pc], i) => {
    insert("customer", {
      id: nextId("cus"), object: "customer", created: t0 + i * 3600, name, email, phone: `+1416555010${i}`, currency: "cad",
      description: i === 0 ? "Seed customer with notes" : null, livemode: false, metadata: {},
      address: { line1: `${100 + i} Example St`, line2: i === 1 ? "Unit 4" : null, city, state, postal_code: pc, country: "CA" },
    }, t0 + i * 3600);
  });
  const productSeed = [["Consulting hour", 15000, true], ["Setup fee", 49900, true], ["Monthly plan", 2900, true], ["Legacy add-on", 999, false]] as const;
  productSeed.forEach(([name, amount, active], i) => {
    const at = t0 + 86400 + i * 60;
    const prodId = nextId("prod");
    const price = insert("price", {
      id: nextId("price"), object: "price", created: at, product: prodId, unit_amount: amount, currency: "cad", active,
      nickname: i === 2 ? "Monthly" : null, type: i === 2 ? "recurring" : "one_time", recurring: i === 2 ? { interval: "month", interval_count: 1 } : null,
    }, at);
    insert("product", { id: prodId, object: "product", created: at, name, description: `${name} (synthetic)`, active, default_price: price.id, livemode: false }, at);
  });
  const cust = (i: number) => String(db.customer[i]!.id);
  const priceOf = (i: number) => db.price[i]!;
  const mkLine = (invId: string, i: number, price: Obj, qty: number): Obj => ({
    id: `il_${invId}_${i}`, object: "line_item", invoice: invId, description: `Line ${i + 1}`, quantity: qty,
    amount: Number(price.unit_amount) * qty, currency: "cad", price: structuredClone(price),
    tax_amounts: [{ amount: Math.round(Number(price.unit_amount) * qty * 0.13), inclusive: false, tax_rate: "txr_hst" }],
  });
  const invoiceSeed: [number, string, number, number][] = [[0, "paid", 2, 1], [1, "open", 12, 2], [2, "draft", 1, 3], [3, "void", 3, 4], [4, "uncollectible", 1, 5]];
  invoiceSeed.forEach(([ci, status, nLines, n]) => {
    const at = t0 + 2 * 86400 + n * 600;
    const id = nextId("in");
    const lines = Array.from({ length: nLines }, (_, i) => mkLine(id, i, priceOf(i % 2), 1 + (i % 3)));
    const subtotal = lines.reduce((s, l) => s + Number(l.amount), 0);
    const tax = lines.reduce((s, l) => s + Number((l.tax_amounts as Obj[])[0]!.amount), 0);
    const total = subtotal + tax;
    db.invoice.push({
      id, object: "invoice", created: at, effective_at: status === "draft" ? null : at, number: status === "draft" ? null : `MOCK-000${n}`,
      customer: cust(ci), customer_name: people[ci]![0], currency: "cad", status, due_date: at + 30 * 86400,
      subtotal, tax, total, amount_remaining: status === "paid" || status === "void" ? 0 : total, livemode: false, _lines: lines,
    });
    emit("invoice", "created", db.invoice[db.invoice.length - 1]!, at);
  });
  [[0, 0, "card", "succeeded"], [1, null, "card", "succeeded"], [2, null, "acss_debit", "succeeded"], [3, null, "card", "failed"], [0, null, "card", "succeeded"]].forEach(([ci, ii, method, status], i) => {
    const at = t0 + 3 * 86400 + i * 600;
    const inv = ii === null ? null : db.invoice[ii as number]!;
    insert("charge", {
      id: nextId("ch"), object: "charge", created: at, amount: inv ? Number(inv.total) : 1000 * (i + 1), amount_refunded: i === 4 ? 500 : 0,
      currency: "cad", customer: cust(ci as number), invoice: inv ? inv.id : null, status, paid: status === "succeeded",
      payment_method_details: { type: method }, livemode: false,
    }, at);
  });
  [[0, "active", 1], [1, "trialing", 2], [2, "past_due", 1], [5, "canceled", 1]].forEach(([ci, status, qty], i) => {
    const at = t0 + 4 * 86400 + i * 600;
    insert("subscription", {
      id: nextId("sub"), object: "subscription", created: at, customer: cust(ci as number), status, currency: "cad",
      current_period_end: at + 30 * 86400, canceled_at: status === "canceled" ? at + 100 : null,
      items: { object: "list", has_more: false, data: [{ id: nextId("si"), object: "subscription_item", quantity: qty, price: structuredClone(priceOf(2)) }] },
      livemode: false,
    }, at);
  });

  // ---- request handling -----------------------------------------------------------------------------------
  const publicInvoice = (inv: Obj): Obj => {
    const { _lines, ...rest } = inv;
    const lines = (_lines as Obj[] | undefined) ?? [];
    return { ...rest, lines: { object: "list", url: `/v1/invoices/${String(inv.id)}/lines`, has_more: lines.length > 10, total_count: lines.length, data: lines.slice(0, 10) } };
  };
  const render = (c: StripeCollection, o: Obj, expand: string[]): Obj => {
    if (c === "invoice") return publicInvoice(o);
    if (c === "product" && expand.includes("data.default_price") && typeof o.default_price === "string") {
      return { ...o, default_price: db.price.find((p) => p.id === o.default_price) ?? o.default_price };
    }
    return { ...o };
  };

  function list(url: URL, items: Obj[], allowedKey: string, listUrl: string): Response {
    const q = url.searchParams;
    for (const k of new Set(q.keys())) {
      if (!(ALLOWED[allowedKey] ?? []).includes(k)) {
        return err(400, "invalid_request_error", `Received unknown parameter: ${k}`, { code: "parameter_unknown", param: k });
      }
    }
    const limitRaw = q.get("limit");
    const limit = limitRaw === null ? 10 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return err(400, "invalid_request_error", "This value must be between 1 and 100.", { code: "parameter_invalid_integer", param: "limit" });
    }
    let rows = [...items].reverse(); // newest first
    const cmp: [string, (a: number, b: number) => boolean][] = [["gt", (a, b) => a > b], ["gte", (a, b) => a >= b], ["lt", (a, b) => a < b], ["lte", (a, b) => a <= b]];
    for (const [op, f] of cmp) {
      const v = q.get(`created[${op}]`);
      if (v !== null) rows = rows.filter((r) => f(Number(r.created), Number(v)));
    }
    const sa = q.get("starting_after");
    if (sa) {
      const i = rows.findIndex((r) => r.id === sa);
      if (i < 0) return err(400, "invalid_request_error", `No such object: '${sa}'`, { code: "resource_missing", param: "starting_after" });
      rows = rows.slice(i + 1);
    }
    const eb = q.get("ending_before");
    if (eb) {
      const i = rows.findIndex((r) => r.id === eb);
      rows = i < 0 ? [] : rows.slice(Math.max(0, i - limit), i);
    }
    return json(200, { object: "list", url: listUrl, has_more: rows.length > limit, data: rows.slice(0, limit) });
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => { query[k] = query[k] === undefined ? v : `${query[k]},${v}`; });
    calls.push({ method: req.method, path: url.pathname, query });
    const authz = req.headers.get("authorization");
    let form: Record<string, string> | null = null;
    if (req.method === "POST") {
      form = {};
      new URLSearchParams(await req.text()).forEach((v, k) => { form![k] = v; });
    }
    seen.push({ scheme: authz ? authz.split(" ")[0] ?? null : null, stripeVersion: req.headers.get("stripe-version"), idempotencyKey: req.headers.get("idempotency-key"), form });

    if (failing && failing.n > 0) {
      failing.n--;
      const { status, retryAfter } = failing;
      const h: Record<string, string> = retryAfter !== undefined ? { "retry-after": String(retryAfter) } : {};
      if (status === 429) return err(429, "invalid_request_error", "Too many requests hit the API too quickly.", { code: "rate_limit" }, h);
      if (status === 401) return err(401, "invalid_request_error", `Invalid API Key provided: ${secretKey.slice(0, 8)}****${secretKey.slice(-4)}`, {}, h);
      return err(status, "api_error", "An unknown error occurred.", {}, h);
    }
    if (!authz) return err(401, "invalid_request_error", "You did not provide an API key.");
    const [scheme, token] = authz.split(" ");
    if (scheme !== "Bearer" || token !== secretKey) {
      return err(401, "invalid_request_error", `Invalid API Key provided: ${(token ?? "").slice(0, 8)}****${(token ?? "").slice(-4)}`);
    }

    const p = url.pathname;
    if (req.method === "GET" && p === "/v1/account") {
      return json(200, { id: "acct_MOCK0001", object: "account", email: "owner@example.test", business_profile: { name: "Mock Goods Ltd" }, settings: { dashboard: { display_name: "Mock Goods" } }, country: "CA" });
    }
    if (req.method === "GET" && p === "/v1/events") {
      const type = url.searchParams.get("type");
      const types = url.searchParams.getAll("types[]");
      const match = (t: string) => (type === null ? true : type.endsWith(".*") ? t.startsWith(type.slice(0, -1)) : t === type) && (types.length === 0 || types.includes(t));
      return list(url, events.filter((e) => match(String(e.type))), "/v1/events", "/v1/events");
    }
    const lineMatch = /^\/v1\/invoices\/([^/]+)\/lines$/.exec(p);
    if (req.method === "GET" && lineMatch) {
      const inv = db.invoice.find((i) => i.id === lineMatch[1]);
      if (!inv) return err(404, "invalid_request_error", `No such invoice: '${lineMatch[1]}'`, { code: "resource_missing" });
      return list(url, [...((inv._lines as Obj[]) ?? [])].reverse(), "/v1/lines", p); // list() reverses: keep line order
    }
    const coll = PATHS[p];
    if (req.method === "GET" && coll) {
      let items = db[coll];
      if (coll === "subscription" && url.searchParams.get("status") !== "all") items = items.filter((s) => s.status !== "canceled");
      const expand = url.searchParams.getAll("expand[]");
      const res = list(url, items, p, p);
      if (!res.ok) return res;
      const body = (await res.json()) as { data: Obj[] } & Obj;
      return json(200, { ...body, data: body.data.map((o) => render(coll, o, expand)) });
    }
    const one = /^(\/v1\/[a-z_]+)\/([^/]+)$/.exec(p);
    const oneColl = one ? PATHS[one[1]!] : undefined;
    if (req.method === "GET" && one && oneColl) {
      for (const k of url.searchParams.keys()) {
        if (k !== "expand[]") return err(400, "invalid_request_error", `Received unknown parameter: ${k}`, { code: "parameter_unknown", param: k });
      }
      const o = db[oneColl].find((x) => x.id === one[2]);
      if (o) {
        const r = render(oneColl, o, url.searchParams.getAll("expand[]").map((e) => `data.${e}`));
        return json(200, r);
      }
      const gone = deleted.find((x) => x.id === one[2]);
      // Retrieving a deleted customer/product returns a stub; other deleted objects 404.
      if (gone && (oneColl === "customer" || oneColl === "product")) return json(200, { id: gone.id, object: oneColl, deleted: true });
      return err(404, "invalid_request_error", `No such ${oneColl}: '${one[2]}'`, { code: "resource_missing", param: "id" });
    }
    const custMatch = /^\/v1\/customers(?:\/([^/]+))?$/.exec(p);
    if (req.method === "POST" && custMatch) {
      const key = req.headers.get("idempotency-key");
      if (key && idem.has(key)) return json(200, idem.get(key), { "idempotent-replayed": "true" });
      const f = form ?? {};
      const address = Object.fromEntries(Object.entries(f).filter(([k]) => k.startsWith("address[")).map(([k, v]) => [k.slice(8, -1), v]));
      const fields: Obj = {};
      for (const k of ["name", "email", "phone", "description"]) if (f[k] !== undefined) fields[k] = f[k];
      if (Object.keys(address).length) fields.address = address;
      let out: Obj;
      if (custMatch[1]) {
        const c = db.customer.find((x) => x.id === custMatch[1]);
        if (!c) return err(404, "invalid_request_error", `No such customer: '${custMatch[1]}'`, { code: "resource_missing", param: "id" });
        Object.assign(c, fields);
        emit("customer", "updated", c, now());
        out = c;
      } else {
        out = insert("customer", { id: nextId("cus"), object: "customer", created: now(), livemode: false, metadata: {}, ...fields }, now());
      }
      if (key) idem.set(key, structuredClone(out));
      return json(200, out);
    }
    return err(404, "invalid_request_error", `Unrecognized request URL (${req.method}: ${p}).`);
  }

  return {
    baseUrl, handle, calls, seen, secretKey, db,
    failNext(status, n = 1, retryAfterSeconds) { failing = { status, n, retryAfter: retryAfterSeconds }; },
    update(collection, id, patch) {
      const o = db[collection].find((x) => x.id === id);
      if (!o) throw new Error(`mock: no ${collection} ${id}`);
      Object.assign(o, patch);
      emit(collection, "updated", collection === "invoice" ? publicInvoice(o) : o, now());
    },
    remove(collection, id) {
      const i = db[collection].findIndex((x) => x.id === id);
      if (i < 0) throw new Error(`mock: no ${collection} ${id}`);
      const [o] = db[collection].splice(i, 1);
      deleted.push(o!);
      const snapshot = collection === "customer" || collection === "product" ? { id, object: collection, deleted: true } : collection === "invoice" ? publicInvoice(o!) : o!;
      emit(collection, "deleted", snapshot, now());
    },
    add(collection, obj) {
      const prefix = { customer: "cus", invoice: "in", charge: "ch", subscription: "sub", product: "prod", price: "price" }[collection];
      return insert(collection, { id: nextId(prefix), object: collection, created: now(), livemode: false, ...obj }, now());
    },
  };
}
