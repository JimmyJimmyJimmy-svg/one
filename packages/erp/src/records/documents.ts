/**
 * Document record types: erp.invoice (sales invoices) and erp.bill (supplier bills, stored as expenses with a due date).
 *
 * Posted documents are in the books, so an import never quietly rewrites their money: header text (reference, notes,
 * due date) merges three-way; a change to lines, currency, date or customer answers "needs_review" and changes
 * nothing money-wise (a person decides). Imported invoices keep the source's number, never move today's
 * stock, and never send emails or reminders (record_imports).
 */
import type { ModuleContext, RecordFieldDefinition, RecordLine, RecordRemoveInput, RecordTypeDefinition, RecordUpsertInput, RecordUpsertRow, Sql } from "@one/contract";
import { PERM } from "../server/permissions.ts";
import { getBooks, setupOnce, systemAccount, taxRatesById } from "../server/books.ts";
import { computeTotals, lineAmount } from "../domain/documents.ts";
import { MoneyError } from "../domain/money.ts";
import { getInvoice, insertExpenseDraft, insertInvoiceDraft, loadLines, toDomainLines, type LineIn } from "../server/documents.ts";
import { recordPayment, voidPayment } from "../server/payments.ts";
import { indexInvoice, issueInvoice, saveInvoiceLines, voidInvoice } from "../areas/sales/server.ts";
import { defaultExpenseAccount, getExpense, indexExpense, postExpense, updateExpenseDraft, voidExpense } from "../areas/purchases/server.ts";
import { isUuid, n, today, UserError } from "../server/util.ts";
import { cursorOf, findParty, iso, limitOf, nextCursor, removable } from "./master.ts";
import {
  currencyValue, datedMoves, dayValue, importMarker, providerName, madeInOne, markImported, mergeFields, minor, modeAllows, resolveRef, same, SkipRow, text, upsertRows,
  type ErpRecordType, type Fields, type RowHandlerResult,
} from "./shared.ts";

const W = (ctx: ModuleContext) => ctx.workspace.id;
type DocType = "erp.invoice" | "erp.bill";

/* ───────── fields ───────── */

const STATUS_OPTIONS = [
  { value: "draft", label: "Draft" }, { value: "open", label: "Open (sent, not fully paid)" }, { value: "paid", label: "Paid" }, { value: "void", label: "Void" },
];

function docFields(type: DocType): RecordFieldDefinition[] {
  const party = type === "erp.invoice" ? "customer" : "supplier";
  return [
    { key: "id", label: "One id", type: "string", readOnly: true },
    { key: "number", label: type === "erp.invoice" ? "Invoice number" : "Bill number", type: "string", matchKey: type === "erp.invoice", aliases: ["invoice number", "bill number", "invoice no", "bill no", "doc number", "number"] },
    { key: party, label: party === "customer" ? "Customer" : "Supplier", type: "reference", reference: `erp.${party}`, createsMissing: true, aliases: [party, `${party} email`, "vendor"] },
    { key: "counterparty_name", label: party === "customer" ? "Customer name" : "Supplier name", type: "string", aliases: [`${party} name`, "vendor name", "name"] },
    { key: "issue_date", label: type === "erp.invoice" ? "Invoice date" : "Bill date", type: "date", required: true, aliases: ["date", "invoice date", "bill date", "txn date"] },
    { key: "due_date", label: "Due date", type: "date", aliases: ["due"] },
    { key: "currency", label: "Currency", type: "string" },
    { key: "status", label: "Status", type: "select", options: STATUS_OPTIONS },
    ...(type === "erp.invoice" ? [{ key: "reference", label: "Reference", type: "string" as const, aliases: ["po number", "your reference"] }] : []),
    { key: "notes", label: type === "erp.invoice" ? "Notes" : "Description", type: "text", aliases: ["memo", "description"] },
    { key: "tax_cents", label: "Tax (check)", type: "money", aliases: ["tax", "tax amount"] },
    { key: "total_cents", label: "Total (check)", type: "money", aliases: ["total", "amount", "total amount"] },
    { key: "balance_cents", label: "Still to pay", type: "money", aliases: ["balance", "amount due", "open balance"] },
    { key: "subtotal_cents", label: "Subtotal", type: "money", readOnly: true },
  ];
}

function importOptions(type: DocType): RecordFieldDefinition[] {
  const docs = type === "erp.invoice" ? "invoices" : "bills";
  return [
    { key: "amounts_include_tax", label: "Prices on lines include tax", type: "boolean" },
    {
      key: "paid_documents", label: `When ${docs} are already paid`, type: "select",
      options: [
        { value: "payments", label: "Their payments come in too" },
        // settleTo records one payment per document ("Paid before import", method Other): say so (check A3 n16)
        { value: "mark_paid", label: "Mark them paid (One adds a payment for the amount already paid)" },
      ],
    },
    { key: "paid_into", label: "Account the payments went into", type: "reference", reference: "erp.account" },
  ];
}

/* ───────── lines ───────── */

async function findAccount(sql: Sql, ctx: ModuleContext, v: string, types: string[]): Promise<string | null> {
  const pick = async (q: Promise<Record<string, unknown>[]>) => { const [r] = await q; return r ? String(r.id) : null; };
  const m = await resolveRef(sql, ctx, "account", v,
    // archived accounts count: old documents point at accounts that are inactive at the source (they arrive archived)
    (id) => pick(sql`select id from one_erp.accounts where workspace_id = ${W(ctx)} and id = ${id}`),
    [
      { name: "code", find: (x) => pick(sql`select id from one_erp.accounts where workspace_id = ${W(ctx)} and code = ${x}`) },
      { name: "name", find: (x) => pick(sql`select id from one_erp.accounts where workspace_id = ${W(ctx)} and lower(name) = lower(${x}) order by archived_at nulls first, (type = any(${types})) desc, code limit 1`) },
    ]);
  return m?.id ?? null;
}

async function findItem(sql: Sql, ctx: ModuleContext, v: string): Promise<string | null> {
  const pick = async (q: Promise<Record<string, unknown>[]>) => { const [r] = await q; return r ? String(r.id) : null; };
  const m = await resolveRef(sql, ctx, "item", v,
    (id) => pick(sql`select id from one_erp.items where workspace_id = ${W(ctx)} and id = ${id}`),
    [
      { name: "SKU", find: (x) => pick(sql`select id from one_erp.items where workspace_id = ${W(ctx)} and lower(sku) = lower(${x})`) },
      { name: "name", find: (x) => pick(sql`select id from one_erp.items where workspace_id = ${W(ctx)} and lower(name) = lower(${x}) order by archived_at nulls first limit 1`) },
    ]);
  return m?.id ?? null;
}

async function findTaxRate(sql: Sql, ctx: ModuleContext, v: string): Promise<string | null> {
  const s = v.trim();
  if (isUuid(s)) { const [r] = await sql`select id from one_erp.tax_rates where workspace_id = ${W(ctx)} and id = ${s}`; if (r) return String(r.id); }
  const [r] = await sql`select id from one_erp.tax_rates where workspace_id = ${W(ctx)} and (lower(name) = lower(${s}) or lower(key) = lower(${s})) order by archived_at nulls first limit 1`;
  return r ? String(r.id) : null;
}

/** Turn contract lines into One lines; unresolved account/item references skip the row (integrations retries later). */
export async function toLineIns(sql: Sql, ctx: ModuleContext, type: DocType, lines: readonly RecordLine[]): Promise<LineIn[]> {
  if (!lines.length) throw new UserError("A document needs at least one line");
  if (lines.length > 200) throw new UserError("A document can have at most 200 lines");
  const accountTypes = type === "erp.invoice" ? ["income"] : ["expense", "asset"];
  const dflt = type === "erp.invoice" ? await systemAccount(sql, ctx, "sales") : await defaultExpenseAccount(sql, ctx);
  const out: LineIn[] = [];
  for (const [i, l] of lines.entries()) {
    const at = `Line ${i + 1}`;
    if (!Number.isSafeInteger(l.amountCents)) throw new UserError(`${at}: amount must be a whole number of cents`);
    if (l.amountCents < 0) throw new UserError(`${at}: negative lines (discounts, refunds) are not imported yet; One puts a discount on the line it applies to`);
    const disc = l.discountBps ?? 0;
    if (!Number.isInteger(disc) || disc < 0 || disc > 10_000) throw new UserError(`${at}: discount must be between 0 and 100%`);
    // keep the source's line amount EXACT (re-syncs compare it): use quantity x price less discount only when One's
    // own arithmetic gives exactly the stated amount; otherwise one unit at the amount
    let qty = l.quantity ?? 1;
    let unit = l.unitAmountCents ?? null;
    let discountBps = disc;
    const exact = unit !== null && Number.isSafeInteger(unit) && unit >= 0 && Number.isFinite(qty) && qty > 0
      && (() => { try { return lineAmount({ description: "", quantity: qty, unitPrice: unit!, discountBps: disc, accountId: "" }) === l.amountCents; } catch { return false; } })();
    if (!exact) { qty = 1; unit = l.amountCents; discountBps = 0; }
    let accountId = dflt;
    if (l.account) {
      const a = await findAccount(sql, ctx, l.account, accountTypes);
      if (!a) throw new SkipRow(`${at}: account "${l.account}" is not in One yet (import the chart of accounts first)`);
      accountId = a;
    }
    let itemId: string | null = null;
    if (l.item) {
      itemId = await findItem(sql, ctx, l.item);
      if (!itemId) throw new SkipRow(`${at}: product "${l.item}" is not in One yet (import products first)`);
    }
    let taxRateId: string | null = null;
    if (l.taxRate) {
      taxRateId = await findTaxRate(sql, ctx, l.taxRate);
      // like accounts: an unsynced rate skips the row (integrations retries after the erp.tax_rate stream)
      if (!taxRateId) throw new SkipRow(`${at}: tax rate "${l.taxRate}" is not in One yet (import tax rates first, or add it in Operations settings)`);
    }
    out.push({ description: (l.description ?? "").slice(0, 2000), quantity: qty, unitPrice: unit!, discountBps, taxRateId, accountId, itemId });
  }
  return out;
}

/** Check One's totals against the source's (tax per line and per document, total) within rounding. */
async function checkTotals(sql: Sql, ctx: ModuleContext, lines: readonly LineIn[], src: readonly RecordLine[], f: Fields, pit: boolean, currency: string) {
  const rates = await taxRatesById(sql, ctx);
  let t;
  try {
    t = computeTotals(toDomainLines(lines), rates, pit);
  } catch (e) {
    if (e instanceof MoneyError) throw new UserError(e.message);
    throw e;
  }
  const tol = Math.max(1, lines.length);
  // sources that round tax once per document (QuickBooks US) differ from One's per-line, per-part rounding by at most
  // half a minor unit per taxed part on each line, plus their own half unit
  const parts = lines.reduce((a, l) => a + (l.taxRateId ? (rates.get(l.taxRateId)?.components.length ?? 0) : 0), 0);
  const taxTol = Math.max(1, Math.ceil(parts / 2 + 0.5));
  src.forEach((l, i) => {
    const k = lines[i]!.taxRateId ? (rates.get(lines[i]!.taxRateId!)?.components.length ?? 0) : 0;
    if (l.taxCents != null && Math.abs(t.lines[i]!.tax - l.taxCents) > Math.max(1, Math.ceil(k / 2)))
      throw new UserError(`Line ${i + 1}: tax here is ${fmt(t.lines[i]!.tax, currency)}, the source says ${fmt(l.taxCents, currency)}. Check the line's tax rate.`);
  });
  const tax = minor(f, "tax_cents", "Tax");
  if (tax !== null && Math.abs(t.taxTotal - tax) > taxTol)
    throw new UserError(t.taxTotal === 0 && tax > 0
      ? `The source has ${fmt(tax, currency)} tax but its lines have no tax rate One knows. Map the tax rates, then import again.`
      : `Tax here is ${fmt(t.taxTotal, currency)}, the source says ${fmt(tax, currency)}. Check the tax rates${pit ? "" : " and whether amounts include tax"}.`);
  const total = minor(f, "total_cents", "Total");
  if (total !== null && Math.abs(t.total - total) > Math.max(tol, taxTol))
    throw new UserError(`Total here is ${fmt(t.total, currency)}, the source says ${fmt(total, currency)}. Some lines may be missing (discount or shipping lines).`);
  return t;
}
const fmt = (m: number, c: string) => `${c} ${(m / 100).toFixed(2)}`;

/* ───────── header ───────── */

interface Header {
  number: string | null;
  partyRef: string | null;
  partyName: string | null;
  issueDate: string | null;
  dueDate: string | null;
  currency: string | null;
  status: "draft" | "open" | "paid" | "void" | null;
  reference: string | null;
  notes: string | null;
}

function readHeader(type: DocType, f: Fields): Header {
  const raw = text(f, "status", 30)?.toLowerCase().replace(/\s+/g, "_") ?? null;
  const status = raw === null ? null
    : ["draft", "pending", "unsent"].includes(raw) ? "draft"
      : ["open", "sent", "issued", "overdue", "partial", "partially_paid", "unpaid", "authorised", "authorized", "submitted", "viewed", "posted"].includes(raw) ? "open"
        : raw === "paid" ? "paid"
          : ["void", "voided", "deleted", "cancelled", "canceled", "uncollectible"].includes(raw) ? "void" : "?";
  if (status === "?") throw new UserError(`Status "${raw}" is not draft, open, paid or void`);
  const party = type === "erp.invoice" ? "customer" : "supplier";
  return {
    number: text(f, "number", 60),
    partyRef: text(f, party, 300),
    partyName: text(f, "counterparty_name", 200),
    issueDate: dayValue(f, "issue_date", "Date"),
    dueDate: dayValue(f, "due_date", "Due date"),
    currency: currencyValue(f),
    status,
    reference: f.reference === undefined ? null : text(f, "reference", 200) ?? "",
    notes: f.notes === undefined ? null : text(f, "notes", 5000) ?? "",
  };
}

function opts(input: RecordUpsertInput) {
  const o = input.options ?? {};
  const pit = o.amounts_include_tax === true || o.amounts_include_tax === "true";
  const markPaid = o.paid_documents === "mark_paid";
  const paidInto = typeof o.paid_into === "string" && o.paid_into ? o.paid_into : null;
  return { pit, markPaid, paidInto };
}

async function paidIntoAccount(sql: Sql, ctx: ModuleContext, ref: string | null): Promise<string> {
  if (!ref) throw new UserError("Pick \"Account the payments went into\" in the import options, or leave them unpaid.");
  const id = await findAccount(sql, ctx, ref, ["asset"]);
  const [a] = id ? await sql`select subtype from one_erp.accounts where workspace_id = ${W(ctx)} and id = ${id}` : [];
  if (!a || !["bank", "cash"].includes(String(a.subtype))) throw new UserError(`"${ref}" is not a bank or cash account in One`);
  return id!;
}

const SETTLE_REFERENCE = "Paid before import";
const SETTLE_KEY = "settle:";

/** Bring a posted document down to the source's balance with one payment (import option "mark paid"). */
async function settleTo(sql: Sql, ctx: ModuleContext, type: DocType, docId: string, f: Fields, h: Header, o: ReturnType<typeof opts>, onDay: string, input: RecordUpsertInput, row: RecordUpsertRow): Promise<string | null> {
  if (!o.markPaid) return null;
  const [d] = type === "erp.invoice"
    ? await sql`select status, total, amount_due, currency, party_id from one_erp.invoices where workspace_id = ${W(ctx)} and id = ${docId}`
    : await sql`select status, total, amount_due, currency, party_id from one_erp.expenses where workspace_id = ${W(ctx)} and id = ${docId}`;
  if (!d || !["issued", "partially_paid", "posted"].includes(String(d.status))) return null;
  const balance = minor(f, "balance_cents", "Still to pay") ?? (h.status === "paid" ? 0 : null);
  if (balance === null) return null;
  const pay = n(d.amount_due) - balance;
  if (pay <= 0) return null;
  const accountId = await paidIntoAccount(sql, ctx, o.paidInto);
  await datedMoves(sql, ctx, onDay);
  const { paymentId } = await recordPayment(sql, ctx, {
    direction: type === "erp.invoice" ? "in" : "out", partyId: String(d.party_id), day: onDay, amount: pay, currency: String(d.currency),
    accountId, method: "other", reference: SETTLE_REFERENCE, allocations: [{ docId, amount: pay }], quiet: true, historic: true,
  });
  // the import made this payment (no payment record at the source): marked, so removing the document can void it (N1)
  await markImported(sql, ctx, "erp.payment", paymentId, input, { ...row, key: `${SETTLE_KEY}${row.key}`.slice(0, 500) }, true);
  return `marked ${fmt(pay, String(d.currency))} paid`;
}

/* ───────── current values (for merge + undo) ───────── */

async function invoiceFields(sql: Sql, ctx: ModuleContext, id: string): Promise<{ f: Fields; status: string; lines: string; row: Record<string, unknown> } | null> {
  const [r] = await sql`select i.*, p.name as party_name, p.email as party_email from one_erp.invoices i left join one_erp.parties p on p.id = i.party_id
    where i.workspace_id = ${W(ctx)} and i.id = ${id} and i.kind = 'invoice'`;
  if (!r) return null;
  const lines = await loadLines(sql, ctx, "invoice", id);
  return { f: invoiceExport(r), status: String(r.status), lines: oneAmounts(lines, Boolean(r.prices_include_tax)), row: r };
}

function invoiceExport(r: Record<string, unknown>): Fields {
  const s = String(r.status);
  return {
    id: String(r.id), number: (r.number as string | null) ?? null, customer: (r.party_id as string | null) ?? null, counterparty_name: (r.party_name as string | null) ?? null,
    issue_date: iso(r.issue_date).slice(0, 10), due_date: r.due_date ? iso(r.due_date).slice(0, 10) : null, currency: String(r.currency),
    status: s === "issued" || s === "partially_paid" ? "open" : s, reference: String(r.reference ?? ""), notes: String(r.notes ?? ""),
    subtotal_cents: n(r.subtotal), tax_cents: n(r.tax_total), total_cents: n(r.total), balance_cents: n(r.amount_due),
  };
}

function billExport(r: Record<string, unknown>): Fields {
  const s = String(r.status);
  return {
    id: String(r.id), number: String(r.reference ?? "") || null, supplier: (r.party_id as string | null) ?? null, counterparty_name: (r.party_name as string | null) ?? null,
    issue_date: iso(r.day).slice(0, 10), due_date: r.due_date ? iso(r.due_date).slice(0, 10) : null, currency: String(r.currency),
    status: s === "posted" ? "open" : ["submitted", "approved", "rejected"].includes(s) ? "draft" : s, notes: String(r.description ?? ""),
    subtotal_cents: n(r.subtotal), tax_cents: n(r.tax_total), total_cents: n(r.total), balance_cents: n(r.amount_due),
  };
}

/**
 * Money of the lines, comparable across representations (the source names accounts by code, One by id; integrations
 * never sends the previous lines): per line, the amount and the description. One side: net, or gross when the
 * document's prices include tax.
 */
export const sourceAmounts = (lines: readonly RecordLine[]) => JSON.stringify(lines.map((l) => [l.amountCents, (l.description ?? "").trim()]));
export const oneAmounts = (lines: readonly { net: number; gross: number; description: string }[], pit: boolean) => JSON.stringify(lines.map((l) => [pit ? l.gross : l.net, (l.description ?? "").trim()]));

export function toRecordLine(l: { description: string; quantity: number | string; unitPrice: number; discountBps?: number; accountId: string | null; itemId: string | null; taxRateId: string | null; net: number; tax: number }): RecordLine {
  return { description: l.description || null, quantity: Number(l.quantity), unitAmountCents: l.unitPrice, amountCents: l.net, taxCents: l.tax, account: l.accountId, item: l.itemId, taxRate: l.taxRateId, discountBps: l.discountBps ?? 0 };
}

/* ───────── invoice upsert ───────── */

async function upsertInvoice(sql: Sql, ctx: ModuleContext, input: RecordUpsertInput, row: RecordUpsertRow): Promise<RowHandlerResult> {
  const h = readHeader("erp.invoice", row.fields);
  const o = opts(input);
  // find
  let curId: string | null = null;
  let how = "";
  if (row.id && isUuid(row.id)) { const [r] = await sql`select id from one_erp.invoices where workspace_id = ${W(ctx)} and id = ${row.id} and kind = 'invoice'`; if (r) { curId = String(r.id); how = "linked"; } }
  if (!curId && h.number) {
    const [r] = await sql`select i.id, i.party_id, p.name as party_name, m.provider, m.created_by_import from one_erp.invoices i
      left join one_erp.parties p on p.id = i.party_id
      left join one_erp.record_imports m on m.workspace_id = i.workspace_id and m.record_type = 'erp.invoice' and m.record_id = i.id
      where i.workspace_id = ${W(ctx)} and i.kind = 'invoice' and i.number = ${h.number}`;
    if (r) {
      // the same number is the same invoice only for the same customer, and never across two connected sources
      const clash = (why: string) => new UserError(`Invoice number ${h.number} is already used in One (${why}). Renumber it at the source or link the two by hand.`);
      if (r.provider && r.created_by_import && String(r.provider) !== input.source.provider) throw clash(`imported from ${providerName(String(r.provider))}`);
      const p = await findParty(sql, ctx, "customer", h.partyRef, h.partyName, false);
      if (!p || p.id !== String(r.party_id)) throw clash(`for ${String(r.party_name ?? "another customer")}`);
      curId = String(r.id);
      how = "number";
    }
  }
  const blocked = modeAllows(input.mode, !!curId);
  if (blocked) return { status: "skipped", message: blocked };
  if (row.deleted && !curId) return { status: "skipped", message: "Deleted at the source and not in One" };

  if (!curId) {
    if (h.status === "void") return { status: "skipped", message: "Void at the source: not added" };
    if (!h.issueDate) throw new UserError("An invoice needs its date");
    const party = await findParty(sql, ctx, "customer", h.partyRef, h.partyName, true);
    if (!party) throw new SkipRow(h.partyRef ? `Customer "${h.partyRef}" is not in One yet` : "An invoice needs a customer");
    const books = await getBooks(sql, ctx);
    const currency = h.currency ?? books.baseCurrency;
    const lines = await toLineIns(sql, ctx, "erp.invoice", row.lines ?? []);
    await checkTotals(sql, ctx, lines, row.lines ?? [], row.fields, o.pit, currency);
    await datedMoves(sql, ctx, h.issueDate);
    const id = await insertInvoiceDraft(sql, ctx, {
      partyId: party.id, issueDate: h.issueDate, dueDate: h.dueDate, currency, reference: h.reference ?? "", notes: h.notes ?? "", lines, pricesIncludeTax: o.pit,
    });
    await markImported(sql, ctx, "erp.invoice", id, input, row, true);
    const notes = [party.created ? `added customer ${h.partyName ?? h.partyRef}` : `customer by ${party.how.replace(/^customer by /, "")}`];
    if (h.status !== "draft") {
      await issueInvoice(sql, ctx, id, { number: h.number ?? undefined, noStock: true, allowArchived: true });
      const s = await settleTo(sql, ctx, "erp.invoice", id, row.fields, h, o, h.dueDate && h.dueDate < (await today(ctx)) ? h.dueDate : h.issueDate, input, row);
      if (s) notes.push(s);
    } else await indexInvoice(sql, ctx, id);
    return { status: "created", id, message: notes.join("; ") };
  }

  const cur = (await invoiceFields(sql, ctx, curId))!;
  const notes: string[] = [`Matched by ${how}`];
  const mk = await importMarker(sql, ctx, "erp.invoice", curId);
  if (cur.status === "void") return { status: "unchanged", id: curId, message: "Void in One" };

  if (row.deleted || h.status === "void") {
    if (cur.status === "draft" && (!mk?.createdByImport || (await draftEditedSince(sql, ctx, "invoices", curId))))
      return { status: "needs_review", id: curId, message: `${row.deleted ? "Deleted" : "Voided"} at ${providerName(input.source.provider)}; this draft was ${mk?.createdByImport ? "changed" : "made"} in One, so it was kept. Void it in One if that is right.` };
    if (cur.status === "draft") {
      await voidInvoice(sql, ctx, curId);
      await markImported(sql, ctx, "erp.invoice", curId, input, row, false);
      return { status: "archived", id: curId };
    }
    return { status: "needs_review", id: curId, message: `${row.deleted ? "Deleted" : "Voided"} at ${providerName(input.source.provider)}; it is still open in One's books. Void it in One if that is right.` };
  }

  const incoming: Fields = {};
  if (h.dueDate !== null) incoming.due_date = h.dueDate;
  if (h.reference !== null) incoming.reference = h.reference;
  if (h.notes !== null) incoming.notes = h.notes;
  const money: Fields = {};
  if (h.issueDate !== null) money.issue_date = h.issueDate;
  if (h.currency !== null) money.currency = h.currency;
  if (row.lines) money._lines = sourceAmounts(row.lines);
  // the customer counts as changed only when the source's own value changed since last time (a rename in One, or two
  // customers sharing a name, must not flag every sync)
  const prevParty = row.previous ? [row.previous.customer ?? null, row.previous.counterparty_name ?? null] : null;
  const partySame = prevParty !== null && same(prevParty[0], h.partyRef) && same(prevParty[1], h.partyName);
  if ((h.partyRef || h.partyName) && !partySame) {
    const p = await findParty(sql, ctx, "customer", h.partyRef, h.partyName, false);
    money.customer = p?.id ?? `new:${h.partyRef ?? h.partyName}`;
  }
  /** money fields where the source now differs from One (dates and currency only when the source changed them since last time) */
  const moneyDiff = (one: Fields, oneLines: string) => Object.entries(money)
    .filter(([k, v]) => (k === "_lines" ? v !== oneLines : k === "customer" ? !same(v, one[k]) : !same(v, one[k]) && (row.previous === undefined || !same(v, row.previous[k]))))
    .map(([k]) => k);

  if (cur.status === "draft") {
    // a draft is not in the books yet: lines and dates follow the source unless someone edited the draft in One
    const editedInOne = mk ? await draftEditedSince(sql, ctx, "invoices", curId) : true;
    const { patch, conflicts } = mergeFields(row.previous, cur.f, incoming, input.conflictPolicy);
    const sourceMoneyChanged = moneyDiff(cur.f, cur.lines).length > 0;
    if (sourceMoneyChanged && row.lines) {
      if (editedInOne && input.conflictPolicy !== "take_incoming") conflicts.push({ field: "_lines", one: "edited in One", incoming: "changed at the source" });
      else {
        const lines = await toLineIns(sql, ctx, "erp.invoice", row.lines);
        await checkTotals(sql, ctx, lines, row.lines, row.fields, o.pit, h.currency ?? String(cur.f.currency));
        const party = money.customer !== undefined && money.customer !== cur.f.customer ? await findParty(sql, ctx, "customer", h.partyRef, h.partyName, true) : null;
        await sql`update one_erp.invoices set issue_date = ${h.issueDate ?? String(cur.f.issue_date)}, currency = ${h.currency ?? String(cur.f.currency)},
          party_id = ${party?.id ?? String(cur.f.customer)}, updated_at = now() where workspace_id = ${W(ctx)} and id = ${curId}`;
        await saveInvoiceLines(sql, ctx, curId, lines, o.pit);
        notes.push("lines updated");
      }
    }
    if (!row.lines && money.customer !== undefined && money.customer !== cur.f.customer) {
      if (editedInOne && input.conflictPolicy !== "take_incoming") conflicts.push({ field: "customer", one: cur.f.customer ?? null, incoming: h.partyRef ?? h.partyName });
      else {
        const party = await findParty(sql, ctx, "customer", h.partyRef, h.partyName, true);
        if (party) { await sql`update one_erp.invoices set party_id = ${party.id}, updated_at = now() where workspace_id = ${W(ctx)} and id = ${curId}`; notes.push("customer updated"); }
      }
    }
    await applyInvoiceHeader(sql, ctx, curId, patch);
    let status: RowHandlerResult["status"] = Object.keys(patch).length || notes.length > 1 ? "updated" : "unchanged";
    if (h.status === "open" || h.status === "paid") {
      await datedMoves(sql, ctx, String(h.issueDate ?? cur.f.issue_date));
      await issueInvoice(sql, ctx, curId, { number: h.number ?? undefined, noStock: true, allowArchived: true });
      notes.push("issued");
      status = "updated";
      const issued = String(h.issueDate ?? cur.f.issue_date);
      const s = await settleTo(sql, ctx, "erp.invoice", curId, row.fields, h, o, h.dueDate && h.dueDate < (await today(ctx)) ? h.dueDate : issued, input, row);
      if (s) notes.push(s);
    }
    await markImported(sql, ctx, "erp.invoice", curId, input, row, false);
    return { status: conflicts.length ? "conflict" : status, id: curId, conflicts, message: notes.join("; ") };
  }

  // posted: header text merges, money waits for a person
  const { patch, conflicts } = mergeFields(row.previous, cur.f, incoming, input.conflictPolicy);
  await applyInvoiceHeader(sql, ctx, curId, patch);
  const changedMoney = moneyDiff(cur.f, cur.lines);
  // money waits for a person: no settlement either when the document itself changed
  const s = changedMoney.length ? null : await settleTo(sql, ctx, "erp.invoice", curId, row.fields, h, o, await today(ctx), input, row);
  if (s) notes.push(s);
  await markImported(sql, ctx, "erp.invoice", curId, input, row, false);
  if (changedMoney.length) {
    const what = changedMoney.map((k) => (k === "_lines" ? "lines" : k === "issue_date" ? "date" : k)).join(", ");
    return { status: "needs_review", id: curId, conflicts, message: `Changed at ${providerName(input.source.provider)} (${what}) after it was in One's books. ${Object.keys(patch).length ? "Other fields were updated; " : ""}to take the new amounts, void it in One and import it again, or issue a credit note.` };
  }
  return { status: conflicts.length ? "conflict" : Object.keys(patch).length || s ? "updated" : "unchanged", id: curId, conflicts, message: notes.join("; ") };
}

async function applyInvoiceHeader(sql: Sql, ctx: ModuleContext, id: string, patch: Fields) {
  if (!Object.keys(patch).length) return;
  await sql`update one_erp.invoices set
    due_date = ${"due_date" in patch ? (patch.due_date as string | null) : sql`due_date`},
    reference = ${"reference" in patch ? String(patch.reference ?? "") : sql`reference`},
    notes = ${"notes" in patch ? String(patch.notes ?? "") : sql`notes`}, updated_at = now()
    where workspace_id = ${W(ctx)} and id = ${id}`;
  await indexInvoice(sql, ctx, id);
}

/** A draft counts as edited in One when it changed after the import last wrote it (updated_at vs last_imported_at). */
async function draftEditedSince(sql: Sql, ctx: ModuleContext, table: "invoices" | "expenses", id: string): Promise<boolean> {
  const type = table === "invoices" ? "erp.invoice" : "erp.bill";
  const [r] = table === "invoices"
    ? await sql`select i.updated_at > m.last_imported_at + interval '2 seconds' as edited from one_erp.invoices i join one_erp.record_imports m
        on m.workspace_id = i.workspace_id and m.record_type = ${type} and m.record_id = i.id where i.workspace_id = ${W(ctx)} and i.id = ${id}`
    : await sql`select e.updated_at > m.last_imported_at + interval '2 seconds' as edited from one_erp.expenses e join one_erp.record_imports m
        on m.workspace_id = e.workspace_id and m.record_type = ${type} and m.record_id = e.id where e.workspace_id = ${W(ctx)} and e.id = ${id}`;
  return r ? Boolean(r.edited) : true;
}

/* ───────── bill upsert ───────── */

async function upsertBill(sql: Sql, ctx: ModuleContext, input: RecordUpsertInput, row: RecordUpsertRow): Promise<RowHandlerResult> {
  const h = readHeader("erp.bill", row.fields);
  const o = opts(input);
  let cur: Record<string, unknown> | undefined;
  let how = "";
  if (row.id && isUuid(row.id)) { [cur] = await sql`select e.*, p.name as party_name from one_erp.expenses e left join one_erp.parties p on p.id = e.party_id where e.workspace_id = ${W(ctx)} and e.id = ${row.id}`; how = "linked"; }
  const party = await findParty(sql, ctx, "supplier", h.partyRef, h.partyName, !cur && !row.deleted && h.status !== "void");
  if (!cur && party && h.number) {
    [cur] = await sql`select e.*, p.name as party_name from one_erp.expenses e left join one_erp.parties p on p.id = e.party_id
      where e.workspace_id = ${W(ctx)} and e.party_id = ${party.id} and e.reference = ${h.number} and e.status <> 'void' order by e.created_at limit 1`;
    how = "supplier and bill number";
  }
  const blocked = modeAllows(input.mode, !!cur);
  if (blocked) return { status: "skipped", message: blocked };

  if (!cur) {
    if (row.deleted) return { status: "skipped", message: "Deleted at the source and not in One" };
    if (h.status === "void") return { status: "skipped", message: "Void at the source: not added" };
    if (!h.issueDate) throw new UserError("A bill needs its date");
    if (!party) throw new SkipRow(h.partyRef ? `Supplier "${h.partyRef}" is not in One yet` : "A bill needs a supplier");
    const books = await getBooks(sql, ctx);
    const currency = h.currency ?? books.baseCurrency;
    const lines = await toLineIns(sql, ctx, "erp.bill", row.lines ?? []);
    await checkTotals(sql, ctx, lines, row.lines ?? [], row.fields, o.pit, currency);
    await datedMoves(sql, ctx, h.issueDate);
    const id = await insertExpenseDraft(sql, ctx, {
      partyId: party.id, day: h.issueDate, dueDate: h.dueDate ?? h.issueDate, currency, description: h.notes ?? "", reference: h.number ?? "", lines, pricesIncludeTax: o.pit,
    });
    await markImported(sql, ctx, "erp.bill", id, input, row, true);
    const notes = [party.created ? `added supplier ${h.partyName ?? h.partyRef}` : `supplier by ${party.how.replace(/^supplier by /, "")}`];
    if (h.status !== "draft") {
      await postExpense(sql, ctx, id, "post", { allowArchived: true });
      const s = await settleTo(sql, ctx, "erp.bill", id, row.fields, h, o, h.dueDate && h.dueDate < (await today(ctx)) ? h.dueDate : h.issueDate, input, row);
      if (s) notes.push(s);
    } else await indexExpense(sql, ctx, id);
    return { status: "created", id, message: notes.join("; ") };
  }

  const id = String(cur.id);
  const status = String(cur.status);
  const one = billExport(cur);
  if (status === "void" || status === "rejected") return { status: "unchanged", id, message: status === "void" ? "Void in One" : "Sent back in One" };
  if (row.deleted || h.status === "void") {
    if (["draft", "submitted", "approved"].includes(status)) {
      const made = await madeInOne(sql, ctx, "erp.bill", id);
      if (made || (await draftEditedSince(sql, ctx, "expenses", id)))
        return { status: "needs_review", id, message: `${row.deleted ? "Deleted" : "Voided"} at ${providerName(input.source.provider)}; this bill was ${made ? "made" : "changed"} in One, so it was kept. Void it in One if that is right.` };
    }
    if (["draft", "submitted", "approved"].includes(status)) {
      await voidExpense(sql, ctx, id);
      await markImported(sql, ctx, "erp.bill", id, input, row, false);
      return { status: "archived", id };
    }
    return { status: "needs_review", id, message: `${row.deleted ? "Deleted" : "Voided"} at ${providerName(input.source.provider)}; it is still in One's books. Void it in One if that is right.` };
  }
  const incoming: Fields = {};
  if (h.dueDate !== null) incoming.due_date = h.dueDate;
  if (h.notes !== null) incoming.notes = h.notes;
  const lines = await loadLines(sql, ctx, "expense", id);
  const curLines = oneAmounts(lines, Boolean(cur.prices_include_tax));
  const money: Fields = {};
  if (h.issueDate !== null) money.issue_date = h.issueDate;
  if (h.currency !== null) money.currency = h.currency;
  if (row.lines) money._lines = sourceAmounts(row.lines);
  const prevSup = row.previous ? [row.previous.supplier ?? null, row.previous.counterparty_name ?? null] : null;
  if ((h.partyRef || h.partyName) && !(prevSup !== null && same(prevSup[0], h.partyRef) && same(prevSup[1], h.partyName)))
    money.supplier = party?.id ?? `new:${h.partyRef ?? h.partyName}`;
  const moneyDiff = () => Object.entries(money)
    .filter(([k, v]) => (k === "_lines" ? v !== curLines : k === "supplier" ? !same(v, one[k]) : !same(v, one[k]) && (row.previous === undefined || !same(v, row.previous[k]))))
    .map(([k]) => k);
  const notes = [`Matched by ${how}`];
  const { patch, conflicts } = mergeFields(row.previous, one, incoming, input.conflictPolicy);

  if (status === "draft") {
    const mk = await importMarker(sql, ctx, "erp.bill", id);
    const edited = mk ? await draftEditedSince(sql, ctx, "expenses", id) : true;
    const srcChanged = moneyDiff().length > 0;
    const e = await getExpense(sql, ctx, id, { lock: true });
    let newLines: LineIn[] | null = null;
    if (srcChanged && row.lines) {
      if (edited && input.conflictPolicy !== "take_incoming") conflicts.push({ field: "_lines", one: "edited in One", incoming: "changed at the source" });
      else {
        newLines = await toLineIns(sql, ctx, "erp.bill", row.lines);
        await checkTotals(sql, ctx, newLines, row.lines, row.fields, o.pit, h.currency ?? e.currency);
        notes.push("lines updated");
      }
    }
    if (newLines || Object.keys(patch).length) {
      await updateExpenseDraft(sql, ctx, e, {
        partyId: newLines && money.supplier !== undefined && money.supplier !== one.supplier ? (await findParty(sql, ctx, "supplier", h.partyRef, h.partyName, true))?.id ?? e.partyId : e.partyId,
        day: newLines ? h.issueDate ?? e.day : e.day, dueDate: "due_date" in patch ? (patch.due_date as string | null) ?? e.day : e.dueDate ?? e.day,
        currency: newLines ? h.currency ?? e.currency : e.currency, fxRate: e.fxRate, description: "notes" in patch ? String(patch.notes ?? "") : e.description,
        reference: e.reference, paidFromAccountId: null, lines: newLines ?? lines.map((l) => ({ ...l })), pricesIncludeTax: newLines ? o.pit : e.pricesIncludeTax,
      });
    }
    let st: RowHandlerResult["status"] = newLines || Object.keys(patch).length ? "updated" : "unchanged";
    if (h.status === "open" || h.status === "paid") {
      await datedMoves(sql, ctx, h.issueDate ?? e.day);
      await postExpense(sql, ctx, id, "post", { allowArchived: true });
      notes.push("recorded in the books");
      st = "updated";
      const billDay = h.issueDate ?? e.day;
      const s = await settleTo(sql, ctx, "erp.bill", id, row.fields, h, o, h.dueDate && h.dueDate < (await today(ctx)) ? h.dueDate : billDay, input, row);
      if (s) notes.push(s);
    }
    await markImported(sql, ctx, "erp.bill", id, input, row, false);
    return { status: conflicts.length ? "conflict" : st, id, conflicts, message: notes.join("; ") };
  }

  if (status === "submitted" || status === "approved") {
    await markImported(sql, ctx, "erp.bill", id, input, row, false);
    return { status: "unchanged", id, message: "Waiting for approval in One" };
  }
  if (Object.keys(patch).length) {
    await sql`update one_erp.expenses set due_date = ${"due_date" in patch ? (patch.due_date as string | null) ?? cur.day : sql`due_date`},
      description = ${"notes" in patch ? String(patch.notes ?? "") : sql`description`}, updated_at = now() where workspace_id = ${W(ctx)} and id = ${id}`;
    await indexExpense(sql, ctx, id);
  }
  const changedMoney = moneyDiff();
  const s = changedMoney.length ? null : await settleTo(sql, ctx, "erp.bill", id, row.fields, h, o, await today(ctx), input, row);
  if (s) notes.push(s);
  await markImported(sql, ctx, "erp.bill", id, input, row, false);
  if (changedMoney.length) {
    const what = changedMoney.map((k) => (k === "_lines" ? "lines" : k === "issue_date" ? "date" : k)).join(", ");
    return { status: "needs_review", id, conflicts, message: `Changed at ${providerName(input.source.provider)} (${what}) after it was in One's books. ${Object.keys(patch).length ? "Other fields were updated; " : ""}to take the new amounts, void it in One and import it again.` };
  }
  return { status: conflicts.length ? "conflict" : Object.keys(patch).length || s ? "updated" : "unchanged", id, conflicts, message: notes.join("; ") };
}

/* ───────── definitions ───────── */

async function removeDocs(sql: Sql, ctx: ModuleContext, type: DocType, input: RecordRemoveInput) {
  const { ok, kept } = await removable(sql, ctx, type, input, async (id) => {
    if (type === "erp.invoice") return (await invoiceFields(sql, ctx, id))?.f ?? null;
    const [r] = await sql`select e.*, p.name as party_name from one_erp.expenses e left join one_erp.parties p on p.id = e.party_id where e.workspace_id = ${W(ctx)} and e.id = ${id}`;
    return r ? billExport(r) : null;
  });
  const removed: string[] = [];
  const books = await getBooks(sql, ctx);
  const t = await today(ctx);
  for (const id of ok) {
    const table = type === "erp.invoice" ? sql`one_erp.invoices` : sql`one_erp.expenses`;
    const [d] = await sql`select status from ${table} where workspace_id = ${W(ctx)} and id = ${id}`;
    if (String(d?.status) === "void") { kept.push({ id, reason: "Already void" }); continue; }
    // Payments the import made to mark the document paid (settleTo, no payment record at the source) go with it; a
    // payment someone recorded in One keeps the document. Before the marker existed
    // (build 37), an import-made payment is the one with settleTo's reference, method and single allocation and no
    // import marker of its own.
    const pays = await sql`select p.id, p.day::text as day, p.bank_line_id,
        exists (select 1 from one_erp.record_imports m where m.workspace_id = p.workspace_id and m.record_type = 'erp.payment' and m.record_id = p.id
          and m.created_by_import and m.source_key like ${SETTLE_KEY + "%"}) as settle_marked,
        exists (select 1 from one_erp.record_imports m where m.workspace_id = p.workspace_id and m.record_type = 'erp.payment' and m.record_id = p.id) as marked,
        p.method = 'other' and p.reference = ${SETTLE_REFERENCE}
          and (select count(*) from one_erp.payment_allocations x where x.workspace_id = p.workspace_id and x.payment_id = p.id) = 1 as settle_shaped
      from one_erp.payments p join one_erp.payment_allocations a on a.payment_id = p.id and a.workspace_id = p.workspace_id
      where a.workspace_id = ${W(ctx)} and ${type === "erp.invoice" ? sql`a.invoice_id` : sql`a.expense_id`} = ${id} and p.voided_at is null`;
    const byImport = (p: Record<string, unknown>) => Boolean(p.settle_marked) || (!p.marked && Boolean(p.settle_shaped));
    if (pays.some((p) => !byImport(p))) { kept.push({ id, reason: "Has payments that stay in One, so kept." }); continue; }
    // documents in the books are voided (reversed), never deleted: the books keep the trail
    await sql`savepoint erp_record_remove`;
    try {
      for (const p of pays) {
        if (p.bank_line_id) throw new UserError("Its payment is matched to a bank line in One, so kept. Undo that match in Bank to remove it.");
        // same day as the document's own reversal: an invoice reverses today (voidInvoice), a bill on its own day
        // (voidExpense), so no report in between shows a balance that never existed
        const day = String(p.day).slice(0, 10);
        await voidPayment(sql, ctx, String(p.id), type === "erp.invoice" || (books.lockDate && day <= books.lockDate) ? t : day);
      }
      if (type === "erp.invoice") await voidInvoice(sql, ctx, id);
      else await voidExpense(sql, ctx, id);
      await sql`release savepoint erp_record_remove`;
    } catch (e) {
      await sql`rollback to savepoint erp_record_remove`;
      if (!(e instanceof UserError)) throw e;
      kept.push({ id, reason: e.message });
      continue;
    }
    const draft = ["draft", "submitted", "approved", "rejected"].includes(String(d?.status));
    kept.push({
      id,
      reason: draft ? "Draft, never in the books, so it was voided."
        : pays.length ? "Already in your books, so voided (reversed) instead of deleted, with the payment the import made to mark it paid."
        : "Already in your books, so voided (reversed) instead of deleted.",
    });
  }
  return { removed, kept };
}

function docRecords(type: DocType): RecordTypeDefinition {
  const inv = type === "erp.invoice";
  const read = inv ? PERM.invoiceView : PERM.expenseManage;
  const write = inv ? PERM.invoiceManage : PERM.expenseManage;
  return {
    label: inv ? "Invoice" : "Bill", pluralLabel: inv ? "Invoices" : "Bills",
    permissions: { read, write },
    batchSize: 25,
    fields: docFields(type),
    matchKeys: inv ? [["number"]] : [["supplier", "number"]],
    importOptions: importOptions(type),
    dependsOn: inv ? ["erp.account", "erp.tax_rate", "erp.customer", "erp.item"] : ["erp.account", "erp.tax_rate", "erp.supplier", "erp.item"],
    upsert: (input, ctx) => upsertRows(ctx, input, write, (sql, row) => (inv ? upsertInvoice(sql, ctx, input, row) : upsertBill(sql, ctx, input, row))),
    list: async (input, ctx) => {
      ctx.requirePermission(read);
      await setupOnce(ctx);
      const lim = limitOf(input);
      const { after, afterId } = cursorOf(input);
      return ctx.db.tx(async (sql) => {
        const rows = inv
          ? await sql`select i.*, i.updated_at::text as _ts, p.name as party_name from one_erp.invoices i left join one_erp.parties p on p.id = i.party_id
              where i.workspace_id = ${W(ctx)} and i.kind = 'invoice' and (i.updated_at, i.id) > (${after}::text::timestamptz, ${afterId}::uuid)
              ${input.updatedSince ? sql`and i.updated_at >= ${input.updatedSince}` : sql``}
              ${input.ids?.length ? sql`and i.id = any(${input.ids.filter(isUuid)}::uuid[])` : sql``}
              order by i.updated_at, i.id limit ${lim}`
          : await sql`select e.*, e.updated_at::text as _ts, p.name as party_name from one_erp.expenses e left join one_erp.parties p on p.id = e.party_id
              where e.workspace_id = ${W(ctx)} and e.due_date is not null and (e.updated_at, e.id) > (${after}::text::timestamptz, ${afterId}::uuid)
              ${input.updatedSince ? sql`and e.updated_at >= ${input.updatedSince}` : sql``}
              ${input.ids?.length ? sql`and e.id = any(${input.ids.filter(isUuid)}::uuid[])` : sql``}
              order by e.updated_at, e.id limit ${lim}`;
        const ids = rows.map((r) => String(r.id));
        const lineRows = ids.length
          ? inv
            ? await sql`select * from one_erp.invoice_lines where workspace_id = ${W(ctx)} and invoice_id = any(${ids}::uuid[]) order by invoice_id, position`
            : await sql`select *, 0 as discount_bps from one_erp.expense_lines where workspace_id = ${W(ctx)} and expense_id = any(${ids}::uuid[]) order by expense_id, position`
          : [];
        const byDoc = new Map<string, ReturnType<typeof toRecordLine>[]>();
        for (const l of lineRows) {
          const k = String(inv ? l.invoice_id : l.expense_id);
          byDoc.set(k, [...(byDoc.get(k) ?? []), toRecordLine({ description: String(l.description ?? ""), quantity: Number(l.quantity), unitPrice: n(l.unit_price), discountBps: n(l.discount_bps), accountId: (l.account_id as string | null) ?? null, itemId: (l.item_id as string | null) ?? null, taxRateId: (l.tax_rate_id as string | null) ?? null, net: n(l.net), tax: n(l.tax) })]);
        }
        const out = rows.map((r) => ({ id: String(r.id), updatedAt: iso(r.updated_at), fields: inv ? invoiceExport(r) : billExport(r), lines: byDoc.get(String(r.id)) ?? [] }));
        return { rows: out, nextCursor: nextCursor(rows, lim) };
      });
    },
    removeImported: async (input, ctx) => {
      ctx.requirePermission(write);
      return ctx.db.tx((sql) => removeDocs(sql, ctx, type, input));
    },
  };
}

export const invoiceRecords = docRecords("erp.invoice");
export const billRecords = docRecords("erp.bill");
export type { ErpRecordType };
