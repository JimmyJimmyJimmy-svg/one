// G5b re-open (stages 5 and 10): re-fetch every distinct URL in a page's sources.jsonl into
// <page-dir>/recheck/<UTC>/ and report, per claim, whether the quote is still found (visible or hidden text).
// Evidence for the independent checker only; the checker writes verdicts. Usage:
//   node recheck.mjs <page-dir> [--class price,free_limit] [--out <dir>]
//   --class limits to due freshness classes. --out writes the fresh copies + recheck.json under <dir>/<UTC>/ instead of
//   <page-dir>/recheck/<UTC>/ (a reviewer uses $ONE_WORK/reviews/<UTC>_<slug>/evidence and never writes into the page folder).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readJsonl, fold } from "./gates/lib.mjs";

const [dir, ...rest] = process.argv.slice(2);
const classes = rest.includes("--class") ? rest[rest.indexOf("--class") + 1].split(",") : null;
const rows = readJsonl(path.join(dir, "sources.jsonl")).filter((r) => !classes || classes.includes(r.freshness_class));
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const out = rest.includes("--out") ? path.join(path.resolve(rest[rest.indexOf("--out") + 1]), stamp) : path.join(dir, "recheck", stamp);
fs.mkdirSync(out, { recursive: true });
const byUrl = new Map();
for (const r of rows) { if (!byUrl.has(r.url)) byUrl.set(r.url, []); byUrl.get(r.url).push(r); }
const results = [];
for (const [url, rs] of byUrl) {
  let meta = null;
  try { meta = JSON.parse(execFileSync("node", [path.join(path.dirname(new URL(import.meta.url).pathname), "archive_source.mjs"), out, url, "--expand"], { encoding: "utf8", timeout: 240000 }).trim().split("\n").pop()); }
  catch (e) { try { meta = JSON.parse(String(e.stdout || "").trim().split("\n").pop()); } catch { meta = { error: String(e.message).slice(0, 200) }; } }
  const txt = meta?.archive ? fs.readFileSync(path.join(out, meta.archive.text), "utf8") : "";
  const all = meta?.archive ? fs.readFileSync(path.join(out, meta.archive.text.replace("page.txt", "page_all.txt")), "utf8") : "";
  for (const r of rs) {
    // quoted_text_alt: other verbatim forms of the same quote when the vendor serves more than one page layout.
    const qs = [r.quoted_text, ...(r.quoted_text_alt || [])].map(fold);
    results.push({ claim_id: r.claim_id, url, reachable: !!meta?.archive && !meta.blocked, status: meta?.status ?? null,
      quote_found: qs.some((q) => fold(txt).includes(q)) ? "visible" : qs.some((q) => fold(all).includes(q)) ? "hidden" : "no",
      fresh_archive: meta?.archive ? path.join(out, meta.archive.text) : null, fresh_sha256: meta?.archive?.sha256 ?? null,
      same_as_original: meta?.archive?.sha256 === r.archive?.sha256 });
  }
  console.log(`${url} -> ${meta?.archive ? meta.status : "ERROR"}`);
}
fs.writeFileSync(path.join(out, "recheck.json"), JSON.stringify({ at_utc: new Date().toISOString(), results }, null, 1));
const miss = results.filter((r) => r.quote_found === "no" || !r.reachable).length;
console.log(`recheck: ${results.length} claims, ${byUrl.size} urls, ${miss} not found/unreachable -> ${path.join(out, "recheck.json")}`);
