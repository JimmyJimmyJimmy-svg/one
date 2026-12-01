// Negative controls (F-CT-15: a gate that cannot fail is not a gate). Builds a valid fictional page (reserved example
// domains, fictional products), checks every gate PASSES on it, then applies one defect per gate and checks that gate
// FAILS. Offline, no browser. Usage: node fixtures/run_fixtures.mjs
// Writes only under FIXTURE_DIR (default <os tmpdir>/one_fixtures); never touches real content.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { sha256 } from "../gates/lib.mjs";

const G = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "gates");
const ROOT = process.env.FIXTURE_DIR || path.join(os.tmpdir(), "one_fixtures");
const SHOTS = ["crm__pipeline-board__populated__1440__light.png", "crm__contact-detail__populated__1440__light.png", "crm__reports-12-months__populated__1440__light.png"];
const facts = `# fixture facts\n- \`OF-plan-01\` One is completely free: every feature except AI features.\n- \`OF-ai-01\` AI features are paid.\n- \`OF-crm-01\` Deal pipeline as a board by stage. [crm__pipeline-board__populated__1440__light.png]\n- \`OF-crm-02\` Contacts with notes and tasks. [crm__contact-detail__populated__1440__light.png]\n- \`OF-crm-03\` Reports by month. [crm__reports-12-months__populated__1440__light.png]\n- \`OF-crm-04\` UNKNOWN — ask the core role.\n`;
const WORDS = "amber basil cedar delta ember fable garnet harbor indigo juniper kestrel lumen meadow nimbus opal prairie quartz raven sable thistle umber violet willow yarrow zephyr acorn birch clover dune fern glade heath iris jasper kelp lark moss nectar orchid pine quill reed sage tansy vale wren".split(" ");
let seed = 7; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const prose = (n, tag) => Array.from({ length: n }, (_, i) => (i % 9 === 0 ? tag : WORDS[Math.floor(rnd() * WORDS.length)])).join(" ") + ".";
function build(dir, slug, vn = 0) {
  const variant = "abcdefgh"[vn];
  const pdir = path.join(dir, "landings", slug); fs.mkdirSync(path.join(pdir, "archive"), { recursive: true });
  const rows = [];
  const mk = (product, key, quote, value, cls = "free_limit") => {
    const text = `Pricing page for ${product}. ${quote} Other text here.`;
    const h = sha256(text); const rel = `archive/${h.slice(0, 8)}`; fs.mkdirSync(path.join(pdir, rel), { recursive: true });
    fs.writeFileSync(path.join(pdir, rel, "page.txt"), text); fs.writeFileSync(path.join(pdir, rel, "page.html"), `<p>${text}</p>`);
    const id = `c:${slug}:${product}:${key}`;
    rows.push({ claim_id: id, product, claim: `${product} ${key}.`, value, url: `https://${product}.example.com/pricing`, retrieved_at: "2026-11-29T12:00:00Z", quoted_text: quote, source_type: "official_pricing", shown_as_of: null, archive: { html: `${rel}/page.html`, text: `${rel}/page.txt`, png: `${rel}/page.png`, sha256: h }, researcher_session: "fixture-researcher", freshness_class: cls, used_in: [], checker: { session: "fixture-checker", checked_at: new Date().toISOString(), verdict: "PASS", observed_quote: quote, fresh_archive_sha256: h, note: "" }, verdict_hint: null });
    return id;
  };
  const prods = ["alphacrm", "betacrm"].map((p) => ({ p, users: mk(p, "free-users", `Free plan for up to ${p === "alphacrm" ? 2 : 3} users.`, `${p === "alphacrm" ? 2 : 3} users`), plan: mk(p, "free-plan", "A free plan is available forever.", "Free plan", "feature"), price: mk(p, "price", `Paid plans start at $${p === "alphacrm" ? 15 : 12} per user per month.`, null, "price") }));
  const cell = (value, kind, refs) => ({ value, kind, refs });
  const fpC = (x) => ({ model: cell("Free plan", "text", [x.plan]), users: cell(x.p === "alphacrm" ? "2 users" : "3 users", "number", [x.users]), records: cell("Not stated by vendor", "not_stated", [x.plan]), recordsLabel: "Contacts", included: cell("Contacts and deals", "text", [x.plan]), notIncluded: cell("Paid add-ons", "text", [x.price]), timeLimit: cell("No time limit stated", "text", [x.plan]), selfHost: cell("No", "no", [x.plan]) });
  const fpO = () => { const r = ["one:OF-plan-01"]; return { model: cell("Free", "text", r), users: cell("Not limited by plan", "text", r), records: cell("Not limited by plan", "text", r), recordsLabel: "Contacts", included: cell("Every feature except AI", "text", r), notIncluded: cell("AI features (paid)", "text", ["one:OF-ai-01"]), timeLimit: cell("None", "text", r), selfHost: cell("Not yet", "no", r) }; };
  const card = (x) => ({ id: x.p, name: x.p === "alphacrm" ? "AlphaCRM" : "BetaCRM", isOurs: false, url: `https://${x.p}.example.com/pricing`, bestFor: { text: "A small team that wants a free start.", refs: [x.plan] }, freePlan: fpC(x), strengths: [{ text: "Has a free plan.", refs: [x.plan] }, { text: "Lists its user limit.", refs: [x.users] }], shortfalls: [{ text: "Paid add-ons cost extra.", refs: [x.price] }], paidNote: { text: `Paid plans start at $${x.p === "alphacrm" ? 15 : 12} per user per month.`, refs: [x.price] }, review: [{ type: "p", text: prose(170, `${x.p}v${variant}`), refs: [x.plan] }] });
  const one = { id: "one", name: "One", isOurs: true, url: null, bestFor: { text: "A team that wants the CRM free with every feature except AI.", refs: ["one:OF-plan-01"] }, freePlan: fpO(), strengths: [{ text: "Deal board by stage.", refs: ["one:OF-crm-01"] }, { text: "Contacts with notes.", refs: ["one:OF-crm-02"] }], shortfalls: [{ text: "AI features are paid.", refs: ["one:OF-ai-01"] }], paidNote: null, review: [{ type: "p", text: prose(170, `onev${variant}`), refs: ["one:OF-crm-01"] }] };
  const products = [card(prods[0]), card(prods[1]), one];
  const sources = Object.fromEntries(rows.map((r) => [r.claim_id, { product: r.product, url: r.url, label: `${r.product} pricing page`, retrievedAt: r.retrieved_at, sourceType: r.source_type }]));
  const table = { id: "free-plans", caption: "What each free plan includes", columns: [{ id: "users", label: "Users" }, { id: "notIncluded", label: "Not in the free plan" }], rows: products.map((p) => ({ product: p.id, cells: { users: p.freePlan.users, notIncluded: p.freePlan.notIncluded } })) };
  const land = {
    kind: "landing",
    meta: { slug, category: "crm", title: `Free CRM fixture page ${variant}`, description: `Fixture description number ${variant} for a free CRM landing page used only to test the gates; it is never published anywhere at all.`.slice(0, 150), h1: `Free CRM fixture page heading ${variant}`, keywords: { primary: `free crm fixture ${variant}`, secondary: [] }, lastReviewed: "2026-11-29", author: { name: "Example Team", type: "Organization" }, reviewer: null, canonicalPath: `/${slug}`, publish: false },
    hero: { h1: `Free CRM fixture page heading ${variant}`, sub: "A free CRM for small teams, every feature except AI." },
    whatItDoes: { id: "what", h2: `What a CRM does ${variant}`, blocks: [{ type: "p", text: prose(120, `what${variant}`), refs: [] }] },
    inOne: [1, 2, 3].map((n) => ({ h: `Feature ${"xyz"[n-1]} ${variant}`, p: prose(20, `in${"xyz"[n-1]}v${variant}`), refs: [`one:OF-crm-0${n}`], screenshot: { file: SHOTS[n - 1], alt: `Screen showing fixture feature ${"xyz"[n-1]} in detail` } })),
    limits: [{ text: "AI features are paid.", refs: ["one:OF-ai-01"] }, { text: `Limit ${variant}: support is by email only.`, refs: ["one:OF-plan-01"] }],
    howFreeWorks: "shared", forWho: ["Small teams", "Founders"], notFor: [{ text: "Teams that need a large app marketplace.", refs: [] }],
    faq: [1, 2, 3].map((n) => ({ q: `Fixture question ${"xyz"[n-1]} ${variant}?`, a: prose(25, `faq${"xyz"[n-1]}v${variant}`), refs: ["one:OF-plan-01"], origin: "editorial" })),
    comparison: { disclosure: "shared", products, tables: [table], decision: [{ situation: "Two people, simplest start", pick: "alphacrm", because: { text: "Its free plan covers 2 users.", refs: [prods[0].users] } }, { situation: "Three people", pick: "betacrm", because: { text: "Its free plan covers 3 users.", refs: [prods[1].users] } }, { situation: "Every feature without AI", pick: "one", because: { text: "Everything except AI is free.", refs: ["one:OF-plan-01"] } }], sources, cannotTell: "We read vendor pages on the dates shown; nothing was tested hands-on.", method: "We read each vendor's pricing page and saved a copy.", pricesChecked: "2026-11-29" },
    related: { comparison: null, landings: [] }, internalLinks: [], schema: { article: "Article", breadcrumb: [{ name: "Home", path: "/" }], faqPage: true }, changelog: [{ date: "2026-11-29", change: "First version." }],
  };
  fs.writeFileSync(path.join(pdir, "landing.json"), JSON.stringify(land, null, 1));
  fs.writeFileSync(path.join(pdir, "sources.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return pdir;
}
const run = (script, args, env) => { try { execFileSync("node", [path.join(G, script), ...args], { env: { ...process.env, ...env }, stdio: "pipe" }); return "PASS"; } catch (e) { return "FAIL"; } };
const GATES = [["source_log_check.mjs", ["--verdicts"]], ["validate_data.mjs", []], ["refs_check.mjs", ["--no-write"]], ["one_facts_check.mjs", []], ["numbers_gate.mjs", []], ["vocab_gate.mjs", []]];
const MUT = {
  "source_log_check.mjs": (d) => { const f = path.join(d, "sources.jsonl"); const r = fs.readFileSync(f, "utf8").replace("A free plan is available forever.", "A free plan is available for ever and ever."); fs.writeFileSync(f, r); },
  "validate_data.mjs": (d) => edit(d, (j) => { j.meta.title = "A title that is far too long for any search result to show in full"; }),
  "refs_check.mjs": (d) => edit(d, (j) => { j.comparison.products[0].strengths[0].refs = ["c:fixture-page:alphacrm:does-not-exist"]; }),
  "one_facts_check.mjs": (d) => edit(d, (j) => { j.limits.push({ text: "One will connect to online stores soon.", refs: [] }); }),
  "numbers_gate.mjs": (d) => edit(d, (j) => { j.comparison.products[0].paidNote.text = "Paid plans start at $99 per user per month."; }),
  "vocab_gate.mjs": (d) => edit(d, (j) => { j.hero.sub = "A seamless free CRM for small teams."; }),
};
function edit(d, fn) { const f = path.join(d, "landing.json"); const j = JSON.parse(fs.readFileSync(f, "utf8")); fn(j); fs.writeFileSync(f, JSON.stringify(j)); }
fs.rmSync(ROOT, { recursive: true, force: true });
const results = [];
const env = (b) => ({ CONTENT_DIR: b, ONE_FACTS: path.join(b, "FACTS.md"), ONE_SCREENSHOTS: path.join(b, "screenshots") });
const seedDir = (b) => { fs.mkdirSync(path.join(b, "screenshots"), { recursive: true }); fs.writeFileSync(path.join(b, "FACTS.md"), facts); for (const f of SHOTS) fs.writeFileSync(path.join(b, "screenshots", f), ""); };
const base = path.join(ROOT, "good"); seedDir(base);
const good = build(base, "fixture-page", 0); build(base, "fixture-other", 1);
for (const [g, extra] of GATES) results.push({ gate: g, case: "good", expect: "PASS", got: run(g, [good, ...extra], env(base)) });
results.push({ gate: "uniqueness.mjs", case: "good (2 distinct pages)", expect: "PASS", got: run("uniqueness.mjs", ["--out", path.join(ROOT, "u_good.json")], env(base)) });
for (const [g, extra] of GATES) {
  const b = path.join(ROOT, `bad_${g}`); seedDir(b);
  const d = build(b, "fixture-page", 0); MUT[g](d);
  results.push({ gate: g, case: "defect", expect: "FAIL", got: run(g, [d, ...extra], env(b)) });
}
{ // G5: checker session equals researcher
  const b = path.join(ROOT, "bad_g5"); seedDir(b);
  const d = build(b, "fixture-page", 0); const f = path.join(d, "sources.jsonl"); fs.writeFileSync(f, fs.readFileSync(f, "utf8").replaceAll("fixture-checker", "fixture-researcher"));
  results.push({ gate: "source_log_check.mjs --verdicts (G5)", case: "checker = researcher", expect: "FAIL", got: run("source_log_check.mjs", [d, "--verdicts"], env(b)) });
}
{ // G2 promo: an ended time-limited offer still in the log the page uses
  const b = path.join(ROOT, "bad_promo"); seedDir(b);
  const d = build(b, "fixture-page", 0); const f = path.join(d, "sources.jsonl");
  const rows = fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const r0 = rows.find((r) => r.freshness_class === "price"); r0.freshness_class = "promo"; r0.promo_ends = "2026-11-29";
  fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  results.push({ gate: "source_log_check.mjs (promo)", case: "promo past its end date", expect: "FAIL", got: run("source_log_check.mjs", [d], env(b)) });
}
{ // G9: a copied page
  const b = path.join(ROOT, "bad_g9"); seedDir(b);
  build(b, "fixture-page", 0); const d2 = build(b, "fixture-copy", 0);
  edit(d2, (j) => { j.meta.slug = "fixture-copy"; j.meta.title += " copy"; j.meta.h1 += " copy"; j.hero.h1 = j.meta.h1; j.meta.keywords.primary += " copy"; j.meta.description = j.meta.description.replace("Fixture", "Copied"); });
  results.push({ gate: "uniqueness.mjs", case: "near-copy page", expect: "FAIL", got: run("uniqueness.mjs", ["--out", path.join(ROOT, "u_bad.json")], env(b)) });
}
{ // G7: a team-internal word on the reader surface
  const b = path.join(ROOT, "bad_internal"); seedDir(b);
  const d = build(b, "fixture-page", 0); edit(d, (j) => { j.hero.sub = "A free CRM our sub-roots keep up to date."; });
  results.push({ gate: "vocab_gate.mjs (internal word)", case: "internal word", expect: "FAIL", got: run("vocab_gate.mjs", [d], env(b)) });
}
{ // G17: the same vendor fact answered two ways on two pages
  const b = path.join(ROOT, "bad_g17"); seedDir(b);
  build(b, "fixture-page", 0); const d2 = build(b, "fixture-other", 1);
  edit(d2, (j) => { j.comparison.products[0].freePlan.timeLimit.value = "None, if you log in every 60 days"; });
  results.push({ gate: "cross_page_facts.mjs", case: "two answers, one vendor", expect: "FAIL", got: run("cross_page_facts.mjs", [], env(b)) });
  results.push({ gate: "cross_page_facts.mjs", case: "good (same answers)", expect: "PASS", got: run("cross_page_facts.mjs", [], env(base)) });
}
{ // G10 links, offline mode (no fetching): referral parameter and image link in the page JSON or rendered HTML
  const b = path.join(ROOT, "bad_g10"); seedDir(b);
  const d = build(b, "fixture-page", 0); edit(d, (j) => { j.comparison.products[0].url = "https://alphacrm.example.com/pricing?ref=fixture"; });
  results.push({ gate: "link_check.mjs --offline (G10)", case: "good", expect: "PASS", got: run("link_check.mjs", [good, "--offline"], env(base)) });
  results.push({ gate: "link_check.mjs --offline (G10)", case: "referral parameter", expect: "FAIL", got: run("link_check.mjs", [d, "--offline"], env(b)) });
  const h = path.join(ROOT, "g10_logo.html"); fs.writeFileSync(h, `<a href="https://betacrm.example.com/logo.png">BetaCRM</a>`);
  results.push({ gate: "link_check.mjs --html --offline (G10)", case: "link to an image", expect: "FAIL", got: run("link_check.mjs", ["--html", h, "--offline"], env(base)) });
}
{ // G13 schema on rendered HTML: built from the good page's own FAQ, then three defects
  const j = JSON.parse(fs.readFileSync(path.join(good, "landing.json"), "utf8"));
  const faq = { "@context": "https://schema.org", "@type": "FAQPage", mainEntity: j.faq.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })) };
  const art = { "@context": "https://schema.org", "@type": "Article", headline: j.meta.h1 };
  const page = (...blocks) => `<html><head>${blocks.map((x) => `<script type="application/ld+json">${typeof x === "string" ? x : JSON.stringify(x)}</script>`).join("")}</head><body></body></html>`;
  const hf = (name, html) => { const f = path.join(ROOT, `g13_${name}.html`); fs.writeFileSync(f, html); return f; };
  const wrongFaq = { ...faq, mainEntity: faq.mainEntity.slice(1) };
  results.push({ gate: "schema_check.mjs (G13)", case: "good", expect: "PASS", got: run("schema_check.mjs", [hf("good", page(art, faq)), good], env(base)) });
  results.push({ gate: "schema_check.mjs (G13)", case: "rating markup", expect: "FAIL", got: run("schema_check.mjs", [hf("rating", page(art, faq, { "@context": "https://schema.org", "@type": "AggregateRating", ratingValue: "4" })), good], env(base)) });
  results.push({ gate: "schema_check.mjs (G13)", case: "JSON-LD does not parse", expect: "FAIL", got: run("schema_check.mjs", [hf("broken", page(art, faq, "{ not json")), good], env(base)) });
  results.push({ gate: "schema_check.mjs (G13)", case: "FAQ differs from page", expect: "FAIL", got: run("schema_check.mjs", [hf("faq", page(art, wrongFaq)), good], env(base)) });
}
let bad = 0;
for (const r of results) { const ok = r.got === r.expect; if (!ok) bad++; console.log(`${ok ? "ok  " : "BAD "} ${r.gate.padEnd(40)} ${r.case.padEnd(26)} expect ${r.expect} got ${r.got}`); }
fs.writeFileSync(path.join(ROOT, "fixtures_result.json"), JSON.stringify({ at_utc: new Date().toISOString(), results, bad }, null, 1));
console.log(bad ? `fixtures: ${bad} unexpected` : "fixtures: all gates pass the good page and fail their defect");
process.exit(bad ? 1 : 0);
