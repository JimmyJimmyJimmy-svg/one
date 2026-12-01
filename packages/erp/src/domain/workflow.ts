/**
 * Status machines for every ERP document. One generic engine, one table per document type.
 * The data layer calls `transition()` before writing a status, so illegal jumps are impossible by construction.
 */

export class TransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransitionError";
  }
}

export type Machine<S extends string, A extends string> = Readonly<Record<A, { from: readonly S[]; to: S }>>;

export function transition<S extends string, A extends string>(m: Machine<S, A>, from: S, action: A): S {
  const t = m[action];
  if (!t) throw new TransitionError(`Unknown action ${action}`);
  if (!t.from.includes(from)) throw new TransitionError(`Can't ${action.replace(/_/g, " ")} when ${from.replace(/_/g, " ")}`);
  return t.to;
}

export function allowedActions<S extends string, A extends string>(m: Machine<S, A>, from: S): A[] {
  return (Object.keys(m) as A[]).filter((a) => m[a].from.includes(from));
}

// ---------------------------------------------------------------- invoices / credit notes

export type InvoiceStatus = "draft" | "issued" | "partially_paid" | "paid" | "void";
export type InvoiceAction = "issue" | "void" | "record_partial_payment" | "record_full_payment" | "unpay";

export const INVOICE: Machine<InvoiceStatus, InvoiceAction> = {
  issue: { from: ["draft"], to: "issued" },
  // void requires no payments: refund/unallocate first. Draft "void" = discard.
  void: { from: ["draft", "issued"], to: "void" },
  record_partial_payment: { from: ["issued", "partially_paid"], to: "partially_paid" },
  record_full_payment: { from: ["issued", "partially_paid"], to: "paid" },
  // a payment was removed/unallocated
  unpay: { from: ["paid", "partially_paid"], to: "issued" },
};

/** Status derived from what is still owed (after any payment change). */
export function invoiceStatusFor(total: number, amountDue: number, current: InvoiceStatus): InvoiceStatus {
  if (current === "draft" || current === "void") return current;
  if (amountDue <= 0) return "paid";
  if (amountDue < total) return "partially_paid";
  return "issued";
}

export function isOverdue(status: InvoiceStatus, dueDate: string | null | undefined, today: string): boolean {
  return (status === "issued" || status === "partially_paid") && !!dueDate && dueDate < today;
}

// ---------------------------------------------------------------- expenses / bills

export type ExpenseStatus = "draft" | "submitted" | "approved" | "posted" | "paid" | "rejected" | "void";
export type ExpenseAction = "submit" | "approve" | "reject" | "post" | "record_payment" | "reopen" | "void";

export const EXPENSE: Machine<ExpenseStatus, ExpenseAction> = {
  submit: { from: ["draft", "rejected"], to: "submitted" },
  approve: { from: ["submitted"], to: "approved" },
  reject: { from: ["submitted"], to: "rejected" },
  // users with approve permission may post a draft directly
  post: { from: ["draft", "approved"], to: "posted" },
  record_payment: { from: ["posted"], to: "paid" },
  reopen: { from: ["rejected"], to: "draft" },
  void: { from: ["draft", "submitted", "approved", "rejected", "posted"], to: "void" },
};

/** Self-approval guard: the approver must not be the submitter unless they are the only approver. */
export function canApprove(submittedBy: string, approverId: string, approverCount: number): boolean {
  return submittedBy !== approverId || approverCount <= 1;
}

// ---------------------------------------------------------------- purchase orders

export type PurchaseOrderStatus = "draft" | "sent" | "partially_received" | "received" | "closed" | "cancelled";
export type PurchaseOrderAction = "send" | "receive_partial" | "receive_all" | "close" | "cancel";

export const PURCHASE_ORDER: Machine<PurchaseOrderStatus, PurchaseOrderAction> = {
  send: { from: ["draft"], to: "sent" },
  receive_partial: { from: ["sent", "partially_received"], to: "partially_received" },
  receive_all: { from: ["sent", "partially_received"], to: "received" },
  close: { from: ["partially_received", "received"], to: "closed" },
  cancel: { from: ["draft", "sent"], to: "cancelled" },
};

// ---------------------------------------------------------------- bank lines

export type BankLineStatus = "unmatched" | "matched" | "created" | "transfer" | "skipped";
export type BankLineAction = "match" | "create" | "transfer" | "skip" | "undo";

export const BANK_LINE: Machine<BankLineStatus, BankLineAction> = {
  match: { from: ["unmatched"], to: "matched" },
  create: { from: ["unmatched"], to: "created" },
  transfer: { from: ["unmatched"], to: "transfer" },
  skip: { from: ["unmatched"], to: "skipped" },
  undo: { from: ["matched", "created", "transfer", "skipped"], to: "unmatched" },
};

// ---------------------------------------------------------------- people

export type TimeOffStatus = "pending" | "approved" | "rejected" | "cancelled";
export type TimeOffAction = "approve" | "reject" | "cancel";

export const TIME_OFF: Machine<TimeOffStatus, TimeOffAction> = {
  approve: { from: ["pending"], to: "approved" },
  reject: { from: ["pending"], to: "rejected" },
  cancel: { from: ["pending", "approved"], to: "cancelled" },
};

export type TimesheetStatus = "draft" | "submitted" | "approved" | "rejected";
export type TimesheetAction = "submit" | "approve" | "reject" | "reopen";

export const TIMESHEET: Machine<TimesheetStatus, TimesheetAction> = {
  submit: { from: ["draft", "rejected"], to: "submitted" },
  approve: { from: ["submitted"], to: "approved" },
  reject: { from: ["submitted"], to: "rejected" },
  reopen: { from: ["rejected", "submitted"], to: "draft" },
};

export type PayrollStatus = "draft" | "finalized";
export type PayrollAction = "finalize";

export const PAYROLL: Machine<PayrollStatus, PayrollAction> = {
  finalize: { from: ["draft"], to: "finalized" },
};
