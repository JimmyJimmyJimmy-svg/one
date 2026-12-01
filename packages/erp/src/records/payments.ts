/**
 * erp.payment: money received for invoices or paid for bills. A payment is only meaningful with what it pays
 * (allocations, contract 1.3.1): rows without them are "skipped" until integrations sends them. A payment is in the
 * books once recorded, so later changes at the source answer "needs_review"; voiding is a person's call.
 */
import type { ModuleContext, RecordAllocation, RecordFieldDefinition, RecordTypeDefinition, RecordUpsertInput, RecordUpsertRow, Sql } from "@one/contract";
import { PERM } from "../server/permissions.ts";
import { getBooks, setupOnce } from "../server/books.ts";
import { recordPayment, voidPayment } from "../server/payments.ts";
import { isUuid, n, today, UserError } from "../server/util.ts";
import { cursorOf, iso, limitOf, nextCursor, removable } from "./master.ts";
import { currencyValue, datedMoves, dayValue, markImported, minor, providerName, modeAllows, same, SkipRow, text, upsertRows, type Fields, type RowHandlerResult } from "./shared.ts";

const W = (ctx: ModuleContext) => ctx.workspace.id;
const METHODS = ["bank", "cash", "card", "online", "other"] as const;

function methodOf(v: string | null): (typeof METHODS)[number] {
  const s = (v ?? "").toLowerCase();
  if (!s) return "bank";
  if (/cash/.test(s)) return "cash";
  if (/card|visa|master|amex|credit/.test(s)) return "card";
  if (/online|stripe|paypal|link/.test(s)) return "online";
  if (/bank|transfer|ach|eft|wire|cheque|check|deposit|e-?transfer/.test(s)) return "bank";
  return "other";
}

const FIELDS: RecordFieldDefinition[] = [
  { key: "id", label: "One id", type: "string", readOnly: true },
  { key: "date", label: "Date", type: "date", required: true, aliases: ["payment date", "txn date"] },
  { key: "amount_cents", label: "Amount", type: "money", required: true, aliases: ["amount", "total"] },
  { key: "currency", label: "Currency", type: "string" },
  // options give exports a label; type stays "string" so loose imports ("visa") still land via methodOf
  { key: "method", label: "Method", type: "string", aliases: ["payment method"], options: [
    { value: "bank", label: "Bank transfer" }, { value: "card", label: "Card" }, { value: "cash", label: "Cash" },
    { value: "online", label: "Online payment" }, { value: "other", label: "Other" },
  ] },
  { key: "reference", label: "Reference", type: "string", aliases: ["memo", "ref", "reference number"] },
  { key: "account", label: "Paid into / from account", type: "reference", reference: "erp.account", aliases: ["deposit to", "bank account", "paid from"] },
  { key: "direction", label: "Direction", type: "select", readOnly: true, options: [{ value: "in", label: "Received" }, { value: "out", label: "Paid out" }] },
];

async function moneyAccount(sql: Sql, ctx: ModuleContext, ref: string | null): Promise<string> {
  if (!ref) throw new UserError("Pick the bank or cash account the money went through (import option \"Account\")");
  const v = ref.trim();
  const [a] = isUuid(v)
    // archived count: a closed bank account at the source arrives archived and still carries its old payments
    ? await sql`select id, subtype from one_erp.accounts where workspace_id = ${W(ctx)} and id = ${v}`
    : await sql`select id, subtype from one_erp.accounts where workspace_id = ${W(ctx)} and (code = ${v} or lower(name) = lower(${v}))
        order by archived_at nulls first, (subtype in ('bank','cash')) desc, code limit 1`;
  if (!a) throw new SkipRow(`Account "${ref}" is not in One yet (import the chart of accounts first)`);
  if (!["bank", "cash"].includes(String(a.subtype))) throw new UserError(`"${ref}" is not a bank or cash account in One`);
  return String(a.id);
}

/** Find the document an allocation points at: id or number (bills: supplier's bill number, then One's number). */
async function findDoc(sql: Sql, ctx: ModuleContext, a: RecordAllocation): Promise<{ table: "invoices" | "expenses"; id: string; row: Record<string, unknown> }> {
  const v = String(a.document ?? "").trim();
  if (!v) throw new UserError("A payment line has no document");
  if (a.target === "erp.invoice") {
    const [r] = isUuid(v)
      ? await sql`select * from one_erp.invoices where workspace_id = ${W(ctx)} and id = ${v} and kind = 'invoice'`
      : await sql`select * from one_erp.invoices where workspace_id = ${W(ctx)} and kind = 'invoice' and number = ${v}`;
    if (!r) throw new SkipRow(`Invoice ${v} is not in One yet`);
    return { table: "invoices", id: String(r.id), row: r };
  }
  if (a.target === "erp.bill") {
    const [r] = isUuid(v)
      ? await sql`select * from one_erp.expenses where workspace_id = ${W(ctx)} and id = ${v}`
      : await sql`select * from one_erp.expenses where workspace_id = ${W(ctx)} and (reference = ${v} or number = ${v}) and status <> 'void' order by (reference = ${v}) desc, created_at limit 2`;
    const all = isUuid(v) ? [r] : await sql`select * from one_erp.expenses where workspace_id = ${W(ctx)} and (reference = ${v} or number = ${v}) and status <> 'void' limit 2`;
    if (!r) throw new SkipRow(`Bill ${v} is not in One yet`);
    if (all.length > 1) throw new UserError(`More than one bill in One is numbered ${v}; send the bill's One id`);
    return { table: "expenses", id: String(r.id), row: r };
  }
  throw new UserError(`A payment can pay invoices or bills, not ${a.target}`);
}

function paymentExport(r: Record<string, unknown>, allocs: RecordAllocation[]): Fields {
  return {
    id: String(r.id), date: iso(r.day).slice(0, 10), amount_cents: n(r.amount), currency: String(r.currency), method: String(r.method),
    reference: String(r.reference ?? ""), account: String(r.account_id), direction: String(r.direction),
    ...(r.voided_at ? { voided: true } : {}), _allocations: JSON.stringify(allocs.map((a) => [a.target, a.document, a.amountMinor])),
  };
}

async function allocationsOf(sql: Sql, ctx: ModuleContext, ids: string[]): Promise<Map<string, RecordAllocation[]>> {
  const m = new Map<string, RecordAllocation[]>();
  if (!ids.length) return m;
  const rows = await sql`select a.payment_id, a.invoice_id, a.expense_id, a.amount from one_erp.payment_allocations a
    where a.workspace_id = ${W(ctx)} and a.payment_id = any(${ids}::uuid[]) order by a.payment_id, a.id`;
  for (const r of rows) {
    const k = String(r.payment_id);
    m.set(k, [...(m.get(k) ?? []), { target: r.invoice_id ? "erp.invoice" : "erp.bill", document: String(r.invoice_id ?? r.expense_id), amountMinor: n(r.amount) }]);
  }
  return m;
}

async function upsertPayment(sql: Sql, ctx: ModuleContext, input: RecordUpsertInput, row: RecordUpsertRow): Promise<RowHandlerResult> {
  const f = row.fields;
  let cur: Record<string, unknown> | undefined;
  if (row.id && isUuid(row.id)) [cur] = await sql`select * from one_erp.payments where workspace_id = ${W(ctx)} and id = ${row.id}`;
  // the same payment imported twice (no link yet): same source reference via provider_ref
  const providerRef = `${providerName(input.source.provider)}:${row.key}`.slice(0, 300);
  if (!cur) [cur] = await sql`select * from one_erp.payments where workspace_id = ${W(ctx)} and provider_ref = ${providerRef}`;
  const blocked = modeAllows(input.mode, !!cur);
  if (blocked) return { status: "skipped", message: blocked };

  if (cur) {
    const id = String(cur.id);
    if (cur.voided_at) return { status: "unchanged", id, message: "Voided in One" };
    if (row.deleted) return { status: "needs_review", id, message: `Deleted at ${providerName(input.source.provider)}; it is still in One's books. Void it in One if that is right.` };
    const allocs = (await allocationsOf(sql, ctx, [id])).get(id) ?? [];
    const one = paymentExport(cur, allocs);
    const changed: string[] = [];
    const amount = minor(f, "amount_cents", "Amount");
    const date = dayValue(f, "date", "Date");
    if (amount !== null && amount !== one.amount_cents && !same(row.previous?.amount_cents, amount)) changed.push("amount");
    if (date && date !== one.date && !same(row.previous?.date, date)) changed.push("date");
    const cur3 = currencyValue(f);
    if (cur3 && cur3 !== one.currency) changed.push("currency");
    if (row.allocations?.length) {
      // what it pays, compared by One document id (the source may name documents by number)
      const want: string[] = [];
      for (const a of row.allocations) {
        try { want.push(`${(await findDoc(sql, ctx, a)).id}:${a.amountMinor}`); } catch { want.push(`?${a.document}:${a.amountMinor}`); }
      }
      const have = allocs.map((a) => `${a.document}:${a.amountMinor}`);
      if (want.sort().join() !== have.sort().join()) changed.push("what it pays");
    }
    await markImported(sql, ctx, "erp.payment", id, input, row, false);
    if (changed.length) return { status: "needs_review", id, message: `Changed at ${providerName(input.source.provider)} (${changed.join(", ")}) after it was in One's books. Void it in One and import it again to take the change.` };
    const ref = text(f, "reference", 200);
    if (ref !== null && ref !== one.reference && (row.previous === undefined ? !one.reference : same(row.previous.reference, one.reference))) {
      await sql`update one_erp.payments set reference = ${ref} where workspace_id = ${W(ctx)} and id = ${id}`;
      return { status: "updated", id };
    }
    return { status: "unchanged", id };
  }

  if (row.deleted) return { status: "skipped", message: "Deleted at the source and not in One" };
  const allocations = row.allocations ?? [];
  if (!allocations.length) throw new SkipRow("Waiting to learn which invoices or bills this payment is for. It comes in once they do.");
  const date = dayValue(f, "date", "Date");
  if (!date) throw new UserError("A payment needs its date");
  const amount = minor(f, "amount_cents", "Amount");
  if (amount === null || amount <= 0) throw new UserError("A payment needs an amount above zero");
  const docs = [];
  for (const a of allocations) {
    if (!Number.isSafeInteger(a.amountMinor) || a.amountMinor <= 0) throw new UserError(`The amount applied to ${a.document} must be above zero`);
    docs.push({ ...(await findDoc(sql, ctx, a)), amount: a.amountMinor });
  }
  const tables = new Set(docs.map((d) => d.table));
  if (tables.size > 1) throw new UserError("One payment can pay invoices or bills, not both");
  const direction = docs[0]!.table === "invoices" ? "in" : "out";
  const parties = new Set(docs.map((d) => String(d.row.party_id)));
  if (parties.size > 1) throw new UserError(`This payment pays documents of more than one ${direction === "in" ? "customer" : "supplier"}`);
  const applied = docs.reduce((s, d) => s + d.amount, 0);
  if (applied !== amount)
    throw new UserError(applied < amount
      ? `${((amount - applied) / 100).toFixed(2)} of this payment is not applied to any document; One records payments against documents (overpayments and credits are not imported yet)`
      : "This payment applies more than its amount");
  const books = await getBooks(sql, ctx);
  const currency = currencyValue(f) ?? String(docs[0]!.row.currency ?? books.baseCurrency);
  const ref = typeof input.options?.account === "string" ? input.options.account : null;
  const accountId = await moneyAccount(sql, ctx, text(f, "account", 300) ?? ref);
  // already settled in One (e.g. marked paid from the balance): don't pay twice
  for (const d of docs) {
    const open = direction === "in" ? ["issued", "partially_paid"].includes(String(d.row.status)) : String(d.row.status) === "posted";
    if (!open) return { status: "skipped", message: `${String(d.row.number ?? d.row.reference ?? "The document")} is ${String(d.row.status) === "paid" ? "already paid" : "not open"} in One` };
    if (d.amount > n(d.row.amount_due)) throw new UserError(`${String(d.row.number ?? d.row.reference)} has only ${(n(d.row.amount_due) / 100).toFixed(2)} left to pay in One`);
  }
  await datedMoves(sql, ctx, date);
  const r = await recordPayment(sql, ctx, {
    direction, partyId: String(docs[0]!.row.party_id), day: date, amount, currency, accountId, method: methodOf(text(f, "method", 60)),
    reference: text(f, "reference", 200) ?? "", providerRef, allocations: docs.map((d) => ({ docId: d.id, amount: d.amount })), quiet: true, historic: true,
  });
  await markImported(sql, ctx, "erp.payment", r.paymentId, input, row, true);
  return { status: "created", id: r.paymentId };
}

export const paymentRecords: RecordTypeDefinition = {
  label: "Payment", pluralLabel: "Payments",
  permissions: { read: PERM.financeView, write: PERM.invoiceManage },
  batchSize: 25,
  fields: FIELDS,
  importOptions: [{ key: "account", label: "Bank or cash account to use when the payment does not say", type: "reference", reference: "erp.account" }],
  dependsOn: ["erp.account", "erp.invoice", "erp.bill"],
  upsert: (input, ctx) => upsertRows(ctx, input, PERM.invoiceManage, (sql, row) => {
    // bills are paid with the bills permission
    const out = (row.allocations ?? []).some((a) => a.target === "erp.bill");
    if (out && !ctx.can(PERM.expenseManage)) throw new UserError("Importing payments of bills needs the permission to manage bills");
    return upsertPayment(sql, ctx, input, row);
  }),
  list: async (input, ctx) => {
    ctx.requirePermission(PERM.financeView);
    await setupOnce(ctx);
    const lim = limitOf(input);
    const { after, afterId } = cursorOf(input);
    return ctx.db.tx(async (sql) => {
      const rows = await sql`select * from (select *, greatest(created_at, coalesce(voided_at, created_at)) as _at, greatest(created_at, coalesce(voided_at, created_at))::text as _ts
          from one_erp.payments where workspace_id = ${W(ctx)}) p
        where (_at, id) > (${after}::text::timestamptz, ${afterId}::uuid)
        ${input.updatedSince ? sql`and _at >= ${input.updatedSince}` : sql``}
        ${input.ids?.length ? sql`and id = any(${input.ids.filter(isUuid)}::uuid[])` : sql``}
        order by _at, id limit ${lim}`;
      const allocs = await allocationsOf(sql, ctx, rows.map((r) => String(r.id)));
      const out = rows.map((r) => {
        const a = allocs.get(String(r.id)) ?? [];
        return { id: String(r.id), updatedAt: iso(r._at), fields: paymentExport(r, a), allocations: a };
      });
      return { rows: out, nextCursor: nextCursor(rows, lim) };
    });
  },
  removeImported: async (input, ctx) => {
    ctx.requirePermission(PERM.invoiceManage);
    return ctx.db.tx(async (sql) => {
      const { ok, kept } = await removable(sql, ctx, "erp.payment", input, async (id) => {
        const [r] = await sql`select * from one_erp.payments where workspace_id = ${W(ctx)} and id = ${id}`;
        return r ? paymentExport(r, (await allocationsOf(sql, ctx, [id])).get(id) ?? []) : null;
      });
      const d = await today(ctx);
      const books = await getBooks(sql, ctx);
      for (const id of ok) {
        const [p] = await sql`select day, voided_at, direction from one_erp.payments where workspace_id = ${W(ctx)} and id = ${id}`;
        if (p?.voided_at) { kept.push({ id, reason: "Already void" }); continue; }
        if (p?.direction === "out" && !ctx.can(PERM.expenseManage)) { kept.push({ id, reason: "Undoing payments of bills needs the permission to manage bills." }); continue; }
        const day = iso(p!.day).slice(0, 10);
        await sql`savepoint erp_record_remove`;
        try {
          await voidPayment(sql, ctx, id, books.lockDate && day <= books.lockDate ? d : day);
          await sql`release savepoint erp_record_remove`;
          kept.push({ id, reason: "Already in your books, so voided (reversed) instead of deleted." });
        } catch (e) {
          await sql`rollback to savepoint erp_record_remove`;
          if (!(e instanceof UserError)) throw e;
          kept.push({ id, reason: e.message });
        }
      }
      return { removed: [], kept };
    });
  },
};
