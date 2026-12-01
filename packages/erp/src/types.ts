/**
 * ERP public API to the rest of One: events, jobs, cross-module calls (contract augmentation, CONTRACT.md §3).
 * Shared by every area. Payloads change additively only.
 */
import type { Id, IsoDate } from "@one/contract";

declare module "@one/contract" {
  interface OneEvents {
    "erp.invoice.issued": { invoiceId: Id; number: string; partyId: Id; crmCompanyId: string | null; crmDealId: string | null; totalCents: number; currency: string; dueDate: string | null };
    "erp.invoice.paid": { invoiceId: Id; number: string; partyId: Id; crmCompanyId: string | null; crmDealId: string | null; amountCents: number; currency: string };
    "erp.invoice.overdue": { invoiceId: Id; number: string; daysOverdue: number; amountDueCents: number; currency: string };
    "erp.invoice.voided": { invoiceId: Id; number: string | null };
    "erp.payment.received": { paymentId: Id; invoiceIds: Id[]; amountCents: number; currency: string };
    "erp.expense.submitted": { expenseId: Id; totalCents: number; currency: string; submittedBy: Id | null };
    "erp.expense.approved": { expenseId: Id; totalCents: number; currency: string };
    "erp.bank.imported": { bankAccountId: Id; importId: Id; lines: number };
    "erp.stock.low": { itemId: Id; onHand: number; reorderPoint: number };
    "erp.po.received": { poId: Id; status: string };
    "erp.timeoff.requested": { requestId: Id; personId: Id; days: number };
    "erp.timeoff.decided": { requestId: Id; personId: Id; status: "approved" | "rejected" | "cancelled" };
    "erp.timesheet.submitted": { timesheetId: Id; personId: Id; hours: number };
    "erp.payroll.finalized": { runId: Id; periodStart: string; periodEnd: string; payslips: number };
    "erp.anomaly.detected": { findingId: Id; kind: string; severity: "low" | "medium" | "high" };
  }
  interface OneJobs {
    /** hourly: generate due recurring invoices */
    "erp.recurring.tick": Record<string, never>;
    /** daily: payment reminders + overdue events */
    "erp.reminders.tick": Record<string, never>;
    /** daily (AI gate): duplicate / unusual / missing-recurring checks */
    "erp.anomalies.scan": Record<string, never>;
    /** send one invoice email (after issue, from recurring auto-send) */
    "erp.invoice.send": { invoiceId: Id; reminderOffset?: number };
  }
  interface OneModuleCalls {
    /** Invoices of a CRM company (most recent first). */
    "erp.invoicesForCompany": {
      input: { crmCompanyId: string; limit?: number };
      output: { id: Id; number: string | null; status: string; totalCents: number; amountDueCents: number; currency: string; issueDate: string; dueDate: string | null; url: string }[];
    };
    /** Create a DRAFT invoice (never issued automatically). */
    "erp.createDraftInvoice": {
      input: { crmCompanyId?: string | null; customerName: string; customerEmail?: string | null; currency?: string; crmDealId?: string | null; lines: { description: string; quantity: number; unitPriceCents: number }[] };
      output: { id: Id; url: string };
    };
    /** Receivables summary for dashboards. */
    "erp.receivablesSummary": { input: Record<string, never>; output: { currency: string; outstandingCents: number; overdueCents: number; overdueCount: number; asOf: IsoDate } };
    /** Books currency (ISO 4217). Any workspace member; read-only (does not set the books up). */
    "erp.booksCurrency": { input: Record<string, never>; output: { currency: string } };
    /** Whether One can convert this currency: books currency, or at least one recorded rate (from = earliest rate day;
     *  documents dated before it still wait). Any workspace member; read-only. */
    "erp.hasExchangeRate": { input: { currency: string }; output: { has: boolean; from: string | null } };
  }
}

export {};
