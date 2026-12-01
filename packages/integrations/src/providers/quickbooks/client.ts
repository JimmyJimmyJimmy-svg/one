/**
 * QuickBooks Online Accounting API v3 client (minorversion 75).
 * Reads via the query endpoint (SELECT ... STARTPOSITION/MAXRESULTS), writes customers and invoices.
 * Never echoes tokens, realm ids in headers, or raw response bodies in errors.
 */
import {
  ProviderError, classifyHttpError, plainMessage, toCents,
  type ClientFactory, type FieldValue, type HttpFn, type NeutralKind, type NeutralLine, type NeutralRecord,
  type PageRequest, type PageResult, type ProviderAuth, type ProviderClient, type ProviderWriter, type NeutralAllocation,
} from "../types.ts";

export const QBO_PRODUCTION_BASE = "https://quickbooks.api.intuit.com";
export const QBO_SANDBOX_BASE = "https://sandbox-quickbooks.api.intuit.com";
export const QBO_MINOR_VERSION = "75";
const NAME = "QuickBooks";
const MAX_RESULTS = 1000;

type J = Record<string, unknown>;

const ENTITY: Partial<Record<NeutralKind, string>> = {
  customer: "Customer", vendor: "Vendor", product: "Item", account: "Account",
  invoice: "Invoice", bill: "Bill", payment: "Payment", tax_rate: "TaxCode",
};
/**
 * Name-list entities: inactive rows are hidden by default, so we ask for both. Inactive rows arrive as active:false
 * (archived in One, still resolvable by old documents), never as deleted.
 */
const NAME_LIST = new Set(["Customer", "Vendor", "Item", "Account", "TaxCode", "TaxRate"]);
/** Tax codes have no change-time filter we rely on; the list is small, so it is read whole on every run. */
const FULL_LIST = new Set(["TaxCode", "TaxRate"]);
const KINDS = ["customer", "vendor", "product", "account", "tax_rate", "invoice", "bill", "payment"] as const satisfies readonly NeutralKind[];

const obj = (v: unknown): J | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const cents = (v: unknown): number | null => (typeof v === "number" || typeof v === "string" ? toCents(v) : null);
const ymd = (v: unknown): string | null => { const s = str(v); return s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null; };
const iso = (v: unknown): string | null => { const s = str(v); if (!s) return null; const d = new Date(s); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
const ref = (v: unknown, k: "value" | "name"): string | null => str(obj(v)?.[k]);

function put(f: Record<string, FieldValue>, k: string, v: FieldValue | undefined): void {
  if (v === null || v === undefined) return;
  f[k] = v;
}

/** QBO query literal for a timestamp: ISO-8601 with an explicit offset. */
export function qboTime(since: string): string {
  const d = new Date(since);
  if (Number.isNaN(d.getTime())) throw new ProviderError("invalid", plainMessage("invalid", NAME));
  return d.toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

export function buildQuery(entity: string, since: string | null, start: number, max: number): string {
  const where: string[] = [];
  if (NAME_LIST.has(entity)) where.push("Active IN (true, false)");
  if (since && !FULL_LIST.has(entity)) where.push(`MetaData.LastUpdatedTime >= '${qboTime(since)}'`);
  return `SELECT * FROM ${entity}${where.length ? " WHERE " + where.join(" AND ") : ""} ORDERBY Id STARTPOSITION ${start} MAXRESULTS ${max}`;
}

function addressFields(f: Record<string, FieldValue>, a: J | undefined): void {
  if (!a) return;
  const line = [str(a.Line1), str(a.Line2)].filter(Boolean).join(", ");
  put(f, "address", line || null);
  put(f, "city", str(a.City));
  put(f, "region", str(a.CountrySubDivisionCode));
  put(f, "postal_code", str(a.PostalCode));
  put(f, "country", str(a.Country));
}

function partyRecord(kind: "customer" | "vendor", r: J): NeutralRecord {
  const f: Record<string, FieldValue> = {};
  put(f, "name", str(r.DisplayName) ?? str(r.CompanyName));
  put(f, "email", str(obj(r.PrimaryEmailAddr)?.Address));
  put(f, "phone", str(obj(r.PrimaryPhone)?.FreeFormNumber));
  put(f, "website", str(obj(r.WebAddr)?.URI));
  addressFields(f, obj(r.BillAddr));
  put(f, "currency", ref(r.CurrencyRef, "value"));
  put(f, "notes", str(r.Notes));
  f.active = r.Active !== false;
  return base(kind, r, f, false);
}

function base(kind: NeutralKind, r: J, fields: Record<string, FieldValue>, deleted: boolean, lines?: NeutralLine[]): NeutralRecord {
  const rec: NeutralRecord = { kind, externalId: str(r.Id) ?? "", updatedAt: iso(obj(r.MetaData)?.LastUpdatedTime), fields };
  if (deleted) rec.deleted = true;
  if (lines) rec.lines = lines;
  return rec;
}

/**
 * The tax code a line is taxed at. US companies mark lines "TAX" / "NON" and name the code once on the document
 * (TxnTaxDetail.TxnTaxCodeRef); other regions name a real code on each line. Lines send the rate,
 * the document's TotalTax stays the check.
 */
function lineTaxCode(d: J, docCode: string | null): string | null {
  const code = ref(d.TaxCodeRef, "value");
  if (!code || code === "NON") return null;
  if (code === "TAX") return docCode;
  return code;
}

function mapLine(l: J, docCode: string | null = null): NeutralLine | null {
  const type = str(l.DetailType);
  const amount = cents(l.Amount) ?? 0;
  const description = str(l.Description);
  if (type === "SalesItemLineDetail" || type === "ItemBasedExpenseLineDetail") {
    const d = obj(l[type]) ?? {};
    return {
      description, quantity: num(d.Qty), unitAmountCents: cents(d.UnitPrice), amountCents: amount,
      itemExternalId: ref(d.ItemRef, "value"), accountExternalId: ref(d.ItemAccountRef, "value") ?? ref(d.AccountRef, "value"), taxCents: null,
      taxRateExternalId: lineTaxCode(d, docCode),
    };
  }
  if (type === "AccountBasedExpenseLineDetail") {
    const d = obj(l[type]) ?? {};
    return { description, quantity: null, unitAmountCents: null, amountCents: amount, accountExternalId: ref(d.AccountRef, "value"), itemExternalId: null, taxCents: null, taxRateExternalId: lineTaxCode(d, docCode) };
  }
  if (type === "DiscountLineDetail") {
    const d = obj(l[type]) ?? {};
    return { description: description ?? "Discount", quantity: null, unitAmountCents: null, amountCents: -amount, accountExternalId: ref(d.DiscountAccountRef, "value"), itemExternalId: null, taxCents: null };
  }
  return null; // SubTotalLineDetail, DescriptionOnly, GroupLineDetail headers carry no amount of their own
}

function docRecord(kind: "invoice" | "bill", r: J): NeutralRecord {
  const docCode = ref(obj(r.TxnTaxDetail)?.TxnTaxCodeRef, "value");
  const lines = arr(r.Line).map((l) => mapLine(obj(l) ?? {}, docCode)).filter((l): l is NeutralLine => l !== null);
  const total = cents(r.TotalAmt) ?? 0;
  const tax = cents(obj(r.TxnTaxDetail)?.TotalTax) ?? 0;
  const balance = cents(r.Balance) ?? 0;
  const subLine = arr(r.Line).map(obj).find((l) => l?.DetailType === "SubTotalLineDetail");
  const subtotal = subLine ? cents(subLine.Amount) ?? total - tax : total - tax;
  // QBO has no status field. Voiding zeroes the amounts and prefixes PrivateNote with "Voided".
  const voided = /^\s*voided\b/i.test(str(r.PrivateNote) ?? "");
  const status = voided ? "void" : balance === 0 ? "paid" : "open";
  const party = kind === "invoice" ? r.CustomerRef : r.VendorRef;
  const f: Record<string, FieldValue> = {};
  put(f, "number", str(r.DocNumber));
  put(f, "counterparty_external_id", ref(party, "value"));
  put(f, "counterparty_name", ref(party, "name"));
  put(f, "issue_date", ymd(r.TxnDate));
  put(f, "due_date", ymd(r.DueDate));
  put(f, "currency", ref(r.CurrencyRef, "value"));
  f.subtotal_cents = subtotal;
  f.tax_cents = tax;
  f.total_cents = total;
  f.balance_cents = balance;
  f.status = status;
  return base(kind, r, f, false, lines);
}

/** Percent of each TaxRate by id (TaxRate.RateValue is a percent, e.g. 8.875). */
export type RateTable = Map<string, { name: string | null; percent: number | null }>;

/**
 * A QuickBooks TaxCode as one erp.tax_rate: name = TaxCode.Name, components = its sales rates ("NY State 4"), else its
 * purchase rates. rate_percent is sent only when every part's percent is known (the module checks parts add up).
 * Compound parts (tax on tax) are listed by their own percent; not split further yet.
 */
export function taxCodeRecord(r: J, rates: RateTable): NeutralRecord {
  const list = (k: string) => arr(obj(r[k])?.TaxRateDetail).map(obj).filter((x): x is J => !!x);
  const details = list("SalesTaxRateList").length ? list("SalesTaxRateList") : list("PurchaseTaxRateList");
  const parts = details.map((d) => {
    const id = ref(d.TaxRateRef, "value");
    const known = id ? rates.get(id) : undefined;
    return { name: known?.name ?? ref(d.TaxRateRef, "name"), percent: known?.percent ?? null };
  });
  const f: Record<string, FieldValue> = {};
  put(f, "name", str(r.Name));
  if (parts.length && parts.every((p) => p.percent !== null)) {
    f.components = parts.map((p, k) => `${p.name?.trim() || `Part ${k + 1}`} ${p.percent}`);
    f.rate_percent = Math.round(parts.reduce((a, p) => a + (p.percent ?? 0), 0) * 100_000) / 100_000;
  } else if (!parts.length && r.Taxable === false) f.rate_percent = 0;
  f.active = r.Active !== false;
  return base("tax_rate", r, f, false);
}

const ACCOUNT_TYPE: Record<string, string> = { Asset: "asset", Liability: "liability", Equity: "equity", Revenue: "income", Expense: "expense" };

export function mapRecord(kind: NeutralKind, r: J): NeutralRecord {
  switch (kind) {
    case "customer": case "vendor": return partyRecord(kind, r);
    case "invoice": case "bill": return docRecord(kind, r);
    case "product": {
      const f: Record<string, FieldValue> = {};
      put(f, "name", str(r.Name));
      put(f, "sku", str(r.Sku));
      put(f, "description", str(r.Description));
      put(f, "unit_price_cents", cents(r.UnitPrice));
      f.active = r.Active !== false;
      return base(kind, r, f, false);
    }
    case "account": {
      const f: Record<string, FieldValue> = {};
      put(f, "name", str(r.Name));
      put(f, "code", str(r.AcctNum));
      put(f, "type", ACCOUNT_TYPE[str(r.Classification) ?? ""] ?? null);
      // Payments must land on a bank or cash account in One. Undeposited Funds holds received money not yet banked.
      // Role accounts (receivable, payable, sales tax) say so too, so One's matching starting account can take them over
      // (without a kind a differently named 1100 is added as a new account).
      put(f, "subtype", qboKind(r));
      put(f, "currency", ref(r.CurrencyRef, "value"));
      f.active = r.Active !== false;
      return base(kind, r, f, false);
    }
    case "tax_rate": return taxCodeRecord(r, new Map());
    case "payment": {
      const f: Record<string, FieldValue> = {};
      put(f, "amount_cents", cents(r.TotalAmt));
      put(f, "currency", ref(r.CurrencyRef, "value"));
      put(f, "date", ymd(r.TxnDate));
      put(f, "method", ref(r.PaymentMethodRef, "name"));
      put(f, "counterparty_external_id", ref(r.CustomerRef, "value"));
      put(f, "account_external_id", ref(r.DepositToAccountRef, "value"));
      const applied: string[] = [];
      const allocations: NeutralAllocation[] = [];
      for (const l of arr(r.Line)) {
        const amt = cents(obj(l)?.Amount);
        for (const t of arr(obj(l)?.LinkedTxn)) {
          const o = obj(t);
          const id = str(o?.TxnId);
          if (!id || o?.TxnType !== "Invoice") continue;
          if (!applied.includes(id)) applied.push(id);
          // A line links one transaction in practice; with several, the line amount cannot be split, so keep the first.
          if (typeof amt === "number" && !allocations.some((a) => a.externalId === id)) allocations.push({ targetKind: "invoice", externalId: id, amountCents: amt });
        }
      }
      f.applied_to = applied;
      return { ...base(kind, r, f, false), ...(allocations.length ? { allocations } : {}) };
    }
    default: throw new ProviderError("invalid", `${NAME} does not provide this kind of record.`);
  }
}

/** Payment with no deposit account: QuickBooks' Undeposited Funds account when the company has one. */
export function withDepositAccount(rec: NeutralRecord, undepositedFundsId: string | null): NeutralRecord {
  if (rec.fields.account_external_id !== undefined || !undepositedFundsId) return rec;
  return { ...rec, fields: { ...rec.fields, account_external_id: undepositedFundsId } };
}

const dec = (c: number | null | undefined): number | undefined => (typeof c === "number" ? Number((c / 100).toFixed(2)) : undefined);
const fstr = (f: Record<string, FieldValue>, k: string): string | undefined => (typeof f[k] === "string" && f[k] !== "" ? (f[k] as string) : undefined);

export const createQuickBooksClient: ClientFactory = (auth: ProviderAuth, http: HttpFn, opts = {}) => {
  const baseUrl = (opts.baseUrl ?? QBO_PRODUCTION_BASE).replace(/\/+$/, "");
  const sandbox = baseUrl.includes("sandbox-quickbooks");
  const token = auth.kind === "oauth2" ? auth.accessToken : auth.kind === "api_key" ? auth.apiKey : null;
  const realmId = auth.kind === "oauth2" ? auth.realmId : auth.kind === "api_key" ? auth.accountId : undefined;

  function company(path: string, params: Record<string, string> = {}): string {
    if (!token || !realmId) throw new ProviderError("auth", plainMessage("auth", NAME));
    const q = new URLSearchParams({ ...params, minorversion: QBO_MINOR_VERSION });
    return `${baseUrl}/v3/company/${encodeURIComponent(realmId)}${path}?${q.toString().replace(/\+/g, "%20")}`;
  }

  async function call(url: string, init: { method?: string; body?: unknown } = {}): Promise<J> {
    const headers: Record<string, string> = { authorization: `Bearer ${token ?? ""}`, accept: "application/json" };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    try {
      res = await http(new Request(url, { method: init.method ?? "GET", headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) }));
    } catch {
      throw new ProviderError("unavailable", plainMessage("unavailable", NAME));
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw classifyHttpError(NAME, res.status, res.headers);
    }
    let body: J | undefined;
    try { body = obj(await res.json()); } catch { /* fall through */ }
    if (!body) throw new ProviderError("unavailable", plainMessage("unavailable", NAME), { status: res.status });
    // A Fault on HTTP 200 happens on some request-level validation errors.
    if (obj(body.Fault) || obj(body.fault)) throw new ProviderError("invalid", plainMessage("invalid", NAME), { status: res.status });
    return body;
  }

  async function writeEntity(entity: string, payload: J, externalId: string | undefined, idempotencyKey: string): Promise<{ externalId: string }> {
    const lower = entity.toLowerCase();
    if (externalId) {
      // Updates need the current SyncToken (optimistic concurrency); sparse update keeps unspecified fields.
      const cur = obj((await call(company(`/${lower}/${encodeURIComponent(externalId)}`)))[entity]);
      payload = { ...payload, Id: externalId, SyncToken: str(cur?.SyncToken) ?? "0", sparse: true };
    }
    const out = obj((await call(company(`/${lower}`, { requestid: idempotencyKey }), { method: "POST", body: payload }))[entity]);
    const id = str(out?.Id);
    if (!id) throw new ProviderError("unknown", plainMessage("unknown", NAME));
    return { externalId: id };
  }

  let ufId: Promise<string | null> | null = null;
  function undepositedFunds(): Promise<string | null> {
    ufId ??= call(company("/query", { query: "SELECT * FROM Account WHERE AccountSubType = 'UndepositedFunds'" }))
      .then((b) => str(obj(arr(obj(b.QueryResponse)?.Account)[0])?.Id))
      // Query refused (filter not accepted): no fallback account; the module then asks for one. Auth/limits still throw.
      .catch((e) => { if (e instanceof ProviderError && e.code === "invalid") return null; ufId = null; throw e; });
    return ufId;
  }

  const client: ProviderClient & ProviderWriter = {
    provider: "quickbooks",
    name: NAME,
    kinds: KINDS,

    async testConnection() {
      if (!realmId) throw new ProviderError("auth", plainMessage("auth", NAME));
      const body = await call(company(`/companyinfo/${encodeURIComponent(realmId)}`));
      const info = obj(body.CompanyInfo);
      const label = str(info?.CompanyName) ?? str(info?.LegalName) ?? NAME;
      // Home currency lives in Preferences; a failure here must not fail the connection test.
      let currency: string | null = null;
      try { currency = str(obj(obj(obj((await call(company("/preferences"))).Preferences)?.CurrencyPrefs)?.HomeCurrency)?.value)?.toUpperCase() ?? null; } catch { currency = null; }
      return { account: sandbox ? `${label} (sandbox)` : label, sandbox, currency };
    },

    async fetchPage(req: PageRequest): Promise<PageResult> {
      const entity = ENTITY[req.kind];
      if (!entity) throw new ProviderError("invalid", `${NAME} does not provide this kind of record.`);
      const start = req.cursor ? Math.max(1, Number.parseInt(req.cursor, 10) || 1) : 1;
      const max = Math.min(MAX_RESULTS, Math.max(1, Math.floor(req.pageSize) || 100));
      const body = await call(company("/query", { query: buildQuery(entity, req.since, start, max) }));
      const rows = arr(obj(body.QueryResponse)?.[entity]).map(obj).filter((r): r is J => !!r);
      if (req.kind === "tax_rate") {
        // Codes name their rates by id; the percents live on TaxRate (one extra read per page of codes).
        const rates: RateTable = new Map();
        for (let s = 1; ; s += MAX_RESULTS) {
          const rb = await call(company("/query", { query: buildQuery("TaxRate", null, s, MAX_RESULTS) }));
          const got = arr(obj(rb.QueryResponse)?.TaxRate).map(obj).filter((x): x is J => !!x);
          for (const t of got) { const id = str(t.Id); if (id) rates.set(id, { name: str(t.Name), percent: num(t.RateValue) }); }
          if (got.length < MAX_RESULTS) break;
        }
        // "TAX" / "NON" are US pseudo-codes (lines only), not rates.
        return { records: rows.filter((r) => r.Id !== "TAX" && r.Id !== "NON").map((r) => taxCodeRecord(r, rates)), nextCursor: rows.length === max ? String(start + rows.length) : null };
      }
      if (req.kind === "payment" && rows.some((r) => !ref(r.DepositToAccountRef, "value"))) {
        // No DepositToAccountRef = QuickBooks put the money in Undeposited Funds; name that account so the payment
        // lands where QuickBooks has it (ERP asks for the account the money went through).
        const uf = await undepositedFunds();
        return { records: rows.map((r) => withDepositAccount(mapRecord("payment", r), uf)), nextCursor: rows.length === max ? String(start + rows.length) : null };
      }
      return {
        records: rows.map((r) => mapRecord(req.kind, r)),
        nextCursor: rows.length === max ? String(start + rows.length) : null,
      };
    },

    async push(record, idempotencyKey) {
      const f = record.fields;
      if (record.kind === "customer" || record.kind === "vendor") {
        const p: J = { DisplayName: fstr(f, "name") };
        if (fstr(f, "email")) p.PrimaryEmailAddr = { Address: fstr(f, "email") };
        if (fstr(f, "phone")) p.PrimaryPhone = { FreeFormNumber: fstr(f, "phone") };
        if (fstr(f, "website")) p.WebAddr = { URI: fstr(f, "website") };
        if (fstr(f, "notes")) p.Notes = fstr(f, "notes");
        if (fstr(f, "address") || fstr(f, "city")) {
          p.BillAddr = { Line1: fstr(f, "address"), City: fstr(f, "city"), CountrySubDivisionCode: fstr(f, "region"), PostalCode: fstr(f, "postal_code"), Country: fstr(f, "country") };
        }
        if (!p.DisplayName && !record.externalId) throw new ProviderError("invalid", `${NAME} needs a name for every ${record.kind}.`);
        return writeEntity(record.kind === "customer" ? "Customer" : "Vendor", p, record.externalId, idempotencyKey);
      }
      if (record.kind === "invoice") {
        const customer = fstr(f, "counterparty_external_id");
        if (!customer) throw new ProviderError("invalid", `${NAME} needs a customer on every invoice.`);
        const lines = (record.lines ?? []).map((l) => {
          if (!l.itemExternalId) throw new ProviderError("invalid", `${NAME} needs a product or service on every invoice line.`);
          return {
            Amount: dec(l.amountCents), Description: l.description ?? undefined, DetailType: "SalesItemLineDetail",
            SalesItemLineDetail: { ItemRef: { value: l.itemExternalId }, Qty: l.quantity ?? undefined, UnitPrice: dec(l.unitAmountCents) },
          };
        });
        const p: J = { CustomerRef: { value: customer }, Line: lines, DocNumber: fstr(f, "number"), TxnDate: fstr(f, "issue_date"), DueDate: fstr(f, "due_date") };
        return writeEntity("Invoice", p, record.externalId, idempotencyKey);
      }
      throw new ProviderError("invalid", `${NAME} does not accept this kind of record from One yet.`);
    },
  };
  return client;
};

export default createQuickBooksClient;

/** One's account kind for a QuickBooks account: bank | cash | ar | ap | tax, else null (plain). */
export function qboKind(r: J): string | null {
  const t = str(r.AccountType), st = str(r.AccountSubType);
  if (t === "Bank") return "bank";
  if (st === "UndepositedFunds" || st === "CashOnHand") return "cash";
  if (t === "Accounts Receivable") return "ar";
  if (t === "Accounts Payable") return "ap";
  if (st === "SalesTaxPayable" || st === "GlobalTaxPayable") return "tax";
  return null;
}
