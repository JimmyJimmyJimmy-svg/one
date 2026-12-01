/**
 * Pure AI billing math (no DB, no network), shared by the AI gate, the invoicing job and their tests.
 *
 * Units: money on usage rows is integer nano-dollars (a billionth of the currency unit; see NANO_PER_CENT). Prices
 * are nano-dollars per token, which keeps every list price an integer. Markup is integer basis points (see
 * parseMarkup). Invoices are integer cents. No floats touch money.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const NANO_PER_CENT = 10_000_000;
/** Stripe's minimum charge for USD (docs: "Minimum and maximum charge amounts"). Below it, usage carries to next month. */
export const STRIPE_MIN_CHARGE_CENTS = 50;
/** No markup unless the server operator sets ONE_AI_MARKUP: AI is billed at the provider's cost. */
export const DEFAULT_MARKUP_BP = 10_000;
export const DEFAULT_SPEND_LIMIT_CENTS = 2_500;
export const MIN_SPEND_LIMIT_CENTS = 500;
export const MAX_SPEND_LIMIT_CENTS = 100_000;
/** A workspace that has paid less than this in AI bills is held to this monthly limit, whatever the admin set. */
export const NEW_CARD_LIMIT_CENTS = 1_000;
/** A workspace counts as established (leaves the new-workspace daily ceiling) once its paid AI bills reach this. */
export const ESTABLISHED_PAID_CENTS = 1_000;
/**
 * The limit the gate applies: the admin's limit, capped at the larger of NEW_CARD_LIMIT_CENTS and twice what the
 * workspace has paid in AI bills so far. Unpaid exposure per workspace stays bounded by real money paid.
 */
export function effectiveLimitCents(setCents: number, paidCents: number): number {
  return Math.min(setCents, Math.max(NEW_CARD_LIMIT_CENTS, 2 * Math.max(0, paidCents)));
}

export type AiPrice = {
  /** nano-dollars per token */
  inNano: number;
  cachedNano: number;
  outNano: number;
  /** Long-context tier: a call whose input is MORE than longAbove tokens pays the long rates for the whole call. */
  long?: { above: number; inNano: number; cachedNano: number; outNano: number };
  source: string;
  checked: string;
};

const OPENAI = "https://developers.openai.com/api/docs/pricing";
const ANTHROPIC = "https://platform.claude.com/docs/en/about-claude/pricing";
const CHECKED = "2026-11-30";

/**
 * Provider list prices, standard tier, USD. Checked by hand on CHECKED from the source pages. A model missing here
 * cannot be billed: the gate stays closed for paying workspaces (never billed at $0).
 * OpenAI: "Short context: <=272K input tokens. Long context: >272K input tokens."
 * Anthropic: Sonnet/Opus 5.5 have no long-context surcharge; cache hits are 0.05x base input.
 */
export const AI_PRICES: Readonly<Record<string, AiPrice>> = {
  "gpt-5.4": { inNano: 2_500, cachedNano: 250, outNano: 15_000, long: { above: 272_000, inNano: 5_000, cachedNano: 500, outNano: 22_500 }, source: OPENAI, checked: CHECKED },
  "gpt-5.4-mini": { inNano: 750, cachedNano: 75, outNano: 4_500, source: OPENAI, checked: CHECKED },
  "gpt-5.5": { inNano: 5_000, cachedNano: 500, outNano: 30_000, long: { above: 272_000, inNano: 10_000, cachedNano: 1_000, outNano: 45_000 }, source: OPENAI, checked: CHECKED },
  "claude-sonnet-5-5": { inNano: 2_000, cachedNano: 100, outNano: 10_000, source: ANTHROPIC, checked: CHECKED },
  "claude-opus-5-5": { inNano: 4_000, cachedNano: 200, outNano: 20_000, source: ANTHROPIC, checked: CHECKED },
};

export function priceFor(model: string): AiPrice | null {
  return Object.prototype.hasOwnProperty.call(AI_PRICES, model) ? AI_PRICES[model]! : null;
}

/** Rates that apply to one call (long-context tier picked by its input size). */
export function ratesFor(p: AiPrice, inputTokens: number): { inNano: number; cachedNano: number; outNano: number } {
  return p.long && inputTokens > p.long.above ? p.long : p;
}

const int = (n: number, what: string) => {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${what} must be a non-negative integer`);
  return n;
};

/** Integer a*b/d rounded half up, for non-negative integers (BigInt inside so large products stay exact). */
export function mulDivHalfUp(a: number, b: number, d: number): number {
  const r = (BigInt(int(a, "a")) * BigInt(int(b, "b")) * 2n + BigInt(d)) / (2n * BigInt(d));
  const n = Number(r);
  if (!Number.isSafeInteger(n)) throw new Error("amount out of range");
  return n;
}

/**
 * Provider cost of one call in nano-dollars. inputTokens INCLUDES cachedInputTokens (as OpenAI reports
 * prompt_tokens); cached tokens are charged at the cached rate, the rest at the input rate.
 */
export function costNano(p: AiPrice, inputTokens: number, cachedInputTokens: number, outputTokens: number): number {
  int(inputTokens, "input tokens"); int(cachedInputTokens, "cached tokens"); int(outputTokens, "output tokens");
  const cached = Math.min(cachedInputTokens, inputTokens);
  const r = ratesFor(p, inputTokens);
  const n = (inputTokens - cached) * r.inNano + cached * r.cachedNano + outputTokens * r.outNano;
  if (!Number.isSafeInteger(n)) throw new Error("amount out of range");
  return n;
}

/** Billed amount = cost x markup, half up to the nano-dollar. */
export const billedNano = (cost: number, markupBp: number) => mulDivHalfUp(cost, markupBp, 10_000);

/** ONE_AI_MARKUP as a multiplier ("1.25" -> 12500 basis points). Unset or invalid -> no markup; allowed 1.00 to 3.00. */
export function parseMarkup(env: string | undefined): number {
  if (env === undefined || env.trim() === "") return DEFAULT_MARKUP_BP;
  if (!/^\d+(\.\d{1,4})?$/.test(env.trim())) return DEFAULT_MARKUP_BP;
  const [w, f = ""] = env.trim().split(".");
  const bp = Number(w) * 10_000 + Number((f + "0000").slice(0, 4));
  return bp >= 10_000 && bp <= 30_000 ? bp : DEFAULT_MARKUP_BP;
}

/** "25%" from 12500 ("0%" = no markup); keeps decimals only when needed ("12.5%"). */
export function markupPercentText(bp: number): string {
  const pct = (bp - 10_000) / 100;
  return `${Number.isInteger(pct) ? pct : pct.toFixed(2).replace(/0+$/, "")}%`;
}

/** Nano-dollars -> cents, half up. */
export const nanoToCents = (n: number) => mulDivHalfUp(n, 1, NANO_PER_CENT);
export const centsToNano = (c: number) => int(c, "cents") * NANO_PER_CENT;

/** "$1,234.56" from cents. */
export function dollars(cents: number): string {
  const neg = cents < 0;
  const c = Math.abs(Math.round(cents));
  const s = `$${Math.floor(c / 100).toLocaleString("en-US")}.${String(c % 100).padStart(2, "0")}`;
  return neg ? `-${s}` : s;
}
/** Display text from nano-dollars; amounts that round to zero cents (but are not zero) say so in words. */
export function dollarsNano(n: number): string {
  if (n > 0 && n < NANO_PER_CENT / 2) return "less than $0.01";
  return dollars(nanoToCents(n));
}

/** Admin input "25" / "25.00" / "$1,000" -> cents, or an error in plain words. */
export function parseLimit(input: string): { cents: number } | { error: string } {
  const s = input.replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return { error: "Enter an amount in dollars, for example 25." };
  const [w, f = ""] = s.split(".");
  const cents = Number(w) * 100 + Number((f + "00").slice(0, 2));
  if (cents < MIN_SPEND_LIMIT_CENTS || cents > MAX_SPEND_LIMIT_CENTS) return { error: "Choose a limit between $5 and $1,000 a month." };
  return { cents };
}

/**
 * Invoice lines per app: total = month's billed nano-dollars rounded half up to cents; each app gets its floor,
 * and leftover cents go to the apps with the largest remainders (ties by app id), so lines always add up to the total.
 */
export function invoiceLines(byApp: { app: string; billedNano: number }[]): { lines: { app: string; cents: number; billedNano: number }[]; totalCents: number; totalNano: number } {
  const apps = byApp.filter((a) => a.billedNano > 0).sort((a, b) => a.app.localeCompare(b.app));
  const totalNano = apps.reduce((n, a) => n + int(a.billedNano, "billed"), 0);
  if (!Number.isSafeInteger(totalNano)) throw new Error("amount out of range");
  const totalCents = nanoToCents(totalNano);
  const base = apps.map((a) => ({ app: a.app, billedNano: a.billedNano, cents: Math.floor(a.billedNano / NANO_PER_CENT), rem: a.billedNano % NANO_PER_CENT }));
  let left = totalCents - base.reduce((n, a) => n + a.cents, 0);
  for (const a of [...base].sort((x, y) => y.rem - x.rem || x.app.localeCompare(y.app))) {
    if (left <= 0) break;
    a.cents++; left--;
  }
  return { lines: base.filter((a) => a.cents > 0).map(({ app, cents, billedNano }) => ({ app, cents, billedNano })), totalCents, totalNano };
}

/** Spend limit: may a call that would bill `nextNano` start, given this month's billed amount? */
export const withinLimit = (monthNano: number, limitCents: number, nextNano: number) => monthNano + nextNano <= centsToNano(limitCents);

/** Tokens of one ordinary call used to decide "limit reached" before a call is made (matches AI_MIN_CALL_TOKENS). */
export const REALISTIC_CALL = { input: 1_500, output: 500 };
export function realisticCallNano(p: AiPrice, markupBp: number): number {
  return billedNano(costNano(p, REALISTIC_CALL.input, 0, REALISTIC_CALL.output), markupBp);
}

/** Largest output-token allowance whose billed amount (with the input) still fits in `remainingNano`; 0 if none. */
export function outputTokensThatFit(p: AiPrice, markupBp: number, inputTokens: number, remainingNano: number): number {
  if (remainingNano <= 0) return 0;
  const r = ratesFor(p, inputTokens);
  const inBilled = billedNano(inputTokens * r.inNano, markupBp);
  if (inBilled > remainingNano) return 0;
  const perOut = billedNano(r.outNano, markupBp) || 1;
  // Conservative: each output token billed separately rounds up at most 1 nano, so this never overshoots.
  return Math.max(0, Math.floor((remainingNano - inBilled - 2) / (perOut + 1)));
}

/** Spend alert to send now (80 or 100) given what was sent this period, or null. */
export function alertDue(monthNano: number, limitCents: number, sentPct: number): 80 | 100 | null {
  const limit = centsToNano(limitCents);
  if (limit <= 0) return null;
  if (monthNano >= limit && sentPct < 100) return 100;
  if (monthNano * 100 >= limit * 80 && sentPct < 80) return 80;
  return null;
}

/* ───────── periods (UTC months) ───────── */
export const periodOf = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
export function periodBounds(period: string): { start: Date; end: Date } {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  if (!m) throw new Error("bad period");
  const y = Number(m[1]), mo = Number(m[2]) - 1;
  return { start: new Date(Date.UTC(y, mo, 1)), end: new Date(Date.UTC(y, mo + 1, 1)) };
}
export const previousPeriod = (now: Date) => periodOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)));
export function periodLabel(period: string): string {
  return periodBounds(period).start.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
}

/* ───────── Stripe webhook signature ───────── */
/**
 * Stripe-Signature: `t=<unix>,v1=<hex>[,v1=...]`; v1 = hex(HMAC-SHA256(secret, `${t}.${rawBody}`)); any v1 may match
 * (secret rotation). Rejects timestamps more than `toleranceSeconds` away from now (both directions).
 */
export function verifyStripeSignature(secret: string, header: string | null | undefined, rawBody: string, nowSeconds: number, toleranceSeconds = 300):
  { ok: true; timestamp: number } | { ok: false; reason: "malformed" | "no_signature" | "mismatch" | "expired" } {
  if (!secret || !header) return { ok: false, reason: "malformed" };
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === "t" && /^\d+$/.test(v)) t = Number(v);
    else if (k === "v1" && /^[0-9a-fA-F]{64}$/.test(v)) v1.push(v.toLowerCase());
  }
  if (t === null) return { ok: false, reason: "malformed" };
  if (!v1.length) return { ok: false, reason: "no_signature" };
  const expected = createHmac("sha256", secret).update(`${t}.`, "utf8").update(Buffer.from(rawBody, "utf8")).digest();
  if (!v1.some((h) => { const got = Buffer.from(h, "hex"); return got.length === expected.length && timingSafeEqual(got, expected); })) return { ok: false, reason: "mismatch" };
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return { ok: false, reason: "expired" };
  return { ok: true, timestamp: t };
}
/** Header value for a payload (tests and the local end-to-end run). */
export function signStripe(secret: string, rawBody: string, t: number): string {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex")}`;
}

/** Stripe form encoding with nested keys: {a: {b: 1}, l: ["x"]} -> "a[b]=1&l[0]=x". */
export function stripeForm(params: Record<string, unknown>): string {
  const out: string[] = [];
  const walk = (prefix: string, v: unknown) => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) v.forEach((x, i) => walk(`${prefix}[${i}]`, x));
    else if (typeof v === "object") for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(prefix ? `${prefix}[${k}]` : k, x);
    else out.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(String(v))}`);
  };
  walk("", params);
  return out.join("&");
}
