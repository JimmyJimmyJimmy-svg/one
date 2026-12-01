// G6 numbers (README "Gates"): every digit, $, % or number word in reader text must appear in the quote
// (c: rows: quoted_text + value) or fact line (one: refs) of the refs attached to that text. Usage:
//   node numbers_gate.mjs <slug|dir|file>
// Allowed without refs: the count of products on the page (titles like "7 free CRMs compared"), years equal to the
// meta dates, and list ordinals are not used (no "Top 10").
import path from "node:path";
import { loadPage, readJsonl, loadOneFacts, readerText, comparisonOf, fold, finish } from "./lib.mjs";

const pg = loadPage(process.argv[2]);
const d = pg.data, F = [], W = [];
const rows = new Map(readJsonl(path.join(pg.dir, "sources.jsonl")).map((r) => [r.claim_id, r]));
const facts = loadOneFacts();
const WORDS = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, fifty: 50, hundred: 100, thousand: 1000, million: 1e6, dozen: 12, half: 0.5 };
const cmp = comparisonOf(pg);
const nProducts = (cmp?.products || []).filter((p) => p.id !== "spreadsheet").length;
const years = new Set([d.meta?.lastReviewed, d.meta?.pricesChecked, cmp?.pricesChecked].filter(Boolean).map((x) => x.slice(0, 4)));
const norm = (s) => fold(s).replace(/(\d),(\d{3})/g, "$1$2");
const has = (hay, n) => new RegExp(`(?<![\\d.])${String(n).replace(".", "\\.")}(?![\\d])`).test(hay);
const tokens = (t) => {
  const out = [];
  for (const m of norm(t).matchAll(/\$?\d+(\.\d+)?\s?(k|K|M)?%?/g)) out.push({ raw: m[0], n: m[0].replace(/[$%\s]/g, "").replace(/[kKM]$/, "") , suffix: (m[0].match(/[kKM]$/) || [""])[0] });
  for (const m of t.matchAll(/\b(two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|fifty|hundred|thousand|million|dozen|half)\b/gi)) out.push({ raw: m[0], n: String(WORDS[m[0].toLowerCase()]), word: m[0].toLowerCase() });
  return out;
};
let checked = 0;
// a decision line's situation / a quick pick's need is traced by the same line's because / why refs
const sibling = (p) => { const m = p.match(/^(comparison\.)?(decision|quickPicks)\[(\d+)\]\.(situation|need)$/); if (!m) return null;
  const arr = m[2] === "decision" ? (cmp?.decision || []) : (d.quickPicks || []); const x = arr[+m[3]]; return (m[2] === "decision" ? x?.because?.refs : x?.why?.refs) || []; };
// Product names are not numbers: strip the page's product names and letter-glued tokens (Bitrix24) before counting.
const NAMES = (cmp?.products || []).map((p) => p.name).filter((n) => /\d/.test(n || "")).sort((a, b) => b.length - a.length);
const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const stripNames = (t) => NAMES.reduce((acc, n) => acc.replace(new RegExp(esc(n), "gi"), " "), t).replace(/\b[A-Za-z]+\d+[A-Za-z0-9]*\b/g, " ");
for (const it0 of readerText(d)) {
  const sib = sibling(it0.path); const it = sib ? { ...it0, refs: sib } : it0;
  const tks = tokens(stripNames(it.text));
  if (!tks.length) continue;
  const hay = (it.refs || []).map((r) => r.startsWith("c:") ? `${rows.get(r)?.quoted_text ?? ""} ${rows.get(r)?.value ?? ""}` : (facts.get(r.slice(4))?.text ?? "")).map(norm).join(" \n ");
  const hayWords = hay.toLowerCase();
  for (const tk of tks) {
    checked++;
    if (/^meta\.(title|description|h1)$|^hero\.h1$/.test(it.path) && +tk.n === nProducts) continue;
    if (years.has(tk.n) && /method|cannotTell|changelog/.test(it.path)) continue;
    if (/(^|\.)sources\[/.test(it.path)) continue;
    // method/cannotTell may describe our own process ("4 of the 9 results could not be read"): not a vendor fact
    if (/(^|\.)(method|cannotTell)$/.test(it.path) && new RegExp(`\\b${tk.n} of (the )?\\d+ (search )?results\\b|\\b\\d+ of (the )?${tk.n} (search )?results\\b`).test(it.text)) continue; // source labels may carry the vendor's page name
    const ok = has(hay, tk.n) || (tk.word && hayWords.includes(tk.word)) || (tk.suffix && has(hay, String(+tk.n * (tk.suffix.toLowerCase() === "k" ? 1000 : 1e6))));
    if (!ok) F.push(`${it.path}: "${tk.raw}" not in the quotes/fact lines of its refs [${(it.refs || []).join(", ") || "no refs"}]: "${it.text.slice(0, 90)}"`);
  }
}
finish("G6_numbers", pg.slug, F, W, { number_tokens_checked: checked }, pg.dir);
