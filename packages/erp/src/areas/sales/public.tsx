/** Customer-facing invoice view (no sign-in) and PDF downloads. */
import type { ModuleContext } from "@one/contract";
import type { PageArgs, RawApiFn } from "../../server/area.ts";
import { pdfResponse } from "../../server/pdf.ts";
import { PERM } from "../../server/permissions.ts";
import { getInvoice, getParty, loadLines, type InvoiceRow } from "../../server/documents.ts";
import { isUuid, NotFoundError, today, tx, UserError } from "../../server/util.ts";
import { dateLabel, money, qty } from "../../ui/fmt.ts";
import { displayStatus, payableOnline } from "./logic.ts";
import { invoicePdf, TOKEN_SCOPE } from "./server.ts";
import { RefreshWhileOpen } from "../../ui/RefreshWhileOpen.tsx";

type LinkStatus = "open" | "succeeded" | "failed" | "refunded" | null;
/**
 * Status of the invoice's payment link straight from the payment provider. The invoice itself turns paid only when
 * the core.payment.updated event has been processed (seconds later), so the payer page uses this to show the paid
 * state at once. `linkStatus` is requested from core; until it exists this returns null and the page
 * relies on RefreshWhileOpen to flip as soon as the payment is recorded.
 */
async function linkStatus(ctx: ModuleContext, providerRef: string | null): Promise<LinkStatus> {
  const p = ctx.integrations.payments as { linkStatus?: (providerRef: string) => Promise<LinkStatus> };
  if (!providerRef || typeof p.linkStatus !== "function") return null;
  try {
    return await p.linkStatus(providerRef);
  } catch {
    return null;
  }
}

/** Verify a public token and return the system context + invoice id. Throws UserError for bad links. */
async function verified(ctx: ModuleContext, token: string | undefined, rateKey: string): Promise<{ sys: ModuleContext; invoiceId: string }> {
  if (!token || token.length > 2000) throw new UserError("This link is not valid");
  if (!(await ctx.rateLimit(`${rateKey}:${token.slice(-24)}`, 60, 60))) throw new UserError("Too many requests. Please try again in a minute.");
  const payload = ctx.tokens.verify<{ i: string }>(token, TOKEN_SCOPE);
  if (!payload || !isUuid(payload.i)) throw new UserError("This link is not valid or has expired. Ask the sender for a new one.");
  const sys = await ctx.elevate("verified customer invoice link");
  return { sys, invoiceId: payload.i };
}

const STATUS_TEXT: Record<string, { label: string; cls: string }> = {
  issued: { label: "Awaiting payment", cls: "bg-accent-soft text-accent" },
  partially_paid: { label: "Partly paid", cls: "bg-warning-soft text-warning" },
  overdue: { label: "Overdue", cls: "bg-danger-soft text-danger" },
  paid: { label: "Paid", cls: "bg-success-soft text-success" },
  void: { label: "Void", cls: "bg-subtle text-muted" },
};

export async function publicInvoicePage({ ctx, rest }: PageArgs) {
  const token = rest[0];
  const { sys, invoiceId } = await verified(ctx, token, "invoice-view");
  const data = await sys.db.tx(async (sql) => {
    const inv = await getInvoice(sql, sys, invoiceId);
    if (!inv || inv.status === "draft") return null;
    await sql`update one_erp.invoices set last_viewed_at = now() where workspace_id = ${sys.workspace.id} and id = ${inv.id}`;
    const [lines, party] = [await loadLines(sql, sys, "invoice", inv.id), inv.partyId ? await getParty(sql, sys, inv.partyId) : null];
    return { inv, lines, party };
  });
  if (!data) throw new NotFoundError("Invoice");
  const biz = await sys.business();
  const { inv, lines, party } = data;
  const d = await today(sys);
  const status = inv.kind === "credit_note" ? (inv.status === "void" ? "void" : "") : displayStatus(inv.kind, inv.status, inv.dueDate, d);
  const pdfHref = `/api/public/${ctx.workspace.slug}/erp/invoice-pdf/${encodeURIComponent(token!)}`;
  const open = inv.kind === "invoice" && ["issued", "partially_paid"].includes(inv.status) && inv.amountDue > 0;
  // paid at the provider, not yet recorded on the invoice: show it as received, never a second Pay button
  const payable = payableOnline(inv);
  const received = payable && (await linkStatus(sys, inv.payRef)) === "succeeded";
  const canPay = payable && !received;
  const st = received ? { label: "Payment received", cls: "bg-success-soft text-success" } : STATUS_TEXT[status];
  const paid = inv.total - inv.amountDue;
  const title = inv.kind === "credit_note" ? "Credit note" : "Invoice";
  return (
    <main className="min-h-screen bg-bg px-4 py-8 text-fg md:py-14">
      {canPay || received ? <RefreshWhileOpen everyMs={received ? 2000 : 4000} /> : null}
      <div className="mx-auto w-full max-w-2xl">
        <header className="mb-6 flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm text-muted">{biz.name}</p>
            <h1 className="font-display text-2xl font-medium">
              {title} {inv.number}
            </h1>
          </div>
          {st ? <span className={`rounded-full px-3 py-1 text-sm font-semibold ${st.cls}`}>{st.label}</span> : null}
        </header>

        <section className="rounded-lg bg-surface p-5 shadow-card md:p-7">
          <div className="flex flex-wrap items-end justify-between gap-4 border-b border-border pb-5">
            <div>
              <p className="text-xs text-muted">{inv.kind === "credit_note" ? "Credit" : inv.status === "paid" ? "Total paid" : received ? "Payment received" : "Amount due"}</p>
              <p className="mt-1 font-display text-[32px] leading-[38px] tracking-[-0.03em] tabular-nums">{money(inv.kind === "credit_note" || inv.status === "paid" ? inv.total : inv.status === "void" ? 0 : inv.amountDue, inv.currency)}</p>
              {received ? <p className="mt-1 text-sm text-muted">Thank you. Your receipt will show here in a moment.</p>
                : inv.kind === "invoice" && inv.dueDate && inv.status !== "paid" && inv.status !== "void" ? <p className="mt-1 text-sm text-muted">Due {dateLabel(inv.dueDate)}</p> : null}
            </div>
            <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
              {canPay ? (
                <a href={inv.payUrl!} className="inline-flex h-11 items-center justify-center rounded-full bg-ink px-5 text-sm font-semibold text-ink-fg hover:brightness-125 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent dark:hover:brightness-90">
                  Pay {money(inv.amountDue, inv.currency)}
                </a>
              ) : null}
              <a href={pdfHref} className="inline-flex h-11 items-center justify-center rounded-full border border-control bg-surface px-5 text-sm font-semibold text-fg hover:bg-subtle focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
                Download PDF
              </a>
            </div>
          </div>

          {open && !inv.payUrl ? (
            <p className="mt-5 rounded-[16px] bg-subtle px-4 py-3 text-sm text-fg">
              To pay, use the bank details or payment method you agreed with {biz.name}, and quote <span className="font-medium">{inv.number}</span> as the reference.
            </p>
          ) : null}
          <dl className="grid grid-cols-1 gap-4 py-5 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-[13px] text-muted">From</dt>
              <dd className="mt-0.5 whitespace-pre-wrap">{[biz.legalName || biz.name, biz.postalAddress].filter(Boolean).join("\n")}</dd>
            </div>
            <div>
              <dt className="text-[13px] text-muted">{inv.kind === "credit_note" ? "Credit to" : "Bill to"}</dt>
              <dd className="mt-0.5 whitespace-pre-wrap">{party ? [party.name, party.address].filter(Boolean).join("\n") : "—"}</dd>
            </div>
            <div>
              <dt className="text-[13px] text-muted">Date</dt>
              <dd className="mt-0.5">{dateLabel(inv.issueDate)}</dd>
            </div>
            {inv.reference ? (
              <div>
                <dt className="text-[13px] text-muted">Reference</dt>
                <dd className="mt-0.5 break-words">{inv.reference}</dd>
              </div>
            ) : null}
          </dl>

          <ul className="divide-y divide-border border-y border-border text-sm">
            {lines.map((l, i) => (
              <li key={i} className="flex items-start justify-between gap-4 py-3">
                <div className="min-w-0">
                  <p className="break-words">{l.description || "—"}</p>
                  <p className="text-xs text-muted">
                    {qty(Number(l.quantity))} × {money(l.unitPrice, inv.currency)}
                  </p>
                </div>
                <span className="shrink-0 tabular-nums">{money(inv.pricesIncludeTax ? l.gross : l.net, inv.currency)}</span>
              </li>
            ))}
          </ul>

          <div className="ml-auto mt-4 w-full max-w-xs text-sm">
            <Line label="Subtotal" value={money(inv.subtotal, inv.currency)} />
            <Line label="Tax" value={money(inv.taxTotal, inv.currency)} />
            <Line label="Total" value={money(inv.total, inv.currency)} strong />
            {inv.kind === "invoice" && paid > 0 && inv.status !== "void" ? <Line label="Paid" value={money(-paid, inv.currency)} /> : null}
            {inv.kind === "invoice" && inv.status !== "void" && inv.status !== "paid" && !received ? <Line label="Amount due" value={money(inv.amountDue, inv.currency)} strong /> : null}
          </div>
          {inv.notes ? <p className="mt-5 whitespace-pre-wrap text-sm text-muted">{inv.notes}</p> : null}
        </section>
        <p className="mt-6 text-center text-xs text-faint">Questions about this {title.toLowerCase()}? Reply to the email it came with.</p>
      </div>
    </main>
  );
}

function Line({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className={`flex justify-between ${strong ? "mt-1 border-t border-fg pt-2.5 font-display text-lg text-fg" : "py-1 text-muted"}`}>
      <span>{label}</span>
      <span className="tabular-nums">{value}</span>
    </div>
  );
}

function filename(inv: InvoiceRow): string {
  return `${inv.number ?? "draft-invoice"}.pdf`;
}

/** Public: /api/public/<ws>/erp/invoice-pdf/<token> */
export const publicPdf: RawApiFn = async (req, { ctx, rest }) => {
  if (req.method !== "GET") return Response.json({ error: "Use GET" }, { status: 405 });
  const { sys, invoiceId } = await verified(ctx, rest[0], "invoice-pdf");
  return sys.db.tx(async (sql) => {
    const inv = await getInvoice(sql, sys, invoiceId);
    if (!inv || inv.status === "draft") throw new NotFoundError("Invoice");
    await sql`update one_erp.invoices set last_viewed_at = now() where workspace_id = ${sys.workspace.id} and id = ${inv.id}`;
    return pdfResponse(await invoicePdf(sql, sys, inv), filename(inv));
  });
};

/** Signed-in: /api/w/<ws>/erp/invoices-pdf/<id> */
export const memberPdf: RawApiFn = async (req, { ctx, rest }) => {
  ctx.requirePermission(PERM.invoiceView);
  if (req.method !== "GET") return Response.json({ error: "Use GET" }, { status: 405 });
  const invoiceId = rest[0];
  if (!isUuid(invoiceId)) throw new NotFoundError("Invoice");
  return tx(ctx, async (sql) => {
    const inv = await getInvoice(sql, ctx, invoiceId);
    if (!inv) throw new NotFoundError("Invoice");
    return pdfResponse(await invoicePdf(sql, ctx, inv), filename(inv));
  });
};
