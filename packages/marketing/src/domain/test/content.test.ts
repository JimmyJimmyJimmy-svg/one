import { test } from "node:test";
import assert from "node:assert/strict";
import {
  defaultEmailBlock, defaultPageBlock, EMAIL_BLOCK_TYPES, moveBlock, PAGE_BLOCK_TYPES,
  validateEmailBlocks, validatePageBlocks, type PageBlock,
} from "../blocks.ts";
import { MissingComplianceInfoError, renderEmail, renderPage, renderPageParts, resolveTheme, textOn, trackableLinks, unsubscribeHeaders, type PageRenderInput } from "../render.ts";
import { normalizePath, publishCheck, robotsTxt, sitemapXml, validateSiteSlug } from "../sites.ts";
import { cleanSubmission, validateFormDef, type FormDef } from "../forms.ts";

const XSS = `<script>alert(1)</script>"'><img src=x onerror=alert(2)>`;

test("default blocks are valid drafts; page defaults except empty image/form are publishable", () => {
  for (const t of PAGE_BLOCK_TYPES) assert.deepEqual(validatePageBlocks([defaultPageBlock(t)]), [], t);
  for (const t of EMAIL_BLOCK_TYPES.filter((t) => t !== "image" && t !== "button")) {
    assert.deepEqual(validateEmailBlocks([defaultEmailBlock(t)]), [], t);
  }
  const pub = validatePageBlocks([defaultPageBlock("image"), defaultPageBlock("form")], { publish: true });
  assert.ok(pub.length >= 3, "empty image + empty form block are blocked at publish");
  assert.ok(validatePageBlocks([{ type: "html", html: "<b>" }]).length > 0, "no raw html block");
  assert.ok(validatePageBlocks([{ type: "cta", heading: "x", label: "Go", href: "javascript:alert(1)" }]).length > 0);
  assert.deepEqual(moveBlock(["a", "b", "c"], 0, 2), ["b", "c", "a"]);
  assert.deepEqual(moveBlock(["a", "b"], 0, 5), ["a", "b"]);
});

const form: FormDef & { submitLabel: string } = {
  id: "f1",
  fields: [
    { key: "name", label: "Name", type: "text", required: true },
    { key: "email", label: "Email", type: "email", required: true },
    { key: "phone", label: "Phone", type: "tel" },
    { key: "service", label: "Service", type: "select", options: ["Roofing", "Siding"] },
  ],
  consentLabel: "Send me occasional tips",
  submitLabel: "Get a quote",
};

function pageInput(blocks: PageBlock[], over: Partial<PageRenderInput> = {}): PageRenderInput {
  return {
    site: { name: `Acme ${XSS}`, slug: "acme", nav: [{ label: "Home", href: "/s/acme" }, { label: "Bad", href: "javascript:x" }] },
    page: { title: `Roofing ${XSS}`, metaDescription: "Fast roofing", kind: "page", path: "/" },
    blocks, forms: { f1: form }, submitUrl: "https://one.test/api/m/marketing/public/form",
    canonicalUrl: "https://one.test/s/acme", noindex: true, ...over,
  };
}

test("page render escapes all user text and links, includes noindex, form, honeypot, mobile menu", () => {
  const html = renderPage(pageInput([
    { type: "hero", heading: XSS, subheading: XSS, ctaLabel: XSS, ctaHref: "javascript:alert(1)" },
    { type: "text", heading: XSS, body: `line1\nline2\n\n${XSS}` },
    { type: "features", items: [{ title: XSS, body: XSS }] },
    { type: "faq", items: [{ q: XSS, a: XSS }] },
    { type: "form", formId: "f1", heading: "Quote" },
  ]));
  assert.ok(!html.includes("<script>alert"), "no script injection");
  assert.ok(!html.includes("<img src=x"), "no tag injection");
  assert.ok(!html.includes("javascript:"), "no js links");
  assert.ok(html.includes('<meta name="robots" content="noindex, nofollow">'));
  assert.ok(html.includes('name="_hp"') && html.includes('name="_consent"') && html.includes('name="_form" value="f1"'));
  assert.ok(html.includes('class="menu-toggle"') && html.includes('aria-label="Show menu"'), "mobile nav affordance");
  assert.ok(html.includes("line1<br>line2"));
  const landing = renderPage(pageInput([{ type: "hero", heading: "Hi" }], { noindex: false, page: { title: "L", kind: "landing", path: "/l" } }));
  assert.ok(!landing.includes("<nav") && !landing.includes("noindex"), "landing pages have no site nav");
  assert.equal(renderPage(pageInput([{ type: "form", formId: "gone" }])).includes("<form"), false);
});

test("hosted page layout: business name on every page kind, split hero only with a safe image, designed form", () => {
  const landing = renderPageParts(pageInput([
    { type: "hero", heading: "Hi", ctaLabel: "Book", ctaHref: "#form", imageUrl: "javascript:x", imageAlt: "x" },
    { type: "form", formId: "f1", heading: "Quote" },
  ], { page: { title: "L", kind: "landing", path: "/l" } }));
  assert.ok(landing.bodyHtml.startsWith('<header class="site landing"><span class="brand">Acme &lt;script&gt;'), "landing pages show the name, not a link away");
  assert.ok(!landing.bodyHtml.includes("<nav") && !landing.bodyHtml.includes("has-img"), "no menu; unsafe image gives no split hero");
  assert.ok(landing.bodyHtml.includes('<input type="hidden" name="_form" value="f1">'), "hidden form id markup unchanged (hosted route inserts _ts after it)");
  assert.ok(landing.bodyHtml.includes('class="form-card"') && landing.bodyHtml.includes('class="fine"') && landing.bodyHtml.includes("unsubscribe"));
  assert.ok(landing.bodyHtml.includes('<p class="req-note">'), "required note when a field is required");
  const linked = renderPageParts(pageInput([{ type: "hero", heading: "Hi" }], { page: { title: "L", kind: "landing", path: "/l" }, landingHomeLink: true, homeHref: "/s/acme" }));
  assert.ok(linked.bodyHtml.startsWith('<header class="site landing"><a class="brand" href="/s/acme">') && !linked.bodyHtml.includes("<nav"), "landing name links home when home is live");
  const split = renderPageParts(pageInput([{ type: "hero", heading: "Hi", imageUrl: "https://img.test/a.jpg", imageAlt: "Kitchen" }]));
  assert.ok(split.bodyHtml.includes('class="blk hero has-img"') && split.bodyHtml.includes('alt="Kitchen"'));
  assert.ok(split.bodyHtml.includes('<header class="site"><a class="brand"'), "normal pages link the name home");
  assert.ok(/\.chk input\{[^}]*appearance:none/.test(split.css) && /min-height:44px/.test(split.css), "custom checkbox, 44px rows");
  assert.equal(textOn("#2457f5"), "#ffffff");
  assert.equal(textOn("#fde047"), "#14161a", "light brand colours get dark button text");
});

test("theme resolution rejects injected css values", () => {
  const t = resolveTheme({ primary: "red;}</style><script>", radius: 999, font: "comic" as never });
  assert.equal(resolveTheme({ font: "toString" as never }).font, "sans", "prototype keys rejected");
  assert.equal(t.primary, "#2457f5");
  assert.equal(t.radius, 10);
  assert.equal(t.font, "sans");
});

test("email render: footer always present, links tracked, compliance info required", () => {
  const { html, text } = renderEmail({
    subject: "Hello", preheader: "Short preview",
    blocks: [{ type: "heading", text: XSS }, { type: "button", label: "Book", href: "https://acme.test/book" }, { type: "button", label: "x", href: "javascript:1" }],
    sender: { businessName: "Acme Roofing", postalAddress: "1 Main St, Toronto ON" },
    unsubscribeUrl: "https://one.test/u/tok",
    trackLink: (h) => `https://one.test/c/${encodeURIComponent(h)}`,
    openPixelUrl: "https://one.test/o/tok",
  });
  assert.ok(html.includes("1 Main St, Toronto ON") && html.includes('href="https://one.test/u/tok"'));
  assert.ok(html.includes("https://one.test/c/https%3A%2F%2Facme.test%2Fbook"));
  assert.ok(!html.includes("<script>alert") && !html.includes("javascript:"));
  assert.ok(html.includes("https://one.test/o/tok"));
  assert.ok(text.includes("Unsubscribe: https://one.test/u/tok"));
  assert.throws(() => renderEmail({ subject: "x", blocks: [], sender: { businessName: "A", postalAddress: " " }, unsubscribeUrl: "https://u" }), MissingComplianceInfoError);
  assert.deepEqual(unsubscribeHeaders("https://u/1"), { "List-Unsubscribe": "<https://u/1>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
});

test("site slugs, paths, publish check, sitemap, robots", () => {
  assert.equal(validateSiteSlug("acme-roofing"), null);
  assert.ok(validateSiteSlug("api"));
  assert.ok(validateSiteSlug("A!"));
  assert.ok(validateSiteSlug("-acme"));
  assert.equal(normalizePath(" /Services/Roofing/ "), "/services/roofing");
  assert.equal(normalizePath(""), "/");
  assert.equal(normalizePath("/../etc"), null);
  assert.equal(normalizePath("/sitemap.xml"), null);
  const ok = publishCheck({ title: "Roofing in Toronto", metaDescription: "Fast quotes.", path: "/", blocks: [{ type: "hero", heading: "Roofs" }, { type: "form", formId: "f1" }] }, new Set(["f1"]));
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.warnings, []);
  const bad = publishCheck({ title: "", path: "/x/", blocks: [{ type: "form", formId: "gone" }] }, new Set());
  assert.ok(bad.errors.length >= 3);
  assert.ok(bad.warnings.some((w) => w.includes("description")));
  assert.ok(sitemapXml("https://one.test/", "acme", [{ path: "/", updatedAt: "2026-11-20T00:00:00Z" }]).includes("<loc>https://one.test/s/acme</loc><lastmod>2026-11-20</lastmod>"));
  assert.equal(robotsTxt("https://one.test", "acme", true), "User-agent: *\nDisallow: /\n");
  assert.ok(robotsTxt("https://one.test", "acme", false).includes("Allow: /s/acme\n"));
  assert.ok(robotsTxt("https://one.test", "acme", false).includes("Sitemap: https://one.test/s/acme/sitemap.xml"));
});

test("form definitions and submissions", () => {
  assert.deepEqual(validateFormDef(form), []);
  assert.ok(validateFormDef({ fields: [{ key: "name", label: "Name", type: "text" }] }).some((e) => e.includes("email")));
  assert.ok(validateFormDef({ fields: [{ key: "email", label: "E", type: "email" }] }).some((e) => e.includes("required")));
  assert.ok(validateFormDef({ fields: [{ key: "_x", label: "E", type: "email", required: true }] }).length > 0);

  const r = cleanSubmission(form, { name: " Ana ", email: "ANA@x.test", phone: "+1 416 555 0100", service: "Roofing", _consent: "yes", evil: "dropped" });
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.value.email, "ana@x.test");
    assert.equal(r.value.name, "Ana");
    assert.equal(r.value.phone, "+1 416 555 0100");
    assert.equal(r.value.consentGiven, true);
    assert.ok(!("evil" in r.value.fields));
  }
  const noConsent = cleanSubmission(form, { name: "A", email: "a@x.test" });
  assert.ok(noConsent.ok && noConsent.value.consentGiven === false);
  const invalid = cleanSubmission(form, { name: "", email: "x", service: "Plumbing" });
  assert.ok(!invalid.ok && !invalid.spam && invalid.errors.name && invalid.errors.email && invalid.errors.service);
  assert.deepEqual(cleanSubmission(form, { name: "A", email: "a@x.test", _hp: "http://spam" }), { ok: false, spam: true });
  assert.deepEqual(cleanSubmission(form, { name: "A", email: "a@x.test" }, { elapsedMs: 200 }), { ok: false, spam: true });
});

test("checker regressions: form type XSS, unsubscribe URL, honeypot bypass, CSS-only menu, link list", () => {
  const evil = { id: "f9", submitLabel: "Go", fields: [
    { key: "email", label: "Email", type: "email" as const, required: true },
    { key: "x", label: "X", type: 'text" autofocus onfocus="alert(1)' as never },
  ] };
  assert.ok(validateFormDef(evil).some((e) => e.includes("unknown field type")));
  const html = renderPage(pageInput([{ type: "form", formId: "f9" }], { forms: { f9: evil } }));
  assert.ok(!html.includes("onfocus"), "type attribute cannot break out");
  assert.ok(!html.includes("onclick"), "menu works without inline script");
  assert.ok(html.includes('class="menu-cb"') && html.includes('for="menu-cb"'));

  const base = { subject: "x", blocks: [], sender: { businessName: "A", postalAddress: "1 Main" } };
  for (const bad of ["#", "/u", "javascript:x", "http://evil.test/u"]) {
    assert.throws(() => renderEmail({ ...base, unsubscribeUrl: bad }), MissingComplianceInfoError, bad);
  }
  assert.doesNotThrow(() => renderEmail({ ...base, unsubscribeUrl: "http://localhost:3000/u/t" }));
  assert.throws(() => renderEmail({ ...base, unsubscribeUrl: "https://one.test/u\r\nBcc: x@y" }), MissingComplianceInfoError);

  assert.deepEqual(cleanSubmission(form, { name: "A", email: "a@x.test", _hp: ["", "spam"] }), { ok: false, spam: true });
  assert.deepEqual(cleanSubmission(form, { name: "A", email: "a@x.test" }, { elapsedMs: Number.NaN }), { ok: false, spam: true });
  const nul = cleanSubmission(form, null);
  assert.ok(!nul.ok && !nul.spam);

  assert.deepEqual(
    trackableLinks([{ type: "button", label: "a", href: "https://Example.com" }, { type: "image", url: "https://i", alt: "i", href: "https://example.com/" }, { type: "button", label: "b", href: "/rel" }]),
    ["https://example.com/"],
    "normalized exactly as trackLink receives them, deduped",
  );
});
