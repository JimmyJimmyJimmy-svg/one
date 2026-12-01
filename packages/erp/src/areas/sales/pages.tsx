/** Sales screens: invoices list/detail/editor, customers, repeating invoices. Server components. */
import type { ReactNode } from "react";
import type { ModuleContext } from "@one/contract";
import { Badge, Button, EmptyState, Field, Icon, Input, Select, Textarea, Checkbox } from "@one/ui";
import type { PageArgs } from "../../server/area.ts";
import { PERM } from "../../server/permissions.ts";
import { getBooks } from "../../server/books.ts";
import { editorData, moneyAccountOptions, partyOptions } from "../../server/editor.ts";
import { getInvoice, getParty, loadLines, type InvoiceRow } from "../../server/documents.ts";
import { NotFoundError, today, tx, isUuid } from "../../server/util.ts";
import { AiOff, aiState, type AiState, DetailList, FormGrid, HeaderActions, Hint, ListTable, Screen, SearchBar, Section, Stat, StatGrid, StatusBadge, sp, statusTabs } from "../../ui/kit.tsx";
import { OpButton, OpForm } from "../../ui/OpForm.tsx";
import { LineEditor } from "../../ui/LineEditor.tsx";
import { dateLabel, majorString, money, qty, shortDate } from "../../ui/fmt.ts";
import { addDays, addMonths } from "../../domain/dates.ts";
import { CopyLinkButton, CustomerChooser, DueDateField, RecordPaymentDialog, SaveBar } from "./InvoiceFields.tsx";
import { creditNoteLabel, intervalLabel, LIST_TABS, parseTab, payableOnline } from "./logic.ts";
import { invoiceDetail, invoicesPageData, listCustomers, listInvoices, listRecurring } from "./queries.ts";
import { docLabel, publicLinks, unbilledEntries } from "./server.ts";
import { heldHeadline, listHeld } from "./held.ts";

// Mirrors @one/ui Button secondary (md) for plain <a> links that must open in a new tab.
const linkBtn =
  "inline-flex h-10 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-full border border-control bg-surface px-[18px] text-sm font-semibold text-fg hover:bg-subtle active:bg-border focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent max-lg:h-11";

function badge(kind: string, status: string) {
  return <StatusBadge status={status} label={kind === "credit_note" ? creditNoteLabel(status) : undefined} />;
}

/** Words that make a bare value clear in the two-line phone rows (the table has column headers instead). */
function phoneOnly(text: string) {
  return <span className="@lg/main:hidden">{text}</span>;
}

/**
 * Invoice detail header actions (SCREENS: phone actions under the tiles, full width, primary first). PageHeader puts `actions` in a content-sized flex row, which
 * can't be made full width from inside, so on phone the actions are hidden there and rendered as the first block
 * of the page body instead (a definite full-width column): primary on its own row, secondaries in an equal
 * two-column grid (a third one spans both). Labels may wrap; nothing can be wider than the screen.
 */
/** `stack`: one secondary per row on phone (for labels too long for a half-width button, e.g. "Send to customer"). */
function headerActions(primary: ReactNode | null, secondaries: ReactNode[], stack = false) {
  const list = secondaries.filter(Boolean);
  const fill = "[&_a]:h-auto [&_a]:min-h-11 [&_a]:py-2 [&_button]:h-auto [&_button]:min-h-11 [&_button]:py-2 [&_a]:w-full [&_a]:min-w-0 [&_a]:whitespace-normal [&_a]:text-center [&_button]:w-full [&_button]:min-w-0 [&_button]:whitespace-normal [&_button]:text-center [&_form]:flex [&_form]:w-full [&_form]:min-w-0";
  return {
    desktop: (
      <div className="hidden @sm/main:contents">
        {list}
        {primary}
      </div>
    ),
    phone: primary || list.length ? (
      <div className="flex w-full min-w-0 flex-col gap-2 @sm/main:hidden">
        {primary ? <div className={`flex min-w-0 ${fill}`}>{primary}</div> : null}
        {list.length ? (
          <div className={`grid min-w-0 ${stack ? "grid-cols-1" : "grid-cols-2"} gap-2 [&>*]:flex [&>*]:min-w-0 [&>*:nth-child(3)]:col-span-2 [&>*:only-child]:col-span-2 ${fill}`}>
            {list.map((n, i) => <div key={i}>{n}</div>)}
          </div>
        ) : null}
      </div>
    ) : null,
  };
}

/** Unnumbered drafts read "Draft" everywhere; the status badge carries the detail. */
function numberCell(r: { number: string | null }) {
  return r.number ?? <span className="text-muted">Draft</span>;
}

/** Open invoices show what is still owed; everything else (draft, paid, void, credit) shows its total. */
// Lists show Total and Amount due as two columns (Xero/QBO): one "Amount" that meant due-or-total was ambiguous.
function totalCell(r: { total: number; currency: string }) {
  return <>{phoneOnly("Total ")}{money(r.total, r.currency)}</>;
}
function dueCell(r: { status: string; total: number; amountDue: number; currency: string }) {
  if (r.status === "issued" || r.status === "partially_paid") return <span className="font-semibold text-fg">{money(r.amountDue, r.currency)}</span>;
  if (r.status === "draft") return <span className="font-semibold text-fg">{money(r.total, r.currency)}</span>;
  return ""; // paid / void: nothing due (table shows "—"; card row shows the total)
}

function crumbs(ctx: ModuleContext, ...more: { label: string; href?: string }[]) {
  return [{ label: "Operations", href: ctx.href() }, { label: "Invoices", href: ctx.href("invoices") }, ...more];
}

/* ───────── list ───────── */

export async function invoiceListPage({ ctx, searchParams }: PageArgs) {
  ctx.requirePermission(PERM.invoiceView);
  const tab = parseTab(sp(searchParams, "status"));
  const q = sp(searchParams, "q") ?? "";
  const dP = today(ctx);
  dP.catch(() => {}); // awaited inside; the business-profile read overlaps the transaction start
  const canManage = ctx.can(PERM.invoiceManage);
  const { rows, counts, held, heldSynced } = await tx(ctx, async (sql) => invoicesPageData(sql, ctx, await dP, { tab, q }, canManage));
  const base = ctx.href("invoices");
  const tabs = statusTabs(base, tab, LIST_TABS.map((t) => ({ ...t, count: counts[t.value] }))).map((t) => (q ? { ...t, href: `${t.href}${t.href.includes("?") ? "&" : "?"}q=${encodeURIComponent(q)}` } : t));
  // E8: one inline header row on phone (primary first, Customers beside it, Repeating + New credit note under More).
  const actions = (
    <HeaderActions
      primary={canManage ? <Button href={ctx.href("invoices", "new")} icon="plus">New invoice</Button> : null}
      secondaries={[<Button key="c" href={ctx.href("invoices", "customers")} variant="secondary" icon="users">Customers</Button>]}
      more={[
        { label: "Repeating", href: ctx.href("invoices", "recurring"), icon: "repeat" },
        ...(canManage ? [{ label: "New credit note", href: ctx.href("invoices", "new") + "?kind=credit_note", icon: "undo-2" }] : []),
      ]}
    />
  );
  const year = (await dP).slice(0, 4);
  return (
    <Screen title="Invoices" actions={actions} tabs={tabs} breadcrumbs={[{ label: "Operations", href: ctx.href() }, { label: "Invoices" }]}>
      {held > 0 ? <HeldNotice href={ctx.href("invoices", "held")} count={held} synced={heldSynced} /> : null}
      <SearchBar action={base} q={q} placeholder="Number, customer or reference" label="Search invoices" keep={{ status: tab || undefined }} />
      <ListTable
        columns={[
          { header: "Number" },
          { header: "Customer", card: "hide" }, // card title (cardTitle)
          { header: "Date", hideOnMobile: true, card: "hide" },
          { header: "Due" },
          { header: "Status", card: "end" },
          { header: "Total", align: "right", hideOnMobile: true }, // 768: Amount due only (the table was 28px too wide)
          { header: "Amount due", align: "right" },
        ]}
        rows={rows.map((r) => ({
          key: r.id,
          href: ctx.href("invoices", r.id),
          // Card row (P-Invoices): line 1 = customer + what is still owed, else the total; line 2 = number, short due
          // date, status badge. Total stays in the table and on the invoice (it pushed partly-paid rows to 3 lines).
          cardTitle: r.customerName ?? "No customer yet",
          cardAmount: money(r.total, r.currency),
          cardHide: r.number ? [5] : [0, 5],
          cells: [
            numberCell(r),
            r.customerName ?? "No customer yet",
            <>{phoneOnly("Dated ")}{dateLabel(r.issueDate)}</>,
            r.kind === "invoice" && r.dueDate ? <span className={r.displayStatus === "overdue" ? "font-medium text-danger" : undefined}><span className="@lg/main:hidden">Due {shortDate(r.dueDate, year)}</span><span className="hidden @lg/main:inline">{dateLabel(r.dueDate)}</span></span> : "",
            badge(r.kind, r.displayStatus),
            totalCell(r),
            dueCell(r),
          ],
        }))}
        empty={
          // White card + balanced lines come from ListTable.
          <EmptyState
            icon="receipt"
            title={q ? "No invoices match your search" : tab ? "Nothing here" : "No invoices yet"}
            description={q || tab ? undefined : "Create an invoice, issue it, and send your customer a link to pay."}
            action={canManage && !q && !tab ? <Button href={ctx.href("invoices", "new")} icon="plus">Create your first invoice</Button> : undefined}
          />
        }
      />
    </Screen>
  );
}

function HeldNotice({ href, count, synced }: { href: string; count: number; synced: number }) {
  return (
    <div role="status" className="mb-4 flex flex-col gap-3 rounded-[16px] bg-warning-soft py-3 pl-4 pr-3 @sm/main:flex-row @sm/main:items-center @sm/main:justify-between">
      <p className="flex items-start gap-3 text-sm text-fg">
        <Icon name="triangle-alert" size={16} className="mt-[3px] shrink-0 text-warning" />
        <span>
        <strong className="font-semibold">{heldHeadline(count, synced)}.</strong>{" "}
        No invoices were created for {count === 1 ? "it" : "them"}.
        </span>
      </p>
      <a href={href} className={linkBtn}>Review</a>
    </div>
  );
}

/** Won deals that arrived while Operations was off: a person decides, nothing is invoiced late on its own. */
export async function heldPage({ ctx }: PageArgs) {
  ctx.requirePermission(PERM.invoiceManage);
  const items = await tx(ctx, (sql) => listHeld(sql, ctx));
  const synced = items.filter((h) => (h.payload as { heldReason?: string }).heldReason === "sync").length;
  const why = !synced
    ? { title: "Arrived while Operations was off", text: "These deals were won while Operations was turned off, so no invoices were created." }
    : synced === items.length
      ? { title: "Won deals from a connected app", text: "These deals came in already won from a connected app (an import or sync), so no invoices were created." }
      : { title: "Won deals to review", text: "These deals were won while Operations was off or came in from a connected app, so no invoices were created." };
  const ws = ctx.workspace.slug;
  const actions = items.length ? (
    <HeaderActions
      primary={<OpButton ws={ws} op="held.invoiceAll" fields={{}} label={items.length === 1 ? "Create draft invoice" : `Create ${items.length} draft invoices`} variant="primary" icon="receipt" />}
      secondaries={[<OpButton key="d" ws={ws} op="held.dismiss" fields={{ all: "true" }} label="Dismiss all" variant="secondary" danger confirm="Dismiss all of these? No invoices will be created for them." />]}
    />
  ) : undefined;
  return (
    <Screen
      title={why.title}
      description={`${why.text} Create a draft invoice for the ones you still need to bill, and dismiss the rest.`}
      breadcrumbs={crumbs(ctx, { label: "Review" })}
      actions={actions}
    >
      <ListTable
        columns={[{ header: "Deal" }, { header: "Won", hideOnMobile: true }, { header: "Amount", align: "right" }, { header: "", align: "right" }]}
        rows={items.map((h) => ({
          key: h.id,
          cells: [
            h.title,
            <>{phoneOnly("Won ")}{dateLabel(h.arrivedAt.slice(0, 10))}</>,
            h.amountCents == null || !h.currency ? "No amount" : money(h.amountCents, h.currency),
            <div key="a" className="flex flex-wrap justify-end gap-2">
              <OpButton ws={ws} op="held.invoice" fields={{ id: h.id }} label="Create draft invoice" size="sm" variant="secondary" />
              <OpButton ws={ws} op="held.dismiss" fields={{ id: h.id }} label="Dismiss" size="sm" variant="ghost" />
            </div>,
          ],
        }))}
        empty={<EmptyState icon="check" title="Nothing to review" description="Every won deal waiting for review has been handled." action={<Button href={ctx.href("invoices")} variant="secondary">Back to invoices</Button>} />}
      />
    </Screen>
  );
}

/* ───────── editor (new / edit) ───────── */

export async function invoiceNewPage({ ctx, searchParams }: PageArgs) {
  ctx.requirePermission(PERM.invoiceManage);
  const kind = sp(searchParams, "kind") === "credit_note" ? "credit_note" : "invoice";
  const party = sp(searchParams, "party");
  return editor(ctx, null, kind, isUuid(party) ? party : null);
}

async function editor(ctx: ModuleContext, existing: InvoiceRow | null, kind: "invoice" | "credit_note", presetParty: string | null) {
  const d = await today(ctx);
  const data = await tx(ctx, async (sql) => {
    const [books, ed, customers, lines] = [
      await getBooks(sql, ctx),
      await editorData(sql, ctx, "sale"),
      await partyOptions(sql, ctx, "customer"),
      existing ? await loadLines(sql, ctx, "invoice", existing.id) : [],
    ];
    return { books, ed, customers, lines };
  });
  const ai: AiState | null = !existing && kind === "invoice" ? await aiState(ctx, "erp.draft_invoice") : null;
  const aiOn = ai === "on";
  const currency = existing?.currency ?? data.books.baseCurrency;
  const what = kind === "credit_note" ? "credit note" : "invoice";
  const title = existing ? `Edit ${docLabel(existing).toLowerCase()}` : `New ${what}`;
  const ws = ctx.workspace.slug;
  const partyValue = existing?.partyId ?? presetParty ?? "";
  return (
    <Screen title={title.charAt(0).toUpperCase() + title.slice(1)} breadcrumbs={crumbs(ctx, ...(existing ? [{ label: docLabel(existing), href: ctx.href("invoices", existing.id) }] : []), { label: existing ? "Edit" : `New ${what}` })}>
      {!existing && kind === "invoice" ? (
        aiOn ? (
          <details className="group rounded-lg bg-accent-soft px-6 py-2.5 max-lg:px-5">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2.5 rounded-sm text-sm font-semibold text-fg lg:min-h-10 [&::-webkit-details-marker]:hidden">
              <Icon name="sparkles" size={16} className="text-accent" />
              <span className="flex-1">Write it for me from a short description</span>
              <Icon name="chevron-down" size={16} className="text-muted transition-transform group-open:rotate-180" />
            </summary>
            <div className="pb-3 pt-1">
              <OpForm ws={ws} op="invoice.aiDraft" submitLabel="Draft it for me" submitVariant="secondary" fields={{ partyId: partyValue || undefined }}>
                <Field label="What should the invoice say?" htmlFor="prompt" hint="You can check every line before saving.">
                  <Textarea name="prompt" rows={3} placeholder="Logo design for Acme, 12 hours at 85, plus 500 business cards at 0.40 each" />
                </Field>
              </OpForm>
            </div>
          </details>
        ) : null
      ) : null}
      {/* Daylight: one form, three cards (details · lines · more options) and a floating save row. */}
      <OpForm ws={ws} op="invoice.save" bare className="flex flex-col gap-4 [&_input]:scroll-mb-24 [&_select]:scroll-mb-24 [&_textarea]:scroll-mb-24" fields={{ id: existing?.id, kind: existing ? undefined : kind }}>
          <div className="grid grid-cols-1 gap-4 rounded-lg bg-surface p-6 shadow-card max-lg:p-5 @sm/main:grid-cols-2 @lg/main:grid-cols-3">
            <div className="@sm/main:col-span-2 @lg/main:col-span-1">
              <CustomerChooser customers={data.customers} defaultValue={partyValue} />
            </div>
            <Field label={kind === "credit_note" ? "Date" : "Invoice date"} htmlFor="issueDate">
              <Input name="issueDate" type="date" defaultValue={existing?.issueDate ?? d} required />
            </Field>
            {kind === "invoice" ? (
              <DueDateField defaultValue={existing?.dueDate ?? ""} suggested={addDays(existing?.issueDate ?? d, data.books.paymentTermsDays)} termsDays={data.books.paymentTermsDays} />
            ) : null}
          </div>
          <div className="rounded-lg bg-surface p-6 shadow-card max-lg:p-5">
          <LineEditor
            initial={data.lines.map((l) => ({ itemId: l.itemId, description: l.description, quantity: l.quantity, unitPrice: l.unitPrice, taxRateId: l.taxRateId, accountId: l.accountId, timesheetEntryIds: l.timesheetEntryIds }))}
            items={data.ed.items}
            taxRates={data.ed.taxRates}
            accounts={data.ed.accounts}
            currency={currency}
            pricesIncludeTax={existing?.pricesIncludeTax ?? data.books.pricesIncludeTax}
            accountToggle="Choose accounts"
          />
          </div>
          <details className="group rounded-lg bg-surface px-6 py-2.5 shadow-card max-lg:px-5">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-sm text-sm font-semibold text-fg lg:min-h-10 [&::-webkit-details-marker]:hidden">
              <span className="flex-1">More options <span className="font-normal text-faint">(reference, currency, note)</span></span>
              <Icon name="chevron-down" size={16} className="text-muted transition-transform group-open:rotate-180" />
            </summary>
            <div className="mt-3 flex flex-col gap-4 pb-2">
              <FormGrid>
                <Field label="Reference" htmlFor="reference" hint="A PO number or project name your customer will see.">
                  <Input name="reference" defaultValue={existing?.reference ?? ""} maxLength={200} />
                </Field>
                <Field label="Currency" htmlFor="currency" hint={`Your books are in ${data.books.baseCurrency}.`}>
                  <Input name="currency" defaultValue={currency} maxLength={3} className="uppercase" />
                </Field>
                <Field label="Exchange rate" htmlFor="fxRate" hint={`Only for other currencies: 1 unit = how many ${data.books.baseCurrency}.`}>
                  <Input name="fxRate" inputMode="decimal" defaultValue={existing && existing.currency !== data.books.baseCurrency ? existing.fxRate : ""} />
                </Field>
              </FormGrid>
              <Field label="Note to the customer" htmlFor="notes">
                <Textarea name="notes" rows={3} defaultValue={existing?.notes ?? data.books.invoiceNote} />
              </Field>
            </div>
          </details>
          <SaveBar label="Save draft" cancelHref={existing ? ctx.href("invoices", existing.id) : ctx.href("invoices")} />
      </OpForm>
      {ai && ai !== "on" ? <AiOff state={ai} ws={ws} what="Drafting an invoice from a short description" /> : null}
    </Screen>
  );
}

/* ───────── detail (and edit) ───────── */

export async function invoiceRoute(args: PageArgs) {
  const { ctx, rest } = args;
  if (rest.length === 0) return invoiceListPage(args);
  const invoiceId = rest[0]!;
  if (!isUuid(invoiceId)) throw new NotFoundError("Invoice");
  if (rest[1] === "edit") {
    ctx.requirePermission(PERM.invoiceManage);
    const inv = await tx(ctx, (sql) => getInvoice(sql, ctx, invoiceId));
    if (!inv) throw new NotFoundError("Invoice");
    if (inv.status !== "draft")
      return (
        <EmptyState icon="lock" title="Issued invoices can't be edited" description="Create a credit note to correct it, or duplicate it into a new draft." action={<Button href={ctx.href("invoices", inv.id)} variant="secondary">Back to {docLabel(inv)}</Button>} />
      );
    return editor(ctx, inv, inv.kind, null);
  }
  return invoiceDetailPage(ctx, invoiceId);
}

const METHODS = [
  { value: "bank", label: "Bank transfer" },
  { value: "card", label: "Card" },
  { value: "cash", label: "Cash" },
  { value: "online", label: "Online payment" },
  { value: "other", label: "Other" },
];

async function invoiceDetailPage(ctx: ModuleContext, invoiceId: string) {
  ctx.requirePermission(PERM.invoiceView);
  const d = await today(ctx);
  const data = await tx(ctx, async (sql) => {
    const det = await invoiceDetail(sql, ctx, invoiceId, d);
    if (!det) return null;
    const inv = det.invoice;
    const accounts = await moneyAccountOptions(sql, ctx);
    const unbilled = inv.status === "draft" && inv.kind === "invoice" && inv.partyId ? (await unbilledEntries(sql, ctx, inv.partyId)).length : 0;
    // open invoices of this customer a credit note can be applied to
    const openInvoices = inv.kind === "credit_note" && !inv.creditForId && ["issued", "partially_paid"].includes(inv.status)
      ? await sql`select id, number, amount_due from one_erp.invoices where workspace_id = ${ctx.workspace.id} and kind = 'invoice' and party_id = ${inv.partyId}
          and currency = ${inv.currency} and status in ('issued','partially_paid') order by issue_date`
      : [];
    const hasStockLines = inv.kind === "credit_note" && inv.status === "draft"
      ? (await sql`select 1 from one_erp.invoice_lines l join one_erp.items it on it.id = l.item_id and it.workspace_id = l.workspace_id
          where l.workspace_id = ${ctx.workspace.id} and l.invoice_id = ${inv.id} and it.kind = 'stock' limit 1`).length > 0
      : false;
    const books = await getBooks(sql, ctx);
    return { det, accounts, unbilled, openInvoices, hasStockLines, books };
  });
  if (!data) throw new NotFoundError("Invoice");
  const { det, books } = data;
  const inv = det.invoice;
  const ws = ctx.workspace.slug;
  const canManage = ctx.can(PERM.invoiceManage);
  const canSend = ctx.can(PERM.invoiceSend);
  const isCredit = inv.kind === "credit_note";
  const open = ["issued", "partially_paid"].includes(inv.status);
  const links = inv.status !== "draft" ? publicLinks(ctx, inv.id) : null;
  const pdfHref = `/api/w/${ws}/erp/invoices-pdf/${inv.id}`;
  const paid = inv.total - inv.amountDue;
  const customerHref = det.customer ? ctx.href("invoices", "customers", det.customer.id) : undefined;
  const anyTax = det.lines.some((l) => l.tax);
  const canEmail = open && canSend && Boolean(det.customer?.email);
  const sendButton = (variant: "primary" | "secondary") =>
    canEmail ? <OpButton ws={ws} op="invoice.send" fields={{ id: inv.id }} label={inv.sentAt ? "Send again" : "Send to customer"} variant={variant} icon="send" /> : null;
  const recordsPayment = open && !isCredit && canManage;

  const primary =
    inv.status === "draft" && canManage ? (
      data.hasStockLines ? null : (
        <OpButton ws={ws} op="invoice.issue" fields={{ id: inv.id }} label={isCredit ? "Issue credit note" : "Issue invoice"} variant="primary" icon="check"
          confirm={isCredit ? "This gives the credit note a number and records it in your books." : "This gives the invoice a number and records it in your books. After that it can't be edited, only credited or voided."} />
      )
    ) : recordsPayment ? (
      <RecordPaymentDialog key={inv.amountDue} ws={ws} invoiceId={inv.id} owedLabel={money(inv.amountDue, inv.currency)} defaultAmount={majorString(inv.amountDue, inv.currency)}
        today={d} accounts={data.accounts} methods={METHODS} otherCurrency={inv.currency !== books.baseCurrency} />
    ) : sendButton("primary");

  const acts = headerActions(primary, [
    inv.status === "draft" && canManage ? <Button key="e" href={ctx.href("invoices", inv.id, "edit")} variant="secondary" icon="pencil">Edit</Button> : null,
    <a key="p" href={pdfHref} className={linkBtn} target="_blank" rel="noopener"><Icon name="download" size={16} />PDF</a>,
    recordsPayment ? sendButton("secondary") : null,
  ], !!recordsPayment); // PDF + "Send to customer": stack on phone so the label never wraps
  return (
    <Screen
      title={docLabel(inv)}
      description={det.customer ? det.customer.name : "No customer yet"}
      breadcrumbs={crumbs(ctx, { label: inv.number ?? "Draft" })}
      actions={acts.desktop}
    >
      <Summary
        status={
          <>
            {badge(inv.kind, det.displayStatus)}
            {inv.sentAt ? <Badge tone="neutral">Emailed {dateLabel(inv.sentAt.slice(0, 10))}</Badge> : null}
            {det.lastViewedAt ? <Badge tone="neutral">Viewed {dateLabel(det.lastViewedAt.slice(0, 10))}</Badge> : null}
          </>
        }
        items={
          isCredit
            ? [
                { label: "Credit left", value: money(inv.status === "draft" || inv.status === "void" ? 0 : inv.amountDue, inv.currency) },
                { label: "Date", value: dateLabel(inv.issueDate) },
                ...(paid > 0 && inv.status !== "draft" && inv.status !== "void" ? [{ label: "Used", value: money(paid, inv.currency) }] : []),
              ]
            : [
                inv.status === "draft"
                  ? { label: "Total", value: money(inv.total, inv.currency) }
                  : { label: "Amount due", value: money(inv.status === "void" ? 0 : inv.amountDue, inv.currency), danger: det.displayStatus === "overdue" },
                { label: "Due", value: inv.dueDate ? dateLabel(inv.dueDate) : "—", danger: det.displayStatus === "overdue" },
                ...(paid > 0 && inv.status !== "draft" && inv.status !== "void" ? [{ label: "Paid", value: money(paid, inv.currency) }] : []),
              ]
        }
      />
      {acts.phone}

      {inv.status === "draft" && data.hasStockLines && canManage ? (
        <Section title="Issue this credit note" description="Some lines are stocked items.">
          <OpForm ws={ws} op="invoice.issue" fields={{ id: inv.id }} submitLabel="Issue credit note">
            <Checkbox name="returnToStock" defaultChecked label="Put these items back in stock" className="min-h-10" />
          </OpForm>
        </Section>
      ) : null}

      <Section>
        <DetailList
          items={[
            { label: "Customer", value: det.customer ? <a href={customerHref} className="text-accent hover:underline">{det.customer.name}</a> : "—" },
            ...(isCredit ? [] : [{ label: "Invoice date", value: dateLabel(inv.issueDate) }]),
            ...(inv.reference ? [{ label: "Reference", value: inv.reference }] : []),
            ...(inv.currency !== books.baseCurrency ? [{ label: "Currency", value: `${inv.currency} (1 = ${inv.fxRate} ${books.baseCurrency})` }] : []),
            ...(det.creditFor ? [{ label: "Credit for", value: <a href={ctx.href("invoices", det.creditFor.id)} className="text-accent hover:underline">{det.creditFor.number ?? "Draft invoice"}</a> }] : []),
            ...(inv.crmDealId ? [{ label: "From a won deal", value: inv.status === "draft" ? "Created automatically. Check it before issuing." : "Created automatically from the deal." }] : []),
          ]}
        />
        <div className="mt-5">
        <ListTable
          columns={[{ header: "Description" }, { header: "Qty" }, { header: "Price" }, ...(anyTax ? [{ header: "Tax", hideOnMobile: true }] : []), { header: "Amount", align: "right" as const }]}
          rows={det.lines.map((l) => ({
            key: l.id,
            cardHide: [1], // N-E2: card rows read "1 × $650.00" as one tight meta (qty rides in the price cell)
            cells: [l.description || "—", qty(Number(l.quantity)), <>{phoneOnly(`${qty(Number(l.quantity))} × `)}{money(l.unitPrice, inv.currency)}</>, ...(anyTax ? [l.tax ? money(l.tax, inv.currency) : ""] : []), money(inv.pricesIncludeTax ? l.gross : l.net, inv.currency)],
          }))}
          empty={<EmptyState icon="list" title="No lines yet" description={inv.status === "draft" ? "Edit the draft to add what you are charging for." : undefined} />}
        />
        <div className="ml-auto mt-3 w-full text-sm @sm/main:max-w-xs @lg/main:pr-2">{/* edges line up with the line rows / Amount column */}
          {inv.taxTotal ? <Row label="Subtotal" value={money(inv.subtotal, inv.currency)} /> : null}
          {inv.taxTotal ? <Row label="Tax" value={money(inv.taxTotal, inv.currency)} /> : null}
          <Row label="Total" value={money(inv.total, inv.currency)} strong />
        </div>
        {inv.notes ? <p className="mt-3 whitespace-pre-wrap text-sm text-muted">{inv.notes}</p> : null}
        </div>
      </Section>

      {inv.status === "draft" && data.unbilled > 0 && canManage ? (
        <Section title="Billable hours waiting" description={`${data.unbilled} approved time entries for this customer are not billed yet.`}>
          <OpButton ws={ws} op="invoice.fromTimesheets" fields={{ partyId: inv.partyId, invoiceId: inv.id }} label="Add hours to this invoice" icon="clock" />
        </Section>
      ) : null}

      {det.payments.length ? (
        <Section title="Payments">
          <ListTable
            columns={[{ header: "Date" }, { header: "Method" }, { header: "Reference", hideOnMobile: true }, { header: "" }, { header: "Amount", align: "right" }]}
            rows={det.payments.map((p) => ({
              key: p.id,
              cells: [
                dateLabel(p.day),
                METHODS.find((m) => m.value === p.method)?.label ?? p.method,
                p.reference,
                p.voided ? <Badge tone="neutral">Voided</Badge> : canManage ? <OpButton ws={ws} op="payment.void" fields={{ id: p.id }} label="Void" size="sm" variant="ghost" danger confirm="Void this payment? It is removed from your books and the invoice is open again." /> : "",
                <span className={p.voided ? "text-muted line-through" : ""}>{money(p.amount, p.currency)}</span>,
              ],
            }))}
          />
        </Section>
      ) : null}

      {!isCredit && det.credits.length ? (
        <Section title="Credit notes">
          <ListTable
            columns={[{ header: "Credit note" }, { header: "Status" }, { header: "Applied", align: "right" }]}
            rows={det.credits.map((c) => ({ key: c.id, href: ctx.href("invoices", c.id), cells: [c.number ?? "Draft credit note", badge("credit_note", c.status), money(c.applied, inv.currency)] }))}
          />
        </Section>
      ) : null}

      {isCredit && data.openInvoices.length && canManage ? (
        <Section title="Use this credit" description="Take the open credit off an unpaid invoice for the same customer.">
          <OpForm ws={ws} op="creditNote.apply" fields={{ id: inv.id }} submitLabel="Apply credit">
            <Field label="Invoice" htmlFor="invoiceId">
              <Select name="invoiceId" options={data.openInvoices.map((o) => ({ value: String(o.id), label: `${o.number} (${money(Number(o.amount_due), inv.currency)} owed)` }))} />
            </Field>
          </OpForm>
        </Section>
      ) : null}

      {links ? (
        <Section title="Customer link" description={payableOnline(inv) ? "Your customer can view, download and pay here, no sign-in needed." : "Your customer can view and download it here, no sign-in needed."}>
          <div className="flex flex-wrap items-center gap-2">
            <a href={links.view} target="_blank" rel="noopener" className={linkBtn} data-testid="customer-link">Open customer view</a>
            <CopyLinkButton href={links.view} />
          </div>
          {open && canSend && !det.customer?.email ? (
            <Hint>
              To email it, add an email address to <a href={customerHref} className="text-accent hover:underline">{det.customer?.name ?? "the customer"}</a>.
            </Hint>
          ) : null}
        </Section>
      ) : null}

      {!isCredit && inv.status !== "void" && canManage ? (
        det.recurring ? (
          <Section title="Repeats">
            <p className="text-sm text-fg">
              {intervalLabel(det.recurring.interval, det.recurring.intervalCount)}. {det.recurring.active && det.recurring.nextDate ? `Next on ${dateLabel(det.recurring.nextDate)}.` : "Paused."}{" "}
              <a href={ctx.href("invoices", "recurring", det.recurring.id)} className="text-accent hover:underline">Change schedule</a>
            </p>
          </Section>
        ) : (
          <details className="group rounded-lg bg-surface px-6 py-2.5 shadow-card max-lg:px-5">
            <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-sm text-sm font-semibold text-fg lg:min-h-10 [&::-webkit-details-marker]:hidden">
              <Icon name="repeat" size={16} className="text-muted" />
              <span className="flex-1">Repeat this invoice</span>
              <Icon name="chevron-down" size={16} className="text-muted transition-transform group-open:rotate-180" />
            </summary>
            <div className="pb-3 pt-2">
              <RecurringFields ws={ws} invoiceId={inv.id} startDate={addMonths(inv.issueDate, 1)} />
            </div>
          </details>
        )
      ) : null}

      <Section title="Activity">
        <ul className="flex flex-col gap-2 text-sm">
          {det.activity.map((a, i) => (
            <li key={i} className="flex items-baseline gap-3">
              <span className="w-24 shrink-0 tabular-nums text-faint">{dateLabel(a.at.slice(0, 10))}</span>
              <span className="min-w-0 text-fg">{a.label}</span>
            </li>
          ))}
        </ul>
      </Section>

      {canManage && inv.status !== "void" ? (
        <Section title="More actions">
          <div className="flex flex-wrap gap-2">
            <OpButton ws={ws} op="invoice.duplicate" fields={{ id: inv.id }} label="Duplicate" icon="copy" />
            {!isCredit && inv.status !== "draft" ? <OpButton ws={ws} op="creditNote.create" fields={{ invoiceId: inv.id }} label="Create credit note" icon="undo-2" /> : null}
            <span className="inline-flex [&>form>button]:text-danger">
            <OpButton ws={ws} op="invoice.void" fields={{ id: inv.id }} label={inv.status === "draft" ? "Discard draft" : isCredit ? "Void credit note" : "Void invoice"} variant="secondary" icon="ban"
              danger confirm={inv.status === "draft" ? "Discard this draft?" : "Void it? It is removed from your books (and stock), and the customer link shows it as void. This can't be undone."} />
            </span>
          </div>
        </Section>
      ) : null}
    </Screen>
  );
}

/** Key figures at the top of an invoice; dates never wrap. */
function Summary({ items, status }: { items: { label: string; value: string; danger?: boolean }[]; status: ReactNode }) {
  return (
    <div className="flex flex-col gap-3">
    {/* Status sits directly under the title, above the figures. */}
    <div className="flex flex-wrap items-center gap-2 @sm/main:-mt-3">{status}</div>
    <dl className={`grid grid-cols-2 gap-3 @lg/main:gap-4 ${items.length > 2 ? "@sm/main:grid-cols-3" : ""}`}>
      {items.map((it, i) => (
        // Daylight: the headline tile (first) fills danger-soft when overdue; every figure stays ink (N-E3; the badge says overdue).
        <div key={it.label} className={`min-w-0 rounded-lg p-5 shadow-card ${it.danger && i === 0 ? "bg-danger-soft" : "bg-surface"}`}>
          <dt className="text-[13px] text-muted">{it.label}</dt>
          <dd className={`mt-1.5 whitespace-nowrap font-display text-[22px] leading-[26px] tracking-[-0.03em] tabular-nums @lg/main:text-[28px] @lg/main:leading-[30px] text-fg`}>{it.value}</dd>
        </div>
      ))}
    </dl>
    </div>
  );
}

function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className={`flex justify-between ${strong ? "mt-1 border-t border-fg pt-2.5 font-display text-lg text-fg" : "py-1 text-muted"}`}>
      <span>{label}</span>
      <span className="tabular-nums">{value}</span>
    </div>
  );
}

const INTERVALS = [
  { value: "week", label: "Week(s)" },
  { value: "month", label: "Month(s)" },
  { value: "quarter", label: "Quarter(s)" },
  { value: "year", label: "Year(s)" },
];

function RecurringFields({ ws, invoiceId, scheduleId, startDate, interval = "month", intervalCount = 1, endDate, autoIssue = false, autoSend = false, startLocked = false }: {
  ws: string; invoiceId?: string; scheduleId?: string; startDate: string; interval?: string; intervalCount?: number; endDate?: string | null; autoIssue?: boolean; autoSend?: boolean; startLocked?: boolean;
}) {
  return (
    <OpForm ws={ws} op="recurring.save" fields={{ id: scheduleId, invoiceId }} submitLabel={scheduleId ? "Save schedule" : "Start repeating"}>
      <FormGrid>
        <Field label="Repeat every" htmlFor="intervalCount">
          <Input name="intervalCount" type="number" min={1} max={36} defaultValue={intervalCount} />
        </Field>
        <Field label="Period" htmlFor="interval">
          <Select name="interval" defaultValue={interval} options={INTERVALS} />
        </Field>
        <Field label="First new invoice on" htmlFor="startDate" hint={startLocked ? "Fixed once invoices have been created." : undefined}>
          <Input name="startDate" type="date" defaultValue={startDate} disabled={startLocked} required />
        </Field>
        <Field label="Stop after" htmlFor="endDate" hint="Optional.">
          <Input name="endDate" type="date" defaultValue={endDate ?? ""} />
        </Field>
      </FormGrid>
      <Checkbox name="autoIssue" defaultChecked={autoIssue} label="Issue each new invoice automatically (otherwise you get a draft to check)" className="min-h-10" />
      <Checkbox name="autoSend" defaultChecked={autoSend} label="Email it to the customer when issued" className="min-h-10" />
    </OpForm>
  );
}

/* ───────── customers ───────── */

export async function customersRoute({ ctx, rest, searchParams }: PageArgs) {
  ctx.requirePermission(PERM.invoiceView);
  if (rest[0] === "new") return customerForm(ctx, null);
  if (rest[0]) {
    if (!isUuid(rest[0])) throw new NotFoundError("Customer");
    return rest[1] === "edit" ? customerForm(ctx, rest[0]) : customerPage(ctx, rest[0]);
  }
  const q = sp(searchParams, "q") ?? "";
  const d = await today(ctx);
  const { baseCurrency, rows } = await tx(ctx, (sql) => listCustomers(sql, ctx, d, { q }));
  const canManage = ctx.can(PERM.invoiceManage);
  return (
    <Screen
      title="Customers"
      breadcrumbs={crumbs(ctx, { label: "Customers" })}
      actions={canManage ? <Button href={ctx.href("invoices", "customers", "new")} icon="plus">New customer</Button> : undefined}
    >
      <SearchBar action={ctx.href("invoices", "customers")} q={q} placeholder="Name or email" label="Search customers" />
      <ListTable
        columns={[{ header: "Customer" }, { header: "Email", hideOnMobile: true }, { header: "Open invoices", hideOnMobile: true }, { header: "Overdue" }, { header: "Owed", align: "right" }]}
        rows={rows.map((r) => ({
          key: r.id,
          href: ctx.href("invoices", "customers", r.id),
          cells: [
            r.name,
            r.email ?? "",
            r.openCount ? <>{r.openCount}{phoneOnly(" open")}</> : "",
            r.overdueBase ? <span className="text-danger">{money(r.overdueBase, baseCurrency)}{phoneOnly(" overdue")}</span> : "",
            money(r.owedBase, baseCurrency),
          ],
        }))}
        empty={<EmptyState icon="users" title={q ? "No customers match" : "No customers yet"} description={q ? undefined : "Add the people and businesses you invoice."} action={canManage && !q ? <Button href={ctx.href("invoices", "customers", "new")} icon="plus">Add a customer</Button> : undefined} />}
      />
    </Screen>
  );
}

async function customerForm(ctx: ModuleContext, partyId: string | null) {
  ctx.requirePermission(PERM.invoiceManage);
  const p = partyId ? await tx(ctx, (sql) => getParty(sql, ctx, partyId)) : null;
  if (partyId && !p) throw new NotFoundError("Customer");
  return (
    <Screen
      title={p ? `Edit ${p.name}` : "New customer"}
      breadcrumbs={crumbs(ctx, { label: "Customers", href: ctx.href("invoices", "customers") }, ...(p ? [{ label: p.name, href: ctx.href("invoices", "customers", p.id) }] : []), { label: p ? "Edit" : "New" })}
      width="narrow"
    >
      <Section>
        <OpForm ws={ctx.workspace.slug} op="party.save" fields={{ id: p?.id, kind: p?.kind ?? "customer" }} submitLabel={p ? "Save" : "Add customer"}>
          <FormGrid>
            <Field label="Name" htmlFor="name"><Input name="name" defaultValue={p?.name ?? ""} required maxLength={200} /></Field>
            <Field label="Email" htmlFor="email" hint="Invoices and reminders go here."><Input name="email" type="email" defaultValue={p?.email ?? ""} /></Field>
            <Field label="Phone" htmlFor="phone"><Input name="phone" type="tel" defaultValue={p?.phone ?? ""} /></Field>
            <Field label="Tax number" htmlFor="taxNumber"><Input name="taxNumber" defaultValue={p?.taxNumber ?? ""} /></Field>
            <Field label="Payment terms (days)" htmlFor="paymentTermsDays" hint="Leave empty to use your default."><Input name="paymentTermsDays" type="number" min={0} max={365} defaultValue={p?.paymentTermsDays ?? ""} /></Field>
            <Field label="Currency" htmlFor="currency" hint="Leave empty to use your own."><Input name="currency" maxLength={3} defaultValue={p?.currency ?? ""} className="uppercase" /></Field>
          </FormGrid>
          <Field label="Billing address" htmlFor="address"><Textarea name="address" rows={3} defaultValue={p?.address ?? ""} /></Field>
          <Field label="Notes" htmlFor="notes"><Textarea name="notes" rows={2} defaultValue={p?.notes ?? ""} /></Field>
        </OpForm>
      </Section>
    </Screen>
  );
}

async function customerPage(ctx: ModuleContext, partyId: string) {
  const d = await today(ctx);
  const data = await tx(ctx, async (sql) => {
    const p = await getParty(sql, ctx, partyId);
    if (!p) return null;
    const { baseCurrency, rows } = await listCustomers(sql, ctx, d, { includeArchived: true });
    const summary = rows.find((r) => r.id === p.id);
    const invoices = await listInvoices(sql, ctx, d, { partyId: p.id });
    const credits = await listInvoices(sql, ctx, d, { partyId: p.id, tab: "credit" });
    const unbilled = await unbilledEntries(sql, ctx, p.id);
    return { p, baseCurrency, summary, invoices: [...invoices.rows, ...credits.rows].sort((a, b) => (a.issueDate < b.issueDate ? 1 : -1)), unbilled };
  });
  if (!data) throw new NotFoundError("Customer");
  const { p, summary, baseCurrency } = data;
  const ws = ctx.workspace.slug;
  const canManage = ctx.can(PERM.invoiceManage);
  const actions = canManage ? (
    <HeaderActions
      primary={<Button href={`${ctx.href("invoices", "new")}?party=${p.id}`} icon="plus">New invoice</Button>}
      secondaries={[<Button key="e" href={ctx.href("invoices", "customers", p.id, "edit")} variant="secondary" icon="pencil">Edit</Button>]}
    />
  ) : undefined;
  const hours = Math.round(data.unbilled.reduce((a, e) => a + e.hours, 0) * 100) / 100;
  return (
    <Screen
      title={p.name}
      description={p.archived ? "Archived" : p.email ?? undefined}
      breadcrumbs={crumbs(ctx, { label: "Customers", href: ctx.href("invoices", "customers") }, { label: p.name })}
      actions={actions}
    >
      <StatGrid>
        <Stat label="Owed to you" value={money(summary?.owedBase ?? 0, baseCurrency)} />
        <Stat label="Overdue" value={money(summary?.overdueBase ?? 0, baseCurrency)} tone={summary?.overdueBase ? "danger" : undefined} />
        <Stat label="Open invoices" value={String(summary?.openCount ?? 0)} />
        <Stat label="Unused credit" value={money(summary?.creditBase ?? 0, baseCurrency)} />
      </StatGrid>
      {data.unbilled.length && canManage ? (
        <Section title="Billable hours waiting" description={`${hours} approved hours are ready to bill.`}>
          <OpButton ws={ws} op="invoice.fromTimesheets" fields={{ partyId: p.id }} label={`Bill ${hours} hours`} icon="clock" variant="secondary" />
        </Section>
      ) : null}
      <Section title="Invoices">
        <ListTable
          columns={[{ header: "Number" }, { header: "Date" }, { header: "Status", card: "end" }, { header: "Total", align: "right" }, { header: "Amount due", align: "right" }]}
          rows={data.invoices.map((r) => ({
            key: r.id,
            href: ctx.href("invoices", r.id),
            cardAmount: money(r.total, r.currency),
            cardHide: (r.status === "issued" || r.status === "partially_paid") && r.amountDue !== r.total ? [] : [3],
            cells: [numberCell(r), <>{phoneOnly("Dated ")}{dateLabel(r.issueDate)}</>, badge(r.kind, r.displayStatus), totalCell(r), dueCell(r)],
          }))}
          empty={<EmptyState icon="receipt" title="No invoices for this customer yet" action={canManage ? <Button href={`${ctx.href("invoices", "new")}?party=${p.id}`} icon="plus">Create an invoice</Button> : undefined} />}
        />
      </Section>
      <Section title="Details">
        <DetailList
          items={[
            { label: "Email", value: p.email ?? "—" },
            { label: "Phone", value: p.phone ?? "—" },
            { label: "Billing address", value: p.address ? <span className="whitespace-pre-wrap">{p.address}</span> : "—" },
            { label: "Tax number", value: p.taxNumber ?? "—" },
            { label: "Payment terms", value: p.paymentTermsDays != null ? `${p.paymentTermsDays} days` : "Default" },
            ...(p.notes ? [{ label: "Notes", value: <span className="whitespace-pre-wrap">{p.notes}</span> }] : []),
          ]}
        />
        {/* Archive sits inside the Details card (same order, last), not loose on the page. */}
        {canManage ? (
        <div className="mt-5 border-t border-border pt-4 [&>form]:-ml-[18px]">
          <OpButton ws={ws} op="party.archive" fields={{ id: p.id, restore: p.archived ? "true" : undefined }} label={p.archived ? "Restore customer" : "Archive customer"} variant="ghost"
            confirm={p.archived ? undefined : "Archive this customer? Their invoices stay; they just leave your pickers."} />
        </div>
        ) : null}
      </Section>
    </Screen>
  );
}

/* ───────── repeating invoices ───────── */

export async function recurringRoute({ ctx, rest }: PageArgs) {
  ctx.requirePermission(PERM.invoiceView);
  const ws = ctx.workspace.slug;
  const canManage = ctx.can(PERM.invoiceManage);
  const rows = await tx(ctx, (sql) => listRecurring(sql, ctx));
  if (rest[0]) {
    ctx.requirePermission(PERM.invoiceManage);
    const r = rows.find((x) => x.id === rest[0]);
    if (!r) throw new NotFoundError("Schedule");
    return (
      <Screen title="Repeating invoice" description={`${r.customerName ?? "—"} · ${money(r.total, r.currency)}`} breadcrumbs={crumbs(ctx, { label: "Repeating", href: ctx.href("invoices", "recurring") }, { label: r.customerName ?? "Schedule" })} width="narrow"
        actions={<OpButton ws={ws} op="recurring.pause" fields={{ id: r.id, resume: r.active ? undefined : "true" }} label={r.active ? "Pause" : "Resume"} variant="secondary" />}>
        <Section description={`Copies ${r.templateNumber ?? "the draft invoice"} each time. ${r.generatedCount} created so far.`}>
          <RecurringFields ws={ws} scheduleId={r.id} startDate={r.startDate} interval={r.interval} intervalCount={r.intervalCount} endDate={r.endDate} autoIssue={r.autoIssue} autoSend={r.autoSend} startLocked={r.generatedCount > 0} />
          <Hint><a href={ctx.href("invoices", r.templateInvoiceId)} className="text-accent hover:underline">Open the invoice it copies</a></Hint>
        </Section>
      </Screen>
    );
  }
  return (
    <Screen title="Repeating invoices" breadcrumbs={crumbs(ctx, { label: "Repeating" })}>
      <ListTable
        columns={[{ header: "Customer" }, { header: "Repeats" }, { header: "Next invoice" }, { header: "Then" }, { header: "Status" }, { header: "Amount", align: "right" }]}
        rows={rows.map((r) => ({
          key: r.id,
          href: canManage ? ctx.href("invoices", "recurring", r.id) : ctx.href("invoices", r.templateInvoiceId),
          cells: [
            r.customerName ?? "—",
            intervalLabel(r.interval, r.intervalCount),
            r.active && r.nextDate ? dateLabel(r.nextDate) : "—",
            r.autoIssue ? (r.autoSend ? "Issued and emailed" : "Issued") : "Draft to check",
            <span className="inline-flex items-center gap-2">
              <StatusBadge status={r.active ? "active" : r.nextDate ? "archived" : "closed"} label={r.active ? "Active" : r.nextDate ? "Paused" : "Ended"} />
              {canManage && (r.active || r.nextDate) ? <OpButton ws={ws} op="recurring.pause" fields={{ id: r.id, resume: r.active ? undefined : "true" }} label={r.active ? "Pause" : "Resume"} size="sm" variant="ghost" /> : null}
            </span>,
            money(r.total, r.currency),
          ],
        }))}
        empty={<EmptyState icon="repeat" title="No repeating invoices" description="Open any invoice and choose “Repeat this invoice” to send it on a schedule." action={<Button href={ctx.href("invoices")} variant="secondary">Go to invoices</Button>} />}
      />
    </Screen>
  );
}
