/**
 * Bank reconciliation: for each unmatched bank line, suggest a match (open invoice/bill/payment), apply bank
 * rules, or reuse how the same payee was categorised before. Free tier; the AI categoriser only adds to this.
 */
import type { Minor } from "./money.ts";
import { diffDays, type IsoDay } from "./dates.ts";
import { normalizeDescription } from "./bankImport.ts";

export interface BankLineView {
  id: string;
  date: IsoDay;
  description: string;
  amount: Minor; // + in, - out
  reference?: string;
}

export interface MatchCandidate {
  id: string;
  type: "invoice" | "expense" | "payment" | "entry";
  /** signed like a bank line: + money expected in (invoice), - money expected out (bill) */
  amount: Minor;
  date: IsoDay; // due date for open docs, payment date for recorded payments
  number?: string | null;
  partyName?: string | null;
}

export interface MatchSuggestion {
  candidate: MatchCandidate;
  score: number; // 0..100
  reasons: string[];
}

/** `n` occurs in `hay` not followed by another digit (so INV-1 is not found inside INV-12). */
function mentionsNumber(hay: string, n: string): boolean {
  for (let i = hay.indexOf(n); i >= 0; i = hay.indexOf(n, i + 1)) {
    const next = hay[i + n.length];
    if (next === undefined || !/[0-9]/.test(next)) return true;
  }
  return false;
}

const tokens = (s: string) => normalizeDescription(s).split(/[^a-z0-9]+/).filter((t) => t.length >= 3);

/**
 * Score = amount (exact 60, otherwise 0 => not suggested) + date proximity (up to 20, linear over 30 days)
 * + document number found in description/reference (20) + party name tokens (up to 15). Capped at 100.
 * Only exact-amount candidates are suggested: partial matches are a manual "allocate" action.
 */
export function scoreMatch(line: BankLineView, c: MatchCandidate): MatchSuggestion | null {
  if (c.amount !== line.amount) return null;
  const reasons = ["Same amount"];
  let score = 60;
  const days = Math.abs(diffDays(line.date, c.date));
  const dateScore = Math.max(0, Math.round(20 * (1 - days / 30)));
  if (dateScore > 0) { score += dateScore; reasons.push(days === 0 ? "Same day" : `${days} day${days === 1 ? "" : "s"} apart`); }
  const hay = normalizeDescription(`${line.description} ${line.reference ?? ""}`).replace(/[\s\-_#]/g, "");
  if (c.number) {
    const n = c.number.toLowerCase().replace(/[\s\-_#]/g, "");
    if (n.length >= 3 && mentionsNumber(hay, n)) { score += 20; reasons.push(`Mentions ${c.number}`); }
  }
  if (c.partyName) {
    const pt = tokens(c.partyName);
    const lt = new Set(tokens(line.description));
    const hit = pt.filter((t) => lt.has(t)).length;
    if (pt.length > 0 && hit > 0) { score += Math.round((15 * hit) / pt.length); reasons.push(`Mentions ${c.partyName}`); }
  }
  return { candidate: c, score: Math.min(100, score), reasons };
}

export function suggestMatches(line: BankLineView, candidates: readonly MatchCandidate[], limit = 3): MatchSuggestion[] {
  return candidates
    .map((c) => scoreMatch(line, c))
    .filter((x): x is MatchSuggestion => x !== null)
    .sort((a, b) => b.score - a.score || Math.abs(diffDays(line.date, a.candidate.date)) - Math.abs(diffDays(line.date, b.candidate.date)))
    .slice(0, limit);
}

/**
 * Assign each bank line at most one candidate and each candidate at most one line (greedy by score), so a
 * batch "accept all suggestions" never double-matches.
 */
export function autoMatch(lines: readonly BankLineView[], candidates: readonly MatchCandidate[], minScore = 80): Map<string, MatchSuggestion> {
  const all: { lineId: string; s: MatchSuggestion }[] = [];
  for (const l of lines) for (const c of candidates) {
    const s = scoreMatch(l, c);
    if (s && s.score >= minScore) all.push({ lineId: l.id, s });
  }
  all.sort((a, b) => b.s.score - a.s.score);
  const usedL = new Set<string>(), usedC = new Set<string>();
  const out = new Map<string, MatchSuggestion>();
  for (const { lineId, s } of all) {
    if (usedL.has(lineId) || usedC.has(s.candidate.id)) continue;
    usedL.add(lineId); usedC.add(s.candidate.id);
    out.set(lineId, s);
  }
  return out;
}

// ---------------------------------------------------------------- rules

export interface BankRule {
  id: string;
  priority: number; // lower runs first
  bankAccountId?: string | null;
  match: {
    contains?: string; // case-insensitive substring of description
    direction?: "in" | "out";
    amountMin?: Minor; // absolute value bounds
    amountMax?: Minor;
  };
  action: { accountId: string; partyId?: string | null; taxRateId?: string | null };
}

export function ruleMatches(rule: BankRule, line: BankLineView, bankAccountId?: string): boolean {
  if (rule.bankAccountId && rule.bankAccountId !== bankAccountId) return false;
  const m = rule.match;
  if (!m.contains && !m.direction && m.amountMin === undefined && m.amountMax === undefined) return false; // empty rule never matches
  if (m.contains && !normalizeDescription(line.description).includes(normalizeDescription(m.contains))) return false;
  if (m.direction === "in" && line.amount <= 0) return false;
  if (m.direction === "out" && line.amount >= 0) return false;
  const a = Math.abs(line.amount);
  if (m.amountMin !== undefined && a < m.amountMin) return false;
  if (m.amountMax !== undefined && a > m.amountMax) return false;
  return true;
}

export function firstMatchingRule(rules: readonly BankRule[], line: BankLineView, bankAccountId?: string): BankRule | null {
  return [...rules].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id)).find((r) => ruleMatches(r, line, bankAccountId)) ?? null;
}

// ---------------------------------------------------------------- history

/** Payee key: description without digits, dates, card suffixes, so "AMZN MKTP 12/03 #4411" ~ "AMZN MKTP 01/04 #9012". */
export function payeeKey(description: string): string {
  return normalizeDescription(description)
    .replace(/\d+/g, " ")
    .replace(/[^a-z ]+/g, " ")
    .split(" ")
    .filter((t) => t.length >= 2 && !["pos", "card", "debit", "credit", "purchase", "payment", "ref", "the"].includes(t))
    .join(" ");
}

export interface PastCategorisation {
  description: string;
  direction: "in" | "out";
  accountId: string;
  partyId?: string | null;
  taxRateId?: string | null;
}

export interface HistorySuggestion {
  accountId: string;
  partyId: string | null;
  taxRateId: string | null;
  confidence: number; // share of past matches agreeing, 0..1
  seen: number;
}

export function suggestFromHistory(line: BankLineView, history: readonly PastCategorisation[]): HistorySuggestion | null {
  const k = payeeKey(line.description);
  if (!k) return null;
  const dir = line.amount >= 0 ? "in" : "out";
  const hits = history.filter((h) => h.direction === dir && payeeKey(h.description) === k);
  if (hits.length === 0) return null;
  const counts = new Map<string, { n: number; h: PastCategorisation }>();
  for (const h of hits) {
    const key = `${h.accountId}|${h.partyId ?? ""}|${h.taxRateId ?? ""}`;
    const c = counts.get(key) ?? { n: 0, h };
    c.n++;
    counts.set(key, c);
  }
  const best = [...counts.values()].sort((a, b) => b.n - a.n)[0]!;
  return { accountId: best.h.accountId, partyId: best.h.partyId ?? null, taxRateId: best.h.taxRateId ?? null, confidence: best.n / hits.length, seen: hits.length };
}
