// G1 data: page JSON shape + limits (README "Page schema"). Usage: node validate_data.mjs <slug|dir|file>
import fs from "node:fs";
import path from "node:path";
import { loadPage, finish, words, comparisonOf, readerText } from "./lib.mjs";

const pg = loadPage(process.argv[2]);
const d = pg.data, F = [], W = [];
const need = (cond, msg) => { if (!cond) F.push(msg); };
const isStr = (s) => typeof s === "string" && s.trim().length > 0;
const isRefs = (r) => Array.isArray(r) && r.every((x) => /^(c:[a-z0-9-]+:[a-z0-9-]+:[a-z0-9-]+|one:OF-[a-z0-9-]+-\d{2})$/.test(x));
const twr = (o, p, { nonEmpty = true } = {}) => { need(o && isStr(o.text), `${p}.text missing`); need(o && isRefs(o.refs), `${p}.refs bad`); if (nonEmpty) need(o?.refs?.length > 0, `${p} has no refs`); };
const wc = (s) => words(s).length;
const KINDS = ["text", "yes", "partial", "no", "price", "number", "not_stated"];

function cell(c, p, product) {
  if (!c) return F.push(`${p} missing`);
  need(isStr(c.value), `${p}.value empty`);
  need(KINDS.includes(c.kind), `${p}.kind bad (${c.kind})`);
  need(isRefs(c.refs) && c.refs.length > 0, `${p} needs at least one ref`);
  if (product === "one") need(c.refs.every((r) => r.startsWith("one:")), `${p}: One cell must use one: refs only`);
  else if (product === "spreadsheet") { /* editorial row: may carry no c: refs only if kind not_stated/text and refs given */ }
  else need(c.refs.some((r) => r.startsWith("c:")), `${p}: competitor cell needs a c: ref`);
  if (c.kind === "not_stated") need(/^not stated/i.test(c.value) || /^none stated/i.test(c.value), `${p}: not_stated cell must read "Not stated by vendor"`);
  if (c.status === "unverified") need(/^\d{4}-\d{2}-\d{2}$/.test(c.checkedOn || ""), `${p}: unverified cell needs checkedOn`);
}

// meta
const m = d.meta || {};
need(isStr(m.slug), "meta.slug missing");
need(isStr(m.title) && m.title.length <= 60, `meta.title length ${m.title?.length} > 60`);
need(isStr(m.description) && m.description.length >= 120 && m.description.length <= 155, `meta.description length ${m.description?.length} not 120-155`);
const h1 = (d.kind === "landing" || d.kind === "niche") ? d.hero?.h1 : m.h1;
need(isStr(h1) && wc(h1) >= 4 && wc(h1) <= 12, `H1 words ${wc(h1 || "")} not 4-12`);
if (d.kind === "landing" || d.kind === "niche") need(m.h1 === d.hero?.h1, "meta.h1 must equal hero.h1");
need(m.keywords && isStr(m.keywords.primary) && Array.isArray(m.keywords.secondary), "meta.keywords bad");
need(/^\d{4}-\d{2}-\d{2}$/.test(m.lastReviewed || ""), "meta.lastReviewed not YYYY-MM-DD");
need(m.author && isStr(m.author.name), "meta.author missing");
need(m.reviewer === null || (m.reviewer && m.reviewer.type === "Person"), "meta.reviewer must be null or a Person");
need(isStr(m.canonicalPath) && m.canonicalPath.startsWith("/"), "meta.canonicalPath bad");
need(m.publish === false, "meta.publish must be false until the maintainer approves publishing");
if (m.keywords?.primary && m.title) need(m.title.toLowerCase().includes(m.keywords.primary.toLowerCase().split(" ").slice(-1)[0]) , "primary keyword's head word not in title");

function comparison(c, prefix, isArticle, { reviewMin = 150, reviewMax = 250, freePlansRequired = true, maxSoft = 8 } = {}) {
  const P = prefix;
  need(Array.isArray(c.products), `${P}products missing`);
  const prods = c.products || [];
  const soft = prods.filter((p) => p.id !== "spreadsheet");
  need(soft.length >= 3 && soft.length <= maxSoft, `${P}products: ${soft.length} software products, need 3-${maxSoft}`);
  need(prods.filter((p) => p.isOurs).length === 1 && prods.find((p) => p.isOurs)?.id === "one", `${P}exactly one product isOurs, and it is "one"`);
  if (soft[0]?.id === "one" && !c.oneFirstReason) F.push(`${P}One listed first without oneFirstReason (reason required)`);
  const ids = new Set();
  prods.forEach((p, i) => {
    const q = `${P}products[${i}](${p.id})`;
    need(/^[a-z0-9-]+$/.test(p.id || ""), `${q}.id not kebab-case`); need(!ids.has(p.id), `${q} duplicate id`); ids.add(p.id);
    need(isStr(p.name), `${q}.name missing`);
    if (p.id !== "spreadsheet" && p.id !== "one") need(isStr(p.url) && /^https:\/\//.test(p.url), `${q}.url must be the vendor's https page`);
    if (p.id === "one") need(p.url === null || p.url?.startsWith("/"), `${q}.url for One must be null or an internal path`);
    twr(p.bestFor, `${q}.bestFor`);
    if (p.id !== "spreadsheet") {
      const fp = p.freePlan || {};
      for (const k of ["model", "users", "records", "included", "notIncluded", "timeLimit", "selfHost"]) cell(fp[k], `${q}.freePlan.${k}`, p.id);
      need(isStr(fp.recordsLabel), `${q}.freePlan.recordsLabel missing`);
      if (fp.model && /trial/i.test(fp.model.value)) need(!/^free plan/i.test(fp.model.value), `${q}: a trial is never called a free plan`);
    }
    need(Array.isArray(p.strengths) && p.strengths.length >= 2 && p.strengths.length <= 4, `${q}.strengths need 2-4`);
    (p.strengths || []).forEach((s, j) => twr(s, `${q}.strengths[${j}]`));
    need(Array.isArray(p.shortfalls) && p.shortfalls.length >= 1 && p.shortfalls.length <= 4, `${q}.shortfalls need 1-4`);
    (p.shortfalls || []).forEach((s, j) => twr(s, `${q}.shortfalls[${j}]`));
    if (p.paidNote !== null && p.paidNote !== undefined) twr(p.paidNote, `${q}.paidNote`);
    const rw = (p.review || []).map((b) => b.text || (b.items || []).map((x) => x.text).join(" ")).join(" ");
    const n = wc(rw);
    if (p.id !== "spreadsheet") need(n >= reviewMin && n <= reviewMax, `${q}.review ${n} words, need ${reviewMin}-${reviewMax}`);
    if (p.id === "one") for (const k of ["bestFor"]) need(p[k].refs.every((r) => r.startsWith("one:")), `${q}.${k}: One text uses one: refs only`);
  });
  if (freePlansRequired) need(Array.isArray(c.tables) && c.tables.some((t) => t.id === "free-plans"), `${P}tables: "free-plans" table required`);
  else need(Array.isArray(c.tables) && c.tables.length >= 1, `${P}tables: at least one table`);
  (c.tables || []).forEach((t, i) => {
    const q = `${P}tables[${i}](${t.id})`;
    need(isStr(t.caption), `${q}.caption missing`);
    need(Array.isArray(t.columns) && t.columns.length >= 1 && t.columns.length <= 6, `${q}: 1-6 columns`);
    const order = (t.rows || []).map((r) => r.product);
    need(JSON.stringify(order) === JSON.stringify(prods.map((p) => p.id).filter((x) => order.includes(x))), `${q}: rows not in product order`);
    need(soft.every((p) => order.includes(p.id)), `${q}: every software product needs a row`);
    (t.rows || []).forEach((r) => { for (const col of t.columns || []) cell(r.cells?.[col.id], `${q}.${r.product}.${col.id}`, r.product); });
  });
  need(Array.isArray(c.decision) && c.decision.length >= 3 && c.decision.length <= 6, `${P}decision needs 3-6 lines`);
  (c.decision || []).forEach((x, i) => { need(isStr(x.situation), `${P}decision[${i}].situation`); need(ids.has(x.pick), `${P}decision[${i}].pick unknown product`); twr(x.because, `${P}decision[${i}].because`); });
  need(isStr(c.cannotTell), `${P}cannotTell missing`); need(isStr(c.method), `${P}method missing`);
  need(/^\d{4}-\d{2}-\d{2}$/.test(c.pricesChecked || m.pricesChecked || ""), `${P}pricesChecked missing`);
  need(c.sources && typeof c.sources === "object", `${P}sources map missing`);
  const others = [...(isArticle ? (d.quickPicks || []).map((x) => x.product) : []), ...(c.decision || []).map((x) => x.pick)];
  need(others.some((x) => x !== "one" && x !== "spreadsheet"), `${P}no pick or decision line names a product other than One (reason required)`);
  return { prods, ids };
}

let bodyWords = 0;
if (d.kind === "comparison") {
  need(["best_free", "alternatives"].includes(d.format), "format bad");
  if (d.format === "alternatives") need(isStr(d.alternativesTo), "alternativesTo required");
  need(d.disclosure === "shared", "disclosure must be \"shared\"");
  twr(d.verdict, "verdict");
  need(Array.isArray(d.quickPicks) && d.quickPicks.length === 3, "quickPicks must be exactly 3");
  const { ids } = comparison(d, "", true);
  (d.quickPicks || []).forEach((x, i) => { need(isStr(x.need), `quickPicks[${i}].need`); need(ids.has(x.product), `quickPicks[${i}].product unknown`); twr(x.why, `quickPicks[${i}].why`); });
  need(Array.isArray(d.sections), "sections missing");
  if (d.format === "alternatives") need((d.sections || []).some((s) => /leave|leaving|switch|why people/i.test(s.h2 + s.id)), "alternatives page needs a section on why people leave");
  // body prose: verdict, picks, sections, reviews, decision, cannotTell, method (tables, FAQ, sources excluded)
  const prose = [d.verdict?.text, ...(d.quickPicks || []).map((x) => x.why?.text),
    ...(d.sections || []).flatMap((s) => s.blocks.map((b) => b.text || (b.items || []).map((x) => x.text).join(" "))),
    ...(d.products || []).flatMap((p) => (p.review || []).map((b) => b.text || "")),
    ...(d.decision || []).map((x) => `${x.situation} ${x.because?.text}`), d.cannotTell, d.method].join(" ");
  bodyWords = wc(prose);
  need(bodyWords >= 900 && bodyWords <= 2000, `body prose ${bodyWords} words, need 900-2000`);
  need(Array.isArray(d.schema?.itemList), "schema.itemList required on articles");
} else if (d.kind === "landing") {
  need(isStr(d.hero?.sub) && d.hero.sub.length <= 150, `hero.sub length ${d.hero?.sub?.length} > 150`);
  need(d.whatItDoes && isStr(d.whatItDoes.h2) && d.whatItDoes.blocks?.length, "whatItDoes section missing");
  need(Array.isArray(d.inOne) && d.inOne.length >= 3 && d.inOne.length <= 6, "inOne needs 3-6 items");
  (d.inOne || []).forEach((x, i) => { need(isStr(x.h) && isStr(x.p), `inOne[${i}] text`); need(isRefs(x.refs) && x.refs.length && x.refs.every((r) => r.startsWith("one:")), `inOne[${i}] needs one: refs only`); need(isStr(x.screenshot?.file) && isStr(x.screenshot?.alt), `inOne[${i}].screenshot`); });
  need(Array.isArray(d.limits) && d.limits.length >= 2, "limits need >= 2");
  (d.limits || []).forEach((x, i) => twr(x, `limits[${i}]`));
  need(d.howFreeWorks === "shared", "howFreeWorks must be \"shared\"");
  need(Array.isArray(d.forWho) && d.forWho.length >= 2 && d.forWho.length <= 4, "forWho needs 2-4");
  need(Array.isArray(d.notFor) && d.notFor.length >= 1 && d.notFor.length <= 3, "notFor needs 1-3");
  (d.notFor || []).forEach((x, i) => twr(x, `notFor[${i}]`, { nonEmpty: false }));
  if (d.comparison) { need(d.comparison.disclosure === "shared", "comparison.disclosure must be \"shared\" (disclosure above the first table)"); comparison(d.comparison, "comparison.", false); }
  need(d.related && "comparison" in d.related && Array.isArray(d.related.landings), "related missing");
  need(d.schema && !("itemList" in d.schema), "landing schema has no itemList");
  const own = [d.hero?.sub, ...(d.whatItDoes?.blocks || []).map((b) => b.text || (b.items || []).map((x) => x.text).join(" ")),
    ...(d.inOne || []).flatMap((x) => [x.h, x.p]), ...(d.limits || []).map((x) => x.text), ...(d.forWho || []), ...(d.notFor || []).map((x) => x.text),
    ...(d.faq || []).flatMap((f) => [f.q, f.a]), ...(d.comparison?.products || []).flatMap((p) => (p.review || []).map((b) => b.text || "")),
    ...(d.comparison?.decision || []).map((x) => `${x.situation} ${x.because?.text}`)].join(" ");
  bodyWords = wc(own);
  need(bodyWords >= 400, `own copy ${bodyWords} words < 400`);
} else if (d.kind === "niche") {
  // audience-specific page ("<solution> for <audience>"): own problems, set-up steps and honest gaps.
  need(d.niche && isStr(d.niche.id) && isStr(d.niche.name) && isStr(d.niche.plural), "niche {id,name,plural} missing");
  need(d.solution && isStr(d.solution.category) && isStr(d.solution.genericPath), "solution {category, genericPath} missing");
  need(isStr(d.hero?.sub) && d.hero.sub.length <= 150 && !/\d/.test(d.hero.sub), `hero.sub must be <= 150 chars, no numbers`);
  need(d.howTheyWork && isStr(d.howTheyWork.h2) && d.howTheyWork.blocks?.length, "howTheyWork section missing");
  need(Array.isArray(d.problems) && d.problems.length >= 3 && d.problems.length <= 5, "problems need 3-5");
  (d.problems || []).forEach((x, i) => twr(x, `problems[${i}]`, { nonEmpty: false }));
  need(Array.isArray(d.setUpInOne) && d.setUpInOne.length >= 3 && d.setUpInOne.length <= 6, "setUpInOne needs 3-6");
  (d.setUpInOne || []).forEach((x, i) => { need(isStr(x.h) && isStr(x.p), `setUpInOne[${i}] text`); need(isRefs(x.refs) && x.refs.length && x.refs.every((r) => r.startsWith("one:")), `setUpInOne[${i}] needs one: refs only`); });
  need(Array.isArray(d.lacks) && d.lacks.length >= 2, "lacks need >= 2");
  (d.lacks || []).forEach((x, i) => { twr(x, `lacks[${i}]`); need((x.refs || []).some((r) => r.startsWith("one:")), `lacks[${i}] needs a one: ref`); });
  need(d.howFreeWorks === "shared", "howFreeWorks must be \"shared\"");
  need(d.comparison && d.comparison.disclosure === "shared", "comparison with disclosure \"shared\" required");
  if (d.comparison) comparison(d.comparison, "comparison.", false, { reviewMin: 100, reviewMax: 180, freePlansRequired: false, maxSoft: 7 });
  need(Array.isArray(d.faq) && d.faq.length >= 3 && d.faq.length <= 5, "niche faq needs 3-5");
  need(d.related && "genericPage" in d.related && Array.isArray(d.related.sameNiche) && Array.isArray(d.related.sameSolution), "related {genericPage, nicheHub, sameNiche, sameSolution} missing");
  need(Number.isInteger(d.wave) && d.wave >= 1, "wave must be an integer >= 1");
  const own = [d.hero?.sub, ...(d.howTheyWork?.blocks || []).map((b) => b.text || (b.items || []).map((x) => x.text).join(" ")),
    ...(d.problems || []).map((x) => x.text), ...(d.setUpInOne || []).flatMap((x) => [x.h, x.p]), ...(d.lacks || []).map((x) => x.text),
    ...(d.faq || []).flatMap((f) => [f.q, f.a]), ...(d.comparison?.products || []).flatMap((p) => (p.review || []).map((b) => b.text || "")),
    ...(d.comparison?.decision || []).map((x) => `${x.situation} ${x.because?.text}`)].join(" ");
  bodyWords = wc(own);
  need(bodyWords >= 600, `niche own copy ${bodyWords} words < 600`);
} else if (d.kind === "niche_hub") {
  need(d.niche && isStr(d.niche.id), "niche missing");
  need(d.intro && isStr(d.intro.h2) && d.intro.blocks?.length, "intro section missing");
  need(Array.isArray(d.pages) && d.pages.length >= 2, "hub needs >= 2 pages");
  (d.pages || []).forEach((x, i) => { need(isStr(x.path) && x.path.startsWith(`/for/${d.niche?.id}/`), `pages[${i}].path must be /for/${d.niche?.id}/<solution>`); twr(x.fits, `pages[${i}].fits`); twr(x.doesNot, `pages[${i}].doesNot`); });
} else F.push(`unknown kind ${d.kind}`);

if (d.kind !== "niche_hub") need(Array.isArray(d.faq) && d.faq.length >= 3 && d.faq.length <= 6, `faq needs 3-6 (has ${d.faq?.length})`);
(d.faq || []).forEach((f, i) => { need(isStr(f.q) && isStr(f.a), `faq[${i}] text`); need(isRefs(f.refs), `faq[${i}].refs bad`); need(["people_also_ask", "editorial"].includes(f.origin), `faq[${i}].origin bad`); });
const isN = d.kind === "niche" || d.kind === "niche_hub";
if (d.kind !== "niche_hub") need(Array.isArray(d.internalLinks), "internalLinks missing");
if (!isN) need(Array.isArray(d.changelog) && d.changelog.length >= 1, "changelog needs a first entry");
need(d.schema && (isN || Array.isArray(d.schema.breadcrumb)) && typeof d.schema.faqPage === "boolean", "schema hints bad");
// screenshots (blocks)
const shots = JSON.stringify(d).match(/"file":"([^"]+)"/g) || [];
if (!readerText(d).length) F.push("no reader text found");
finish("G1_data", pg.slug, F, W, { kind: d.kind, body_words: bodyWords, screenshots: shots.length }, pg.dir);
