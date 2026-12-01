/** ERP area "sales": invoices, credit notes, customers, repeating invoices, reminders, customer links. */
import type { Area } from "../../server/area.ts";
import { customersRoute, heldPage, invoiceNewPage, invoiceRoute, recurringRoute } from "./pages.tsx";
import { heldOps } from "./held.ts";
import { memberPdf, publicInvoicePage, publicPdf } from "./public.tsx";
import { ops } from "./ops.ts";
import { consumes, entities, exportsTable, jobs, reads, tools } from "./integrations.ts";
import { demo } from "./demo.ts";

export const sales: Area = {
  id: "sales",
  pages: {
    invoices: invoiceRoute,
    "invoices/new": invoiceNewPage,
    "invoices/customers": customersRoute,
    "invoices/recurring": recurringRoute,
    "invoices/held": heldPage,
  },
  ops: { ...ops, ...heldOps },
  reads,
  raw: { "invoices-pdf": memberPdf },
  publicPages: { invoice: publicInvoicePage },
  publicApi: { "invoice-pdf": publicPdf },
  jobs,
  consumes,
  tools,
  entities,
  exports: exportsTable,
  demo,
};
