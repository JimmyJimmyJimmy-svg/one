/**
 * @one/erp: money, stock and people on one ledger.
 * This file composes the five areas (src/areas/*) through registry.ts. Shared by every area: change it additively.
 */
import { defineModule, PermissionDeniedError, AIGateClosedError, type ModuleContext, type NavEntry } from "@one/contract";
import { Button, EmptyState, NotFoundState } from "@one/ui";
import "./types.ts";
import { PERMISSIONS } from "./server/permissions.ts";
import { matchRoute } from "./server/area.ts";
import { handleApi, handlePublicApi } from "./server/http.ts";
import { ensureSetup, setupOnce } from "./server/books.ts";
import { NotFoundError, UserError } from "./server/util.ts";
import { AREAS, ENTITIES, EXPORTS, PAGES, PUBLIC_PAGES, all, seedDemo } from "./registry.ts";
import { attention, flows } from "./flows/index.ts";
import { RECORDS } from "./records/index.ts";
import { RECORD_ENTITIES } from "./records/entities.ts";

async function setup(ctx: ModuleContext) {
  await ctx.db.tx((sql) => ensureSetup(sql, ctx));
}

/** N-E4: a not-found or error page always offers a way back: the section it was opened from, else Overview. */
function backButton(ctx: ModuleContext, path: string[]) {
  // X-E5: sub-lists that live under a section get their own way back (a missing customer goes back to Customers).
  if (path[0] === "invoices" && path[1] === "customers") return <Button href={ctx.href("invoices", "customers")}>Back to customers</Button>;
  if (path[0] === "expenses" && path[1] === "suppliers") return <Button href={ctx.href("expenses", "suppliers")}>Back to suppliers</Button>;
  const nav = NAV.find((n) => n.path && n.path === path[0]);
  // Sentence case, as every other "Back to …" button in Operations.
  return nav ? <Button href={ctx.href(nav.path)}>Back to {nav.label.toLowerCase()}</Button> : <Button href={ctx.href()}>Go to Overview</Button>;
}

function errorPage(e: unknown, ctx: ModuleContext, path: string[]) {
  if (e instanceof NotFoundError) return <NotFoundState icon="search" title={e.message} description="It may have been deleted, or the link is wrong." action={backButton(ctx, path)} />;
  if (e instanceof UserError) return <NotFoundState icon="circle-alert" title={e.message} action={backButton(ctx, path)} />;
  throw e;
}

// Module nav; also names the way back on not-found pages.
const NAV: NavEntry[] = [
  { label: "Overview", path: "", icon: "layout-dashboard" },
  { label: "Invoices", path: "invoices", icon: "receipt", permission: "erp.invoice.view" },
  { label: "Expenses", path: "expenses", icon: "wallet", permission: "erp.expense.submit" },
  { label: "Bank", path: "bank", icon: "landmark", permission: "erp.bank.reconcile" },
  { label: "Reports", path: "reports", icon: "chart-column", permission: "erp.finance.view" },
  { label: "Inventory", path: "inventory", icon: "package", permission: "erp.inventory.view" },
  { label: "People", path: "people", icon: "users", permission: "erp.people.view" },
  { label: "Payroll", path: "payroll", icon: "dollar-sign", permission: "erp.payroll.view" },
  { label: "Settings", path: "settings", icon: "settings", permission: "erp.settings.manage" },
];

export default defineModule({
  id: "erp",
  name: "Operations",
  description: "Invoices, expenses, bank, reports, inventory, people and payroll on one set of books.",
  icon: "receipt",
  nav: NAV,
  permissions: PERMISSIONS,
  events: {
    emits: [
      "erp.invoice.issued", "erp.invoice.paid", "erp.invoice.overdue", "erp.invoice.voided", "erp.payment.received",
      "erp.expense.submitted", "erp.expense.approved", "erp.bank.imported", "erp.stock.low", "erp.po.received",
      "erp.timeoff.requested", "erp.timeoff.decided", "erp.timesheet.submitted", "erp.payroll.finalized", "erp.anomaly.detected",
    ],
    consumes: all((a) => a.consumes),
  },
  jobs: all((a) => a.jobs),
  ai: [
    { id: "erp.categorise", label: "Suggest categories", description: "Suggests the account, tax and supplier for bank lines and expenses." },
    { id: "erp.draft_invoice", label: "Draft invoices", description: "Drafts an invoice from a sentence or an email." },
    { id: "erp.read_receipt", label: "Read receipts", description: "Fills in supplier, date, total and tax from a receipt." },
    { id: "erp.anomalies", label: "Spot unusual spending", description: "Daily check for duplicate bills, unusual amounts and missing regular bills." },
  ],
  notifications: [
    { kind: "erp.invoice_paid", label: "An invoice is paid", defaultChannels: ["in_app", "email"] },
    { kind: "erp.invoice_overdue", label: "An invoice becomes overdue", defaultChannels: ["in_app"] },
    { kind: "erp.draft_invoice", label: "A draft invoice is ready to review", defaultChannels: ["in_app"] },
    { kind: "erp.approval_needed", label: "Something needs my approval", defaultChannels: ["in_app", "email"] },
    { kind: "erp.decision", label: "My expense, time off or timesheet was decided", defaultChannels: ["in_app", "email"] },
    { kind: "erp.stock_low", label: "Stock runs low", defaultChannels: ["in_app"] },
    { kind: "erp.payslip_ready", label: "My payslip is ready", defaultChannels: ["in_app", "email"] },
    { kind: "erp.anomaly", label: "Unusual spending is spotted", defaultChannels: ["in_app"] },
  ],
  exports: EXPORTS,
  entities: { ...ENTITIES, ...RECORD_ENTITIES, bill: ENTITIES.expense! },
  tools: all((a) => a.tools),
  onActivate: async (ctx) => {
    try {
      await setup(ctx);
    } catch (e) {
      // Never block activation; pages run setup again on first visit.
      console.error("[erp onActivate]", e);
    }
  },
  seedDemo: async (ctx) => {
    await setup(ctx);
    await seedDemo(ctx);
  },
  page: async ({ ctx, path, searchParams }) => {
    await setupOnce(ctx);
    const r = matchRoute(PAGES, path);
    if (!r) return <NotFoundState icon="search" title="Page not found" action={<Button href={ctx.href()}>Go to Overview</Button>} />;
    try {
      return await r.fn({ ctx, rest: r.rest, searchParams });
    } catch (e) {
      if (e instanceof PermissionDeniedError || e instanceof AIGateClosedError) throw e;
      return errorPage(e, ctx, path);
    }
  },
  api: async (req, { ctx, path }) => {
    await setupOnce(ctx);
    return handleApi(req, { ctx, path });
  },
  publicApi: handlePublicApi,
  publicPage: async ({ ctx, path, searchParams }) => {
    const r = matchRoute(PUBLIC_PAGES, path);
    if (!r || path.length === 0) return <EmptyState icon="search" title="This link is not valid" />;
    try {
      return await r.fn({ ctx, rest: r.rest, searchParams });
    } catch (e) {
      if (e instanceof NotFoundError || e instanceof UserError) return <EmptyState icon="circle-alert" title={e.message} />;
      throw e;
    }
  },
  attention,
  flows,
  records: RECORDS,
  homeWidget: async ({ ctx, path, searchParams }) => {
    const ov = AREAS.find((a) => a.id === "books")?.overview;
    return ov ? ov({ ctx, rest: path, searchParams }) : null;
  },
});
