/**
 * In-process mock of the Xero Accounting API 2.0, built from Xero's published reference
 * (developer.xero.com > Accounting API: Contacts, Invoices, Payments, Accounts, Items, Organisation; "Requests and
 * responses" for paging / If-Modified-Since / date formats; OAuth 2.0 limits page for 429 + Retry-After;
 * Idempotent requests page). Seed data is synthetic.
 *
 * Mirrors: base https://api.xero.com/api.xro/2.0/...; Bearer + xero-tenant-id (missing/unknown tenant -> 403);
 * Accept: application/json required (otherwise XML, which the client must not receive); response envelope
 * {Id, Status, ProviderName, DateTimeUTC, <Collection>: [...]}; MS-JSON dates "/Date(ms+0000)/" plus DateString;
 * page=N (+ pageSize, max 1000) on Contacts/Invoices/Payments with a `pagination` block; no paging on
 * Accounts/Items; If-Modified-Since "YYYY-MM-DDTHH:mm:ss" UTC; Contacts hide ARCHIVED unless includeArchived=true;
 * where=Type=="ACCREC"; 401 problem+json {Title:"Unauthorized", Detail:"AuthenticationUnsuccessful"};
 * 429 with Retry-After + X-Rate-Limit-Problem; POST create/update with Idempotency-Key replay.
 *
 * Unsure (check against a demo company): whether pageSize is honoured on Contacts and Payments as on Invoices,
 * and whether the `pagination` block is returned on all three (the client falls back to "full page = more");
 * whether DELETED/VOIDED invoices come back on plain GET Invoices without a Statuses filter; whether line items
 * carry AccountID and an Item {ItemID} object or only AccountCode/ItemCode; whether If-Modified-Since is
 * inclusive (mock: >=); whether LineAmount is tax-exclusive on all invoices (it follows LineAmountTypes);
 * whether IsDemoCompany is present on Organisation for every tenant; exact 403 body for a bad tenant id.
 */
import { json, type MockServer } from "../types.ts";
import { XERO_BASE } from "./client.ts";

type J = Record<string, unknown>;

export const XERO_MOCK_TOKEN = "xero-mock-access-token-91fa";
export const XERO_MOCK_TENANT = "a3f1c2d4-5b6e-4f70-8a91-b2c3d4e5f607";

const msDate = (ms: number) => `/Date(${ms}+0000)/`;
const T0 = Date.parse("2026-01-01T10:00:00Z");
const day = 86_400_000;
const uuid = (prefix: string, n: number) => `${prefix.padEnd(8, "0")}-0000-4000-8000-${String(n).padStart(12, "0")}`;
const dateOnly = (ymd: string) => ({ ms: msDate(Date.parse(`${ymd}T00:00:00Z`)), s: `${ymd}T00:00:00` });

function seed() {
  const contactSpecs: [string, boolean, boolean, string][] = [
    ["Harbor Lane Bakery", true, false, "ACTIVE"], ["Northfield Dental", true, false, "ACTIVE"],
    ["Pine & Pixel Studio", true, true, "ACTIVE"], ["Acorn Paper Supply", false, true, "ACTIVE"],
    ["Quarry Road Cycles", true, false, "ARCHIVED"], ["Fresh Lead Co", false, false, "ACTIVE"],
    ["Delta Freight Co", false, true, "ACTIVE"], ["Bluewater Tutors", true, false, "ACTIVE"],
  ];
  const Contacts: J[] = contactSpecs.map(([name, cust, supp, status], i) => ({
    ContactID: uuid("c", i + 1), ContactStatus: status, Name: name, EmailAddress: `accounts${i + 1}@example.com`,
    TaxNumber: i === 0 ? "GST-123456" : undefined, DefaultCurrency: "NZD", IsCustomer: cust, IsSupplier: supp,
    Addresses: [{ AddressType: "STREET" }, { AddressType: "POBOX", AddressLine1: `${20 + i} Queen St`, City: "Auckland", Region: "Auckland", PostalCode: "1010", Country: "New Zealand" }],
    Phones: [{ PhoneType: "DDI" }, { PhoneType: "DEFAULT", PhoneCountryCode: "64", PhoneAreaCode: "9", PhoneNumber: `555 01${i}${i}` }, { PhoneType: "MOBILE" }],
    UpdatedDateUTC: msDate(T0 + i * day), HasAttachments: false,
  }));
  const Accounts: J[] = [
    ["090", "Business Bank Account", "BANK", "ASSET", "ACTIVE"], ["200", "Sales", "REVENUE", "REVENUE", "ACTIVE"],
    ["310", "Cost of Goods Sold", "DIRECTCOSTS", "EXPENSE", "ACTIVE"], ["800", "Accounts Payable", "CURRLIAB", "LIABILITY", "ACTIVE"],
    ["429", "General Expenses", "EXPENSE", "EXPENSE", "ARCHIVED"],
  ].map(([Code, Name, Type, Class, Status], i) => ({
    AccountID: uuid("a", i + 1), Code, Name, Type, Class, Status, TaxType: "OUTPUT2", ...(Code === "800" ? { SystemAccount: "CREDITORS" } : {}), CurrencyCode: Type === "BANK" ? "NZD" : undefined,
    EnablePaymentsToAccount: false, UpdatedDateUTC: msDate(T0 + i * day),
  }));
  const Items: J[] = [
    { Code: "DSN-HR", Name: "Design hour", Description: "Design work, per hour", SalesDetails: { UnitPrice: 85.0, AccountCode: "200" } },
    { Code: "CARD-500", Name: "Printed cards (box)", SalesDetails: { UnitPrice: 42.5, AccountCode: "200" }, PurchaseDetails: { UnitPrice: 20 } },
    { Code: "PAPER", Name: "Paper ream", IsSold: false, PurchaseDetails: { UnitPrice: 6.25 } },
  ].map((it, i) => ({ ItemID: uuid("e", i + 1), IsSold: true, IsPurchased: true, UpdatedDateUTC: msDate(T0 + i * day), ...it }));

  const Invoices: J[] = [];
  const statuses = ["AUTHORISED", "PAID", "DRAFT", "AUTHORISED", "VOIDED", "DELETED", "AUTHORISED"];
  statuses.forEach((Status, i) => {
    const qty = i + 1;
    const l1 = Number((qty * 85).toFixed(2));
    const tax = Number(((l1 + 42.5) * 0.15).toFixed(2));
    const sub = Number((l1 + 42.5).toFixed(2));
    const total = Number((sub + tax).toFixed(2));
    const d = dateOnly(`2026-01-${String(5 + i).padStart(2, "0")}`);
    const due = dateOnly(`2026-02-${String(4 + i).padStart(2, "0")}`);
    const c = Contacts[[0, 1, 2, 7][i % 4] ?? 0] as J;
    Invoices.push({
      Type: "ACCREC", InvoiceID: uuid("1", i + 1), InvoiceNumber: `INV-${String(i + 1).padStart(4, "0")}`, Reference: "",
      Contact: { ContactID: c.ContactID, Name: c.Name }, Date: d.ms, DateString: d.s, DueDate: due.ms, DueDateString: due.s,
      Status, LineAmountTypes: "Exclusive", CurrencyCode: "NZD", CurrencyRate: 1,
      LineItems: [
        { LineItemID: uuid("f", i * 2 + 1), Description: "Brand refresh", Quantity: qty, UnitAmount: 85, ItemCode: "DSN-HR", Item: { ItemID: uuid("e", 1), Name: "Design hour", Code: "DSN-HR" }, AccountCode: "200", AccountID: uuid("a", 2), TaxType: "OUTPUT2", TaxAmount: Number((l1 * 0.15).toFixed(2)), LineAmount: l1 },
        { LineItemID: uuid("f", i * 2 + 2), Description: "Printed cards (box)", Quantity: 1, UnitAmount: 42.5, ItemCode: "CARD-500", Item: { ItemID: uuid("e", 2), Name: "Printed cards (box)", Code: "CARD-500" }, AccountCode: "200", AccountID: uuid("a", 2), TaxType: "OUTPUT2", TaxAmount: 6.38, LineAmount: 42.5 },
      ],
      SubTotal: sub, TotalTax: tax, Total: total,
      AmountDue: Status === "PAID" || Status === "VOIDED" || Status === "DELETED" ? 0 : total,
      AmountPaid: Status === "PAID" ? total : 0, UpdatedDateUTC: msDate(T0 + i * day + 3_600_000),
    });
  });
  [0, 1, 2].forEach((i) => {
    const c = Contacts[[3, 6, 2][i] ?? 3] as J;
    const d = dateOnly(`2026-01-${String(10 + i).padStart(2, "0")}`);
    Invoices.push({
      Type: "ACCPAY", InvoiceID: uuid("2", i + 1), InvoiceNumber: `B-${300 + i}`, Contact: { ContactID: c.ContactID, Name: c.Name },
      Date: d.ms, DateString: d.s, DueDate: d.ms, DueDateString: d.s, Status: i === 0 ? "PAID" : "AUTHORISED", LineAmountTypes: "Exclusive", CurrencyCode: "NZD",
      LineItems: [{ LineItemID: uuid("b", i + 1), Description: "Supplies", Quantity: 1, UnitAmount: 150 + i, AccountCode: "310", AccountID: uuid("a", 3), TaxAmount: 0, LineAmount: 150 + i }],
      SubTotal: 150 + i, TotalTax: 0, Total: 150 + i, AmountDue: i === 0 ? 0 : 150 + i, UpdatedDateUTC: msDate(T0 + i * day),
    });
  });
  const Payments: J[] = [0, 1, 2].map((i) => {
    const inv = Invoices[i] as J;
    return {
      PaymentID: uuid("9", i + 1), Date: dateOnly(`2026-01-${20 + i}`).ms, Amount: 100 + i, Reference: "", CurrencyRate: 1,
      PaymentType: "ACCRECPAYMENT", Status: i === 2 ? "DELETED" : "AUTHORISED", IsReconciled: false, UpdatedDateUTC: msDate(T0 + i * day),
      Account: { AccountID: uuid("a", 1), Code: "090" },
      Invoice: { Type: "ACCREC", InvoiceID: inv.InvoiceID, InvoiceNumber: inv.InvoiceNumber, CurrencyCode: "NZD", Contact: { ContactID: (inv.Contact as J).ContactID, Name: (inv.Contact as J).Name } },
    };
  });
  // GET /TaxRates: not paged, no If-Modified-Since. Lines name a rate by TaxType.
  const TaxRates: J[] = [
    { Name: "15% GST on Income", TaxType: "OUTPUT2", ReportTaxType: "OUTPUT", CanApplyToRevenue: true, DisplayTaxRate: 15, EffectiveRate: 15, Status: "ACTIVE", TaxComponents: [{ Name: "GST", Rate: 15, IsCompound: false, IsNonRecoverable: false }] },
    { Name: "15% GST on Expenses", TaxType: "INPUT2", ReportTaxType: "INPUT", CanApplyToExpenses: true, DisplayTaxRate: 15, EffectiveRate: 15, Status: "ACTIVE", TaxComponents: [{ Name: "GST", Rate: 15, IsCompound: false, IsNonRecoverable: false }] },
    { Name: "No GST", TaxType: "NONE", ReportTaxType: "NONE", DisplayTaxRate: 0, EffectiveRate: 0, Status: "ACTIVE", TaxComponents: [{ Name: "GST", Rate: 0, IsCompound: false, IsNonRecoverable: false }] },
    { Name: "Old 12.5% GST", TaxType: "TAX001", ReportTaxType: "OUTPUT", DisplayTaxRate: 12.5, EffectiveRate: 12.5, Status: "ARCHIVED", TaxComponents: [{ Name: "GST", Rate: 12.5, IsCompound: false, IsNonRecoverable: false }] },
  ].map((t) => ({ ...t, UpdatedDateUTC: msDate(T0) }));
  return { Contacts, Invoices, Payments, Accounts, Items, TaxRates };
}

export type XeroDb = ReturnType<typeof seed>;

export interface XeroMock extends MockServer {
  readonly token: string;
  readonly tenantId: string;
  readonly db: XeroDb;
  /** Non-secret headers seen per request (tenant, If-Modified-Since, Accept, Idempotency-Key); never Authorization. */
  readonly headers: Record<string, string>[];
  touch(collection: keyof XeroDb, id: string, atIso: string, patch?: J): void;
}

const PAGED = new Set(["Contacts", "Invoices", "Payments"]);
const ID_KEY: Record<keyof XeroDb, string> = { Contacts: "ContactID", Invoices: "InvoiceID", Payments: "PaymentID", Accounts: "AccountID", Items: "ItemID", TaxRates: "TaxType" };

function envelope(key: string, rows: J[], extra: J = {}): Response {
  return json(200, { Id: crypto.randomUUID(), Status: "OK", ProviderName: "One", DateTimeUTC: msDate(Date.now()), ...extra, [key]: rows });
}
const problem = (status: number, title: string, detail: string) =>
  new Response(JSON.stringify({ Type: null, Title: title, Status: status, Detail: detail, Instance: crypto.randomUUID(), Extensions: {} }), { status, headers: { "content-type": "application/problem+json" } });
const validation = (msg: string) => json(400, { ErrorNumber: 10, Type: "ValidationException", Message: "A validation exception occurred", Elements: [{ ValidationErrors: [{ Message: msg }] }] });
const updatedMs = (r: J) => { const m = /\/Date\((-?\d+)/.exec(String(r.UpdatedDateUTC)); return m ? Number(m[1]) : 0; };

export function createMock(): XeroMock {
  const db = seed();
  const calls: MockServer["calls"] = [];
  const headers: Record<string, string>[] = [];
  const failures: { status: number; retryAfter: number | undefined }[] = [];
  const idem = new Map<string, J>();
  let seq = 1;

  function list(key: keyof XeroDb, url: URL, req: Request): Response {
    let rows: J[] = [...db[key]];
    const ims = key === "TaxRates" ? null : req.headers.get("if-modified-since");
    if (ims) {
      const t = Date.parse(/[zZ]|[+-]\d{2}:\d{2}$/.test(ims) ? ims : `${ims}Z`);
      if (Number.isNaN(t)) return validation("Invalid If-Modified-Since header");
      rows = rows.filter((r) => updatedMs(r) >= t);
    }
    if (key === "Contacts" && url.searchParams.get("includeArchived") !== "true") rows = rows.filter((r) => r.ContactStatus !== "ARCHIVED");
    const where = url.searchParams.get("where");
    if (where) {
      const m = /^\s*Type\s*==\s*"(ACCREC|ACCPAY)"\s*$/.exec(where);
      if (!m) return validation("Unsupported where clause");
      rows = rows.filter((r) => r.Type === m[1]);
    }
    const pageParam = url.searchParams.get("page");
    if (!PAGED.has(key) || pageParam === null) return envelope(key, rows);
    const page = Math.max(1, Number(pageParam) || 1);
    const size = Math.min(1000, Math.max(1, Number(url.searchParams.get("pageSize") ?? 100) || 100));
    const slice = rows.slice((page - 1) * size, page * size);
    return envelope(key, slice, { pagination: { page, pageSize: size, pageCount: Math.max(1, Math.ceil(rows.length / size)), itemCount: rows.length } });
  }

  async function upsert(key: "Contacts" | "Invoices", req: Request): Promise<Response> {
    const ik = req.headers.get("idempotency-key");
    if (ik && idem.has(`${key}:${ik}`)) return json(200, idem.get(`${key}:${ik}`));
    let body: J;
    try { body = (await req.json()) as J; } catch { return validation("Request body is not valid JSON"); }
    const items = Array.isArray(body[key]) ? (body[key] as J[]) : [];
    if (!items.length) return validation(`No ${key} supplied`);
    const idKey = ID_KEY[key];
    const out: J[] = [];
    for (const it of items) {
      const now = msDate(Date.now());
      const existing = it[idKey] ? db[key].find((r) => r[idKey] === it[idKey]) : undefined;
      if (it[idKey] && !existing) return problem(404, "NotFound", "The resource you're looking for cannot be found");
      if (existing) { Object.assign(existing, it, { UpdatedDateUTC: now }); out.push(existing); continue; }
      if (key === "Contacts" && !it.Name) return validation("The contact name must be specified.");
      if (key === "Invoices" && !(it.Contact as J | undefined)?.ContactID) return validation("A Contact must be specified for this type of transaction");
      const row: J = { ...it, [idKey]: uuid("d", seq++), UpdatedDateUTC: now };
      if (key === "Contacts") row.ContactStatus = "ACTIVE";
      db[key].push(row);
      out.push(row);
    }
    const res = { Id: crypto.randomUUID(), Status: "OK", ProviderName: "One", DateTimeUTC: msDate(Date.now()), [key]: out };
    if (ik) idem.set(`${key}:${ik}`, res);
    return json(200, res);
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => { query[k] = v; });
    calls.push({ method: req.method, path: url.pathname, query });
    const seen: Record<string, string> = {};
    for (const h of ["xero-tenant-id", "if-modified-since", "accept", "idempotency-key", "content-type"]) { const v = req.headers.get(h); if (v !== null) seen[h] = v; }
    headers.push(seen);

    const f = failures.shift();
    if (f) {
      if (f.status === 429) return new Response("", { status: 429, headers: { "retry-after": String(f.retryAfter ?? 60), "x-rate-limit-problem": "minute" } });
      if (f.status === 401) return problem(401, "Unauthorized", "AuthenticationUnsuccessful");
      return new Response(f.status >= 500 ? "Service Unavailable" : "", { status: f.status, headers: f.retryAfter !== undefined ? { "retry-after": String(f.retryAfter) } : {} });
    }
    if (req.headers.get("authorization") !== `Bearer ${XERO_MOCK_TOKEN}`) return problem(401, "Unauthorized", "AuthenticationUnsuccessful");
    if (req.headers.get("xero-tenant-id") !== XERO_MOCK_TENANT) return problem(403, "Forbidden", "AuthenticationUnsuccessful");
    if (!(req.headers.get("accept") ?? "").includes("application/json")) {
      return new Response("<Response><Status>OK</Status></Response>", { status: 200, headers: { "content-type": "text/xml; charset=utf-8" } });
    }
    const m = /^\/api\.xro\/2\.0\/(\w+)$/.exec(url.pathname);
    const res = m?.[1];
    if (req.method === "GET" && res === "Organisation") {
      return envelope("Organisations", [{ OrganisationID: "b7e1d2c3-0000-4000-8000-000000000001", Name: "Demo Company (NZ)", LegalName: "Demo Company (NZ)", IsDemoCompany: true, BaseCurrency: "NZD", CountryCode: "NZ", OrganisationType: "COMPANY", OrganisationStatus: "ACTIVE" }]);
    }
    if (req.method === "GET" && res && res in db) return list(res as keyof XeroDb, url, req);
    if ((req.method === "POST" || req.method === "PUT") && (res === "Contacts" || res === "Invoices")) return upsert(res, req);
    return problem(404, "NotFound", "The resource you're looking for cannot be found");
  }

  return {
    baseUrl: XERO_BASE,
    token: XERO_MOCK_TOKEN,
    tenantId: XERO_MOCK_TENANT,
    db,
    calls,
    headers,
    handle,
    failNext(status, n = 1, retryAfterSeconds) {
      for (let i = 0; i < n; i++) failures.push({ status, retryAfter: retryAfterSeconds });
    },
    touch(collection, id, atIso, patch = {}) {
      const row = db[collection].find((r) => r[ID_KEY[collection]] === id);
      if (!row) throw new Error(`no ${collection} ${id}`);
      Object.assign(row, patch, { UpdatedDateUTC: msDate(Date.parse(atIso)) });
    },
  };
}
