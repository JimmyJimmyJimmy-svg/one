/**
 * In-process mock of the QuickBooks Online Accounting API v3 (minorversion 75), built from Intuit's published
 * reference (developer.intuit.com > Accounting API > Query operations / Customer / Vendor / Item / Account /
 * Invoice / Bill / Payment / CompanyInfo, and the Error handling + Throttling pages). Seed data is synthetic.
 *
 * Mirrors: base https://sandbox-quickbooks.api.intuit.com; /v3/company/{realmId}/query?query=... (GET);
 * Bearer auth; QueryResponse envelope with startPosition/maxResults (entity key absent when empty);
 * name-list entities hidden when Active=false unless the WHERE clause filters Active; STARTPOSITION is 1-based;
 * MAXRESULTS capped at 1000; MetaData.LastUpdatedTime comparisons; ?requestid= idempotent create;
 * SyncToken check on update (stale -> 400 code 5010); 401 lowercase `fault` body (AuthenticationFailed 003200);
 * 400 ValidationFault (QueryParserError 4000); 429 ThrottleExceeded (003001).
 *
 * Unsure (check against a sandbox): whether ORDERBY Id is accepted for every entity (docs examples sort by
 * names/dates); whether `Active IN (true, false)` is accepted for Account and Item as for Customer; whether 429
 * carries a Retry-After header (the mock only sends one when failNext is given a value); exact Fault wording;
 * whether a Fault can arrive on HTTP 200 for query errors; requestid max length (documented 50 chars);
 * whether TaxCode / TaxRate accept `Active IN (true, false)` (the reference lists Active as filterable for both).
 * Tax (US company, automated sales tax): lines say TaxCodeRef "TAX" / "NON"; the document names the real code in
 * TxnTaxDetail.TxnTaxCodeRef; TaxCode.SalesTaxRateList.TaxRateDetail[].TaxRateRef -> TaxRate.RateValue (percent).
 * Hard-deleted transactions only surface through the CDC endpoint, which this mock and client do not cover.
 */
import { json, type MockServer } from "../types.ts";
import { QBO_SANDBOX_BASE } from "./client.ts";

type J = Record<string, unknown>;

export const QBO_MOCK_TOKEN = "qbo-mock-access-token-7c1e";
export const QBO_MOCK_REALM = "9341453051234567";

const ENTITIES = ["Customer", "Vendor", "Item", "Account", "TaxCode", "TaxRate", "Invoice", "Bill", "Payment"] as const;
type Entity = (typeof ENTITIES)[number];
const NAME_LIST = new Set<string>(["Customer", "Vendor", "Item", "Account", "TaxCode", "TaxRate"]);

/** "2026-01-01T09:00:00-08:00" style, as QBO returns for a Pacific-time company. */
function qboStamp(ms: number): string {
  return new Date(ms - 8 * 3600_000).toISOString().replace(/\.\d{3}Z$/, "-08:00");
}
const T0 = Date.parse("2026-01-01T17:00:00Z");
const day = 86_400_000;
const meta = (i: number) => ({ CreateTime: qboStamp(T0 + i * day), LastUpdatedTime: qboStamp(T0 + i * day + 3_600_000) });

function seed(): Record<Entity, J[]> {
  const customers: J[] = [];
  const names = ["Harbor Lane Bakery", "Northfield Dental", "Pine & Pixel Studio", "Quarry Road Cycles", "Bluewater Tutors", "Copperleaf Florist", "Lantern Hill Books"];
  names.forEach((n, i) => customers.push({
    Id: String(i + 1), SyncToken: "0", DisplayName: n, CompanyName: n, Active: i !== 4,
    PrimaryEmailAddr: { Address: `billing${i + 1}@example.com` }, PrimaryPhone: { FreeFormNumber: `(555) 010-0${i}0${i}` },
    BillAddr: { Id: String(100 + i), Line1: `${10 + i} Market St`, City: "Springfield", CountrySubDivisionCode: "OR", PostalCode: "97477", Country: "USA" },
    CurrencyRef: { value: "USD", name: "United States Dollar" }, Balance: 0, Taxable: false, MetaData: meta(i),
  }));
  const vendors: J[] = ["Acorn Paper Supply", "Delta Freight Co", "Summit Utilities"].map((n, i) => ({
    Id: String(20 + i), SyncToken: "0", DisplayName: n, CompanyName: n, Active: true,
    PrimaryEmailAddr: { Address: `ap${i}@example.net` }, CurrencyRef: { value: "USD", name: "United States Dollar" }, MetaData: meta(i),
  }));
  const items: J[] = [
    { Id: "1", Name: "Services", Type: "Service", UnitPrice: 0, Active: true },
    { Id: "2", Name: "Design hour", Sku: "DSN-HR", Description: "Design work, per hour", Type: "Service", UnitPrice: 85, Active: true },
    { Id: "3", Name: "Printed cards (box)", Sku: "CARD-500", Type: "NonInventory", UnitPrice: 42.5, Active: true },
    { Id: "4", Name: "Legacy retainer", Type: "Service", UnitPrice: 1200, Active: false },
  ].map((it, i) => ({ SyncToken: "0", IncomeAccountRef: { value: "79", name: "Sales of Product Income" }, MetaData: meta(i), ...it }));
  const accounts: J[] = [
    { Id: "35", Name: "Checking", AcctNum: "1000", Classification: "Asset", AccountType: "Bank", Active: true },
    { Id: "84", Name: "Accounts Receivable (A/R)", AcctNum: "1100", Classification: "Asset", AccountType: "Accounts Receivable", Active: true },
    { Id: "33", Name: "Accounts Payable (A/P)", AcctNum: "2000", Classification: "Liability", AccountType: "Accounts Payable", Active: true },
    { Id: "79", Name: "Sales of Product Income", AcctNum: "4000", Classification: "Revenue", AccountType: "Income", Active: true },
    { Id: "4", Name: "Undeposited Funds", Classification: "Asset", AccountType: "Other Current Asset", AccountSubType: "UndepositedFunds", Active: true },
    { Id: "7", Name: "Office Expenses", AcctNum: "6100", Classification: "Expense", AccountType: "Expense", Active: false },
  ].map((a, i) => ({ SyncToken: "0", CurrencyRef: { value: "USD", name: "United States Dollar" }, MetaData: meta(i), ...a }));

  // NYC combined 8.875% = NY State 4 + NYC 4.875 (code 3). Code 2 is an inactive old rate; 4 is exempt (no rates).
  const taxRates: J[] = [
    { Id: "4", Name: "NY State", RateValue: 4, AgencyRef: { value: "1" }, Active: true },
    { Id: "5", Name: "NYC", RateValue: 4.875, AgencyRef: { value: "2" }, Active: true },
    { Id: "6", Name: "Old county", RateValue: 1.5, AgencyRef: { value: "3" }, Active: false },
  ].map((t, i) => ({ SyncToken: "0", SpecialTaxType: "NONE", DisplayType: "ReadOnly", MetaData: meta(i), ...t }));
  const taxCodes: J[] = [
    { Id: "3", Name: "NYC combined", Taxable: true, TaxGroup: true, Active: true,
      SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: "4", name: "NY State" }, TaxTypeApplicable: "TaxOnAmount", TaxOrder: 0 }, { TaxRateRef: { value: "5", name: "NYC" }, TaxTypeApplicable: "TaxOnAmount", TaxOrder: 0 }] },
      PurchaseTaxRateList: { TaxRateDetail: [] } },
    { Id: "2", Name: "Old county rate", Taxable: true, TaxGroup: true, Active: false,
      SalesTaxRateList: { TaxRateDetail: [{ TaxRateRef: { value: "6", name: "Old county" }, TaxTypeApplicable: "TaxOnAmount", TaxOrder: 0 }] }, PurchaseTaxRateList: { TaxRateDetail: [] } },
    { Id: "7", Name: "Exempt", Taxable: false, TaxGroup: false, Active: true, SalesTaxRateList: { TaxRateDetail: [] }, PurchaseTaxRateList: { TaxRateDetail: [] } },
  ].map((t, i) => ({ SyncToken: "0", Hidden: false, MetaData: meta(i), ...t }));

  const invoices: J[] = [];
  for (let i = 0; i < 7; i++) {
    const qty = i + 1;
    const amount = Number((qty * 85).toFixed(2));
    // Invoice 1002 (i=1) sells the cards tax-exempt (NON): only line 1 is taxed. QBO rounds once per document.
    const cardsTaxed = i !== 1;
    const tax = Number(((amount + (cardsTaxed ? 42.5 : 0)) * 0.08875).toFixed(2));
    const total = Number((amount + 42.5 + tax).toFixed(2));
    const voided = i === 5;
    const paid = i === 1;
    invoices.push({
      Id: String(130 + i), SyncToken: "0", DocNumber: String(1001 + i), TxnDate: `2026-01-${String(5 + i).padStart(2, "0")}`,
      DueDate: `2026-02-${String(4 + i).padStart(2, "0")}`, CurrencyRef: { value: "USD", name: "United States Dollar" },
      CustomerRef: { value: String((i % 7) + 1), name: names[i % 7] },
      Line: voided ? [{ Id: "1", LineNum: 1, Amount: 0, DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: "2", name: "Design hour" }, Qty: 0, UnitPrice: 85 } }, { Amount: 0, DetailType: "SubTotalLineDetail", SubTotalLineDetail: {} }] : [
        { Id: "1", LineNum: 1, Description: "Brand refresh", Amount: amount, DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: "2", name: "Design hour" }, Qty: qty, UnitPrice: 85, ItemAccountRef: { value: "79", name: "Sales of Product Income" }, TaxCodeRef: { value: "TAX" } } },
        { Id: "2", LineNum: 2, Amount: 42.5, DetailType: "SalesItemLineDetail", SalesItemLineDetail: { ItemRef: { value: "3", name: "Printed cards (box)" }, Qty: 1, UnitPrice: 42.5, ItemAccountRef: { value: "79", name: "Sales of Product Income" }, TaxCodeRef: { value: cardsTaxed ? "TAX" : "NON" } } },
        { Amount: Number((amount + 42.5).toFixed(2)), DetailType: "SubTotalLineDetail", SubTotalLineDetail: {} },
      ],
      TxnTaxDetail: voided ? { TotalTax: 0 } : { TxnTaxCodeRef: { value: "3" }, TotalTax: tax }, TotalAmt: voided ? 0 : total, Balance: voided || paid ? 0 : total,
      PrivateNote: voided ? "Voided" : undefined, MetaData: meta(i),
    });
  }
  const bills: J[] = [0, 1, 2].map((i) => ({
    Id: String(200 + i), SyncToken: "0", DocNumber: `B-${300 + i}`, TxnDate: `2026-01-${String(10 + i).padStart(2, "0")}`, DueDate: `2026-02-${String(10 + i).padStart(2, "0")}`,
    VendorRef: { value: String(20 + i), name: vendors[i]?.DisplayName }, CurrencyRef: { value: "USD", name: "United States Dollar" },
    Line: [{ Id: "1", Amount: 150 + i, Description: "Monthly supplies", DetailType: "AccountBasedExpenseLineDetail", AccountBasedExpenseLineDetail: { AccountRef: { value: "7", name: "Office Expenses" } } }],
    TotalAmt: 150 + i, Balance: i === 0 ? 0 : 150 + i, MetaData: meta(i),
  }));
  const payments: J[] = [0, 1, 2].map((i) => ({
    Id: String(300 + i), SyncToken: "0", TxnDate: `2026-01-${String(20 + i).padStart(2, "0")}`, TotalAmt: 100 + i,
    CustomerRef: { value: String(i + 1), name: names[i] }, CurrencyRef: { value: "USD", name: "United States Dollar" },
    PaymentMethodRef: { value: "1", name: i === 0 ? "Check" : "Credit Card" },
    // Payment 302 was deposited straight to Checking; the others sit in Undeposited Funds (no DepositToAccountRef).
    ...(i === 2 ? { DepositToAccountRef: { value: "35", name: "Checking" } } : {}),
    Line: [{ Amount: 100 + i, LinkedTxn: [{ TxnId: String(130 + i), TxnType: "Invoice" }] }], MetaData: meta(i),
  }));
  return { Customer: customers, Vendor: vendors, Item: items, Account: accounts, TaxCode: taxCodes, TaxRate: taxRates, Invoice: invoices, Bill: bills, Payment: payments };
}

function fault(status: number, type: string, code: string, message: string, detail: string, lower = false): Response {
  const time = new Date().toISOString();
  if (lower) return json(status, { fault: { error: [{ message: `message=${message}; errorCode=00${code}; statusCode=${status}`, detail, code }], type }, time });
  return json(status, { Fault: { Error: [{ Message: message, Detail: detail, code, element: "" }], type }, time });
}

export interface QboMock extends MockServer {
  readonly token: string;
  readonly realmId: string;
  readonly db: Record<Entity, J[]>;
  /** Bump LastUpdatedTime on a record (simulates an edit at the provider). Returns the new stamp. */
  touch(entity: Entity, id: string, atIso: string, patch?: J): string;
}

export function createMock(): QboMock {
  const db = seed();
  const calls: MockServer["calls"] = [];
  const failures: { status: number; retryAfter?: number }[] = [];
  const idem = new Map<string, J>();
  let nextId = 1000;

  function runQuery(sql: string): Response {
    const m = /^\s*SELECT\s+\*\s+FROM\s+(\w+)(?:\s+WHERE\s+(.+?))?(?:\s+ORDERBY\s+([\w.]+)(?:\s+(ASC|DESC))?)?(?:\s+STARTPOSITION\s+(\d+))?(?:\s+MAXRESULTS\s+(\d+))?\s*$/i.exec(sql);
    const parseErr = (d: string) => fault(400, "ValidationFault", "4000", "Error parsing query", `QueryParserError: ${d}`);
    if (!m) return parseErr("Encountered an unexpected token");
    const entity = ENTITIES.find((e) => e.toLowerCase() === (m[1] ?? "").toLowerCase());
    if (!entity) return parseErr(`Invalid entity ${m[1]}`);
    let rows = [...db[entity]];
    let activeFiltered = false;
    for (const cond of m[2] ? m[2].split(/\s+AND\s+/i) : []) {
      const c = cond.trim();
      let mm: RegExpExecArray | null;
      if ((mm = /^Active\s+IN\s+\(([^)]*)\)$/i.exec(c))) {
        const allowed = (mm[1] ?? "").split(",").map((s) => s.trim().toLowerCase());
        rows = rows.filter((r) => allowed.includes(String(r.Active !== false)));
        activeFiltered = true;
      } else if ((mm = /^Active\s*=\s*(true|false)$/i.exec(c))) {
        const want = (mm[1] ?? "").toLowerCase() === "true";
        rows = rows.filter((r) => (r.Active !== false) === want);
        activeFiltered = true;
      } else if ((mm = /^MetaData\.LastUpdatedTime\s*(>=|<=|>|<|=)\s*'([^']+)'$/i.exec(c))) {
        const t = Date.parse(mm[2] ?? "");
        if (Number.isNaN(t)) return parseErr("Invalid date");
        const op = mm[1];
        rows = rows.filter((r) => {
          const v = Date.parse(String((r.MetaData as J).LastUpdatedTime));
          return op === ">=" ? v >= t : op === ">" ? v > t : op === "<=" ? v <= t : op === "<" ? v < t : v === t;
        });
      } else if ((mm = /^Id\s*=\s*'([^']+)'$/i.exec(c))) {
        const id = mm[1];
        rows = rows.filter((r) => r.Id === id);
      } else if ((mm = /^(AccountSubType|Name)\s*=\s*'([^']+)'$/i.exec(c))) {
        const [, field, want] = mm;
        rows = rows.filter((r) => String(r[field === "Name" ? "Name" : "AccountSubType"] ?? "") === want);
      } else return parseErr(`Unsupported condition ${c.split(/\s/)[0]}`);
    }
    if (NAME_LIST.has(entity) && !activeFiltered) rows = rows.filter((r) => r.Active !== false);
    const orderBy = m[3];
    if (orderBy) {
      const key = orderBy.toLowerCase();
      if (key !== "id" && key !== "metadata.lastupdatedtime") return parseErr(`Cannot order by ${orderBy}`);
      const val = (r: J) => (key === "id" ? Number(r.Id) : Date.parse(String((r.MetaData as J).LastUpdatedTime)));
      rows.sort((a, b) => val(a) - val(b));
      if ((m[4] ?? "").toUpperCase() === "DESC") rows.reverse();
    }
    const start = Math.max(1, Number(m[5] ?? 1));
    const max = Math.min(1000, Math.max(1, Number(m[6] ?? 100)));
    const page = rows.slice(start - 1, start - 1 + max);
    const qr: J = page.length ? { [entity]: page, startPosition: start, maxResults: page.length } : {};
    return json(200, { QueryResponse: qr, time: new Date().toISOString() });
  }

  function write(entity: Entity, body: J, requestId: string | null): Response {
    const key = requestId ? `${entity}:${requestId}` : null;
    if (key && idem.has(key)) return json(200, { [entity]: idem.get(key), time: new Date().toISOString() });
    const now = qboStamp(Date.now());
    let out: J;
    if (body.Id) {
      const cur = db[entity].find((r) => r.Id === body.Id);
      if (!cur) return fault(400, "ValidationFault", "610", "Object Not Found", "Another user has deleted this transaction.");
      if (String(cur.SyncToken) !== String(body.SyncToken)) return fault(400, "ValidationFault", "5010", "Stale Object Error", "You and another user were working on the same thing.");
      const { sparse: _s, ...rest } = body;
      Object.assign(cur, rest, { SyncToken: String(Number(cur.SyncToken) + 1), MetaData: { ...(cur.MetaData as J), LastUpdatedTime: now } });
      out = cur;
    } else {
      if (entity === "Customer" && !body.DisplayName) return fault(400, "ValidationFault", "6000", "A business validation error has occurred", "Required parameter DisplayName is missing");
      if (entity === "Invoice" && !(body.CustomerRef as J | undefined)?.value) return fault(400, "ValidationFault", "2020", "Required param missing, need to supply the required value for the API", "Required parameter CustomerRef is missing");
      out = { ...body, Id: String(nextId++), SyncToken: "0", MetaData: { CreateTime: now, LastUpdatedTime: now } };
      db[entity].push(out);
    }
    if (key) idem.set(key, out);
    return json(200, { [entity]: out, time: new Date().toISOString() });
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => { query[k] = v; });
    calls.push({ method: req.method, path: url.pathname, query });

    const f = failures.shift();
    if (f) {
      const h: Record<string, string> = f.retryAfter !== undefined ? { "retry-after": String(f.retryAfter) } : {};
      if (f.status === 429) return new Response(JSON.stringify({ Fault: { Error: [{ Message: "message=ThrottleExceeded; errorCode=003001; statusCode=429", Detail: "The request limit was reached.", code: "3001" }], type: "SERVICE" }, time: new Date().toISOString() }), { status: 429, headers: { "content-type": "application/json", ...h } });
      if (f.status === 401) return fault(401, "AUTHENTICATION", "3200", "AuthenticationFailed", "Token expired", true);
      return new Response(JSON.stringify({ Fault: { Error: [{ Message: "An application error has occurred while processing your request", Detail: "System Failure Error", code: "10000" }], type: "SystemFault" } }), { status: f.status, headers: { "content-type": "application/json", ...h } });
    }
    if (req.headers.get("authorization") !== `Bearer ${QBO_MOCK_TOKEN}`) {
      return fault(401, "AUTHENTICATION", "3200", "AuthenticationFailed", "Token invalid", true);
    }
    const m = /^\/v3\/company\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (!m) return fault(404, "ValidationFault", "610", "Object Not Found", "Unknown resource");
    if (m[1] !== QBO_MOCK_REALM) return fault(403, "AuthorizationFault", "3100", "ApplicationAuthorizationFailed", "Company does not belong to this connection");
    const rest = m[2] ?? "";
    if (req.method === "GET" && rest === "query") return runQuery(url.searchParams.get("query") ?? "");
    if (req.method === "POST" && rest === "query") return runQuery(await req.text());
    if (req.method === "GET" && rest === `companyinfo/${QBO_MOCK_REALM}`) {
      return json(200, { CompanyInfo: { Id: "1", CompanyName: "Sandbox Company_US_1", LegalName: "Sandbox Company_US_1", Country: "US", SyncToken: "3" }, time: new Date().toISOString() });
    }
    if (req.method === "GET" && rest === "preferences") {
      return json(200, { Preferences: { CurrencyPrefs: { MultiCurrencyEnabled: false, HomeCurrency: { value: "USD" } } }, time: new Date().toISOString() });
    }
    const r = /^(customer|vendor|invoice|item|account|bill|payment)(?:\/(\d+))?$/.exec(rest);
    const entity = r ? ENTITIES.find((e) => e.toLowerCase() === r[1]) : undefined;
    if (r && entity) {
      if (req.method === "GET" && r[2]) {
        const row = db[entity].find((x) => x.Id === r[2]);
        return row ? json(200, { [entity]: row, time: new Date().toISOString() }) : fault(400, "ValidationFault", "610", "Object Not Found", "Object Not Found");
      }
      if (req.method === "POST" && !r[2]) {
        let body: J;
        try { body = (await req.json()) as J; } catch { return fault(400, "ValidationFault", "2500", "Invalid Request", "Request body is not valid JSON"); }
        return write(entity, body, url.searchParams.get("requestid"));
      }
    }
    return fault(404, "ValidationFault", "610", "Object Not Found", "Unknown resource");
  }

  return {
    baseUrl: QBO_SANDBOX_BASE,
    token: QBO_MOCK_TOKEN,
    realmId: QBO_MOCK_REALM,
    db,
    calls,
    handle,
    failNext(status, n = 1, retryAfterSeconds) {
      for (let i = 0; i < n; i++) failures.push(retryAfterSeconds === undefined ? { status } : { status, retryAfter: retryAfterSeconds });
    },
    touch(entity, id, atIso, patch = {}) {
      const row = db[entity].find((x) => x.Id === id);
      if (!row) throw new Error(`no ${entity} ${id}`);
      const stamp = qboStamp(Date.parse(atIso));
      Object.assign(row, patch, { MetaData: { ...(row.MetaData as J), LastUpdatedTime: stamp } });
      return stamp;
    },
  };
}
