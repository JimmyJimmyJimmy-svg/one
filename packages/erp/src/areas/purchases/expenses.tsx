/** Expense + bill screens: list, new/edit (mobile-first receipt capture), record, suppliers. */
import type { ModuleContext, Sql } from "@one/contract";
import { Button, EmptyState, Field, Input, Select, Textarea } from "@one/ui";
import type { PageArgs } from "../../server/area.ts";
import { getBooks } from "../../server/books.ts";
import { loadLines, toParty } from "../../server/documents.ts";
import { editorData, moneyAccountOptions } from "../../server/editor.ts";
import { PERM } from "../../server/permissions.ts";
import { day, isUuid, memberNames, n, NotFoundError, today, tx } from "../../server/util.ts";
import { AiOff, aiState, DetailList, FormGrid, HeaderActions, Hint, ListTable, Screen, SearchBar, Section, sp, Stat, StatGrid, StatusBadge, statusTabs } from "../../ui/kit.tsx";
import { OpButton, OpForm } from "../../ui/OpForm.tsx";
import { LineEditor } from "../../ui/LineEditor.tsx";
import { dateLabel, majorString, money, qty } from "../../ui/fmt.ts";
import { canEditExpense, mayApprove as mayApproveExpense, receiptUrl, canSeeAll, expensePayments, expensesListData, getExpense, isOwn, listExpenses, toExpense, type ExpenseRow } from "./server.ts";
import { parseTab, tabStatuses, type ExpenseTab } from "./logic.ts";

const ws = (ctx: ModuleContext) => ctx.workspace.slug;

/* ───────── list ───────── */

/** Words shown only in the two-line card row (the table header already says it when main >= 960 px). */
const onPhone = (t: string) => <span className="@lg/main:hidden">{t} </span>;

export { listExpenses } from "./server.ts";

function partyLabel(e: ExpenseRow) {
  return e.partyName ?? (e.description || "No supplier yet");
}

function expenseStatus(e: ExpenseRow, t: string) {
  if (e.status === "posted" && e.dueDate && e.dueDate < t) return <StatusBadge status="overdue" />;
  return <StatusBadge status={e.status} />;
}

export async function expensesPage({ ctx, searchParams }: PageArgs) {
  ctx.requirePermission(PERM.expenseSubmit);
  const tab = parseTab(sp(searchParams, "status"));
  const q = sp(searchParams, "q") ?? "";
  const approver = ctx.can(PERM.expenseApprove);
  const manage = ctx.can(PERM.expenseManage);
  const todayP = today(ctx);
  todayP.catch(() => {}); // awaited below; overlaps the transaction start
  const { rows, counts, books } = await tx(ctx, (sql) => expensesListData(sql, ctx, { tab, q }));
  const t = await todayP;
  const base = ctx.href("expenses");
  const tabs = statusTabs(base, tab, [
    { value: "", label: "All" },
    ...(approver ? [{ value: "approve", label: "To approve", count: counts.approve || undefined }] : []),
    { value: "unpaid", label: "Unpaid", count: counts.unpaid || undefined },
    { value: "paid", label: "Paid" },
    { value: "drafts", label: "Drafts", count: counts.drafts || undefined },
    ...(canSeeAll(ctx) ? [{ value: "mine", label: "Mine" }] : []),
  ]);
  return (
    <Screen
      title="Expenses"
      description={canSeeAll(ctx) ? "Receipts you paid and bills to pay." : "Your receipts and expense claims."}
      tabs={tabs}
      breadcrumbs={[{ label: "Operations", href: ctx.href() }, { label: "Expenses" }]}
      // X-E2: one header pattern (primary first on phone, last on wide).
      actions={
        <HeaderActions
          primary={<Button href={ctx.href("expenses", "new")} icon="plus">New expense</Button>}
          secondaries={[manage ? <Button key="s" href={ctx.href("expenses", "suppliers")} variant="secondary" icon="truck">Suppliers</Button> : null]}
        />
      }
      // SCREENS (Ops-Expenses): stat tiles first, then tabs, then the list.
      lead={manage && !tab && !q ? (
        <div className="grid grid-cols-2 gap-3 @lg/main:gap-4">
          <Stat label="Unpaid bills" value={money(counts.unpaidBase, books.baseCurrency)} href={`${base}?status=unpaid`} hint={counts.unpaid ? `${counts.unpaid} ${counts.unpaid === 1 ? "bill" : "bills"} to pay` : "Nothing to pay"} />
          <Stat label="Waiting for approval" value={counts.approve} href={`${base}?status=approve`} tone={counts.approve ? "warning" : undefined} hint={counts.approve ? "Needs your review" : "Nothing waiting"} />
        </div>
      ) : undefined}
    >
      <SearchBar action={base} q={q} keep={{ status: tab || undefined }} placeholder="Search supplier, number or note" label="Search expenses" />
      <ListTable
        columns={[{ header: "Supplier" }, { header: "Date" }, { header: "Number", hideOnMobile: true }, { header: "Status", card: "end" }, { header: "Total", align: "right" }]}
        rows={rows.map((e) => ({
          key: e.id,
          href: ctx.href("expenses", e.id),
          cells: [partyLabel(e), dateLabel(e.day), e.number ?? null, expenseStatus(e, t), <span className="font-semibold text-fg">{money(e.total, e.currency)}</span>],
        }))}
        empty={
          <EmptyState
            icon="receipt"
            title={q ? "No expenses match your search" : tab === "approve" ? "Nothing waiting for approval" : "No expenses yet"}
            description={q || tab ? undefined : "Snap a receipt or enter a supplier bill."}
            action={q || tab ? undefined : <Button href={ctx.href("expenses", "new")} icon="camera">Add your first expense</Button>}
          />
        }
      />
    </Screen>
  );
}

/* ───────── new / edit ───────── */

async function formData(sql: Sql, ctx: ModuleContext) {
  const [books, editor, money_, suppliers, t] = await Promise.all([
    getBooks(sql, ctx),
    editorData(sql, ctx, "purchase"),
    moneyAccountOptions(sql, ctx),
    sql`select name from one_erp.parties where workspace_id = ${ctx.workspace.id} and archived_at is null and kind in ('supplier','both') order by lower(name) limit 500`,
    today(ctx),
  ]);
  return { books, editor, moneyAccounts: money_, supplierNames: suppliers.map((r) => String(r.name)), today: t };
}

async function ExpenseForm({ ctx, e }: { ctx: ModuleContext; e?: ExpenseRow }) {
  const { books, editor, moneyAccounts, supplierNames, today: t, lines } = await tx(ctx, async (sql) => ({
    ...(await formData(sql, ctx)),
    lines: e ? await loadLines(sql, ctx, "expense", e.id) : [],
  }));
  const manage = ctx.can(PERM.expenseManage);
  const paidValue = e ? (e.dueDate ? "later" : e.paidFromAccountId ?? moneyAccounts[0]?.value ?? "later") : (moneyAccounts[0]?.value ?? "later");
  const currency = e?.currency ?? books.baseCurrency;
  return (
    <OpForm ws={ws(ctx)} op={e ? "expense.update" : "expense.create"} fields={e ? { id: e.id } : undefined} bare>
      <Section title="Receipt">
        <Field label={e?.receiptFileIds.length ? "Add another photo or PDF" : "Photo or PDF of the receipt"} htmlFor="receipt" hint="On a phone this opens the camera. Up to 4 MB.">
          <input id="receipt" name="receipt" type="file" accept="image/*,application/pdf" capture="environment" className="block w-full min-h-10 rounded-md border border-control bg-surface px-3.5 py-2 text-sm text-fg file:mr-3 file:rounded-full file:border-0 file:bg-subtle file:px-3.5 file:py-1.5 file:text-[13px] file:font-semibold file:text-fg max-lg:min-h-11" />
        </Field>
      </Section>
      <Section title="Details">
        <FormGrid>
          <Field label="Supplier" htmlFor="supplierName" hint="Pick one or type a new name.">
            <Input name="supplierName" list="erp-suppliers" defaultValue={e?.partyName ?? ""} placeholder="e.g. Paper Supply Co" autoComplete="off" />
          </Field>
          <datalist id="erp-suppliers">{supplierNames.map((s) => <option key={s} value={s} />)}</datalist>
          <Field label="Date" htmlFor="day"><Input name="day" type="date" defaultValue={e?.day ?? t} required /></Field>
          <Field label="Payment" htmlFor="paidFrom" hint="Paid already, or a bill to pay later.">
            <Select name="paidFrom" defaultValue={paidValue} options={[...moneyAccounts.map((a) => ({ value: a.value, label: `Paid from ${a.label}` })), { value: "later", label: "Not paid yet (bill)" }]} />
          </Field>
          <Field label="Due date (bills only)" htmlFor="dueDate" hint={`Leave empty for ${books.paymentTermsDays} days after the date.`}>
            <Input name="dueDate" type="date" defaultValue={e?.dueDate ?? ""} />
          </Field>
          <Field label="What was it for?" htmlFor="description"><Input name="description" defaultValue={e?.description ?? ""} placeholder="Printer paper for the studio" /></Field>
          <Field label="Reference" htmlFor="reference" hint="Invoice or receipt number from the supplier."><Input name="reference" defaultValue={e?.reference ?? ""} /></Field>
        </FormGrid>
      </Section>
      <Section title="Amounts">
        <LineEditor
          initial={lines.map((l) => ({ itemId: l.itemId, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, taxRateId: l.taxRateId, accountId: l.accountId }))}
          items={editor.items}
          taxRates={editor.taxRates}
          accounts={editor.accounts}
          currency={currency}
          pricesIncludeTax={e?.pricesIncludeTax ?? true}
          descriptionLabel="What you bought"
        />
      </Section>
      {e?.status === "rejected" && e.rejectedReason ? <p className="rounded-[16px] bg-danger-soft py-3 pl-4 pr-3 text-sm text-danger">Sent back: {e.rejectedReason}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        {manage ? (
          <Button type="submit" name="then" value="post" icon="check">Save and record</Button>
        ) : (
          <Button type="submit" name="then" value="submit" icon="send">Submit for approval</Button>
        )}
        <Button type="submit" name="then" value="draft" variant="secondary">Save draft</Button>
        <Button href={e ? ctx.href("expenses", e.id) : ctx.href("expenses")} variant="ghost">Cancel</Button>
      </div>
    </OpForm>
  );
}

export async function newExpensePage({ ctx }: PageArgs) {
  ctx.requirePermission(PERM.expenseSubmit);
  return (
    <Screen title="New expense" width="narrow" breadcrumbs={[{ label: "Expenses", href: ctx.href("expenses") }, { label: "New" }]}>
      <ExpenseForm ctx={ctx} />
    </Screen>
  );
}

export async function editExpensePage(ctx: ModuleContext, e: ExpenseRow) {
  if (!canEditExpense(ctx, e)) return <EmptyState icon="lock" title="This expense can't be changed" description="Recorded expenses are voided and entered again." action={<Button href={ctx.href("expenses", e.id)} variant="secondary">Back to the expense</Button>} />;
  return (
    <Screen title={`Edit ${e.number ?? "expense"}`} width="narrow" breadcrumbs={[{ label: "Expenses", href: ctx.href("expenses") }, { label: e.number ?? "Draft", href: ctx.href("expenses", e.id) }, { label: "Edit" }]}>
      <ExpenseForm ctx={ctx} e={e} />
    </Screen>
  );
}

/* ───────── record ───────── */

export async function expenseRoute(args: PageArgs) {
  const { ctx, rest } = args;
  ctx.requirePermission(PERM.expenseSubmit);
  const [expenseId, sub] = rest;
  if (!expenseId) return expensesPage(args);
  if (!isUuid(expenseId)) throw new NotFoundError("Expense");
  const e = await tx(ctx, (sql) => getExpense(sql, ctx, expenseId));
  if (sub === "edit") return editExpensePage(ctx, e);
  return expenseDetail(ctx, e);
}

async function expenseDetail(ctx: ModuleContext, e: ExpenseRow) {
  const [lines, payments, accounts, names, selfOk, t, ai] = await Promise.all([
    tx(ctx, (sql) => loadLines(sql, ctx, "expense", e.id)),
    tx(ctx, (sql) => expensePayments(sql, ctx, e.id)),
    tx(ctx, (sql) => moneyAccountOptions(sql, ctx)),
    memberNames(ctx),
    mayApproveExpense(ctx, e),
    today(ctx),
    aiState(ctx, "erp.read_receipt"),
  ]);
  const accountNames = await tx(ctx, async (sql) => {
    const ids = [...new Set([...lines.map((l) => l.accountId), e.paidFromAccountId].filter((x): x is string => !!x))];
    const rows = ids.length ? await sql`select id, code, name from one_erp.accounts where workspace_id = ${ctx.workspace.id} and id in ${sql(ids)}` : [];
    return new Map(rows.map((r) => [String(r.id), String(r.name)]));
  });
  const manage = ctx.can(PERM.expenseManage);
  const mayApprove = e.status === "submitted" && selfOk;
  const editable = canEditExpense(ctx, e);
  const W = ws(ctx);
  const primary = mayApprove ? (
    <OpButton ws={W} op="expense.approve" fields={{ id: e.id }} label="Approve" variant="primary" icon="check" />
  ) : editable && manage ? (
    <OpButton ws={W} op="expense.post" fields={{ id: e.id }} label={e.dueDate ? "Record bill" : "Record as paid"} variant="primary" icon="check" />
  ) : editable && isOwn(ctx, e) ? (
    <OpButton ws={W} op="expense.submit" fields={{ id: e.id }} label="Submit for approval" variant="primary" icon="send" />
  ) : null;
  const voidable = (["posted", "paid"].includes(e.status) && manage) || (["draft", "rejected", "submitted", "approved"].includes(e.status) && (manage || isOwn(ctx, e)));
  const overdue = e.status === "posted" && e.dueDate && e.dueDate < t;
  const receipts = (await Promise.all(e.receiptFileIds.map(async (fid) => {
    const f = await ctx.files.get(fid).catch(() => null);
    return f ? { id: fid, name: f.name, image: f.contentType.startsWith("image/") } : null;
  }))).filter((x): x is { id: string; name: string; image: boolean } => !!x);
  return (
    <Screen
      title={e.number ?? (e.status === "draft" ? "Draft expense" : "Expense")}
      description={`${partyLabel(e)} · ${money(e.total, e.currency)}`}
      breadcrumbs={[{ label: "Expenses", href: ctx.href("expenses") }, { label: e.number ?? "Draft" }]}
      actions={
        <>
          {editable ? <Button href={ctx.href("expenses", e.id, "edit")} variant="secondary" icon="pencil">Edit</Button> : null}
          {voidable ? <OpButton ws={W} op="expense.void" fields={{ id: e.id }} label={["draft", "rejected"].includes(e.status) ? "Discard" : "Void"} variant="ghost" danger confirm={["posted", "paid"].includes(e.status) ? "This reverses the expense and any payments in the books. Continue?" : "Discard this expense?"} />: null}
          {primary}
        </>
      }
    >
      <Section>
        <div className="mb-4 flex flex-wrap items-center gap-2">
          {overdue ? <StatusBadge status="overdue" /> : <StatusBadge status={e.status} />}
          {e.status === "posted" ? <span className="text-sm text-muted">{money(e.amountDue, e.currency)} still to pay</span> : null}
        </div>
        {e.status === "rejected" && e.rejectedReason ? <p className="mb-4 rounded-[16px] bg-danger-soft py-3 pl-4 pr-3 text-sm text-danger">Sent back: {e.rejectedReason}</p> : null}
        <DetailList
          items={[
            { label: "Supplier", value: e.partyName && manage ? <a className="text-accent hover:underline" href={ctx.href("expenses", "suppliers", e.partyId!)}>{e.partyName}</a> : e.partyName ?? "—" },
            { label: "Date", value: dateLabel(e.day) },
            { label: e.dueDate ? "Due" : "Paid from", value: e.dueDate ? dateLabel(e.dueDate) : e.paidFromAccountId ? accountNames.get(e.paidFromAccountId) ?? "—" : "—" },
            { label: "What for", value: e.description || "—" },
            { label: "Reference", value: e.reference || "—" },
            { label: "Submitted by", value: e.submittedBy ? names.get(e.submittedBy) ?? "—" : "—" },
            ...(e.approvedBy ? [{ label: "Approved by", value: names.get(e.approvedBy) ?? "—" }] : []),
          ]}
        />
      </Section>
      {mayApprove ? (
        <Section title="Send back">
          <OpForm ws={W} op="expense.reject" fields={{ id: e.id }} submitLabel="Send back" submitVariant="secondary">
            <Field label="Reason" htmlFor="reason"><Textarea name="reason" rows={2} required placeholder="e.g. Please add the receipt" /></Field>
          </OpForm>
        </Section>
      ) : null}
      <Section title="Amounts">
        <ListTable
          columns={[{ header: "Item" }, { header: "Account", hideOnMobile: true }, { header: "Qty", align: "right", hideOnMobile: true }, { header: "Tax", align: "right" }, { header: "Amount", align: "right" }]}
          rows={lines.map((l) => ({ key: l.id, cells: [l.description || "—", (l.accountId && accountNames.get(l.accountId)) || "—", qty(Number(l.quantity)), money(l.tax, e.currency), money(l.gross, e.currency)] }))}
          footer={["Total", "", "", money(e.taxTotal, e.currency), money(e.total, e.currency)]}
          empty={<EmptyState icon="list" title="No amounts yet" action={editable ? <Button href={ctx.href("expenses", e.id, "edit")} variant="secondary">Add the amount</Button> : undefined} />}
        />
      </Section>
      <Section title="Receipt">
        {receipts.length ? (
          <ul className="flex flex-col gap-3">
            {receipts.map((f) => (
              <li key={f.id} className="flex flex-col gap-2">
                {f.image ? (
                  <a href={receiptUrl(ctx, e.id, f.id)} target="_blank" rel="noopener" className="block max-w-sm overflow-hidden rounded-[16px] bg-subtle">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={receiptUrl(ctx, e.id, f.id)} alt={`Receipt ${f.name}`} className="max-h-96 w-full object-contain" />
                  </a>
                ) : null}
                <a href={receiptUrl(ctx, e.id, f.id)} target="_blank" rel="noopener" className="inline-flex min-h-10 items-center text-sm text-accent hover:underline">
                  {f.image ? "Download receipt" : `Open ${f.name}`}
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <Hint>No receipt yet.</Hint>
        )}
        {isOwn(ctx, e) || manage ? (
          <div className="mt-4">
            <OpForm ws={W} op="expense.attach_receipt" fields={{ id: e.id }} submitLabel="Add receipt" submitVariant="secondary" resetOnSuccess>
              <Field label="Photo or PDF" htmlFor="receipt-add">
                <input id="receipt-add" name="receipt" type="file" accept="image/*,application/pdf" capture="environment" className="block w-full min-h-10 rounded-md border border-control bg-surface px-3.5 py-2 text-sm text-fg file:mr-3 file:rounded-full file:border-0 file:bg-subtle file:px-3.5 file:py-1.5 file:text-[13px] file:font-semibold file:text-fg max-lg:min-h-11" />
              </Field>
            </OpForm>
          </div>
        ) : null}
        {editable && receipts.length ? (
          <div className="mt-4">
            {ai === "on" ? <OpButton ws={W} op="expense.read_receipt" fields={{ id: e.id }} label="Fill in from receipt" icon="sparkles" /> : <AiOff state={ai} ws={W} what="Reading receipts automatically" />}
          </div>
        ) : null}
      </Section>
      {e.status === "posted" && manage ? (
        <Section title="Pay this bill">
          <OpForm ws={W} op="expense.pay" fields={{ id: e.id }} submitLabel="Record payment">
            <FormGrid>
              <Field label="Paid from" htmlFor="accountId"><Select name="accountId" options={accounts} /></Field>
              <Field label="Date" htmlFor="pay-day"><Input name="day" type="date" defaultValue={t} /></Field>
              <Field label="Amount" htmlFor="pay-amount"><Input name="amount" inputMode="decimal" defaultValue={majorString(e.amountDue, e.currency)} /></Field>
              <Field label="Reference" htmlFor="pay-ref"><Input name="reference" /></Field>
            </FormGrid>
          </OpForm>
        </Section>
      ) : null}
      {payments.length ? (
        <Section title="Payments">
          <ListTable
            columns={[{ header: "Date" }, { header: "From" }, { header: "Reference", hideOnMobile: true }, { header: "Amount", align: "right" }]}
            rows={payments.map((p) => ({ key: p.id, cells: [dateLabel(p.day), p.accountName, p.voided ? "Voided" : p.reference || "—", money(p.amount, p.currency)] }))}
          />
        </Section>
      ) : null}
    </Screen>
  );
}

/* ───────── suppliers ───────── */

export async function suppliersRoute({ ctx, rest }: PageArgs) {
  ctx.requirePermission(PERM.expenseManage);
  const [pid] = rest;
  if (pid === "new") return supplierForm(ctx, null);
  if (pid) {
    if (!isUuid(pid)) throw new NotFoundError("Supplier");
    return supplierPage(ctx, pid);
  }
  const books = await tx(ctx, (sql) => getBooks(sql, ctx));
  const rows = await tx(ctx, (sql) => sql`select p.id, p.name, p.email,
      coalesce(sum(e.base_due) filter (where e.status = 'posted'), 0) as owed,
      count(e.id) filter (where e.status in ('posted','paid')) as bills,
      min(e.due_date) filter (where e.status = 'posted') as next_due
    from one_erp.parties p left join one_erp.expenses e on e.party_id = p.id and e.workspace_id = p.workspace_id
    where p.workspace_id = ${ctx.workspace.id} and p.kind in ('supplier','both') and p.archived_at is null
    group by p.id order by lower(p.name) limit 500`);
  return (
    <Screen title="Suppliers" description="Who you buy from and what you owe them." breadcrumbs={[{ label: "Expenses", href: ctx.href("expenses") }, { label: "Suppliers" }]} actions={<Button href={ctx.href("expenses", "suppliers", "new")} icon="plus">Add supplier</Button>}>
      <ListTable
        columns={[{ header: "Supplier" }, { header: "Email", hideOnMobile: true }, { header: "Bills", hideOnMobile: true }, { header: "Next due" }, { header: "Owed", align: "right" }]}
        rows={rows.map((r) => ({
          key: String(r.id),
          href: ctx.href("expenses", "suppliers", String(r.id)),
          cells: [String(r.name), (r.email as string | null) ?? null, <span key="b">{n(r.bills)}{onPhone(n(r.bills) === 1 ? " bill" : " bills")}</span>, r.next_due ? <span key="d">{onPhone("Due")}{dateLabel(day(r.next_due))}</span> : null, money(n(r.owed), books.baseCurrency)],
        }))}
        empty={<EmptyState icon="truck" title="No suppliers yet" description="Suppliers are added when you record an expense, or here." action={<Button href={ctx.href("expenses", "suppliers", "new")} icon="plus">Add supplier</Button>} />}
      />
    </Screen>
  );
}

async function supplierFields(p: ReturnType<typeof toParty> | null) {
  return (
    <FormGrid>
      <Field label="Name" htmlFor="name"><Input name="name" defaultValue={p?.name ?? ""} required /></Field>
      <Field label="Email" htmlFor="email"><Input name="email" type="email" defaultValue={p?.email ?? ""} /></Field>
      <Field label="Phone" htmlFor="phone"><Input name="phone" defaultValue={p?.phone ?? ""} /></Field>
      <Field label="Tax number" htmlFor="taxNumber"><Input name="taxNumber" defaultValue={p?.taxNumber ?? ""} /></Field>
      <Field label="Payment terms (days)" htmlFor="paymentTermsDays" hint="Empty = your usual terms."><Input name="paymentTermsDays" type="number" min={0} max={365} defaultValue={p?.paymentTermsDays ?? ""} /></Field>
      <Field label="Currency" htmlFor="currency" hint="Empty = your base currency."><Input name="currency" maxLength={3} defaultValue={p?.currency ?? ""} /></Field>
      <Field label="Address" htmlFor="address"><Textarea name="address" rows={2} defaultValue={p?.address ?? ""} /></Field>
      <Field label="Notes" htmlFor="notes"><Textarea name="notes" rows={2} defaultValue={p?.notes ?? ""} /></Field>
    </FormGrid>
  );
}

async function supplierForm(ctx: ModuleContext, p: ReturnType<typeof toParty> | null) {
  return (
    <Screen title="Add supplier" width="narrow" breadcrumbs={[{ label: "Suppliers", href: ctx.href("expenses", "suppliers") }, { label: "New" }]}>
      <Section>
        <OpForm ws={ws(ctx)} op="party.save" fields={{ kind: "supplier" }} submitLabel="Add supplier">
          {await supplierFields(p)}
        </OpForm>
      </Section>
    </Screen>
  );
}

async function supplierPage(ctx: ModuleContext, pid: string) {
  const { party, bills, t } = await tx(ctx, async (sql) => {
    const [r] = await sql`select * from one_erp.parties where workspace_id = ${ctx.workspace.id} and id = ${pid}`;
    if (!r) throw new NotFoundError("Supplier");
    return { party: toParty(r), bills: await listExpenses(sql, ctx, { partyId: pid, limit: 100 }), t: await today(ctx) };
  });
  const open = bills.filter((b) => b.status === "posted");
  const currency = bills[0]?.currency ?? "USD";
  const owed = open.reduce((a, b) => a + b.amountDue, 0);
  const overdue = open.filter((b) => b.dueDate && b.dueDate < t).reduce((a, b) => a + b.amountDue, 0);
  const paid = bills.filter((b) => b.status === "paid").reduce((a, b) => a + b.total, 0);
  return (
    <Screen
      title={party.name}
      description={[party.email, party.phone].filter(Boolean).join(" · ") || "Supplier"}
      breadcrumbs={[{ label: "Suppliers", href: ctx.href("expenses", "suppliers") }, { label: party.name }]}
      actions={<Button href={`${ctx.href("expenses", "new")}`} icon="plus">New expense</Button>}
    >
      <StatGrid>
        <Stat label="You owe" value={money(owed, currency)} />
        <Stat label="Overdue" value={money(overdue, currency)} tone={overdue ? "danger" : undefined} />
        <Stat label="Paid so far" value={money(paid, currency)} />
        <Stat label="Bills" value={bills.length} />
      </StatGrid>
      <Section title="Bills and receipts">
        <ListTable
          columns={[{ header: "Number" }, { header: "Date" }, { header: "Due", hideOnMobile: true }, { header: "Status", card: "end" }, { header: "Total", align: "right" }]}
          rows={bills.map((e) => ({ key: e.id, href: ctx.href("expenses", e.id), cells: [e.number ?? "Draft", dateLabel(e.day), e.dueDate ? dateLabel(e.dueDate) : "—", expenseStatus(e, t), money(e.total, e.currency)] }))}
          empty={<EmptyState icon="receipt" title="No bills from this supplier yet" />}
        />
      </Section>
      <Section title="Details">
        <OpForm ws={ws(ctx)} op="party.save" fields={{ id: party.id, kind: party.kind }} submitLabel="Save">
          {await supplierFields(party)}
        </OpForm>
        <div className="mt-4">
          <OpButton ws={ws(ctx)} op="party.archive" fields={{ id: party.id, ...(party.archived ? { restore: "true" } : {}) }} label={party.archived ? "Restore supplier" : "Archive supplier"} variant="ghost" confirm={party.archived ? undefined : "Archived suppliers are hidden from pickers. Their bills stay."} />
        </div>
      </Section>
    </Screen>
  );
}
