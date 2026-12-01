/**
 * Wave public GraphQL API client (https://gql.waveapps.com/graphql/public).
 * Reads business -> customers, products, accounts, invoices (with items); writes customers and invoices.
 * Wave's public API exposes no payments, vendors or bills listing, so those kinds are not offered.
 * GraphQL errors arrive on HTTP 200 in `errors[]`; they are mapped to ProviderError codes.
 * Never echoes tokens, business ids or raw response bodies in errors.
 */
import {
  ProviderError, classifyHttpError, plainMessage, toCents,
  type ClientFactory, type FieldValue, type HttpFn, type NeutralKind, type NeutralLine, type NeutralRecord,
  type PageRequest, type PageResult, type ProviderAuth, type ProviderClient, type ProviderErrorCode, type ProviderWriter,
} from "../types.ts";

export const WAVE_ENDPOINT = "https://gql.waveapps.com/graphql/public";
const NAME = "Wave";
const MAX_PAGE_SIZE = 200;
const KINDS = ["customer", "product", "account", "tax_rate", "invoice"] as const satisfies readonly NeutralKind[];

type J = Record<string, unknown>;
const obj = (v: unknown): J | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : undefined);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : null);
const numish = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const ymd = (v: unknown): string | null => { const s = str(v); return s && /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null; };
const iso = (v: unknown): string | null => { const s = str(v); if (!s) return null; const d = new Date(s); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
function put(f: Record<string, FieldValue>, k: string, v: FieldValue | undefined): void {
  if (v !== null && v !== undefined) f[k] = v;
}
/** Wave Money: { raw: Int (minor units), value: String (decimal) }. Prefer raw; fall back to the decimal string. */
export function moneyCents(v: unknown): number | null {
  const m = obj(v);
  if (!m) return null;
  if (typeof m.raw === "number" && Number.isInteger(m.raw)) return m.raw;
  const val = m.value;
  return typeof val === "string" || typeof val === "number" ? toCents(val) : null;
}

const PAGE_INFO = "pageInfo { currentPage totalPages totalCount }";
export const QUERIES = {
  businesses: `query OneBusinesses { businesses(page: 1, pageSize: 1) { edges { node { id name isPersonal } } } }`,
  business: `query OneBusiness($businessId: ID!) { business(id: $businessId) { id name isPersonal currency { code } } }`,
  customer: `query OneCustomers($businessId: ID!, $page: Int!, $pageSize: Int!, $modifiedAtAfter: DateTime) {
  business(id: $businessId) { id customers(page: $page, pageSize: $pageSize, sort: [CREATED_AT_ASC], modifiedAtAfter: $modifiedAtAfter) {
    ${PAGE_INFO}
    edges { node { id name firstName lastName email phone website internalNotes isArchived currency { code }
      address { addressLine1 addressLine2 city province { code name } country { code name } postalCode } createdAt modifiedAt } } } } }`,
  product: `query OneProducts($businessId: ID!, $page: Int!, $pageSize: Int!) {
  business(id: $businessId) { id products(page: $page, pageSize: $pageSize) {
    ${PAGE_INFO}
    edges { node { id name description unitPrice isSold isBought isArchived incomeAccount { id } createdAt modifiedAt } } } } }`,
  account: `query OneAccounts($businessId: ID!, $page: Int!, $pageSize: Int!) {
  business(id: $businessId) { id accounts(page: $page, pageSize: $pageSize) {
    ${PAGE_INFO}
    edges { node { id name description displayId currency { code } type { name value } subtype { name value } isArchived } } } } }`,
  tax_rate: `query OneSalesTaxes($businessId: ID!, $page: Int!, $pageSize: Int!) {
  business(id: $businessId) { id salesTaxes(page: $page, pageSize: $pageSize) {
    ${PAGE_INFO}
    edges { node { id name abbreviation rate isCompound isArchived } } } } }`,
  // Lines taxed by two Wave taxes become one combined One rate: found by scanning invoice lines.
  taxPairs: `query OneTaxPairs($businessId: ID!, $page: Int!, $pageSize: Int!, $modifiedAtAfter: DateTime) {
  business(id: $businessId) { id invoices(page: $page, pageSize: $pageSize, sort: [CREATED_AT_ASC], modifiedAtAfter: $modifiedAtAfter) {
    ${PAGE_INFO}
    edges { node { id items { taxes { salesTax { id name abbreviation rate isCompound } } } } } } } }`,
  invoice: `query OneInvoices($businessId: ID!, $page: Int!, $pageSize: Int!, $modifiedAtAfter: DateTime) {
  business(id: $businessId) { id invoices(page: $page, pageSize: $pageSize, sort: [CREATED_AT_ASC], modifiedAtAfter: $modifiedAtAfter) {
    ${PAGE_INFO}
    edges { node { id invoiceNumber invoiceDate dueDate status customer { id name } currency { code }
      subtotal { raw value } taxTotal { raw value } total { raw value } amountDue { raw value }
      items { product { id } account { id } description quantity unitPrice subtotal { raw value } total { raw value } taxes { amount { raw value } rate salesTax { id isCompound } } }
      createdAt modifiedAt } } } } }`,
  customerCreate: `mutation OneCustomerCreate($input: CustomerCreateInput!) { customerCreate(input: $input) { didSucceed inputErrors { code message path } customer { id } } }`,
  customerPatch: `mutation OneCustomerPatch($input: CustomerPatchInput!) { customerPatch(input: $input) { didSucceed inputErrors { code message path } customer { id } } }`,
  invoiceCreate: `mutation OneInvoiceCreate($input: InvoiceCreateInput!) { invoiceCreate(input: $input) { didSucceed inputErrors { code message path } invoice { id } } }`,
} as const;

const GQL_CODE: Record<string, ProviderErrorCode> = {
  UNAUTHENTICATED: "auth", FORBIDDEN: "permission", UNAUTHORIZED: "permission", NOT_FOUND: "not_found",
  BAD_USER_INPUT: "invalid", GRAPHQL_VALIDATION_FAILED: "invalid", GRAPHQL_PARSE_FAILED: "invalid", INVALID_INPUT: "invalid",
  TOO_MANY_REQUESTS: "rate_limited", RATE_LIMITED: "rate_limited", THROTTLED: "rate_limited",
  INTERNAL_SERVER_ERROR: "unavailable", SERVICE_UNAVAILABLE: "unavailable",
};

const INVOICE_STATUS: Record<string, string> = {
  DRAFT: "draft", SAVED: "open", SENT: "open", VIEWED: "open", UNPAID: "open", PARTIAL: "open",
  OVERDUE: "overdue", PAID: "paid", OVERPAID: "paid",
};
const ACCOUNT_TYPE: Record<string, string> = { ASSET: "asset", LIABILITY: "liability", EQUITY: "equity", INCOME: "income", EXPENSE: "expense" };

export function mapRecord(kind: NeutralKind, n: J): NeutralRecord {
  const f: Record<string, FieldValue> = {};
  const rec: NeutralRecord = { kind, externalId: str(n.id) ?? "", updatedAt: iso(n.modifiedAt), fields: f };
  if (kind === "customer") {
    put(f, "name", str(n.name) ?? ([str(n.firstName), str(n.lastName)].filter(Boolean).join(" ") || null));
    put(f, "email", str(n.email));
    put(f, "phone", str(n.phone));
    put(f, "website", str(n.website));
    const a = obj(n.address);
    if (a) {
      put(f, "address", [str(a.addressLine1), str(a.addressLine2)].filter(Boolean).join(", ") || null);
      put(f, "city", str(a.city));
      put(f, "region", str(obj(a.province)?.code));
      put(f, "postal_code", str(a.postalCode));
      put(f, "country", str(obj(a.country)?.code));
    }
    put(f, "currency", str(obj(n.currency)?.code));
    put(f, "notes", str(n.internalNotes));
    f.active = n.isArchived !== true;
  } else if (kind === "product") {
    put(f, "name", str(n.name));
    put(f, "description", str(n.description));
    put(f, "unit_price_cents", n.unitPrice === null || n.unitPrice === undefined ? null : toCents(String(n.unitPrice)));
    f.active = n.isArchived !== true;
  } else if (kind === "account") {
    put(f, "name", str(n.name));
    put(f, "code", str(n.displayId));
    put(f, "type", ACCOUNT_TYPE[str(obj(n.type)?.value) ?? ""] ?? null);
    put(f, "subtype", WAVE_KIND[str(obj(n.subtype)?.value) ?? ""] ?? null);
    put(f, "currency", str(obj(n.currency)?.code));
    f.active = n.isArchived !== true;
  } else if (kind === "tax_rate") {
    const abbr = str(n.abbreviation), name = str(n.name);
    put(f, "name", abbr && name && abbr !== name ? `${name} (${abbr})` : name ?? abbr);
    const r = numish(n.rate);
    // Wave rates are fractions (0.13); keep 5 decimals of the percent.
    put(f, "rate_percent", r === null ? null : Math.round(r * 100 * 100_000) / 100_000);
    // A compound (tax on tax) Wave tax has no One equivalent; its lines stay unmapped.
    f.active = n.isArchived !== true;
  } else if (kind === "invoice") {
    const c = obj(n.customer);
    put(f, "number", str(n.invoiceNumber));
    put(f, "counterparty_external_id", str(c?.id));
    put(f, "counterparty_name", str(c?.name));
    put(f, "issue_date", ymd(n.invoiceDate));
    put(f, "due_date", ymd(n.dueDate));
    put(f, "currency", str(obj(n.currency)?.code));
    put(f, "subtotal_cents", moneyCents(n.subtotal));
    put(f, "tax_cents", moneyCents(n.taxTotal));
    put(f, "total_cents", moneyCents(n.total));
    put(f, "balance_cents", moneyCents(n.amountDue));
    put(f, "status", INVOICE_STATUS[str(n.status) ?? ""] ?? null);
    rec.lines = arr(n.items).map(obj).filter((i): i is J => !!i).map((i): NeutralLine => {
      const taxList = arr(i.taxes).map(obj).filter((t): t is J => !!t);
      const taxes = taxList.map((t) => moneyCents(t.amount)).filter((t): t is number => t !== null);
      // One line, one rate: a line taxed by one Wave sales tax names it. Several taxes on one line (e.g. GST + PST)
      // have no single matching rate in One yet; the tax amount still travels so the mismatch is explained.
      const taxes2 = taxList.map((t) => obj(t.salesTax)).filter((x): x is J => !!x && !!str(x.id));
      const taxIds = taxes2.map((x) => str(x.id)!);
      const comboOk = taxIds.length >= 2 && taxes2.every((x) => x.isCompound !== true);
      return {
        description: str(i.description),
        quantity: numish(i.quantity),
        unitAmountCents: i.unitPrice === null || i.unitPrice === undefined ? null : toCents(String(i.unitPrice)),
        amountCents: moneyCents(i.subtotal) ?? 0,
        itemExternalId: str(obj(i.product)?.id),
        accountExternalId: str(obj(i.account)?.id),
        taxCents: taxes.length ? taxes.reduce((a, b) => a + b, 0) : null,
        // One tax -> that rate; two or more additive taxes -> their combined rate; any compound tax -> unmapped.
        taxRateExternalId: taxIds.length === 1 ? taxIds[0]! : comboOk ? comboId(taxIds) : null,
      };
    });
  }
  // Archived in Wave = inactive, not gone (same as Xero ARCHIVED): customers, products, accounts and taxes come in
  // archived and get a record link, so a document naming them links to that record instead of creating an unlinked
  // copy that disconnect-with-removal cannot find (check A2 N1: Quarry Road Cycles). Only documents can be "deleted".
  if (n.isArchived === true && (kind === "invoice" || kind === "bill" || kind === "payment")) rec.deleted = true;
  return rec;
}

/** Stable id of a combined rate: the sorted Wave tax ids, so every line with the same set links to one rate. */
export const comboId = (ids: string[]) => `combo:${[...ids].sort().join("+")}`;
const pct = (rate: unknown) => { const r = numish(rate); return r === null ? null : Math.round(r * 100 * 100_000) / 100_000; };

/** Combined rate for one line's taxes (Wave order for the name; parts in that order). */
export function comboRecord(taxes: J[]): NeutralRecord | null {
  const parts = taxes.map((t) => ({ name: str(t.abbreviation) ?? str(t.name) ?? "Tax", pct: pct(t.rate) }));
  if (parts.length < 2 || parts.some((p) => p.pct === null)) return null;
  return { kind: "tax_rate", externalId: comboId(taxes.map((t) => str(t.id)!)), updatedAt: null, fields: {
    name: parts.map((p) => p.name).join(" + "), components: parts.map((p) => `${p.name} ${p.pct}`),
    rate_percent: Math.round(parts.reduce((a, p) => a + p.pct!, 0) * 100_000) / 100_000, active: true } };
}

const fstr = (f: Record<string, FieldValue>, k: string): string | undefined => (typeof f[k] === "string" && f[k] !== "" ? (f[k] as string) : undefined);
const dec = (c: number | null | undefined): string | undefined => (typeof c === "number" ? (c / 100).toFixed(2) : undefined);

export const createWaveClient: ClientFactory = (auth: ProviderAuth, http: HttpFn, opts = {}) => {
  const endpoint = opts.baseUrl ?? WAVE_ENDPOINT;
  const token = auth.kind === "oauth2" ? auth.accessToken : auth.kind === "api_key" ? auth.apiKey : null;
  let businessId: string | undefined = auth.kind === "oauth2" ? auth.businessId : auth.kind === "api_key" ? auth.accountId : undefined;

  async function gql(query: string, variables: J): Promise<J> {
    if (!token) throw new ProviderError("auth", plainMessage("auth", NAME));
    const operationName = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
    let res: Response;
    try {
      res = await http(new Request(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ query, variables, operationName }),
      }));
    } catch {
      throw new ProviderError("unavailable", plainMessage("unavailable", NAME));
    }
    if (!res.ok) { await res.body?.cancel(); throw classifyHttpError(NAME, res.status, res.headers); }
    let body: J | undefined;
    try { body = obj(await res.json()); } catch { /* fall through */ }
    if (!body) throw new ProviderError("unavailable", plainMessage("unavailable", NAME), { status: res.status });
    const errors = arr(body.errors).map(obj).filter((e): e is J => !!e);
    if (errors.length) {
      const codes = errors.map((e) => str(obj(e.extensions)?.code) ?? "");
      const code = codes.map((c) => GQL_CODE[c]).find((c) => c !== undefined) ?? "unknown";
      throw new ProviderError(code, plainMessage(code, NAME), { status: res.status, retryAfterSeconds: code === "rate_limited" ? 30 : null });
    }
    const data = obj(body.data);
    if (!data) throw new ProviderError("unknown", plainMessage("unknown", NAME), { status: res.status });
    return data;
  }

  async function business(): Promise<string> {
    if (businessId) return businessId;
    const first = obj(obj(arr(obj((await gql(QUERIES.businesses, {})).businesses)?.edges)[0])?.node);
    const id = str(first?.id);
    if (!id) throw new ProviderError("not_found", `${NAME} has no business on this connection.`);
    businessId = id;
    return id;
  }

  function mutationResult(data: J, field: string, entity: string): { externalId: string } {
    const r = obj(data[field]);
    if (r?.didSucceed !== true) throw new ProviderError("invalid", plainMessage("invalid", NAME));
    const id = str(obj(r[entity])?.id);
    if (!id) throw new ProviderError("unknown", plainMessage("unknown", NAME));
    return { externalId: id };
  }

  async function taxPairsPage(req: PageRequest): Promise<PageResult> {
    const page = Math.max(1, Number.parseInt(req.cursor!.slice(2), 10) || 1);
    const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(req.pageSize) || 50));
    const vars: J = { businessId: await business(), page, pageSize };
    if (req.since) vars.modifiedAtAfter = new Date(req.since).toISOString();
    const b = obj((await gql(QUERIES.taxPairs, vars)).business);
    if (!b) throw new ProviderError("not_found", plainMessage("not_found", NAME));
    const conn = obj(b.invoices);
    const seen = new Map<string, NeutralRecord>();
    for (const e of arr(conn?.edges)) for (const it of arr(obj(obj(e)?.node)?.items)) {
      const ts = arr(obj(it)?.taxes).map((t) => obj(obj(t)?.salesTax)).filter((x): x is J => !!x && !!str(x.id));
      if (ts.length < 2 || ts.some((t) => t.isCompound === true)) continue;
      const r = comboRecord(ts);
      if (r && !seen.has(r.externalId)) seen.set(r.externalId, r);
    }
    const info = obj(conn?.pageInfo);
    const current = typeof info?.currentPage === "number" ? info.currentPage : page;
    const total = typeof info?.totalPages === "number" ? info.totalPages : current;
    return { records: [...seen.values()], nextCursor: current < total ? `i:${current + 1}` : null };
  }

  const client: ProviderClient & ProviderWriter = {
    provider: "wave",
    name: NAME,
    kinds: KINDS,

    async testConnection() {
      const id = await business();
      const b = obj((await gql(QUERIES.business, { businessId: id })).business);
      if (!b) throw new ProviderError("not_found", plainMessage("not_found", NAME));
      // Wave has no sandbox environment.
      return { account: str(b.name) ?? NAME, sandbox: false, currency: str(obj(b.currency)?.code)?.toUpperCase() ?? null, accountId: str(b.id) };
    },

    async fetchPage(req: PageRequest): Promise<PageResult> {
      if (!(KINDS as readonly string[]).includes(req.kind)) throw new ProviderError("invalid", `${NAME} does not provide this kind of record.`);
      const kind = req.kind as (typeof KINDS)[number];
      if (kind === "tax_rate" && req.cursor?.startsWith("i:")) return taxPairsPage(req);
      const page = req.cursor ? Math.max(1, Number.parseInt(req.cursor.replace(/^t:/, ""), 10) || 1) : 1;
      const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(req.pageSize) || 50));
      const vars: J = { businessId: await business(), page, pageSize };
      const serverFilter = kind === "customer" || kind === "invoice";
      if (serverFilter && req.since) vars.modifiedAtAfter = new Date(req.since).toISOString();
      const b = obj((await gql(QUERIES[kind], vars)).business);
      if (!b) throw new ProviderError("not_found", plainMessage("not_found", NAME));
      const conn = obj(b[kind === "tax_rate" ? "salesTaxes" : `${kind}s`]);
      const info = obj(conn?.pageInfo);
      let records = arr(conn?.edges).map((e) => obj(obj(e)?.node)).filter((n): n is J => !!n).map((n) => mapRecord(kind, n));
      // Products have no modified-at filter: filter here. Accounts expose no modified time: always returned in full.
      if (kind === "product" && req.since) {
        const t = Date.parse(req.since);
        records = records.filter((r) => r.updatedAt === null || Date.parse(r.updatedAt) >= t);
      }
      const current = typeof info?.currentPage === "number" ? info.currentPage : page;
      const total = typeof info?.totalPages === "number" ? info.totalPages : current;
      // Sales taxes done -> scan invoice lines for combined pairs.
      if (kind === "tax_rate") return { records, nextCursor: current < total ? `t:${current + 1}` : "i:1" };
      return { records, nextCursor: current < total ? String(current + 1) : null };
    },

    // Wave mutations take no idempotency key; the sync engine must not retry a create blindly after a timeout.
    async push(record, _idempotencyKey) {
      const f = record.fields;
      const id = await business();
      if (record.kind === "customer") {
        const input: J = { name: fstr(f, "name"), email: fstr(f, "email"), phone: fstr(f, "phone"), website: fstr(f, "website"), internalNotes: fstr(f, "notes"), currency: fstr(f, "currency") };
        if (fstr(f, "address") || fstr(f, "city")) {
          input.address = { addressLine1: fstr(f, "address"), city: fstr(f, "city"), provinceCode: fstr(f, "region"), countryCode: fstr(f, "country"), postalCode: fstr(f, "postal_code") };
        }
        if (record.externalId) {
          return mutationResult(await gql(QUERIES.customerPatch, { input: { id: record.externalId, ...input } }), "customerPatch", "customer");
        }
        if (!input.name) throw new ProviderError("invalid", `${NAME} needs a name for every customer.`);
        return mutationResult(await gql(QUERIES.customerCreate, { input: { businessId: id, ...input } }), "customerCreate", "customer");
      }
      if (record.kind === "invoice") {
        if (record.externalId) throw new ProviderError("invalid", `${NAME} does not allow changing an invoice from One yet.`);
        const customerId = fstr(f, "counterparty_external_id");
        if (!customerId) throw new ProviderError("invalid", `${NAME} needs a customer on every invoice.`);
        const items = (record.lines ?? []).map((l) => {
          if (!l.itemExternalId) throw new ProviderError("invalid", `${NAME} needs a product on every invoice line.`);
          return { productId: l.itemExternalId, description: l.description ?? undefined, quantity: String(l.quantity ?? 1), unitPrice: dec(l.unitAmountCents ?? l.amountCents) };
        });
        const input: J = { businessId: id, customerId, items, invoiceNumber: fstr(f, "number"), invoiceDate: fstr(f, "issue_date"), dueDate: fstr(f, "due_date"), currency: fstr(f, "currency"), status: f.status === "open" ? "SAVED" : "DRAFT" };
        return mutationResult(await gql(QUERIES.invoiceCreate, { input }), "invoiceCreate", "invoice");
      }
      throw new ProviderError("invalid", `${NAME} does not accept this kind of record from One yet.`);
    },
  };
  return client;
};

export default createWaveClient;

/** Wave AccountSubtype -> One account kind. Only the subtypes that mean exactly one part; generic payables stay plain.
 *  (Wave GraphQL AccountSubtypeValue; names other than CASH_AND_BANK are from the public schema docs, not yet seen on a
 *  real business.) */
const WAVE_KIND: Record<string, string> = {
  CASH_AND_BANK: "bank", MONEY_IN_TRANSIT: "cash",
  RECEIVABLE_INVOICES: "ar", SYSTEM_RECEIVABLE_INVOICE: "ar",
  PAYABLE_BILLS: "ap", SYSTEM_PAYABLE_BILL: "ap",
  SALES_TAX: "tax",
};
