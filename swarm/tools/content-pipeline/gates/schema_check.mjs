// G13 schema on rendered HTML: JSON-LD parses; only Article, BreadcrumbList, ItemList, FAQPage,
// Organization, WebSite (+ their parts); no Review / AggregateRating / Product; FAQPage text equals the visible FAQ
// in the page JSON when given. Usage: node schema_check.mjs <file.html> [<slug|page json>]
import fs from "node:fs";
import { loadPage, ws, finish } from "./lib.mjs";

const [htmlFile, pageArg] = process.argv.slice(2);
const html = fs.readFileSync(htmlFile, "utf8");
const F = [], W = [];
const ALLOWED = new Set(["Article", "BreadcrumbList", "ListItem", "ItemList", "FAQPage", "Question", "Answer", "Organization", "WebSite", "WebPage", "ImageObject", "SearchAction", "EntryPoint", "SoftwareApplication_DISALLOWED"]);
const types = [];
const blocks = [...html.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
if (!blocks.length) F.push("no JSON-LD found");
const walk = (n) => { if (!n || typeof n !== "object") return; if (Array.isArray(n)) return n.forEach(walk); if (n["@type"]) [].concat(n["@type"]).forEach((t) => types.push(t)); Object.values(n).forEach(walk); };
const parsed = [];
for (const b of blocks) { try { const j = JSON.parse(b); parsed.push(j); walk(j); } catch (e) { F.push(`JSON-LD does not parse: ${e.message}`); } }
for (const t of types) if (!ALLOWED.has(t) || t.endsWith("_DISALLOWED")) F.push(`schema type not allowed: ${t}`);
if (/"(Review|AggregateRating|Product|Offer|Rating)"/.test(blocks.join(" "))) F.push("Review/AggregateRating/Product/Offer markup present");
let slug = htmlFile;
if (pageArg) {
  const pg = loadPage(pageArg); slug = pg.slug;
  const faq = [];
  const find = (n) => { if (!n || typeof n !== "object") return; if (Array.isArray(n)) return n.forEach(find); if (n["@type"] === "FAQPage") faq.push(...(n.mainEntity || [])); Object.values(n).forEach(find); };
  parsed.forEach(find);
  if (pg.data.schema?.faqPage) {
    const want = (pg.data.faq || []).map((f) => [ws(f.q), ws(f.a)]);
    const got = faq.map((q) => [ws(q.name), ws(q.acceptedAnswer?.text)]);
    if (JSON.stringify(want) !== JSON.stringify(got)) F.push(`FAQPage text differs from the visible FAQ (want ${want.length}, got ${got.length})`);
  } else if (faq.length) F.push("FAQPage emitted but schema.faqPage is false");
}
finish("G13_schema", slug, F, W, { types: [...new Set(types)] }, null);
