/**
 * Money primitives. Amounts are integers in minor units (cents). Rates are decimals scaled to 1e8.
 * All multiply-then-divide goes through BigInt so large values never lose precision.
 * Rounding: half away from zero (commercial rounding), used everywhere in the module.
 */

export type Minor = number;

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoneyError";
  }
}

/** ISO 4217 minor-unit exponents that differ from 2 (default). */
const EXPONENT_OVERRIDES: Record<string, number> = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0, RWF: 0, UGX: 0, VND: 0,
  VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
};

export function isCurrencyCode(code: string): boolean {
  return /^[A-Z]{3}$/.test(code);
}

export function currencyExponent(code: string): number {
  if (!isCurrencyCode(code)) throw new MoneyError(`Invalid currency code: ${code}`);
  return EXPONENT_OVERRIDES[code] ?? 2;
}

export function assertMinor(n: number, what = "amount"): void {
  if (!Number.isSafeInteger(n)) throw new MoneyError(`${what} must be a whole number of minor units, got ${n}`);
}

/** round(a * b / c), half away from zero, exact. */
export function mulDivRound(a: number | bigint, b: number | bigint, c: number | bigint): number {
  const A = BigInt(a), B = BigInt(b), C = BigInt(c);
  if (C === 0n) throw new MoneyError("division by zero");
  const num = A * B;
  const neg = (num < 0n) !== (C < 0n);
  const n = num < 0n ? -num : num;
  const d = C < 0n ? -C : C;
  const q = (n * 2n + d) / (d * 2n);
  const r = neg ? -q : q;
  const out = Number(r);
  if (!Number.isSafeInteger(out)) throw new MoneyError("amount overflow");
  return out === 0 ? 0 : out; // normalise -0
}

/** Decimal number -> integer scaled by 10^digits, half away from zero. Uses the decimal string to avoid float noise. */
export function toScaled(value: number | string, digits: number): bigint {
  const s = typeof value === "number" ? numberToPlain(value) : value.trim();
  const m = /^([+-])?(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) throw new MoneyError(`Not a number: ${value}`);
  const sign = m[1] === "-" ? -1n : 1n;
  const int = m[2] || "0";
  const frac = m[3] ?? "";
  const kept = (frac + "0".repeat(digits)).slice(0, digits);
  let scaled = BigInt(int + kept);
  const next = frac.charCodeAt(digits);
  if (!Number.isNaN(next) && next >= 53 /* '5' */) scaled += 1n;
  return sign * scaled;
}

function numberToPlain(n: number): string {
  if (!Number.isFinite(n)) throw new MoneyError(`Not a finite number: ${n}`);
  const s = String(n);
  if (!/e/i.test(s)) return s;
  return n.toFixed(20).replace(/0+$/, "").replace(/\.$/, "");
}

export const RATE_SCALE = 100_000_000n; // fx rates carried with 8 decimals
export const QTY_SCALE = 10_000n; // quantities carried with 4 decimals

/** Convert a document-currency amount to base using rate (1 doc = rate base), honouring exponents. */
export function convert(amount: Minor, rate: number | string, fromCcy: string, toCcy: string): Minor {
  assertMinor(amount);
  if (fromCcy === toCcy) return amount;
  const r = toScaled(rate, 8);
  if (r <= 0n) throw new MoneyError("fx rate must be positive");
  const shift = currencyExponent(toCcy) - currencyExponent(fromCcy);
  const num = r * (shift >= 0 ? 10n ** BigInt(shift) : 1n);
  const den = RATE_SCALE * (shift < 0 ? 10n ** BigInt(-shift) : 1n);
  return mulDivRound(amount, num, den);
}

/** unit price (minor) x quantity (decimal) -> minor, exact. */
export function multiplyQty(unitPrice: Minor, qty: number | string): Minor {
  assertMinor(unitPrice, "unit price");
  return mulDivRound(unitPrice, toScaled(qty, 4), QTY_SCALE);
}

/** Apply basis points: round(amount * bps / 10000). */
export function applyBps(amount: Minor, bps: number): Minor {
  assertMinor(amount);
  if (!Number.isInteger(bps)) throw new MoneyError("bps must be an integer");
  return mulDivRound(amount, bps, 10_000);
}

/**
 * Split `total` across `weights` proportionally so parts sum exactly to total (largest remainder).
 * Weights may be any sign but must not sum to zero unless total is zero.
 */
export function allocate(total: Minor, weights: readonly number[]): Minor[] {
  assertMinor(total);
  if (weights.length === 0) {
    if (total !== 0) throw new MoneyError("cannot allocate to no parts");
    return [];
  }
  const W = weights.reduce((a, b) => a + b, 0);
  if (W === 0) {
    if (total === 0) return weights.map(() => 0);
    throw new MoneyError("cannot allocate against zero total weight");
  }
  const T = BigInt(total), WB = BigInt(W);
  const parts = weights.map((w) => (T * BigInt(w)) / WB); // truncates toward zero
  const rema = weights.map((w, i) => {
    const exact = T * BigInt(w) - parts[i]! * WB; // remainder * W
    return { i, r: exact < 0n ? -exact : exact };
  });
  let left = T - parts.reduce((a, b) => a + b, 0n);
  const step = left >= 0n ? 1n : -1n;
  rema.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (let k = 0; left !== 0n; k = (k + 1) % rema.length) {
    parts[rema[k]!.i]! += step;
    left -= step;
  }
  return parts.map((p) => Number(p));
}

export function sum(values: readonly number[]): Minor {
  let t = 0;
  for (const v of values) t += v;
  assertMinor(t, "sum");
  return t;
}

/** Display helper for tests/CSV only (UI formatting belongs to the shared UI kit). */
export function formatMinor(amount: Minor, ccy: string): string {
  const e = currencyExponent(ccy);
  const neg = amount < 0;
  const s = String(Math.abs(amount)).padStart(e + 1, "0");
  const out = e === 0 ? s : `${s.slice(0, -e)}.${s.slice(-e)}`;
  return (neg ? "-" : "") + out;
}

/** Parse a decimal string in major units into minor units ("12.34" USD -> 1234). */
export function parseMajor(value: string, ccy: string): Minor {
  return Number(toScaled(value, currencyExponent(ccy)));
}
