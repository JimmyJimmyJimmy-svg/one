/** Data for the shared LineEditor + pickers. Shared by every area: change it additively. */
import type { ModuleContext, Sql } from "@one/contract";
import { listAccounts, listTaxRates } from "./books.ts";
import { n } from "./util.ts";
import type { EditorItem, EditorOption, EditorTax } from "../ui/LineEditor.tsx";

export async function editorData(sql: Sql, ctx: ModuleContext, mode: "sale" | "purchase"): Promise<{ items: EditorItem[]; taxRates: EditorTax[]; accounts: EditorOption[] }> {
  const [itemRows, taxes, accounts] = await Promise.all([
    sql`select id, sku, name, description, sale_price, purchase_price, sale_tax_rate_id, purchase_tax_rate_id, income_account_id, expense_account_id
      from one_erp.items where workspace_id = ${ctx.workspace.id} and archived_at is null order by name limit 500`,
    listTaxRates(sql, ctx),
    listAccounts(sql, ctx),
  ]);
  const types = mode === "sale" ? ["income"] : ["expense", "asset", "liability"];
  return {
    items: itemRows.map((r) => ({
      id: String(r.id),
      label: `${r.name} (${r.sku})`,
      description: String(r.description || r.name),
      price: n(mode === "sale" ? r.sale_price : r.purchase_price),
      taxRateId: ((mode === "sale" ? r.sale_tax_rate_id : r.purchase_tax_rate_id) as string | null) ?? null,
      accountId: ((mode === "sale" ? r.income_account_id : r.expense_account_id) as string | null) ?? null,
    })),
    taxRates: taxes.map((t) => ({ id: t.id, label: t.name, percent: t.totalPercent })),
    accounts: accounts.filter((a) => types.includes(a.type) && !["ar", "ap", "bank", "cash", "tax"].includes(a.subtype)).map((a) => ({ id: a.id, label: `${a.code} ${a.name}` })),
  };
}

export async function partyOptions(sql: Sql, ctx: ModuleContext, kind: "customer" | "supplier"): Promise<{ value: string; label: string }[]> {
  const rows = await sql`select id, name from one_erp.parties where workspace_id = ${ctx.workspace.id} and archived_at is null
    and kind in (${kind}, 'both') order by lower(name) limit 1000`;
  return rows.map((r) => ({ value: String(r.id), label: String(r.name) }));
}

/** Bank + cash ledger accounts money can move through. */
export async function moneyAccountOptions(sql: Sql, ctx: ModuleContext): Promise<{ value: string; label: string }[]> {
  const rows = await sql`select id, code, name from one_erp.accounts where workspace_id = ${ctx.workspace.id} and archived_at is null
    and subtype in ('bank','cash') order by code`;
  return rows.map((r) => ({ value: String(r.id), label: `${r.name}` }));
}
