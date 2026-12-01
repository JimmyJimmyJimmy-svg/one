/**
 * In-process mock of Wave's public GraphQL API (https://gql.waveapps.com/graphql/public), built from Wave's
 * published API reference (developer.waveapps.com > API Reference: Query.businesses / Query.business,
 * Business.customers / products / accounts / invoices, Money, PageInfo, CustomerCreateInput, InvoiceCreateInput,
 * and the Errors page). Seed data is synthetic.
 *
 * Mirrors: single POST endpoint; Bearer auth; {query, variables, operationName} body; errors on HTTP 200 as
 * {errors:[{message, extensions:{code}}], data:null} (UNAUTHENTICATED for a bad token, GRAPHQL_VALIDATION_FAILED
 * for unknown fields, NOT_FOUND for an unknown business); page/pageSize connections with
 * pageInfo {currentPage totalPages totalCount}; Money {raw (minor units Int), value (decimal String)};
 * Decimal scalars (unitPrice, quantity) as strings; mutations return {didSucceed, inputErrors, <entity>}.
 * The mock does not execute selection sets: it returns whole nodes, but rejects any identifier in the document
 * that is not in its known-schema list (a cheap guard against typos in client queries).
 *
 * Unsure (check against a real Wave business; there is no sandbox): whether Customer has `isArchived`; whether
 * customers/invoices take `modifiedAtAfter` and whether it is strictly-after (mock: strict); CustomerSort /
 * InvoiceSort enum names (CREATED_AT_ASC); whether Money exposes `raw` (else only `value`/`minorUnitValue`);
 * InvoiceItem `taxes { amount rate salesTax { id } }` shape; SalesTax.rate as a fraction (0.13) vs a percent; Account `displayId` as the account code; whether products/accounts
 * include archived rows by default; the max pageSize; whether rate limiting is HTTP 429 (+ Retry-After) or a
 * GraphQL error code; exact error codes for permission failures; address input field names (provinceCode/countryCode).
 */
import { json, type MockServer } from "../types.ts";
import { WAVE_ENDPOINT } from "./client.ts";

type J = Record<string, unknown>;

export const WAVE_MOCK_TOKEN = "wave-mock-access-token-3be0";
export const WAVE_MOCK_BUSINESS = btoa("Business:5d4c3b2a-1f0e-4d9c-8b7a-6f5e4d3c2b1a");

const money = (cents: number, code = "CAD") => ({ raw: cents, value: (cents / 100).toFixed(2), currency: { code } });
const T0 = Date.parse("2026-01-01T15:00:00Z");
const day = 86_400_000;
const stamp = (i: number) => new Date(T0 + i * day).toISOString();
const gid = (type: string, n: number) => btoa(`Business:5d4c3b2a;${type}:${n}`);

function seed() {
  const names = ["Harbor Lane Bakery", "Northfield Dental", "Pine & Pixel Studio", "Quarry Road Cycles", "Bluewater Tutors", "Copperleaf Florist", "Lantern Hill Books"];
  const customers: J[] = names.map((name, i) => ({
    id: gid("Customer", i + 1), name, firstName: null, lastName: null, email: `hello${i + 1}@example.com`, phone: `416-555-01${i}${i}`,
    website: i === 2 ? "https://pinepixel.example" : null, internalNotes: null, isArchived: i === 3, currency: { code: "CAD" },
    address: { addressLine1: `${30 + i} King St W`, addressLine2: null, city: "Toronto", province: { code: "CA-ON", name: "Ontario" }, country: { code: "CA", name: "Canada" }, postalCode: "M5H 1A1" },
    createdAt: stamp(i), modifiedAt: stamp(i),
  }));
  const products: J[] = [
    ["Design hour", "Design work, per hour", "85.00"], ["Printed cards (box)", null, "42.50"],
    ["Rush fee", null, "25.00"], ["Legacy retainer", null, "1200.00"],
  ].map(([name, description, unitPrice], i) => ({
    id: gid("Product", i + 1), name, description, unitPrice, isSold: true, isBought: false, isArchived: i === 3,
    incomeAccount: { id: gid("Account", 2) }, createdAt: stamp(i), modifiedAt: stamp(i),
  }));
  const accounts: J[] = [
    ["Cash on Hand", "1000", "ASSET", "CASH_AND_BANK"], ["Sales", "4000", "INCOME", "INCOME"],
    ["Accounts Payable", "2000", "LIABILITY", "PAYABLE_BILLS"], ["Owner Investment", "3000", "EQUITY", "OWNERS_EQUITY"],
    ["Office Supplies", "5100", "EXPENSE", "OPERATING_EXPENSE"],
  ].map(([name, displayId, type, subtype], i) => ({
    id: gid("Account", i + 1), name, description: null, displayId, currency: { code: "CAD" },
    type: { name: type, value: type }, subtype: { name: subtype, value: subtype }, isArchived: i === 4,
  }));
  // Business.salesTaxes: SalesTax { id name abbreviation rate isArchived } (rate as a decimal fraction, 0.13 = 13 %).
  const salesTaxes: J[] = [
    { id: gid("SalesTax", 1), name: "Harmonized Sales Tax", abbreviation: "HST", rate: "0.13", isArchived: false, createdAt: stamp(0), modifiedAt: stamp(0) },
    { id: gid("SalesTax", 2), name: "Goods and Services Tax", abbreviation: "GST", rate: "0.05", isArchived: false, createdAt: stamp(1), modifiedAt: stamp(1) },
    { id: gid("SalesTax", 3), name: "Provincial Sales Tax", abbreviation: "PST", rate: "0.07", isArchived: false, createdAt: stamp(2), modifiedAt: stamp(2) },
  ].map((t) => ({ ...t, isCompound: false }));
  const taxRef = (n: number) => { const t = salesTaxes[n - 1]!; return { id: t.id, name: t.name, abbreviation: t.abbreviation, rate: t.rate, isCompound: t.isCompound }; };
  const statuses = ["SENT", "PAID", "DRAFT", "OVERDUE", "PARTIAL", "VIEWED", "SAVED"];
  const invoices: J[] = statuses.map((status, i) => {
    const qty = i + 1;
    const l1 = qty * 8500;
    const tax1 = Math.round(l1 * 0.13);
    const l2 = 4250;
    // The last invoice's second line is taxed GST + PST (two additive taxes on one line, as in BC/MB/SK).
    const dual = i === statuses.length - 1;
    const tax2 = dual ? Math.round(l2 * 0.05) + Math.round(l2 * 0.07) : Math.round(l2 * 0.13);
    const subtotal = l1 + l2;
    const tax = tax1 + tax2;
    const total = subtotal + tax;
    const c = customers[i % names.length] as J;
    return {
      id: gid("Invoice", i + 1), invoiceNumber: String(1001 + i), invoiceDate: `2026-01-${String(5 + i).padStart(2, "0")}`, dueDate: `2026-02-${String(4 + i).padStart(2, "0")}`,
      status, customer: { id: c.id, name: c.name }, currency: { code: "CAD" },
      subtotal: money(subtotal), taxTotal: money(tax), total: money(total),
      amountDue: money(status === "PAID" ? 0 : status === "PARTIAL" ? total - 5000 : total),
      items: [
        { product: { id: gid("Product", 1) }, account: { id: gid("Account", 2) }, description: "Brand refresh", quantity: String(qty), unitPrice: "85.00", subtotal: money(l1), total: money(l1 + tax1), taxes: [{ amount: money(tax1), rate: "0.13", salesTax: taxRef(1) }] },
        { product: { id: gid("Product", 2) }, account: { id: gid("Account", 2) }, description: "Printed cards (box)", quantity: "1", unitPrice: "42.50", subtotal: money(l2), total: money(l2 + tax2), taxes: dual
          ? [{ amount: money(Math.round(l2 * 0.05)), rate: "0.05", salesTax: taxRef(2) }, { amount: money(Math.round(l2 * 0.07)), rate: "0.07", salesTax: taxRef(3) }]
          : [{ amount: money(tax2), rate: "0.13", salesTax: taxRef(1) }] },
      ],
      createdAt: stamp(i), modifiedAt: stamp(i),
    };
  });
  return { customers, products, accounts, invoices, salesTaxes };
}

export type WaveDb = ReturnType<typeof seed>;

/** Identifiers the mock's schema knows (fields, arguments, types, enums, keywords). */
const KNOWN = new Set(`query mutation businesses business id name isPersonal currency code edges node page pageSize sort
  customers products accounts invoices pageInfo currentPage totalPages totalCount firstName lastName email phone website
  internalNotes isArchived address addressLine1 addressLine2 city province country postalCode createdAt modifiedAt
  modifiedAtAfter modifiedAtBefore description unitPrice isSold isBought incomeAccount displayId type subtype value
  invoiceNumber invoiceDate dueDate status customer subtotal taxTotal total amountDue raw items product account quantity
  taxes amount rate salesTax salesTaxes abbreviation isCompound customerCreate customerPatch invoiceCreate input didSucceed inputErrors message path invoice
  ID Int String DateTime Boolean CustomerCreateInput CustomerPatchInput InvoiceCreateInput
  CREATED_AT_ASC CREATED_AT_DESC MODIFIED_AT_ASC MODIFIED_AT_DESC NAME_ASC NAME_DESC true false null`.split(/\s+/));

const gqlError = (code: string, message: string) => json(200, { errors: [{ message, locations: [], extensions: { code } }], data: null });

export interface WaveMock extends MockServer {
  readonly token: string;
  readonly businessId: string;
  readonly db: WaveDb;
  /** GraphQL operations seen: operationName + variables (never headers). */
  readonly operations: { operationName: string | null; variables: J; query: string }[];
  /** Next request returns HTTP 200 with a GraphQL error carrying this extensions.code. */
  failNextGraphQL(code: string, message?: string): void;
  touch(collection: keyof WaveDb, id: string, atIso: string, patch?: J): void;
}

export function createMock(): WaveMock {
  const db = seed();
  const calls: MockServer["calls"] = [];
  const operations: WaveMock["operations"] = [];
  const failures: ({ kind: "http"; status: number; retryAfter: number | undefined } | { kind: "gql"; code: string; message: string })[] = [];
  let seq = 100;

  function connection(rows: J[], vars: J): Response | J {
    const page = vars.page;
    const pageSize = vars.pageSize;
    if (typeof page !== "number" || typeof pageSize !== "number" || page < 1 || pageSize < 1) return gqlError("BAD_USER_INPUT", "page and pageSize must be positive integers");
    const totalPages = Math.ceil(rows.length / pageSize);
    return { pageInfo: { currentPage: page, totalPages, totalCount: rows.length }, edges: rows.slice((page - 1) * pageSize, page * pageSize).map((node) => ({ node })) };
  }

  function afterFilter(rows: J[], vars: J): J[] {
    const after = typeof vars.modifiedAtAfter === "string" ? Date.parse(vars.modifiedAtAfter) : null;
    return after === null ? rows : rows.filter((r) => Date.parse(String(r.modifiedAt)) > after);
  }

  function mutation(field: string, input: J): Response {
    const fail = (message: string, path: string) => json(200, { data: { [field]: { didSucceed: false, inputErrors: [{ code: "INVALID", message, path: ["input", path] }], customer: null, invoice: null } } });
    const now = new Date().toISOString();
    if (field === "customerCreate") {
      if (input.businessId !== WAVE_MOCK_BUSINESS) return gqlError("NOT_FOUND", "Business not found");
      if (typeof input.name !== "string" || !input.name) return fail("Name is required", "name");
      const { businessId: _b, currency, ...rest } = input;
      const row: J = { ...rest, id: gid("Customer", seq++), currency: { code: currency ?? "CAD" }, isArchived: false, createdAt: now, modifiedAt: now };
      db.customers.push(row);
      return json(200, { data: { customerCreate: { didSucceed: true, inputErrors: [], customer: { id: row.id } } } });
    }
    if (field === "customerPatch") {
      const row = db.customers.find((c) => c.id === input.id);
      if (!row) return fail("Customer not found", "id");
      const { id: _i, currency, ...rest } = input;
      Object.assign(row, Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)), currency ? { currency: { code: currency } } : {}, { modifiedAt: now });
      return json(200, { data: { customerPatch: { didSucceed: true, inputErrors: [], customer: { id: row.id } } } });
    }
    if (field === "invoiceCreate") {
      if (input.businessId !== WAVE_MOCK_BUSINESS) return gqlError("NOT_FOUND", "Business not found");
      const cust = db.customers.find((c) => c.id === input.customerId);
      if (!cust) return fail("Customer not found", "customerId");
      const items = Array.isArray(input.items) ? (input.items as J[]) : [];
      for (const it of items) if (!db.products.some((p) => p.id === it.productId)) return fail("Product not found", "items");
      const lines = items.map((it) => {
        const cents = Math.round(Number(it.unitPrice ?? 0) * 100 * Number(it.quantity ?? 1));
        return { product: { id: it.productId }, account: { id: gid("Account", 2) }, description: it.description ?? null, quantity: String(it.quantity ?? "1"), unitPrice: String(it.unitPrice ?? "0"), subtotal: money(cents), total: money(cents), taxes: [] };
      });
      const sum = lines.reduce((a, l) => a + l.subtotal.raw, 0);
      const row: J = {
        id: gid("Invoice", seq++), invoiceNumber: input.invoiceNumber ?? String(2000 + seq), invoiceDate: input.invoiceDate ?? now.slice(0, 10), dueDate: input.dueDate ?? null,
        status: input.status ?? "DRAFT", customer: { id: cust.id, name: cust.name }, currency: { code: input.currency ?? "CAD" },
        subtotal: money(sum), taxTotal: money(0), total: money(sum), amountDue: money(sum), items: lines, createdAt: now, modifiedAt: now,
      };
      db.invoices.push(row);
      return json(200, { data: { invoiceCreate: { didSucceed: true, inputErrors: [], invoice: { id: row.id } } } });
    }
    return gqlError("GRAPHQL_VALIDATION_FAILED", `Cannot query field "${field}" on type "Mutation".`);
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => { query[k] = v; });
    calls.push({ method: req.method, path: url.pathname, query });

    const f = failures.shift();
    if (f?.kind === "http") {
      const h: Record<string, string> = { "content-type": "application/json" };
      if (f.retryAfter !== undefined) h["retry-after"] = String(f.retryAfter);
      return new Response(JSON.stringify({ errors: [{ message: f.status === 429 ? "Too many requests" : f.status === 401 ? "Unauthenticated" : "Internal error" }] }), { status: f.status, headers: h });
    }
    if (url.pathname !== "/graphql/public") return new Response("Not Found", { status: 404 });
    if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
    let body: J;
    try { body = (await req.json()) as J; } catch { return json(400, { errors: [{ message: "POST body sent invalid JSON.", extensions: { code: "BAD_REQUEST" } }] }); }
    const doc = typeof body.query === "string" ? body.query : "";
    const vars = body.variables && typeof body.variables === "object" ? (body.variables as J) : {};
    operations.push({ operationName: typeof body.operationName === "string" ? body.operationName : null, variables: vars, query: doc });
    if (f?.kind === "gql") return gqlError(f.code, f.message);
    if (req.headers.get("authorization") !== `Bearer ${WAVE_MOCK_TOKEN}`) return gqlError("UNAUTHENTICATED", "You must be logged in to perform this action.");

    if (!doc.trim()) return gqlError("GRAPHQL_PARSE_FAILED", "Syntax Error: Unexpected <EOF>.");
    // Ignore string literals and the client-chosen operation name.
    const stripped = doc.replace(/"(?:[^"\\]|\\.)*"/g, "").replace(/^(\s*(?:query|mutation)\s+)\w+/, "$1");
    for (const tok of stripped.match(/\$?[A-Za-z_]\w*/g) ?? []) {
      if (!tok.startsWith("$") && !KNOWN.has(tok)) return gqlError("GRAPHQL_VALIDATION_FAILED", `Cannot query field "${tok}".`);
    }
    const mut = /^\s*mutation\b[^{]*\{\s*(\w+)\s*\(/.exec(doc);
    if (mut?.[1]) return mutation(mut[1], (vars.input && typeof vars.input === "object" ? vars.input : {}) as J);

    if (/\bbusinesses\s*\(/.test(doc)) {
      return json(200, { data: { businesses: { pageInfo: { currentPage: 1, totalPages: 1, totalCount: 1 }, edges: [{ node: { id: WAVE_MOCK_BUSINESS, name: "Maple Print Co.", isPersonal: false } }] } } });
    }
    if (!/\bbusiness\s*\(/.test(doc)) return gqlError("GRAPHQL_VALIDATION_FAILED", "Unsupported operation");
    if (vars.businessId !== WAVE_MOCK_BUSINESS) return json(200, { errors: [{ message: "Business not found", path: ["business"], extensions: { code: "NOT_FOUND" } }], data: { business: null } });
    const biz: J = { id: WAVE_MOCK_BUSINESS, name: "Maple Print Co.", isPersonal: false, currency: { code: "CAD" } };
    for (const key of ["customers", "products", "accounts", "invoices", "salesTaxes"] as const) {
      if (!new RegExp(`\\b${key}\\s*\\(`).test(doc)) continue;
      const rows = key === "customers" || key === "invoices" ? afterFilter(db[key], vars) : db[key];
      const conn = connection(rows, vars);
      if (conn instanceof Response) return conn;
      biz[key] = conn;
    }
    return json(200, { data: { business: biz } });
  }

  return {
    baseUrl: WAVE_ENDPOINT,
    token: WAVE_MOCK_TOKEN,
    businessId: WAVE_MOCK_BUSINESS,
    db,
    calls,
    operations,
    handle,
    failNext(status, n = 1, retryAfterSeconds) {
      for (let i = 0; i < n; i++) failures.push({ kind: "http", status, retryAfter: retryAfterSeconds });
    },
    failNextGraphQL(code, message = "Request failed") { failures.push({ kind: "gql", code, message }); },
    touch(collection, id, atIso, patch = {}) {
      const row = (db[collection] as J[]).find((r) => r.id === id);
      if (!row) throw new Error(`no ${collection} ${id}`);
      Object.assign(row, patch, { modifiedAt: new Date(Date.parse(atIso)).toISOString() });
    },
  };
}
