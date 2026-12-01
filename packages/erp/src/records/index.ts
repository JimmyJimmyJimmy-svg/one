/**
 * Contract 1.3.1 ModuleManifest.records: what other apps and integrations may import, export and sync.
 * Order = dependency order (integrations declares streams the same way): accounts, tax rates, customers, suppliers,
 * items, invoices, bills, payments.
 */
import type { RecordTypeDefinition } from "@one/contract";
import { accountRecords, customerRecords, itemRecords, supplierRecords } from "./master.ts";
import { billRecords, invoiceRecords } from "./documents.ts";
import { paymentRecords } from "./payments.ts";
import { taxRateRecords } from "./taxes.ts";

export const RECORDS: Record<string, RecordTypeDefinition> = {
  account: accountRecords,
  tax_rate: taxRateRecords,
  customer: customerRecords,
  supplier: supplierRecords,
  item: itemRecords,
  invoice: invoiceRecords,
  bill: billRecords,
  payment: paymentRecords,
};
