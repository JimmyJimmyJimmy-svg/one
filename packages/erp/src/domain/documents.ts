/**
 * Line-item documents: invoices, credit notes, expenses/bills, purchase orders share one totals engine.
 * Rounding is per line (each line's net and tax are rounded, then summed), matching how the document prints.
 */
import { applyBps, MoneyError, multiplyQty, sum, type Minor } from "./money.ts";
import { computeLineTax, type ComponentTax, type TaxRate } from "./tax.ts";
import { compareDay, isIsoDay, type IsoDay } from "./dates.ts";

export interface DocLineInput {
  description: string;
  quantity: number | string;
  /** minor units, document currency */
  unitPrice: Minor;
  /** optional line discount in basis points (1000 = 10%) */
  discountBps?: number;
  taxRateId?: string | null;
  accountId: string;
  itemId?: string | null;
}

export interface DocLineTotals {
  index: number;
  /** quantity x price after discount, before tax handling (as entered: net if exclusive, gross if inclusive) */
  amount: Minor;
  net: Minor;
  tax: Minor;
  gross: Minor;
  components: ComponentTax[];
}

export interface TaxBreakdown {
  taxRateId: string;
  componentId: string;
  base: Minor;
  amount: Minor;
}

export interface DocTotals {
  lines: DocLineTotals[];
  subtotal: Minor; // Σ net
  taxTotal: Minor;
  total: Minor; // Σ gross
  taxes: TaxBreakdown[];
}

export function lineAmount(l: DocLineInput): Minor {
  const gross = multiplyQty(l.unitPrice, l.quantity);
  const d = l.discountBps ?? 0;
  if (!Number.isInteger(d) || d < 0 || d > 10_000) throw new MoneyError("discount must be 0..10000 bps");
  return gross - applyBps(gross, d);
}

export function computeTotals(
  lines: readonly DocLineInput[],
  taxRates: ReadonlyMap<string, TaxRate>,
  pricesIncludeTax: boolean,
): DocTotals {
  const out: DocLineTotals[] = [];
  const taxes = new Map<string, TaxBreakdown>();
  lines.forEach((l, index) => {
    const amount = lineAmount(l);
    const rate = l.taxRateId ? taxRates.get(l.taxRateId) : undefined;
    if (l.taxRateId && !rate) throw new MoneyError(`Unknown tax rate ${l.taxRateId} on line ${index + 1}`);
    const t = computeLineTax(amount, rate, pricesIncludeTax);
    out.push({ index, amount, net: t.net, tax: t.tax, gross: t.gross, components: t.components });
    for (const c of t.components) {
      const key = `${l.taxRateId}|${c.componentId}`;
      const b = taxes.get(key) ?? { taxRateId: l.taxRateId!, componentId: c.componentId, base: 0, amount: 0 };
      b.base += t.net;
      b.amount += c.amount;
      taxes.set(key, b);
    }
  });
  return {
    lines: out,
    subtotal: sum(out.map((l) => l.net)),
    taxTotal: sum(out.map((l) => l.tax)),
    total: sum(out.map((l) => l.gross)),
    taxes: [...taxes.values()],
  };
}

export interface DocHeaderInput {
  kind: "invoice" | "credit_note" | "expense" | "purchase_order";
  currency: string;
  issueDate: IsoDay;
  dueDate?: IsoDay | null;
  partyId?: string | null;
  lines: readonly DocLineInput[];
}

export interface ValidationIssue {
  path: string;
  message: string;
}

/** Validation for saving/issuing a document. Drafts may be incomplete; `forIssue` applies the full rules. */
export function validateDocument(doc: DocHeaderInput, forIssue: boolean): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (!/^[A-Z]{3}$/.test(doc.currency)) issues.push({ path: "currency", message: "Pick a currency" });
  if (!isIsoDay(doc.issueDate)) issues.push({ path: "issueDate", message: "Enter a valid date" });
  if (doc.dueDate != null) {
    if (!isIsoDay(doc.dueDate)) issues.push({ path: "dueDate", message: "Enter a valid due date" });
    else if (isIsoDay(doc.issueDate) && compareDay(doc.dueDate, doc.issueDate) < 0)
      issues.push({ path: "dueDate", message: "Due date can't be before the issue date" });
  }
  doc.lines.forEach((l, i) => {
    const q = Number(l.quantity);
    if (!Number.isFinite(q)) issues.push({ path: `lines.${i}.quantity`, message: "Enter a quantity" });
    else if (q <= 0) issues.push({ path: `lines.${i}.quantity`, message: "Quantity must be more than zero" });
    if (!Number.isSafeInteger(l.unitPrice)) issues.push({ path: `lines.${i}.unitPrice`, message: "Enter a price" });
    else if (l.unitPrice < 0) issues.push({ path: `lines.${i}.unitPrice`, message: "Price can't be negative (use a credit note)" });
    if (forIssue && !l.description.trim() && !l.itemId) issues.push({ path: `lines.${i}.description`, message: "Add a description" });
    if (forIssue && !l.accountId) issues.push({ path: `lines.${i}.accountId`, message: "Pick an account" });
  });
  if (forIssue) {
    if (doc.lines.length === 0) issues.push({ path: "lines", message: "Add at least one line" });
    if (doc.kind !== "expense" && !doc.partyId) issues.push({ path: "partyId", message: "Pick a customer or supplier" });
  }
  return issues;
}
