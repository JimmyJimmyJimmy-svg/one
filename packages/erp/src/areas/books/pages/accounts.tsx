/** Chart of accounts, account editor, manual journal entry and opening balances. */
import { Button, NotFoundState, Field, Input, Select, Textarea, Badge } from "@one/ui";
import type { PageArgs } from "../../../server/area.ts";
import { getBooks, listAccounts } from "../../../server/books.ts";
import { PERM } from "../../../server/permissions.ts";
import { today, tx } from "../../../server/util.ts";
import { FormGrid, Hint, ListTable, Screen, Section, sp } from "../../../ui/kit.tsx";
import { OpButton, OpForm } from "../../../ui/OpForm.tsx";
import { money } from "../../../ui/fmt.ts";
import { ACCOUNT_TYPES, type AccountType } from "../../../domain/ledger.ts";
import { addDays } from "../../../domain/dates.ts";
import { accountsWithBalances } from "../data.ts";
import { JournalEditor } from "../JournalEditor.tsx";
import { ledgerPage } from "./reports.tsx";
import { reportTabs } from "./common.tsx";

const TYPE_LABEL: Record<AccountType, string> = { asset: "Assets", liability: "Liabilities", equity: "Equity", income: "Income", expense: "Expenses" };
const TYPE_ONE: Record<AccountType, string> = { asset: "Asset (something you own)", liability: "Liability (something you owe)", equity: "Equity (owner's money)", income: "Income", expense: "Expense" };
const SUBTYPES: { value: string; label: string }[] = [
  { value: "other", label: "General" },
  { value: "bank", label: "Bank" },
  { value: "cash", label: "Cash" },
  { value: "ar", label: "Money owed by customers" },
  { value: "ap", label: "Money owed to suppliers" },
  { value: "tax", label: "Tax" },
  { value: "inventory", label: "Inventory" },
  { value: "cogs", label: "Cost of goods sold" },
  { value: "wages", label: "Wages" },
  { value: "fx", label: "Exchange gains and losses" },
  { value: "clearing", label: "Clearing" },
  { value: "retained", label: "Retained profit" },
];
const CASHFLOW = [
  { value: "", label: "Automatic" },
  { value: "operating", label: "Day-to-day business" },
  { value: "investing", label: "Buying or selling equipment" },
  { value: "financing", label: "Loans and the owner" },
];

export async function accountsPage(args: PageArgs) {
  const { ctx, rest, searchParams } = args;
  ctx.requirePermission(PERM.financeView);
  if (rest[0] === "new") return accountForm(args);
  if (rest[0] === "opening-balances") return openingBalancesPage(args);
  if (rest[0]) return accountDetail(args);
  const showArchived = sp(searchParams, "archived") === "1";
  const { accounts, currency } = await tx(ctx, async (sql) => ({ accounts: await accountsWithBalances(sql, ctx, showArchived), currency: (await getBooks(sql, ctx)).baseCurrency }));
  const canManage = ctx.can(PERM.ledgerManage);
  return (
    <Screen
      title="Accounts"
      breadcrumbs={[{ label: "Operations", href: ctx.href() }, { label: "Accounts" }]}
      description="The categories your money is sorted into, like Sales, Rent or your bank account. Open one to see everything recorded in it."
      tabs={reportTabs(ctx, "accounts")}
      actions={canManage ? (
        <div className="flex flex-wrap gap-2">
          <Button href={ctx.href("reports", "accounts", "opening-balances")} variant="secondary">Opening balances</Button>
          <Button href={ctx.href("reports", "accounts", "new")} icon="plus">New account</Button>
        </div>
      ) : undefined}
    >
      {ACCOUNT_TYPES.map((t) => {
        const rows = accounts.filter((a) => a.type === t);
        if (!rows.length) return null;
        return (
          <Section key={t} title={TYPE_LABEL[t]}>
            <ListTable
              columns={[{ header: "Account" }, { header: "Status", hideOnMobile: true }, { header: "Balance", align: "right" }]}
              rows={rows.map((a) => ({
                key: a.id,
                href: ctx.href("reports", "accounts", a.id),
                cells: [`${a.code} ${a.name}`, a.archived ? <Badge key="s" tone="neutral">Archived</Badge> : a.isSystem ? <Badge key="s" tone="neutral">Used automatically</Badge> : "", money(a.balance, currency)],
              }))}
            />
          </Section>
        );
      })}
      <Hint>
        <a className="text-accent hover:underline" href={ctx.href("reports", "accounts") + (showArchived ? "" : "?archived=1")}>{showArchived ? "Hide archived accounts" : "Show archived accounts"}</a>
      </Hint>
    </Screen>
  );
}

async function accountForm({ ctx }: PageArgs) {
  ctx.requirePermission(PERM.ledgerManage);
  return (
    <Screen title="New account" width="narrow" breadcrumbs={[{ label: "Accounts", href: ctx.href("reports", "accounts") }, { label: "New account" }]}>
      <Section>
        <OpForm ws={ctx.workspace.slug} op="account.save" submitLabel="Create account">
          <AccountFields />
        </OpForm>
      </Section>
    </Screen>
  );
}

function AccountFields({ a, locked }: { a?: { code: string; name: string; type: string; subtype: string; cashFlowCategory: string | null; description: string }; locked?: { system: boolean; typeLocked: boolean } }) {
  const sys = !!locked?.system;
  return (
    <>
      <FormGrid>
        <Field label="Code" htmlFor="code" hint={sys ? "Used automatically: the code can't change." : "A short number that sorts the account, like 6150."}>
          <Input name="code" defaultValue={a?.code ?? ""} required disabled={sys} maxLength={20} />
        </Field>
        <Field label="Name" htmlFor="name"><Input name="name" defaultValue={a?.name ?? ""} required maxLength={120} /></Field>
        <Field label="Type" htmlFor="type" hint={locked?.typeLocked && !sys ? "This account has entries, so its type is fixed." : undefined}>
          <Select name="type" defaultValue={a?.type ?? "expense"} disabled={sys || locked?.typeLocked} options={ACCOUNT_TYPES.map((t) => ({ value: t, label: TYPE_ONE[t] }))} />
        </Field>
        <Field label="Kind" htmlFor="subtype"><Select name="subtype" defaultValue={a?.subtype ?? "other"} disabled={sys} options={SUBTYPES} /></Field>
        <Field label="Cash flow group" htmlFor="cashFlowCategory"><Select name="cashFlowCategory" defaultValue={a?.cashFlowCategory ?? ""} options={CASHFLOW} /></Field>
      </FormGrid>
      {locked?.typeLocked && !sys && a ? <input type="hidden" name="type" value={a.type} /> : null}
      <Field label="Description" htmlFor="description"><Textarea name="description" rows={2} defaultValue={a?.description ?? ""} /></Field>
    </>
  );
}

async function accountDetail(args: PageArgs) {
  const { ctx, rest } = args;
  const canManage = ctx.can(PERM.ledgerManage);
  const a = await tx(ctx, async (sql) => (await listAccounts(sql, ctx, { includeArchived: true })).find((x) => x.id === rest[0]) ?? null);
  if (!a) return <NotFoundState icon="search" title="Account not found" action={<Button href={ctx.href("reports", "accounts")}>All accounts</Button>} />;
  if (!canManage) return ledgerPage(args);
  const hasLines = await tx(ctx, async (sql) => (await sql`select 1 from one_erp.journal_lines where workspace_id = ${ctx.workspace.id} and account_id = ${a.id} limit 1`).length > 0);
  const edit = (
    <Section title="Edit account" description={a.isSystem ? "Used automatically by invoices, expenses or payroll: you can rename it, not archive it." : undefined}
      actions={a.isSystem ? undefined : a.archived
        ? <OpButton ws={ctx.workspace.slug} op="account.archive" fields={{ id: a.id, restore: "true" }} label="Restore" size="sm" />
        : <OpButton ws={ctx.workspace.slug} op="account.archive" fields={{ id: a.id }} label="Archive" size="sm" variant="ghost" confirm="Archived accounts take no new entries. Their history stays in reports." />}>
      <OpForm ws={ctx.workspace.slug} op="account.save" fields={{ id: a.id }} submitLabel="Save account" successMessage="Account saved">
        <AccountFields a={{ code: a.code, name: a.name, type: a.type, subtype: a.subtype, cashFlowCategory: a.cashFlowCategory ?? null, description: a.description }} locked={{ system: a.isSystem, typeLocked: hasLines }} />
      </OpForm>
    </Section>
  );
  return ledgerPage(args, edit);
}

async function openingBalancesPage({ ctx }: PageArgs) {
  ctx.requirePermission(PERM.ledgerManage);
  const { accounts, books, t } = await tx(ctx, async (sql) => ({ accounts: await listAccounts(sql, ctx), books: await getBooks(sql, ctx), t: await today(ctx) }));
  const rows = accounts.filter((a) => (a.type === "asset" || a.type === "liability" || a.type === "equity") && a.code !== "3900");
  const defaultDate = books.lockDate && books.lockDate >= addDays(`${t.slice(0, 4)}-01-01`, -1) ? addDays(books.lockDate, 1) : addDays(`${t.slice(0, 4)}-01-01`, -1);
  return (
    <Screen title="Opening balances" width="narrow" breadcrumbs={[{ label: "Accounts", href: ctx.href("reports", "accounts") }, { label: "Opening balances" }]}
      description="Bring in what you had before you started using One: bank balances, money owed to and by you, loans. Anything that doesn't add up goes to Opening balances.">
      <Section>
        <OpForm ws={ctx.workspace.slug} op="journal.opening" submitLabel="Record opening balances">
          <Field label="Balances on" htmlFor="date" hint="Usually the day before your first invoice or expense in One."><Input name="date" type="date" defaultValue={defaultDate} required /></Field>
          <div className="flex flex-col divide-y divide-border">
            {rows.map((a) => (
              <label key={a.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                <span className="min-w-0">{a.code} {a.name}</span>
                <Input name={`amount_${a.id}`} inputMode="decimal" placeholder="0.00" aria-label={`${a.name} opening balance`} className="h-10 w-32 text-right" />
              </label>
            ))}
          </div>
          <Hint>Enter amounts in {books.baseCurrency}. Use a minus sign for an overdrawn bank account.</Hint>
        </OpForm>
      </Section>
    </Screen>
  );
}

export async function newJournalEntryPage({ ctx }: PageArgs) {
  ctx.requirePermission(PERM.ledgerManage);
  const { accounts, books, t } = await tx(ctx, async (sql) => ({ accounts: await listAccounts(sql, ctx), books: await getBooks(sql, ctx), t: await today(ctx) }));
  return (
    <Screen title="New journal entry" breadcrumbs={[{ label: "Journal", href: ctx.href("reports", "journal") }, { label: "New entry" }]}
      description="For adjustments that don't come from an invoice, expense or bank line. Debits must equal credits.">
      <Section>
        <OpForm ws={ctx.workspace.slug} op="journal.post" submitLabel="Post entry">
          <FormGrid>
            <Field label="Date" htmlFor="date"><Input name="date" type="date" defaultValue={t} required /></Field>
            <Field label="Description" htmlFor="memo"><Input name="memo" maxLength={500} placeholder="What is this entry for?" /></Field>
          </FormGrid>
          <JournalEditor accounts={accounts.map((a) => ({ value: a.id, label: `${a.code} ${a.name}` }))} currency={books.baseCurrency} />
          {books.lockDate ? <Hint>The books are locked up to {books.lockDate}; entries must be dated after that.</Hint> : null}
        </OpForm>
      </Section>
    </Screen>
  );
}
