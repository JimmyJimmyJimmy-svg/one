/** Finance settings: books, tax rates, currencies, numbering, reminders. */
import Link from "next/link";
import { Badge, Button, EmptyState, NotFoundState, Field, Input, Select, Textarea, Checkbox } from "@one/ui";
import type { PageArgs } from "../../../server/area.ts";
import { getBooks, listAccounts, listTaxRates } from "../../../server/books.ts";
import { PERM } from "../../../server/permissions.ts";
import { today, tx } from "../../../server/util.ts";
import { DetailList, FormGrid, Hint, ListTable, Screen, Section } from "../../../ui/kit.tsx";
import { OpButton, OpForm } from "../../../ui/OpForm.tsx";
import { dateLabel, percent } from "../../../ui/fmt.ts";
import { countryPack } from "../../../domain/coa.ts";
import { formatNumber } from "../../../domain/schedule.ts";
import { booksWithPostings, fxRates, hasPostings } from "../data.ts";
import { settingsTabs } from "./common.tsx";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const COUNTRY_NAME: Record<string, string> = { CA: "Canada", US: "United States", GB: "United Kingdom", AU: "Australia", XX: "General (no country pack)" };
/** Every settings sub-page carries "Settings" above its title so people know where they are. */
const settingsCrumbs = (ctx: PageArgs["ctx"], current?: string) => [{ label: "Settings", href: ctx.href("settings") }, ...(current ? [{ label: current }] : [])];

const DOC_LABEL: Record<string, string> = { invoice: "Invoices", credit_note: "Credit notes", expense: "Expenses", purchase_order: "Purchase orders", payroll: "Payroll runs" };

export async function settingsPage(args: PageArgs) {
  const { ctx, rest } = args;
  ctx.requirePermission(PERM.settingsManage);
  switch (rest[0]) {
    case "tax": return taxPage(args);
    case "currencies": return currenciesPage(args);
    case "numbering": return numberingPage(args);
    case "reminders": return remindersPage(args);
    case undefined: break;
    default: return <NotFoundState icon="search" title="Page not found" action={<Button href={ctx.href("settings")}>Settings</Button>} />;
  }
  const { b, posted } = await tx(ctx, (sql) => booksWithPostings(sql, ctx));
  const pack = countryPack(b.country);
  return (
    <Screen title="Settings" breadcrumbs={[{ label: "Operations", href: ctx.href() }, { label: "Settings" }]} description="Currency, financial year, payment terms and invoice defaults. Tax rates, currencies, numbering and reminders have their own tabs." width="narrow" tabs={settingsTabs(ctx, "")}>
      <Section title="Country">
        <DetailList items={[
          { label: "Country", value: COUNTRY_NAME[pack.country] ?? pack.country },
          { label: "Starter tax rates", value: pack.taxRates.map((t) => t.name).join(", ") },
        ]} />
        <div className="mt-3"><Hint>Set when the books were created, from your business profile. Edit tax rates in the Tax rates tab.</Hint></div>
      </Section>
      <Section title="Money and invoices">
        <OpForm ws={ctx.workspace.slug} op="books.update" submitLabel="Save settings" successMessage="Settings saved" fields={{ checkboxes: "pricesIncludeTax,allowNegativeStock" }}>
          <FormGrid>
            <Field label="Base currency" htmlFor="baseCurrency" hint={posted ? "Fixed once anything is recorded." : "The currency your books and reports are kept in."}>
              <Input name="baseCurrency" defaultValue={b.baseCurrency} maxLength={3} disabled={posted} className="uppercase" />
            </Field>
            <Field label="Financial year starts in" htmlFor="fiscalYearStartMonth">
              <Select name="fiscalYearStartMonth" defaultValue={String(b.fiscalYearStartMonth)} options={MONTHS.map((m, k) => ({ value: String(k + 1), label: m }))} />
            </Field>
            <Field label="Payment terms (days)" htmlFor="paymentTermsDays"><Input name="paymentTermsDays" type="number" min={0} max={365} defaultValue={b.paymentTermsDays} /></Field>
            <Field label="Lock date" htmlFor="lockDate" hint="Nothing on or before this date can change."><Input name="lockDate" type="date" defaultValue={b.lockDate ?? ""} /></Field>
          </FormGrid>
          <Field label="Note on invoices" htmlFor="invoiceNote" hint="Printed at the bottom of every invoice, e.g. how to pay."><Textarea name="invoiceNote" rows={3} defaultValue={b.invoiceNote} /></Field>
          <Checkbox name="pricesIncludeTax" defaultChecked={b.pricesIncludeTax} label="Prices include tax by default" className="min-h-10" />
          <Checkbox name="allowNegativeStock" defaultChecked={b.allowNegativeStock} label="Allow selling items that are out of stock" className="min-h-10" />
        </OpForm>
      </Section>
    </Screen>
  );
}

async function taxPage({ ctx, rest }: PageArgs) {
  const { rates, accounts } = await tx(ctx, async (sql) => ({ rates: await listTaxRates(sql, ctx, { includeArchived: true }), accounts: await listAccounts(sql, ctx) }));
  const acctOptions = accounts.filter((a) => a.type === "liability" || a.type === "asset").map((a) => ({ value: a.id, label: `${a.code} ${a.name}` }));
  const defaultAcct = accounts.find((a) => a.code === "2100")?.id ?? "";
  const editing = rest[1] && rest[1] !== "new" ? rates.find((r) => r.id === rest[1]) : undefined;
  if (rest[1]) {
    if (rest[1] !== "new" && !editing) return <NotFoundState icon="search" title="Tax rate not found" action={<Button href={ctx.href("settings", "tax")}>Tax rates</Button>} />;
    const comps = editing ? [...editing.components] : [];
    const slots = Math.max(3, comps.length);
    return (
      <Screen title={editing ? `Edit ${editing.name}` : "New tax rate"} width="narrow" breadcrumbs={[...settingsCrumbs(ctx), { label: "Tax rates", href: ctx.href("settings", "tax") }, { label: editing ? "Edit" : "New tax rate" }]}>
        <Section>
          <OpForm ws={ctx.workspace.slug} op="tax.save" fields={{ id: editing?.id }} submitLabel={editing ? "Save tax rate" : "Add tax rate"}>
            <Field label="Name" htmlFor="name" hint="As it appears on invoices, like “GST 5%”."><Input name="name" defaultValue={editing?.name ?? ""} required maxLength={100} /></Field>
            <p className="text-sm text-muted">Most taxes have one rate. Add a second when two taxes apply together (for example GST + PST); each is tracked separately.</p>
            {Array.from({ length: slots }, (_, k) => {
              const c = comps[k];
              return (
                <fieldset key={k} className="grid grid-cols-2 gap-3 rounded-[16px] bg-subtle p-4 @sm/main:grid-cols-[1fr_7rem_1.4fr]">
                  <legend className="float-left col-span-2 mb-1 text-xs text-muted @sm/main:col-span-3">{k === 0 ? "Rate" : `Rate ${k + 1} (optional)`}</legend>
                  {c ? <input type="hidden" name={`componentId_${k}`} value={c.id} /> : null}
                  <Field label="Label" htmlFor={`componentName_${k}`}><Input name={`componentName_${k}`} defaultValue={c?.name ?? ""} maxLength={60} /></Field>
                  <Field label="Percent" htmlFor={`componentPercent_${k}`}><Input name={`componentPercent_${k}`} inputMode="decimal" defaultValue={c ? String(c.ratePercent) : ""} placeholder="5" /></Field>
                  <div className="col-span-2 @sm/main:col-span-1">
                    <Field label="Account" htmlFor={`componentAccount_${k}`}><Select name={`componentAccount_${k}`} defaultValue={c?.accountId ?? defaultAcct} options={acctOptions} /></Field>
                  </div>
                </fieldset>
              );
            })}
          </OpForm>
        </Section>
      </Screen>
    );
  }
  const activeCount = rates.filter((r) => !r.archived).length;
  return (
    <Screen title="Tax rates" breadcrumbs={settingsCrumbs(ctx, "Tax rates")} tabs={settingsTabs(ctx, "tax")}
      description="The rates you can pick on invoices and expenses. Archived rates stay on past documents."
      actions={<Button href={ctx.href("settings", "tax", "new")} icon="plus">New tax rate</Button>}>
      <ListTable
        columns={[{ header: "Name" }, { header: "Rate", align: "right" }, { header: "Status" }, { header: "Actions", align: "right" }]}
        rows={rates.map((r) => ({
          key: r.id,
          cells: [
            // Name links to the edit page; combined rates list their parts underneath (e.g. "GST 5% + PST 7%").
            <span key="n" className="flex flex-col">
              <Link href={ctx.href("settings", "tax", r.id)} className="inline-flex min-h-11 items-center font-medium text-fg hover:text-accent lg:min-h-0">{r.name}</Link>
              {r.components.length > 1 ? (
                <span className="text-xs font-normal text-muted">{r.components.map((c) => `${c.name} ${percent(c.ratePercent)}`).join(" + ")}</span>
              ) : null}
            </span>,
            percent(r.totalPercent),
            r.archived ? <Badge key="a" tone="neutral">Archived</Badge> : <Badge key="a" tone="success">Active</Badge>,
            <span key="b" className="inline-flex justify-end">
              {r.archived
                ? <OpButton ws={ctx.workspace.slug} op="tax.archive" fields={{ id: r.id, restore: "true" }} label="Restore" variant="secondary" />
                : <OpButton ws={ctx.workspace.slug} op="tax.archive" fields={{ id: r.id }} label="Archive" variant="secondary" confirm={activeCount === 1
                  ? `${r.name} is your only active tax rate. If you archive it, new invoices and expenses will have no tax rate to pick until you add one. Past documents keep it.`
                  : `Archive ${r.name}? It stays on past invoices and reports but can't be picked for new ones.`} />}
            </span>,
          ],
        }))}
        empty={<EmptyState icon="hash" title="No tax rates" action={<Button href={ctx.href("settings", "tax", "new")} icon="plus">New tax rate</Button>} />}
      />
    </Screen>
  );
}

async function currenciesPage({ ctx }: PageArgs) {
  const { b, rates, t } = await tx(ctx, async (sql) => ({ b: await getBooks(sql, ctx), rates: await fxRates(sql, ctx), t: await today(ctx) }));
  return (
    <Screen title="Currencies" width="narrow" breadcrumbs={settingsCrumbs(ctx, "Currencies")} tabs={settingsTabs(ctx, "currencies")}
      description={`Your books are in ${b.baseCurrency}. Add exchange rates for other currencies you invoice or pay in; documents use the latest rate on or before their date.`}>
      <Section title="Add an exchange rate">
        <OpForm ws={ctx.workspace.slug} op="fx.save" submitLabel="Save rate" resetOnSuccess>
          <div className="grid grid-cols-2 gap-3 @sm/main:grid-cols-3">
            <Field label="Currency" htmlFor="currency"><Input name="currency" placeholder="EUR" maxLength={3} required className="uppercase" /></Field>
            <Field label="Date" htmlFor="date"><Input name="date" type="date" defaultValue={t} required /></Field>
            <div className="col-span-2 @sm/main:col-span-1">
              <Field label={`Rate (in ${b.baseCurrency})`} htmlFor="rate" hint={`1 unit = this many ${b.baseCurrency}`}><Input name="rate" inputMode="decimal" placeholder="1.08" required /></Field>
            </div>
          </div>
        </OpForm>
      </Section>
      <ListTable
        columns={[{ header: "Currency" }, { header: "Date" }, { header: "", align: "right" }, { header: "Rate", align: "right" }]}
        rows={rates.map((r) => ({
          key: r.id,
          cells: [r.currency, dateLabel(r.date), <OpButton key="d" ws={ctx.workspace.slug} op="fx.delete" fields={{ id: r.id }} label="Delete" size="sm" variant="ghost" danger confirm={`Delete the ${r.currency} rate for ${r.date}? Documents already recorded keep their rate.`} />, `1 ${r.currency} = ${r.rate} ${b.baseCurrency}`],
        }))}
        empty={<EmptyState icon="dollar-sign" title="No exchange rates yet" description="You only need these if you invoice or pay in another currency." />}
      />
    </Screen>
  );
}

async function numberingPage({ ctx }: PageArgs) {
  const b = await tx(ctx, (sql) => getBooks(sql, ctx));
  return (
    <Screen title="Numbering" width="narrow" breadcrumbs={settingsCrumbs(ctx, "Numbering")} tabs={settingsTabs(ctx, "numbering")} description="How new documents are numbered. Numbers already used never change.">
      <Section>
        <OpForm ws={ctx.workspace.slug} op="books.numbering" submitLabel="Save numbering" successMessage="Numbering saved">
          {Object.entries(b.numbering).map(([k, r]) => (
            <fieldset key={k} className="grid grid-cols-3 gap-3 border-b border-border pb-3 last:border-0">
              <legend className="col-span-3 mb-1 text-sm font-medium">{DOC_LABEL[k] ?? k} <span className="font-normal text-muted">· next: {formatNumber(r)}</span></legend>
              <Field label="Prefix" htmlFor={`prefix_${k}`}><Input name={`prefix_${k}`} defaultValue={r.prefix} maxLength={20} /></Field>
              <Field label="Next number" htmlFor={`next_${k}`}><Input name={`next_${k}`} type="number" min={1} defaultValue={r.next} /></Field>
              <Field label="Digits" htmlFor={`padding_${k}`}><Input name={`padding_${k}`} type="number" min={0} max={10} defaultValue={r.padding} /></Field>
            </fieldset>
          ))}
        </OpForm>
      </Section>
    </Screen>
  );
}

async function remindersPage({ ctx }: PageArgs) {
  const b = await tx(ctx, (sql) => getBooks(sql, ctx));
  const describe = (o: number) => (o < 0 ? `${-o} day${o === -1 ? "" : "s"} before the due date` : o === 0 ? "On the due date" : `${o} day${o === 1 ? "" : "s"} after the due date`);
  return (
    <Screen title="Payment reminders" width="narrow" breadcrumbs={settingsCrumbs(ctx, "Payment reminders")} tabs={settingsTabs(ctx, "reminders")} description="Customers with unpaid invoices get a friendly email on these days. Leave empty to send none.">
      <Section>
        <OpForm ws={ctx.workspace.slug} op="books.reminders" submitLabel="Save schedule" successMessage="Reminder schedule saved">
          <Field label="Days relative to the due date" htmlFor="offsets" hint="Separate with commas. Negative = before the due date. Example: -3, 7, 14">
            <Input name="offsets" defaultValue={b.reminderOffsets.join(", ")} />
          </Field>
        </OpForm>
        {b.reminderOffsets.length ? (
          <ul className="mt-4 list-disc pl-5 text-sm text-muted">{b.reminderOffsets.map((o) => <li key={o}>{describe(o)}</li>)}</ul>
        ) : <p className="mt-4 text-sm text-muted">No reminders are sent.</p>}
      </Section>
    </Screen>
  );
}
