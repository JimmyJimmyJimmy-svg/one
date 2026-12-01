/**
 * Books: per-workspace settings, chart of accounts, tax rates, numbering, lock date, first-run setup.
 * Shared by every area: change it additively.
 */
import type { ModuleContext, Sql } from "@one/contract";
import { BASE_ACCOUNTS, countryPack, SYSTEM_ACCOUNTS } from "../domain/coa.ts";
import type { Account, AccountSubtype, AccountType, CashFlowCategory } from "../domain/ledger.ts";
import type { TaxRate } from "../domain/tax.ts";
import { DEFAULT_NUMBERING, formatNumber, type NumberingRule } from "../domain/schedule.ts";
import { dayOrNull, n, UserError } from "./util.ts";
import type { IsoDay } from "../domain/dates.ts";

export type DocKind = keyof typeof DEFAULT_NUMBERING;
export type SystemRole = keyof typeof SYSTEM_ACCOUNTS;

export interface Books {
  baseCurrency: string;
  country: string;
  fiscalYearStartMonth: number;
  pricesIncludeTax: boolean;
  lockDate: IsoDay | null;
  numbering: Record<DocKind, NumberingRule>;
  reminderOffsets: number[];
  paymentTermsDays: number;
  invoiceNote: string;
  allowNegativeStock: boolean;
}

export interface AccountRow extends Account {
  isSystem: boolean;
  description: string;
}

export function toBooks(r: Record<string, unknown>): Books {
  const num = (r.numbering ?? {}) as Partial<Record<DocKind, NumberingRule>>;
  return {
    baseCurrency: String(r.base_currency),
    country: String(r.country),
    fiscalYearStartMonth: n(r.fiscal_year_start_month),
    pricesIncludeTax: Boolean(r.prices_include_tax),
    lockDate: dayOrNull(r.lock_date),
    numbering: { ...DEFAULT_NUMBERING, ...num } as Record<DocKind, NumberingRule>,
    reminderOffsets: ((r.reminder_offsets as number[] | null) ?? []).map(Number),
    paymentTermsDays: n(r.payment_terms_days),
    invoiceNote: String(r.invoice_note ?? ""),
    allowNegativeStock: Boolean(r.allow_negative_stock),
  };
}

/**
 * Idempotent first-run setup: books row, chart of accounts, tax rates, default stock location, default time-off
 * policy, the main bank account. Country + currency come from the business profile. Safe to call on every request.
 */
/** The currency new books start in: the business profile's, else the country pack's. */
function firstBooksCurrency(profile: { currency?: string | null }, pack: { currency: string }): string {
  return /^[A-Z]{3}$/.test(profile.currency ?? "") ? String(profile.currency) : pack.currency;
}

/** Books currency without setting the books up (read-only): the stored one, else the one setup would choose. */
export async function readBooksCurrency(sql: Sql, ctx: ModuleContext): Promise<string> {
  const [r] = await sql`select base_currency from one_erp.books where workspace_id = ${ctx.workspace.id}`;
  if (r) return String(r.base_currency);
  const profile = await ctx.business();
  return firstBooksCurrency(profile, countryPack(profile.country ?? "XX"));
}

export async function ensureSetup(sql: Sql, ctx: ModuleContext): Promise<Books> {
  const [existing] = await sql`select * from one_erp.books where workspace_id = ${ctx.workspace.id}`;
  if (existing) return toBooks(existing);
  const profile = await ctx.business();
  const pack = countryPack(profile.country ?? "XX");
  const currency = firstBooksCurrency(profile, pack);
  // One statement for the whole first run (round trips dominate: ~100 ms each on staging). Every child insert reads
  // from `b`, so when a concurrent request already created the books row, nothing else is written here either.
  const accounts = BASE_ACCOUNTS.map((a) => ({ code: a.code, name: a.name, type: a.type, subtype: a.subtype, cfc: a.cashFlowCategory ?? null, sys: a.system ?? false }));
  const taxRates = pack.taxRates.map((t, i) => ({ ord: i, key: t.key, name: t.name, components: t.components.map((c) => ({ id: c.key, name: c.name, ratePercent: c.ratePercent })) }));
  const [r] = await sql`
    with b as (
      insert into one_erp.books (workspace_id, base_currency, country, fiscal_year_start_month, prices_include_tax, numbering)
      values (${ctx.workspace.id}, ${currency}, ${pack.country}, ${pack.fiscalYearStartMonth}, ${pack.pricesIncludeTax}, ${sql.json(DEFAULT_NUMBERING)})
      on conflict (workspace_id) do nothing returning *),
    acc as (
      insert into one_erp.accounts (workspace_id, code, name, type, subtype, cash_flow_category, is_system)
      select b.workspace_id, x.code, x.name, x.type, x.subtype, x.cfc, x.sys from b,
        jsonb_to_recordset(${sql.json(accounts)}) as x(code text, name text, type text, subtype text, cfc text, sys boolean)
      on conflict (workspace_id, code) do nothing returning id, code),
    tr as (
      insert into one_erp.tax_rates (workspace_id, key, name, components)
      select b.workspace_id, t.key, t.name,
        coalesce((select jsonb_agg(c || jsonb_build_object('accountId', tax.id::text) order by o) from jsonb_array_elements(t.components) with ordinality as e(c, o)), '[]'::jsonb)
      from b, acc tax, jsonb_to_recordset(${sql.json(taxRates)}) as t(ord int, key text, name text, components jsonb)
      where tax.code = ${SYSTEM_ACCOUNTS.salesTax} order by t.ord returning 1),
    sl as (insert into one_erp.stock_locations (workspace_id, name, is_default) select b.workspace_id, 'Main', true from b returning 1),
    tp as (insert into one_erp.timeoff_policies (workspace_id, name, days_per_year, carry_over_max, is_default)
      select b.workspace_id, 'Vacation', 20, 5, true from b returning 1),
    ba as (insert into one_erp.bank_accounts (workspace_id, account_id, name, currency)
      select b.workspace_id, bank.id, 'Main bank account', ${currency} from b, acc bank where bank.code = ${SYSTEM_ACCOUNTS.bank}
      on conflict do nothing returning 1)
    select b.*, (select count(*) from tr)::int as _tr, (select count(*) from sl)::int as _sl, (select count(*) from tp)::int as _tp,
      (select count(*) from ba)::int as _ba from b`;
  if (r) return toBooks(r);
  // a concurrent request won the race; it seeds everything in its own statement
  const [w] = await sql`select * from one_erp.books where workspace_id = ${ctx.workspace.id}`;
  return toBooks(w!);
}

/**
 * Setup before a page/API request. Its own transaction costs ~6 sequential round trips (BEGIN, tenant settings,
 * books check, COMMIT), so each process remembers workspaces whose books it has seen. Safe: books are never deleted
 * while a workspace exists and workspace ids are never reused; reads inside the page still go through getBooks.
 */
const setUp = new Set<string>();
export async function setupOnce(ctx: ModuleContext): Promise<void> {
  if (setUp.has(ctx.workspace.id)) return;
  await ctx.db.tx((sql) => ensureSetup(sql, ctx));
  if (setUp.size > 10_000) setUp.clear();
  setUp.add(ctx.workspace.id);
}

export async function getBooks(sql: Sql, ctx: ModuleContext): Promise<Books> {
  return ensureSetup(sql, ctx);
}

export function toAccount(r: Record<string, unknown>): AccountRow {
  return {
    id: String(r.id),
    code: String(r.code),
    name: String(r.name),
    type: r.type as AccountType,
    subtype: r.subtype as AccountSubtype,
    cashFlowCategory: (r.cash_flow_category as CashFlowCategory | null) ?? undefined,
    archived: r.archived_at != null,
    isSystem: Boolean(r.is_system),
    description: String(r.description ?? ""),
  };
}

export async function listAccounts(sql: Sql, ctx: ModuleContext, opts: { includeArchived?: boolean } = {}): Promise<AccountRow[]> {
  const rows = await sql`select * from one_erp.accounts where workspace_id = ${ctx.workspace.id}
    ${opts.includeArchived ? sql`` : sql`and archived_at is null`} order by code`;
  return rows.map(toAccount);
}

export async function accountsById(sql: Sql, ctx: ModuleContext): Promise<Map<string, AccountRow>> {
  return new Map((await listAccounts(sql, ctx, { includeArchived: true })).map((a) => [a.id, a]));
}

/** Account id for a posting role ("receivable", "bank", ...). Throws if the chart is missing it. */
export async function systemAccount(sql: Sql, ctx: ModuleContext, role: SystemRole): Promise<string> {
  const code = SYSTEM_ACCOUNTS[role];
  const [r] = await sql`select id from one_erp.accounts where workspace_id = ${ctx.workspace.id} and code = ${code}`;
  if (!r) throw new UserError(`The chart of accounts is missing account ${code}. Restore it in Accounts.`);
  return String(r.id);
}

export async function systemAccounts(sql: Sql, ctx: ModuleContext): Promise<Record<SystemRole, string>> {
  const rows = await sql`select id, code from one_erp.accounts where workspace_id = ${ctx.workspace.id}`;
  const byCode = new Map(rows.map((r) => [String(r.code), String(r.id)]));
  const out = {} as Record<SystemRole, string>;
  for (const [role, code] of Object.entries(SYSTEM_ACCOUNTS) as [SystemRole, string][]) {
    const id = byCode.get(code);
    if (!id) throw new UserError(`The chart of accounts is missing account ${code}. Restore it in Accounts.`);
    out[role] = id;
  }
  return out;
}

export interface TaxRateRow extends TaxRate {
  key: string | null;
  archived: boolean;
  totalPercent: number;
}

export async function listTaxRates(sql: Sql, ctx: ModuleContext, opts: { includeArchived?: boolean } = {}): Promise<TaxRateRow[]> {
  const rows = await sql`select * from one_erp.tax_rates where workspace_id = ${ctx.workspace.id}
    ${opts.includeArchived ? sql`` : sql`and archived_at is null`} order by name`;
  return rows.map((r) => {
    const components = (r.components as TaxRate["components"]) ?? [];
    return {
      id: String(r.id),
      key: (r.key as string | null) ?? null,
      name: String(r.name),
      components,
      archived: r.archived_at != null,
      totalPercent: Math.round(components.reduce((a, c) => a + c.ratePercent, 0) * 1000) / 1000,
    };
  });
}

export async function taxRatesById(sql: Sql, ctx: ModuleContext): Promise<Map<string, TaxRate>> {
  return new Map((await listTaxRates(sql, ctx, { includeArchived: true })).map((t) => [t.id, t]));
}

/** Claim the next document number atomically (row lock on books). */
export async function claimNumber(sql: Sql, ctx: ModuleContext, kind: DocKind): Promise<string> {
  const [r] = await sql`select numbering from one_erp.books where workspace_id = ${ctx.workspace.id} for update`;
  if (!r) throw new UserError("Finish setting up your books first");
  const numbering = { ...DEFAULT_NUMBERING, ...((r.numbering as object) ?? {}) } as Record<DocKind, NumberingRule>;
  const rule = numbering[kind];
  // imported documents keep their own numbers: step over any that are already taken
  let next = rule.next;
  let number = formatNumber(rule, next);
  for (let i = 0; i < 1000; i++) {
    const [taken] = kind === "invoice" || kind === "credit_note"
      ? await sql`select 1 from one_erp.invoices where workspace_id = ${ctx.workspace.id} and kind = ${kind} and number = ${number}`
      : kind === "expense"
        ? await sql`select 1 from one_erp.expenses where workspace_id = ${ctx.workspace.id} and number = ${number}`
        : [];
    if (!taken) break;
    next++;
    number = formatNumber(rule, next);
  }
  numbering[kind] = { ...rule, next: next + 1 };
  await sql`update one_erp.books set numbering = ${sql.json(numbering)}, updated_at = now() where workspace_id = ${ctx.workspace.id}`;
  return number;
}

/** Throws a friendly error when `date` falls on or before the lock date. */
export function assertOpen(books: Books, date: IsoDay): void {
  if (books.lockDate && date <= books.lockDate) throw new UserError(`The books are locked up to ${books.lockDate}. Pick a later date or move the lock date in Settings.`, [{ path: "date", message: "Locked period" }]);
}

/** Manual FX rate for currency on or before day (1 currency = rate base). null when none recorded. */
export async function fxRateFor(sql: Sql, ctx: ModuleContext, currency: string, onDay: IsoDay): Promise<string | null> {
  const books = await getBooks(sql, ctx);
  if (currency === books.baseCurrency) return "1";
  const [r] = await sql`select rate::text as rate from one_erp.fx_rates where workspace_id = ${ctx.workspace.id} and currency = ${currency} and day <= ${onDay}
    order by day desc limit 1`;
  return r ? String(r.rate) : null;
}

/** Rate for a document: explicit (validated) or the recorded rate; errors when foreign currency has no rate. */
export async function resolveRate(sql: Sql, ctx: ModuleContext, currency: string, onDay: IsoDay, explicit?: string | number | null): Promise<string> {
  const books = await getBooks(sql, ctx);
  if (currency === books.baseCurrency) return "1";
  if (explicit !== undefined && explicit !== null && explicit !== "") {
    const x = Number(explicit);
    if (!Number.isFinite(x) || x <= 0) throw new UserError("Exchange rate must be a positive number", [{ path: "fxRate", message: "Invalid" }]);
    return String(explicit);
  }
  const r = await fxRateFor(sql, ctx, currency, onDay);
  if (!r) throw new UserError(`Add an exchange rate for ${currency} in Operations > Settings > Currencies, or enter one on the invoice, bill or payment.`, [{ path: "fxRate", message: "Rate needed" }]);
  return r;
}
