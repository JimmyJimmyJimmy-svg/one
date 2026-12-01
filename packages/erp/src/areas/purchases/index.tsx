/** ERP area "purchases": expenses + supplier bills, suppliers, bank accounts, statement import, reconciliation, rules. */
import type { AgentTool, ModuleContext } from "@one/contract";
import type { Area } from "../../server/area.ts";
import { loadLines, toParty } from "../../server/documents.ts";
import { PERM } from "../../server/permissions.ts";
import { int, isUuid, n, NotFoundError, today, tx } from "../../server/util.ts";
import { addDays } from "../../domain/dates.ts";
import { money } from "../../ui/fmt.ts";
import { expenseOps, bankOps } from "./ops.ts";
import { expenseRoute, listExpenses, newExpensePage, suppliersRoute } from "./expenses.tsx";
import { bankRoute, rulesRoute } from "./bank.tsx";
import { receiptUrl, expensePayments, getBankAccount, getExpense, listBankAccounts, listBankLines, loadRules, suggestionsFor, toExpense } from "./server.ts";
import { parseTab } from "./logic.ts";
import { purchasesDemo } from "./demo.ts";

const STATUS_LABEL: Record<string, string> = { draft: "Draft", submitted: "Waiting for approval", approved: "Approved", posted: "Unpaid", paid: "Paid", rejected: "Sent back", void: "Void" };
const TONE: Record<string, "neutral" | "accent" | "success" | "warning" | "danger"> = { draft: "neutral", submitted: "warning", approved: "accent", posted: "accent", paid: "success", rejected: "danger", void: "neutral" };

async function billsDue(ctx: ModuleContext, days: number) {
  return tx(ctx, async (sql) => {
    const t = await today(ctx);
    const rows = await sql`select e.*, p.name as party_name from one_erp.expenses e left join one_erp.parties p on p.id = e.party_id
      where e.workspace_id = ${ctx.workspace.id} and e.status = 'posted' and (e.due_date is null or e.due_date <= ${addDays(t, days)}) order by e.due_date nulls first limit 200`;
    return rows.map(toExpense).map((e) => ({ id: e.id, number: e.number, supplier: e.partyName, dueDate: e.dueDate, overdue: !!e.dueDate && e.dueDate < t, amountDueCents: e.amountDue, currency: e.currency, url: ctx.href("expenses", e.id) }));
  });
}

const tools: AgentTool[] = [
  {
    id: "erp.record_expense",
    description: "Record an expense or supplier bill. Give supplierName, day, amount (e.g. \"42.50\") or lines, and paidFrom ('later' for a bill to pay later, else paid now from the main bank account). People without manage rights send it for approval.",
    inputSchema: {
      type: "object",
      properties: {
        supplierName: { type: "string" },
        day: { type: "string", description: "YYYY-MM-DD" },
        amount: { type: "string", description: "Total in major units, tax included" },
        description: { type: "string" },
        paidFrom: { type: "string", description: "'later' for a bill, or a bank/cash account id" },
        dueDate: { type: "string" },
        accountId: { type: "string" },
        taxRateId: { type: "string" },
        then: { type: "string", enum: ["post", "submit", "draft"] },
      },
      required: ["supplierName", "amount"],
    },
    permission: PERM.expenseSubmit,
    // writes (posts money out of a bank account or files a bill): a person approves agent calls
    destructive: true,
    run: async (input, ctx) => expenseOps["expense.create"]!.run(ctx, (input ?? {}) as Record<string, unknown>),
  },
  {
    id: "erp.list_bills_due",
    description: "List unpaid supplier bills due within the next N days (default 14), overdue first.",
    inputSchema: { type: "object", properties: { days: { type: "number" } } },
    permission: PERM.expenseManage,
    destructive: false,
    run: async (input, ctx) => {
      ctx.requirePermission(PERM.expenseManage);
      const days = Math.max(0, Math.min(365, Number((input as { days?: number } | null)?.days ?? 14) || 14));
      return { bills: await billsDue(ctx, days) };
    },
  },
];

export const purchases: Area = {
  id: "purchases",
  pages: {
    expenses: expenseRoute,
    "expenses/new": newExpensePage,
    "expenses/suppliers": suppliersRoute,
    bank: bankRoute,
    "bank/rules": rulesRoute,
  },
  ops: { ...expenseOps, ...bankOps },
  reads: {
    expenses: async ({ ctx, rest, query }) => {
      ctx.requirePermission(PERM.expenseSubmit);
      if (rest[0]) {
        if (!isUuid(rest[0])) throw new NotFoundError("Expense");
        return tx(ctx, async (sql) => {
          const e = await getExpense(sql, ctx, rest[0]!);
          return { expense: e, lines: await loadLines(sql, ctx, "expense", e.id), payments: await expensePayments(sql, ctx, e.id), receipts: e.receiptFileIds.map((id) => ({ id, url: receiptUrl(ctx, e.id, id) })) };
        });
      }
      return tx(ctx, async (sql) => ({ expenses: await listExpenses(sql, ctx, { tab: parseTab(query.get("status") ?? undefined), q: query.get("q") ?? undefined, limit: 500 }) }));
    },
    "bills-due": async ({ ctx, query }) => {
      ctx.requirePermission(PERM.expenseManage);
      return { bills: await billsDue(ctx, int({ d: query.get("days") ?? "" }, "d", { dflt: 14, min: 0, max: 365 })) };
    },
    suppliers: async ({ ctx, rest }) => {
      ctx.requirePermission(PERM.expenseManage);
      return tx(ctx, async (sql) => {
        if (rest[0]) {
          if (!isUuid(rest[0])) throw new NotFoundError("Supplier");
          const [r] = await sql`select * from one_erp.parties where workspace_id = ${ctx.workspace.id} and id = ${rest[0]}`;
          if (!r) throw new NotFoundError("Supplier");
          const bills = await listExpenses(sql, ctx, { partyId: rest[0], limit: 500 });
          return { supplier: toParty(r), owedCents: bills.filter((b) => b.status === "posted").reduce((a, b) => a + b.amountDue, 0), bills };
        }
        const rows = await sql`select p.*, coalesce(sum(e.base_due) filter (where e.status = 'posted'), 0) as owed from one_erp.parties p
          left join one_erp.expenses e on e.party_id = p.id and e.workspace_id = p.workspace_id
          where p.workspace_id = ${ctx.workspace.id} and p.kind in ('supplier','both') and p.archived_at is null group by p.id order by lower(p.name)`;
        return { suppliers: rows.map((r) => ({ ...toParty(r), owedBaseCents: n(r.owed) })) };
      });
    },
    "bank-accounts": async ({ ctx, rest }) => {
      ctx.requirePermission(PERM.bankReconcile);
      return tx(ctx, async (sql) => (rest[0] ? { account: await getBankAccount(sql, ctx, rest[0]) } : { accounts: await listBankAccounts(sql, ctx) }));
    },
    "bank-lines": async ({ ctx, query }) => {
      ctx.requirePermission(PERM.bankReconcile);
      const bid = query.get("bankAccountId") ?? "";
      if (!isUuid(bid)) throw new NotFoundError("Bank account");
      const status = query.get("status");
      const statuses = status ? status.split(",").filter((s) => ["unmatched", "matched", "created", "transfer", "skipped"].includes(s)) : ["unmatched"];
      return tx(ctx, async (sql) => {
        const account = await getBankAccount(sql, ctx, bid);
        const lines = await listBankLines(sql, ctx, bid, statuses.length ? statuses : ["unmatched"], 500);
        const sugg = await suggestionsFor(sql, ctx, account, lines);
        return { account, lines: lines.map((l) => ({ ...l, suggestions: sugg.get(l.id) ?? null })) };
      });
    },
    "bank-rules": async ({ ctx }) => {
      ctx.requirePermission(PERM.bankReconcile);
      return tx(ctx, async (sql) => ({ rules: await loadRules(sql, ctx) }));
    },
  },
  raw: {
    // GET /api/w/<ws>/erp/receipts/<expenseId>/<fileId>: submitter, approvers and managers (getExpense enforces who sees it)
    receipts: async (req, { ctx, rest }) => {
      const [expenseId, fileId] = rest;
      if (req.method !== "GET") return new Response("Use GET", { status: 405 });
      if (!ctx.can(PERM.expenseSubmit) || !isUuid(expenseId) || !isUuid(fileId)) return new Response("Not found", { status: 404 });
      const e = await tx(ctx, (sql) => getExpense(sql, ctx, expenseId!)).catch(() => null);
      if (!e || !e.receiptFileIds.includes(fileId!)) return new Response("Not found", { status: 404 });
      const f = await ctx.files.get(fileId!);
      if (!f) return new Response("Not found", { status: 404 });
      const inline = /^(image\/(png|jpeg|gif|webp)|application\/pdf)$/.test(f.contentType);
      return new Response(new Uint8Array(f.data), {
        headers: {
          "content-type": f.contentType,
          "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
          "cache-control": "private, max-age=300",
          "content-security-policy": "default-src 'none'; sandbox",
          "x-content-type-options": "nosniff",
        },
      });
    },
  },
  tools,
  entities: {
    expense: async (expenseId, ctx) => {
      if (!isUuid(expenseId) || !ctx.can(PERM.expenseSubmit)) return null;
      try {
        const e = await tx(ctx, (sql) => getExpense(sql, ctx, expenseId));
        return {
          title: `${e.number ?? "Draft expense"} · ${e.partyName ?? "No supplier"}`,
          subtitle: e.description || undefined,
          status: { label: STATUS_LABEL[e.status] ?? e.status, tone: TONE[e.status] ?? "neutral" },
          fields: [
            { label: "Total", value: money(e.total, e.currency) },
            { label: "Date", value: e.day },
            ...(e.status === "posted" ? [{ label: "Still to pay", value: money(e.amountDue, e.currency) }] : []),
            ...(e.dueDate ? [{ label: "Due", value: e.dueDate }] : []),
          ],
          url: ctx.href("expenses", e.id),
          icon: "receipt",
        };
      } catch (err) {
        if (err instanceof NotFoundError) return null;
        throw err;
      }
    },
  },
  demo: purchasesDemo,
};

