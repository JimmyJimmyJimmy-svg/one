/**
 * Sales tax. A tax rate has one or more components (e.g. Quebec GST 5% + QST 9.975%), each posting to its own
 * account. Components are non-compound (each applies to the net amount). Rates are in basis points; fractional
 * basis points (9.975% = 997.5 bps) are carried as "milli-bps" internally: bps * 1000.
 */
import { MoneyError, mulDivRound, sum, type Minor } from "./money.ts";

export interface TaxComponent {
  id: string;
  name: string;
  /** percent, e.g. 9.975 */
  ratePercent: number;
  accountId?: string;
}

export interface TaxRate {
  id: string;
  name: string;
  components: readonly TaxComponent[];
}

export interface ComponentTax {
  componentId: string;
  amount: Minor;
}

export interface LineTax {
  net: Minor;
  tax: Minor;
  gross: Minor;
  components: ComponentTax[];
}

/** percent -> parts per 10,000,000 (3 decimals of bps), validated */
export function percentToMilliBps(p: number): number {
  if (!Number.isFinite(p) || p < 0 || p > 1000) throw new MoneyError(`Invalid tax percent: ${p}`);
  const v = Math.round(p * 100_000);
  if (Math.abs(v - p * 100_000) > 1e-6) throw new MoneyError(`Tax percent has too many decimals: ${p}`);
  return v;
}

const MILLI_BPS_DENOM = 10_000_000; // 100% = 10,000,000

export function totalMilliBps(rate: TaxRate | null | undefined): number {
  if (!rate) return 0;
  return rate.components.reduce((a, c) => a + percentToMilliBps(c.ratePercent), 0);
}

/**
 * Compute tax on one line amount.
 * - exclusive: `amount` is net; each component = round(net * r_i)
 * - inclusive: `amount` is gross; net = round(gross / (1 + Σr)); components split gross - net by rate
 *   (largest component absorbs the rounding difference) so net + tax = gross exactly.
 */
export function computeLineTax(amount: Minor, rate: TaxRate | null | undefined, inclusive: boolean): LineTax {
  const comps = rate?.components ?? [];
  if (comps.length === 0) return { net: amount, tax: 0, gross: amount, components: [] };
  const rs = comps.map((c) => percentToMilliBps(c.ratePercent));
  if (!inclusive) {
    const parts = comps.map((c, i) => ({ componentId: c.id, amount: mulDivRound(amount, rs[i]!, MILLI_BPS_DENOM) }));
    const tax = sum(parts.map((p) => p.amount));
    return { net: amount, tax, gross: amount + tax, components: parts };
  }
  const R = rs.reduce((a, b) => a + b, 0);
  const net = mulDivRound(amount, MILLI_BPS_DENOM, MILLI_BPS_DENOM + R);
  const tax = amount - net;
  const parts = comps.map((c, i) => ({ componentId: c.id, amount: mulDivRound(net, rs[i]!, MILLI_BPS_DENOM) }));
  const diff = tax - sum(parts.map((p) => p.amount));
  if (diff !== 0) {
    let k = 0;
    rs.forEach((r, i) => { if (r > rs[k]!) k = i; });
    parts[k]!.amount += diff;
  }
  return { net, tax, gross: amount, components: parts };
}
