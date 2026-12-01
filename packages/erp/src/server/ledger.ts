/**
 * Ledger persistence: every money movement in ERP goes through postEntry. Shared by every area: change it additively.
 * Posted entries are never edited: reverse and re-post.
 */
import type { ModuleContext, Sql } from "@one/contract";
import { validateEntry, type JournalDraft } from "../domain/ledger.ts";
import type { PostedLine } from "../domain/reports.ts";
import type { IsoDay } from "../domain/dates.ts";
import { accountsById, assertOpen, getBooks } from "./books.ts";
import { day, n, UserError } from "./util.ts";
import { LedgerError } from "../domain/ledger.ts";
import { MoneyError } from "../domain/money.ts";

/** Persist a balanced draft. Returns the entry id. Validates lock date + accounts; DB trigger re-checks balance. */
export async function postEntry(sql: Sql, ctx: ModuleContext, draft: JournalDraft, opts: { reversesId?: string; allowArchived?: boolean } = {}): Promise<string> {
  const books = await getBooks(sql, ctx);
  assertOpen(books, draft.date);
  let accounts = await accountsById(sql, ctx);
  // archived accounts take no NEW transactions; history from an import and reversals of entries already in the books
  // may still use them (an account inactive at the source carries its old documents)
  // allowArchived = history only: the entry date must be before today (UTC), so no new-dated postings reach them
  const history = opts.allowArchived === true && draft.date < new Date().toISOString().slice(0, 10);
  if (history || opts.reversesId) accounts = new Map([...accounts].map(([k, a]) => [k, { ...a, archived: false }]));
  try {
    validateEntry(draft, { accounts });
  } catch (e) {
    if (e instanceof LedgerError || e instanceof MoneyError) throw new UserError(e.message);
    throw e;
  }
  // per-workspace sequential entry number; the books row lock serialises concurrent posts
  await sql`select 1 from one_erp.books where workspace_id = ${ctx.workspace.id} for update`;
  const [{ next }] = (await sql`select coalesce(max(number), 0) + 1 as next from one_erp.journal_entries where workspace_id = ${ctx.workspace.id}`) as [{ next: string }];
  const [e] = await sql`insert into one_erp.journal_entries (workspace_id, number, day, source_type, source_id, memo, reverses_id)
    values (${ctx.workspace.id}, ${n(next)}, ${draft.date}, ${draft.sourceType}, ${draft.sourceId ?? null}, ${draft.memo ?? ""}, ${opts.reversesId ?? null}) returning id`;
  const entryId = String(e!.id);
  for (const l of draft.lines) {
    await sql`insert into one_erp.journal_lines (workspace_id, entry_id, day, account_id, party_id, debit, credit, currency, amount_doc,
        tax_rate_id, tax_component_id, tax_base, tax_side, memo)
      values (${ctx.workspace.id}, ${entryId}, ${draft.date}, ${l.accountId}, ${l.partyId ?? null}, ${l.debit}, ${l.credit}, ${l.currency ?? null},
        ${l.amountDoc ?? null}, ${l.taxRateId ?? null}, ${l.taxComponentId ?? null}, ${l.taxBase ?? null}, ${l.taxSide ?? null}, ${l.memo ?? ""})`;
  }
  return entryId;
}

/** Load a posted entry as a draft (for reversal / display). */
export async function loadEntry(sql: Sql, ctx: ModuleContext, entryId: string): Promise<(JournalDraft & { id: string; number: number; reversedBy: string | null; reversesId: string | null }) | null> {
  const [e] = await sql`select * from one_erp.journal_entries where workspace_id = ${ctx.workspace.id} and id = ${entryId}`;
  if (!e) return null;
  const lines = await sql`select * from one_erp.journal_lines where entry_id = ${entryId} order by debit desc, credit desc`;
  return {
    id: String(e.id),
    number: n(e.number),
    date: day(e.day),
    sourceType: e.source_type as JournalDraft["sourceType"],
    sourceId: (e.source_id as string | null) ?? null,
    memo: String(e.memo ?? ""),
    reversedBy: (e.reversed_by as string | null) ?? null,
    reversesId: (e.reverses_id as string | null) ?? null,
    lines: lines.map((l) => ({
      accountId: String(l.account_id),
      debit: n(l.debit),
      credit: n(l.credit),
      partyId: (l.party_id as string | null) ?? null,
      currency: (l.currency as string | null) ?? undefined,
      amountDoc: l.amount_doc == null ? undefined : n(l.amount_doc),
      taxRateId: (l.tax_rate_id as string | null) ?? null,
      taxComponentId: (l.tax_component_id as string | null) ?? null,
      taxBase: l.tax_base == null ? undefined : n(l.tax_base),
      taxSide: (l.tax_side as "sales" | "purchase" | null) ?? undefined,
      memo: String(l.memo ?? ""),
    })),
  };
}

/**
 * Reverse a posted entry on `date` (default: the original date when still open, else the given date).
 * Returns the reversal entry id. Reversing twice is an error.
 */
export async function reverseEntry(sql: Sql, ctx: ModuleContext, entryId: string, date: IsoDay, memo?: string): Promise<string> {
  const e = await loadEntry(sql, ctx, entryId);
  if (!e) throw new UserError("Journal entry not found");
  if (e.reversedBy) throw new UserError("This entry was already reversed");
  const rev: JournalDraft = {
    date,
    sourceType: e.sourceType,
    sourceId: e.sourceId ?? null,
    memo: memo ?? `Reversal of #${e.number}${e.memo ? ` (${e.memo})` : ""}`,
    lines: e.lines.map((l) => ({ ...l, debit: l.credit, credit: l.debit })),
  };
  const revId = await postEntry(sql, ctx, rev, { reversesId: e.id });
  await sql`update one_erp.journal_entries set reversed_by = ${revId} where workspace_id = ${ctx.workspace.id} and id = ${e.id}`;
  return revId;
}

type LineOpts = { from?: IsoDay | null; to?: IsoDay | null; accountId?: string };

/** The posted-lines select as a fragment (embed it in a larger statement to save round trips; map rows with toPostedLine). */
export function postedLinesQuery(sql: Sql, ctx: ModuleContext, opts: LineOpts = {}) {
  return sql`select entry_id, day, account_id, debit, credit, party_id, tax_rate_id, tax_component_id, tax_base, tax_side
    from one_erp.journal_lines where workspace_id = ${ctx.workspace.id}
    ${opts.from ? sql`and day >= ${opts.from}` : sql``}
    ${opts.to ? sql`and day <= ${opts.to}` : sql``}
    ${opts.accountId ? sql`and account_id = ${opts.accountId}` : sql``}`;
}

/** Row (from postgres or to_jsonb) -> report shape. */
export function toPostedLine(r: Record<string, unknown>): PostedLine {
  return {
    entryId: String(r.entry_id),
    date: day(r.day),
    accountId: String(r.account_id),
    debit: n(r.debit),
    credit: n(r.credit),
    partyId: (r.party_id as string | null) ?? null,
    taxRateId: (r.tax_rate_id as string | null) ?? null,
    taxComponentId: (r.tax_component_id as string | null) ?? null,
    taxBase: r.tax_base == null ? undefined : n(r.tax_base),
    taxSide: (r.tax_side as "sales" | "purchase" | null) ?? undefined,
  };
}

/** All posted lines up to `to` (inclusive), optionally from `from`, in report shape. */
export async function postedLines(sql: Sql, ctx: ModuleContext, opts: LineOpts = {}): Promise<PostedLine[]> {
  return (await postedLinesQuery(sql, ctx, opts)).map(toPostedLine);
}
