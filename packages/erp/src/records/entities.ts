/**
 * Entity cards for the record types that had none: integrations
 * names review and disconnect rows through ctx.modules.resolveEntity("erp.<type>"), so every record type it can show
 * needs a card. invoice / item come from their areas; "bill" = the expense card (index.tsx, areas are TSX).
 */
import type { EntityCard, ModuleContext } from "@one/contract";
import { PERM } from "../server/permissions.ts";
import { isUuid, n, tx } from "../server/util.ts";
import { money } from "../ui/fmt.ts";

type Card = (id: string, ctx: ModuleContext) => Promise<EntityCard | null>;
const W = (ctx: ModuleContext) => ctx.workspace.id;
const archived = (r: Record<string, unknown>) => (r.archived_at ? { status: { label: "Archived", tone: "neutral" as const } } : {});

const account: Card = async (id, ctx) => {
  if (!isUuid(id) || !ctx.can(PERM.financeView)) return null;
  const [r] = await tx(ctx, (sql) => sql`select code, name, type, archived_at from one_erp.accounts where workspace_id = ${W(ctx)} and id = ${id}`);
  if (!r) return null;
  return { title: `${String(r.code)} · ${String(r.name)}`, subtitle: `${String(r.type)[0]!.toUpperCase()}${String(r.type).slice(1)} account`, ...archived(r), url: ctx.href("reports", "accounts"), icon: "book-open" };
};

const taxRate: Card = async (id, ctx) => {
  if (!isUuid(id) || !ctx.can(PERM.financeView)) return null;
  const [r] = await tx(ctx, (sql) => sql`select name, components, archived_at from one_erp.tax_rates where workspace_id = ${W(ctx)} and id = ${id}`);
  if (!r) return null;
  const parts = (r.components as { ratePercent?: number | string }[] | null) ?? [];
  const pct = parts.reduce((s, c) => s + Number(c.ratePercent ?? 0), 0);
  return { title: String(r.name), subtitle: `${Number(pct.toFixed(4))}%`, ...archived(r), url: ctx.href("settings", "tax"), icon: "percent" };
};

const party = (kind: "customer" | "supplier"): Card => async (id, ctx) => {
  if (!isUuid(id) || !ctx.can(kind === "customer" ? PERM.invoiceView : PERM.expenseManage)) return null;
  const [r] = await tx(ctx, (sql) => sql`select name, email, archived_at from one_erp.parties where workspace_id = ${W(ctx)} and id = ${id} and kind = any(${[kind, "both"]})`);
  if (!r) return null;
  return {
    title: String(r.name), subtitle: (r.email as string | null) || undefined, ...archived(r),
    url: kind === "customer" ? ctx.href("invoices", "customers", id) : ctx.href("expenses", "suppliers", id), icon: kind === "customer" ? "users" : "truck",
  };
};

const payment: Card = async (id, ctx) => {
  if (!isUuid(id) || !ctx.can(PERM.financeView)) return null;
  return tx(ctx, async (sql) => {
    const [r] = await sql`select p.direction, p.day::text as day, p.amount, p.currency, p.reference, p.voided_at, pt.name as party_name,
        (select a.invoice_id from one_erp.payment_allocations a where a.workspace_id = p.workspace_id and a.payment_id = p.id and a.invoice_id is not null limit 1) as invoice_id,
        (select a.expense_id from one_erp.payment_allocations a where a.workspace_id = p.workspace_id and a.payment_id = p.id and a.expense_id is not null limit 1) as expense_id
      from one_erp.payments p left join one_erp.parties pt on pt.id = p.party_id where p.workspace_id = ${W(ctx)} and p.id = ${id}`;
    if (!r) return null;
    const what = String(r.direction) === "in" ? "Payment received" : "Payment made";
    return {
      title: `${what} · ${String(r.party_name ?? "")}`.replace(/ · $/, ""),
      subtitle: String(r.reference ?? "") || undefined,
      ...(r.voided_at ? { status: { label: "Void", tone: "neutral" as const } } : {}),
      fields: [{ label: "Amount", value: money(n(r.amount), String(r.currency)) }, { label: "Date", value: String(r.day) }],
      url: r.invoice_id ? ctx.href("invoices", String(r.invoice_id)) : r.expense_id ? ctx.href("expenses", String(r.expense_id)) : ctx.href("invoices"),
      icon: "banknote",
    };
  });
};

export const RECORD_ENTITIES: Record<string, Card> = {
  account,
  tax_rate: taxRate,
  customer: party("customer"),
  supplier: party("supplier"),
  payment,
};
