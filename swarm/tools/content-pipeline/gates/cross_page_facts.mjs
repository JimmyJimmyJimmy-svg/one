// G17 cross-page consistency (added after a review found one vendor's time limit stated two different ways on two
// pages). For every vendor that appears on 2+ pages, compares the
// free-plan card fields (model, users, records, timeLimit, selfHost) and reports any field whose value differs.
// Exit 1 on a differing field unless it is listed in content/verification/cross_page_allow.json with a reason.
// Usage: node cross_page_facts.mjs [--self <slug>]
//   --self: only fields where <slug> disagrees with a HANDED-OFF page count (parallel authors align to what already
//   shipped; the parent's run without --self is binding across all pages). Covers landings, articles, niche pages.
import fs from "node:fs";
import path from "node:path";
import { allPages, handedOff, selfMode, CONTENT } from "./lib.mjs";
const SELF = selfMode(process.argv.slice(2));
const pages = allPages({ includeHubs: false }).filter((pg) => !SELF || pg.data.meta?.slug === SELF || handedOff(pg.dir)).map((pg) => [pg.data.meta?.slug, pg.data]);
const allowF = path.join(CONTENT, "verification/cross_page_allow.json");
const allow = fs.existsSync(allowF) ? JSON.parse(fs.readFileSync(allowF, "utf8")) : [];
const by = {};
for (const [slug, d] of pages) for (const pr of (d.products || d.comparison?.products || [])) {
  if (!pr.freePlan || pr.id === "one") continue;
  for (const k of ["model", "users", "records", "timeLimit", "selfHost"]) {
    const v = pr.freePlan[k]?.value; if (v == null) continue;
    ((by[`${pr.id}.${k}`] ??= [])).push([slug, v]);
  }
}
const F = [];
for (const [key, list] of Object.entries(by)) {
  if (SELF && !list.some(([s]) => s === SELF)) continue;
  const vals = new Set(list.map((x) => x[1].trim().toLowerCase()));
  if (list.length > 1 && vals.size > 1 && !allow.some((a) => a.key === key)) F.push(`${key}: ${list.map(([s, v]) => `${s}="${v}"`).join(" | ")}`);
}
for (const f of F) console.log(`FAIL G17_cross_page ${f}`);
console.log(`G17_cross_page${SELF ? ` --self ${SELF}` : ""} pages=${pages.length} shared_fields=${Object.values(by).filter((l) => l.length > 1).length} -> ${F.length ? "FAIL" : "PASS"}`);
process.exit(F.length ? 1 : 0);
