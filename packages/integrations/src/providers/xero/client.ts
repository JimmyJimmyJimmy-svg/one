/**
 * Xero Accounting API 2.0 client. Reads Contacts (as customer / vendor), Invoices (ACCREC = invoice, ACCPAY = bill),
 * Payments, Accounts and Items; writes contacts and invoices/bills with Idempotency-Key.
 * Never echoes tokens, tenant ids or raw response bodies in errors.
 */
import {
  ProviderError, classifyHttpError, plainMessage, toCents,
  type ClientFactory, type FieldValue, type HttpFn, type NeutralKind, type NeutralLine, type NeutralRecord,
  type PageRequest, type PageResult, type ProviderAuth, type ProviderClient, type ProviderWriter,
} from "../types.ts";

export const XERO_BASE = "https://api.xero.com";
const NAME = "Xero";
const MAX_PAGE_SIZE = 1000;
const KINDS = ["customer", "vendor", "product", "account", "tax_rate", "invoice", "bill", "payment"] as const satisfies readonly NeutralKind[];

type J = Record<string, unknown>;
const obj = (v: unknown): J | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const cents = (v: unknown): number | null => (typeof v === "number" || typeof v === "string" ? toCents(v) : null);
function put(f: Record<string, FieldValue>, k: string, v: FieldValue | undefined): void {
  if (v !== null && v !== undefined) f[k] = v;
}

/**
 * Parse a Xero date: the legacy MS-JSON form "/Date(1700000000000+0000)/" (epoch ms is UTC; the offset is
 * informational) or an ISO-ish string ("2026-01-15T00:00:00", no zone = UTC).
 */
export function parseXeroDate(v: unknown): Date | null {
  const s = str(v);
  if (!s) return null;
  const ms = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(s);
  if (ms) return new Date(Number(ms[1]));
  const d = new Date(/[zZ]|[+-]\d{2}:?\d{2}$/.test(s) || !s.includes("T") ? s : `${s}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}
export const xeroYmd = (v: unknown): string | null => {
  const s = str(v);
  if (s && /^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10); // DateString keeps the organisation's calendar day
  return parseXeroDate(v)?.toISOString().slice(0, 10) ?? null;
};
const xeroIso = (v: unknown): string | null => parseXeroDate(v)?.toISOString() ?? null;

/** If-Modified-Since value Xero documents: UTC "YYYY-MM-DDTHH:mm:ss". */
export function ifModifiedSince(since: string): string {
  const d = new Date(since);
  if (Number.isNaN(d.getTime())) throw new ProviderError("invalid", plainMessage("invalid", NAME));
  return d.toISOString().slice(0, 19);
}

function partyRecord(kind: "customer" | "vendor", c: J): NeutralRecord {
  const f: Record<string, FieldValue> = {};
  put(f, "name", str(c.Name));
  put(f, "email", str(c.EmailAddress));
  const phones = arr(c.Phones).map(obj);
  const ph = phones.find((p) => p?.PhoneType === "DEFAULT" && str(p.PhoneNumber)) ?? phones.find((p) => str(p?.PhoneNumber));
  if (ph) put(f, "phone", [str(ph.PhoneCountryCode), str(ph.PhoneAreaCode), str(ph.PhoneNumber)].filter(Boolean).join(" "));
  put(f, "website", str(c.Website));
  const addrs = arr(c.Addresses).map(obj);
  const a = addrs.find((x) => x?.AddressType === "POBOX" && str(x.AddressLine1)) ?? addrs.find((x) => str(x?.AddressLine1));
  if (a) {
    put(f, "address", [str(a.AddressLine1), str(a.AddressLine2)].filter(Boolean).join(", "));
    put(f, "city", str(a.City));
    put(f, "region", str(a.Region));
    put(f, "postal_code", str(a.PostalCode));
    put(f, "country", str(a.Country));
  }
  put(f, "currency", str(c.DefaultCurrency));
  put(f, "tax_id", str(c.TaxNumber));
  const rec: NeutralRecord = { kind, externalId: str(c.ContactID) ?? "", updatedAt: xeroIso(c.UpdatedDateUTC), fields: f };
  // Archived = inactive (archived in One, old documents still resolve it); a GDPR erasure is a deletion.
  f.active = c.ContactStatus !== "ARCHIVED" && c.ContactStatus !== "GDPRREQUEST";
  if (c.ContactStatus === "GDPRREQUEST") rec.deleted = true;
  return rec;
}

const INVOICE_STATUS: Record<string, string> = { DRAFT: "draft", SUBMITTED: "draft", AUTHORISED: "open", PAID: "paid", VOIDED: "void", DELETED: "void" };

function docRecord(kind: "invoice" | "bill", inv: J): NeutralRecord {
  const contact = obj(inv.Contact);
  const f: Record<string, FieldValue> = {};
  put(f, "number", str(inv.InvoiceNumber));
  put(f, "counterparty_external_id", str(contact?.ContactID));
  put(f, "counterparty_name", str(contact?.Name));
  put(f, "issue_date", xeroYmd(inv.DateString) ?? xeroYmd(inv.Date));
  put(f, "due_date", xeroYmd(inv.DueDateString) ?? xeroYmd(inv.DueDate));
  put(f, "currency", str(inv.CurrencyCode));
  put(f, "subtotal_cents", cents(inv.SubTotal));
  put(f, "tax_cents", cents(inv.TotalTax));
  put(f, "total_cents", cents(inv.Total));
  put(f, "balance_cents", cents(inv.AmountDue));
  put(f, "status", INVOICE_STATUS[str(inv.Status) ?? ""] ?? null);
  const lines: NeutralLine[] = arr(inv.LineItems).map(obj).filter((l): l is J => !!l).map((l) => ({
    description: str(l.Description),
    quantity: num(l.Quantity),
    unitAmountCents: cents(l.UnitAmount),
    amountCents: cents(l.LineAmount) ?? 0,
    accountExternalId: str(l.AccountID) ?? str(l.AccountCode),
    itemExternalId: str(obj(l.Item)?.ItemID) ?? str(l.ItemCode),
    taxCents: cents(l.TaxAmount),
    taxRateExternalId: str(l.TaxType),
  }));
  const rec: NeutralRecord = { kind, externalId: str(inv.InvoiceID) ?? "", updatedAt: xeroIso(inv.UpdatedDateUTC), fields: f, lines };
  if (inv.Status === "DELETED") rec.deleted = true;
  return rec;
}

const ACCOUNT_CLASS: Record<string, string> = { ASSET: "asset", LIABILITY: "liability", EQUITY: "equity", REVENUE: "income", EXPENSE: "expense" };

export function mapRecord(kind: NeutralKind, r: J): NeutralRecord {
  switch (kind) {
    case "customer": case "vendor": return partyRecord(kind, r);
    case "invoice": case "bill": return docRecord(kind, r);
    case "payment": {
      const inv = obj(r.Invoice);
      const f: Record<string, FieldValue> = {};
      put(f, "amount_cents", cents(r.Amount));
      put(f, "currency", str(inv?.CurrencyCode));
      put(f, "date", xeroYmd(r.Date));
      put(f, "counterparty_external_id", str(obj(inv?.Contact)?.ContactID));
      put(f, "account_external_id", str(obj(r.Account)?.AccountID));
      const target = str(inv?.InvoiceID);
      f.applied_to = target ? [target] : [];
      const rec: NeutralRecord = { kind, externalId: str(r.PaymentID) ?? "", updatedAt: xeroIso(r.UpdatedDateUTC), fields: f };
      const amt = cents(r.Amount);
      if (target && typeof amt === "number") rec.allocations = [{ targetKind: str(inv?.Type) === "ACCPAY" ? "bill" : "invoice", externalId: target, amountCents: amt }];
      if (r.Status === "DELETED") rec.deleted = true;
      return rec;
    }
    case "account": {
      const f: Record<string, FieldValue> = {};
      put(f, "name", str(r.Name));
      put(f, "code", str(r.Code));
      put(f, "type", ACCOUNT_CLASS[str(r.Class) ?? ""] ?? null);
      // Payments land on bank or cash accounts only; role accounts (Xero system accounts) say so for One's takeover rule.
      put(f, "subtype", r.Type === "BANK" ? "bank" : XERO_SYSTEM_KIND[str(r.SystemAccount) ?? ""] ?? null);
      put(f, "currency", str(r.CurrencyCode));
      f.active = r.Status === "ACTIVE";
      const rec: NeutralRecord = { kind, externalId: str(r.AccountID) ?? "", updatedAt: xeroIso(r.UpdatedDateUTC), fields: f };
      if (r.Status === "DELETED") rec.deleted = true;
      return rec;
    }
    case "tax_rate": {
      // Lines name a rate by TaxType (e.g. "OUTPUT2"), so that is the external id. Parts = TaxComponents.
      const f: Record<string, FieldValue> = {};
      put(f, "name", str(r.Name));
      const parts = arr(r.TaxComponents).map(obj).filter((c): c is J => !!c);
      const pcts = parts.map((c) => num(c.Rate));
      if (parts.length && pcts.every((p) => p !== null)) {
        f.components = parts.map((c, k) => `${str(c.Name)?.trim() || `Part ${k + 1}`} ${pcts[k]}`);
        f.rate_percent = Math.round(pcts.reduce((a: number, p) => a + (p ?? 0), 0) * 100_000) / 100_000;
      } else put(f, "rate_percent", num(r.EffectiveRate) ?? num(r.DisplayTaxRate));
      f.active = r.Status === "ACTIVE";
      const rec: NeutralRecord = { kind, externalId: str(r.TaxType) ?? "", updatedAt: null, fields: f };
      if (r.Status === "DELETED") rec.deleted = true;
      return rec;
    }
    case "product": {
      const f: Record<string, FieldValue> = {};
      put(f, "name", str(r.Name));
      put(f, "sku", str(r.Code));
      put(f, "description", str(r.Description));
      put(f, "unit_price_cents", cents(obj(r.SalesDetails)?.UnitPrice));
      return { kind, externalId: str(r.ItemID) ?? "", updatedAt: xeroIso(r.UpdatedDateUTC), fields: f };
    }
    default: throw new ProviderError("invalid", `${NAME} does not provide this kind of record.`);
  }
}

const dec = (c: number | null | undefined): number | undefined => (typeof c === "number" ? Number((c / 100).toFixed(2)) : undefined);
const fstr = (f: Record<string, FieldValue>, k: string): string | undefined => (typeof f[k] === "string" && f[k] !== "" ? (f[k] as string) : undefined);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const createXeroClient: ClientFactory = (auth: ProviderAuth, http: HttpFn, opts = {}) => {
  const baseUrl = (opts.baseUrl ?? XERO_BASE).replace(/\/+$/, "");
  const token = auth.kind === "oauth2" ? auth.accessToken : auth.kind === "api_key" ? auth.apiKey : null;
  const tenantId = auth.kind === "oauth2" ? auth.tenantId : auth.kind === "api_key" ? auth.accountId : undefined;

  async function call(path: string, init: { method?: string; params?: Record<string, string>; since?: string | null; body?: unknown; idempotencyKey?: string } = {}): Promise<J> {
    if (!token || !tenantId) throw new ProviderError("auth", plainMessage("auth", NAME));
    const qs = init.params ? new URLSearchParams(init.params).toString() : "";
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, "xero-tenant-id": tenantId, accept: "application/json" };
    if (init.since) headers["if-modified-since"] = ifModifiedSince(init.since);
    if (init.body !== undefined) headers["content-type"] = "application/json";
    if (init.idempotencyKey) headers["idempotency-key"] = init.idempotencyKey;
    let res: Response;
    try {
      res = await http(new Request(`${baseUrl}/api.xro/2.0/${path}${qs ? `?${qs}` : ""}`, {
        method: init.method ?? "GET", headers, body: init.body === undefined ? undefined : JSON.stringify(init.body),
      }));
    } catch {
      throw new ProviderError("unavailable", plainMessage("unavailable", NAME));
    }
    if (res.status === 304) { await res.body?.cancel(); return {}; } // nothing modified since
    if (!res.ok) { await res.body?.cancel(); throw classifyHttpError(NAME, res.status, res.headers); }
    let body: J | undefined;
    try { body = obj(await res.json()); } catch { /* not JSON (e.g. XML when Accept is ignored) */ }
    if (!body) throw new ProviderError("unavailable", plainMessage("unavailable", NAME), { status: res.status });
    return body;
  }

  async function paged(path: string, key: string, req: PageRequest, extra: Record<string, string> = {}): Promise<{ rows: J[]; next: string | null }> {
    const page = req.cursor ? Math.max(1, Number.parseInt(req.cursor, 10) || 1) : 1;
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(req.pageSize) || 100));
    const body = await call(path, { params: { ...extra, page: String(page), pageSize: String(pageSize) }, since: req.since });
    const rows = arr(body[key]).map(obj).filter((r): r is J => !!r);
    const pageCount = num(obj(body.pagination)?.pageCount);
    const more = pageCount !== null ? page < pageCount : rows.length === pageSize;
    return { rows, next: more ? String(page + 1) : null };
  }

  let codeToId: Promise<Map<string, string>> | undefined;
  const client: ProviderClient & ProviderWriter = {
    provider: "xero",
    name: NAME,
    kinds: KINDS,

    async testConnection() {
      const org = obj(arr((await call("Organisation")).Organisations)[0]);
      const label = str(org?.Name) ?? NAME;
      const sandbox = org?.IsDemoCompany === true;
      return { account: sandbox ? `${label} (demo company)` : label, sandbox, currency: str(org?.BaseCurrency)?.toUpperCase() ?? null };
    },

    async fetchPage(req: PageRequest): Promise<PageResult> {
      switch (req.kind) {
        case "customer": case "vendor": {
          // IsCustomer/IsSupplier are derived from transactions; a contact with neither is treated as a customer.
          const { rows, next } = await paged("Contacts", "Contacts", req, { includeArchived: "true" });
          const keep = rows.filter((c) => (req.kind === "vendor" ? c.IsSupplier === true : c.IsCustomer === true || c.IsSupplier !== true));
          return { records: keep.map((c) => mapRecord(req.kind, c)), nextCursor: next };
        }
        case "invoice": case "bill": {
          const { rows, next } = await paged("Invoices", "Invoices", req, { where: `Type=="${req.kind === "invoice" ? "ACCREC" : "ACCPAY"}"` });
          const records = rows.map((r) => mapRecord(req.kind, r));
          // A line may carry only AccountCode. One keeps its own account codes, so a bare code
          // must not reach One: map it to the account's AccountID from the chart (one call per client, cached).
          // A code not in the chart stays as is; the runner then holds the document until the account is linked.
          if (records.some((r) => r.lines?.some((l) => l.accountExternalId && !UUID.test(l.accountExternalId)))) {
            codeToId ??= call("Accounts").then((b) => new Map(arr(b.Accounts).map(obj).flatMap((a) => (str(a?.Code) && str(a?.AccountID) ? [[str(a!.Code)!, str(a!.AccountID)!] as [string, string]] : []))));
            const byCode = await codeToId;
            for (const r of records) for (const l of r.lines ?? []) {
              if (l.accountExternalId && !UUID.test(l.accountExternalId)) l.accountExternalId = byCode.get(l.accountExternalId) ?? l.accountExternalId;
            }
          }
          return { records, nextCursor: next };
        }
        case "payment": {
          const { rows, next } = await paged("Payments", "Payments", req);
          return { records: rows.map((r) => mapRecord("payment", r)), nextCursor: next };
        }
        case "tax_rate": {
          // Not paged and no change-time filter: the full list each run (unchanged rows are skipped by hash).
          const body = await call("TaxRates");
          const rows = arr(body.TaxRates).map(obj).filter((r): r is J => !!r);
          return { records: rows.map((r) => mapRecord("tax_rate", r)), nextCursor: null };
        }
        case "account": case "product": {
          // Accounts and Items are not paged by Xero: one call returns the full list.
          const key = req.kind === "account" ? "Accounts" : "Items";
          const body = await call(key, { since: req.since });
          const rows = arr(body[key]).map(obj).filter((r): r is J => !!r);
          return { records: rows.map((r) => mapRecord(req.kind, r)), nextCursor: null };
        }
        default: throw new ProviderError("invalid", `${NAME} does not provide this kind of record.`);
      }
    },

    async push(record, idempotencyKey) {
      const f = record.fields;
      if (record.kind === "customer" || record.kind === "vendor") {
        const c: J = { Name: fstr(f, "name"), EmailAddress: fstr(f, "email"), Website: fstr(f, "website"), TaxNumber: fstr(f, "tax_id"), DefaultCurrency: fstr(f, "currency") };
        if (record.externalId) c.ContactID = record.externalId;
        else if (!c.Name) throw new ProviderError("invalid", `${NAME} needs a name for every contact.`);
        if (fstr(f, "phone")) c.Phones = [{ PhoneType: "DEFAULT", PhoneNumber: fstr(f, "phone") }];
        if (fstr(f, "address") || fstr(f, "city")) {
          c.Addresses = [{ AddressType: "POBOX", AddressLine1: fstr(f, "address"), City: fstr(f, "city"), Region: fstr(f, "region"), PostalCode: fstr(f, "postal_code"), Country: fstr(f, "country") }];
        }
        const out = obj(arr((await call("Contacts", { method: "POST", body: { Contacts: [c] }, idempotencyKey })).Contacts)[0]);
        const id = str(out?.ContactID);
        if (!id) throw new ProviderError("unknown", plainMessage("unknown", NAME));
        return { externalId: id };
      }
      if (record.kind === "invoice" || record.kind === "bill") {
        const contact = fstr(f, "counterparty_external_id");
        if (!contact && !record.externalId) throw new ProviderError("invalid", `${NAME} needs a contact on every ${record.kind}.`);
        const inv: J = {
          Type: record.kind === "invoice" ? "ACCREC" : "ACCPAY",
          Contact: contact ? { ContactID: contact } : undefined,
          InvoiceNumber: fstr(f, "number"), Date: fstr(f, "issue_date"), DueDate: fstr(f, "due_date"), CurrencyCode: fstr(f, "currency"),
          Status: f.status === "open" ? "AUTHORISED" : "DRAFT",
          LineAmountTypes: "Exclusive",
        };
        if (record.externalId) inv.InvoiceID = record.externalId;
        if (record.lines) {
          inv.LineItems = record.lines.map((l) => {
            const li: J = { Description: l.description ?? undefined, Quantity: l.quantity ?? 1, UnitAmount: dec(l.unitAmountCents ?? l.amountCents) };
            if (l.accountExternalId) li[UUID.test(l.accountExternalId) ? "AccountID" : "AccountCode"] = l.accountExternalId;
            return li;
          });
        }
        const out = obj(arr((await call("Invoices", { method: "POST", body: { Invoices: [inv] }, idempotencyKey })).Invoices)[0]);
        const id = str(out?.InvoiceID);
        if (!id) throw new ProviderError("unknown", plainMessage("unknown", NAME));
        return { externalId: id };
      }
      throw new ProviderError("invalid", `${NAME} does not accept this kind of record from One yet.`);
    },
  };
  return client;
};

export default createXeroClient;

/** Xero SystemAccount -> One account kind (receivable, payable, sales tax). */
const XERO_SYSTEM_KIND: Record<string, string> = { DEBTORS: "ar", CREDITORS: "ap", GST: "tax" };
