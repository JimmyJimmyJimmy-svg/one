/**
 * Shared core for provider clients (shared by every provider: change it additively).
 *
 * A provider client turns one external API into pages of NeutralRecords. It knows nothing about One's
 * database, contract or modules: the sync engine (src/sync) plans upserts, and module record adapters map
 * neutral fields into CRM/ERP/Marketing/Messaging records. Clients take an injected `http` function so the
 * same code runs against the real API, an official sandbox, or an in-process mock built from the provider's
 * published API spec (src/providers/<p>/mock.ts).
 *
 * Pure TypeScript, no dependencies. Never log credentials or full request headers.
 */

export type IsoDate = string;

/** fetch-compatible transport. Production: core's outbound fetch; tests: a mock server's handle(). */
export type HttpFn = (req: Request) => Promise<Response>;

/** Credentials handed to a client for one call. Clients never persist or print them. */
export type ProviderAuth =
  | { kind: "api_key"; apiKey: string; accountId?: string }
  | { kind: "basic"; username: string; password: string }
  | { kind: "oauth2"; accessToken: string; tenantId?: string; realmId?: string; businessId?: string };

/** Record kinds a provider can bring in. Module adapters decide where each kind lands. */
export type NeutralKind =
  | "contact" | "company" | "customer" | "vendor" | "product" | "account" | "tax_rate"
  | "invoice" | "bill" | "payment" | "subscription"
  | "event" | "message" | "call";

export type FieldValue = string | number | boolean | null | string[];

export interface NeutralLine {
  description: string | null;
  quantity: number | null;
  unitAmountCents: number | null;
  amountCents: number;
  /** External id of the ledger account / item, when the provider has one. */
  accountExternalId?: string | null;
  itemExternalId?: string | null;
  taxCents?: number | null;
  /** External id of the tax rate / code the line is taxed at (kind "tax_rate"); null = not taxed. */
  taxRateExternalId?: string | null;
}

/**
 * Standard neutral field names (use these exact keys when the provider has the value; omit when it does not):
 *  contact:      first_name, last_name, full_name, email, phone, title, company_name, notes, emails (string[]), phones (string[])
 *  company /
 *  customer /
 *  vendor:       name, email, phone, website, domain, address, city, region, postal_code, country, currency, tax_id, notes
 *  product:      name, sku, description, unit_price_cents, currency, active (boolean)
 *  account:      name, code, type (asset|liability|equity|income|expense), subtype (bank|cash|ar|ap|tax; omit for plain accounts), currency, active
 *  tax_rate:     name, rate_percent (total %), components (string[] "Name percent"), active
 *  invoice/bill: number, counterparty_external_id, counterparty_name, issue_date, due_date (YYYY-MM-DD), currency,
 *                subtotal_cents, tax_cents, total_cents, balance_cents, status (draft|open|paid|void|overdue)
 *  payment:      amount_cents, currency, date, method, counterparty_external_id, applied_to (string[] invoice/bill external ids),
 *                account_external_id (the bank/deposit account the money went into or came from)
 *  subscription: customer_external_id, status, plan_name, amount_cents, currency, interval, current_period_end
 *  event:        title, start (ISO), end (ISO), all_day (boolean), location, attendees (string[] emails), organizer_email, status
 *  message:      channel (email|sms), from, to (string[]), subject, snippet, sent_at, thread_external_id, direction (inbound|outbound)
 *  call:         from, to, started_at, duration_seconds, direction, status
 * Money is always integer minor units (cents). Dates YYYY-MM-DD, timestamps ISO-8601 UTC.
 */
export interface NeutralRecord {
  kind: NeutralKind;
  /** Stable id at the provider. (provider, kind, externalId) is unique. */
  externalId: string;
  /** Provider's last-modified time; null when the provider does not expose one. */
  updatedAt: IsoDate | null;
  /** true = deleted/archived at the provider (incremental sync propagates it as a soft delete). */
  deleted?: boolean;
  fields: Record<string, FieldValue>;
  lines?: NeutralLine[];
  /** Payments: amounts applied to documents at the provider (invoice / bill external ids), minor units. */
  allocations?: NeutralAllocation[];
}

export interface NeutralAllocation { targetKind: "invoice" | "bill"; externalId: string; amountCents: number }

export interface PageRequest {
  kind: NeutralKind;
  /** Opaque cursor returned by the previous page; null = first page. */
  cursor: string | null;
  /** Incremental sync: only records changed at/after this time. null = backfill everything. */
  since: IsoDate | null;
  /** Hint; providers may cap it. */
  pageSize: number;
}

export interface PageResult {
  records: NeutralRecord[];
  /** Pass back for the next page; null when this kind is finished for this run. */
  nextCursor: string | null;
  /**
   * Watermark to store as `since` for the next incremental run, when the provider gives a better one than
   * max(updatedAt) (e.g. a sync token). Optional.
   */
  watermark?: string | null;
}

export type ProviderErrorCode =
  | "auth"          // credentials wrong, expired or revoked -> connection needs attention
  | "permission"    // valid credentials, missing scope
  | "rate_limited"  // retry after retryAfterSeconds
  | "not_found"
  | "invalid"       // our request was rejected (bug or unsupported data)
  | "unavailable"   // provider 5xx / network: retry with backoff
  | "unknown";

/** Errors carry a plain-language message safe to show to a workspace admin (no secrets, no stack). */
export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly status: number | null;
  readonly retryAfterSeconds: number | null;
  constructor(code: ProviderErrorCode, plain: string, opts: { status?: number | null; retryAfterSeconds?: number | null } = {}) {
    super(plain);
    this.name = "ProviderError";
    this.code = code;
    this.status = opts.status ?? null;
    this.retryAfterSeconds = opts.retryAfterSeconds ?? null;
  }
  get retryable(): boolean { return this.code === "rate_limited" || this.code === "unavailable"; }
}

/** Plain messages per code; clients may pass a more specific one. `name` = provider display name. */
export function plainMessage(code: ProviderErrorCode, name: string): string {
  switch (code) {
    case "auth": return `${name} did not accept the saved sign-in. Reconnect ${name} to continue syncing.`;
    case "permission": return `${name} is connected but did not grant access to this data. Reconnect and allow the requested access.`;
    case "rate_limited": return `${name} asked us to slow down. Syncing will continue automatically.`;
    case "not_found": return `${name} could not find the requested data. It may have been deleted.`;
    case "invalid": return `${name} rejected part of the data. We skipped it and will show the details below.`;
    case "unavailable": return `${name} is not responding right now. We will retry automatically.`;
    default: return `Something went wrong talking to ${name}. We will retry automatically.`;
  }
}

/** Map an HTTP failure to a ProviderError. Body is used only for classification, never echoed verbatim. */
export function classifyHttpError(name: string, status: number, headers: Headers): ProviderError {
  const ra = headers.get("retry-after");
  const retryAfter = ra && /^\d+$/.test(ra) ? Number(ra) : null;
  const code: ProviderErrorCode =
    status === 401 ? "auth" :
    status === 403 ? "permission" :
    status === 404 ? "not_found" :
    status === 429 ? "rate_limited" :
    status >= 500 ? "unavailable" :
    status >= 400 ? "invalid" : "unknown";
  return new ProviderError(code, plainMessage(code, name), { status, retryAfterSeconds: retryAfter ?? (code === "rate_limited" ? 30 : null) });
}

/** What a provider client implements. One instance per (connection, call); stateless across calls. */
export interface ProviderClient {
  /** Catalogue id, e.g. "stripe", "quickbooks", "google". */
  readonly provider: string;
  readonly name: string;
  /** Kinds this client can list. */
  readonly kinds: readonly NeutralKind[];
  /** Cheap authenticated call; returns the account label to show ("Acme Ltd (sandbox)") and, for ledgers, the
   * account's home currency (ISO 4217, upper case; null/absent when the tool has none or does not say), and the
   * provider's own id for the account when it has one (Stripe acct_, Twilio AC..., Wave business id). */
  testConnection(): Promise<{ account: string; sandbox: boolean; currency?: string | null; accountId?: string | null }>;
  fetchPage(req: PageRequest): Promise<PageResult>;
}

/** Outbound actions a provider supports (sending is separate from importing). Optional per client. */
export interface ProviderWriter {
  /** Create or update a record at the provider; returns its external id. idempotencyKey is passed through where supported. */
  push(record: Omit<NeutralRecord, "externalId" | "updatedAt"> & { externalId?: string }, idempotencyKey: string): Promise<{ externalId: string }>;
}

export type ClientFactory = (auth: ProviderAuth, http: HttpFn, opts?: { baseUrl?: string }) => ProviderClient;

/**
 * In-process mock built from the provider's PUBLISHED API spec (OpenAPI / reference docs). Mirrors real
 * auth headers, paging, filter params, error bodies and rate-limit responses closely enough that the client
 * cannot tell the difference. Seed data is synthetic (no real people).
 */
export interface MockServer {
  readonly baseUrl: string;
  handle: HttpFn;
  /** Force the next n requests to fail with this status (429 / 401 / 500) for retry/health tests. */
  failNext(status: number, n?: number, retryAfterSeconds?: number): void;
  /** Requests seen (method + path + query, no auth headers), for contract tests. */
  readonly calls: { method: string; path: string; query: Record<string, string> }[];
}

/** Helper: json Response. */
export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** Helper: integer cents from a decimal amount (string or number) without float drift. */
export function toCents(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined || v === "") return null;
  const s = typeof v === "number" ? v.toFixed(2) : v.trim();
  const m = /^(-)?(\d+)(?:\.(\d{1,}))?$/.exec(s);
  if (!m) return null;
  const frac = ((m[3] ?? "") + "00").slice(0, 3);
  const cents = Number(m[2]) * 100 + Number(frac.slice(0, 2)) + (Number(frac[2]) >= 5 ? 1 : 0);
  return m[1] ? -cents : cents;
}
