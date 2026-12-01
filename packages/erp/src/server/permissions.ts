/**
 * ERP permission keys + defaults. Shared by every area: change it additively.
 * Built-in roles: owner (all), admin, member, guest. "Accountant" / "Manager" = custom roles an admin creates.
 */
import type { PermissionDefinition, PermissionKey } from "@one/contract";

export const PERM = {
  financeView: "erp.finance.view",
  ledgerManage: "erp.ledger.manage",
  invoiceView: "erp.invoice.view",
  invoiceManage: "erp.invoice.manage",
  invoiceSend: "erp.invoice.send",
  expenseSubmit: "erp.expense.submit",
  expenseApprove: "erp.expense.approve",
  expenseManage: "erp.expense.manage",
  bankReconcile: "erp.bank.reconcile",
  inventoryView: "erp.inventory.view",
  inventoryManage: "erp.inventory.manage",
  purchaseManage: "erp.purchase.manage",
  peopleView: "erp.people.view",
  peopleManage: "erp.people.manage",
  timeoffRequest: "erp.timeoff.request",
  timeoffApprove: "erp.timeoff.approve",
  timesheetSubmit: "erp.timesheet.submit",
  timesheetApprove: "erp.timesheet.approve",
  payrollView: "erp.payroll.view",
  payrollManage: "erp.payroll.manage",
  settingsManage: "erp.settings.manage",
} as const satisfies Record<string, PermissionKey>;

export const PERMISSIONS: PermissionDefinition[] = [
  { key: PERM.financeView, label: "See finances (overview, reports, ledger)", defaultRoles: ["admin"] },
  { key: PERM.ledgerManage, label: "Manage accounts and journal entries", defaultRoles: ["admin"] },
  { key: PERM.invoiceView, label: "See invoices and customers", defaultRoles: ["admin"] },
  { key: PERM.invoiceManage, label: "Create, issue and void invoices; record payments", defaultRoles: ["admin"] },
  { key: PERM.invoiceSend, label: "Email invoices and reminders", defaultRoles: ["admin"] },
  { key: PERM.expenseSubmit, label: "Submit own expenses", defaultRoles: ["admin", "member"] },
  { key: PERM.expenseApprove, label: "Approve expenses", defaultRoles: ["admin"] },
  { key: PERM.expenseManage, label: "Manage all expenses, bills and suppliers", defaultRoles: ["admin"] },
  { key: PERM.bankReconcile, label: "Import and reconcile bank statements", defaultRoles: ["admin"] },
  { key: PERM.inventoryView, label: "See inventory", defaultRoles: ["admin", "member"] },
  { key: PERM.inventoryManage, label: "Manage items and stock", defaultRoles: ["admin"] },
  { key: PERM.purchaseManage, label: "Manage purchase orders", defaultRoles: ["admin"] },
  { key: PERM.peopleView, label: "See the people directory", defaultRoles: ["admin", "member"] },
  { key: PERM.peopleManage, label: "Manage people records and policies", defaultRoles: ["admin"] },
  { key: PERM.timeoffRequest, label: "Request own time off", defaultRoles: ["admin", "member"] },
  { key: PERM.timeoffApprove, label: "Approve time off", defaultRoles: ["admin"] },
  { key: PERM.timesheetSubmit, label: "Fill in own timesheets", defaultRoles: ["admin", "member"] },
  { key: PERM.timesheetApprove, label: "Approve timesheets", defaultRoles: ["admin"] },
  { key: PERM.payrollView, label: "See payroll", defaultRoles: ["admin"] },
  { key: PERM.payrollManage, label: "Run payroll", defaultRoles: ["admin"] },
  { key: PERM.settingsManage, label: "Change finance settings (tax, currencies, numbering)", defaultRoles: ["admin"] },
];
