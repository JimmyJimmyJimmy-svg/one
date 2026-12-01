import { test } from "node:test";
import assert from "node:assert/strict";
import { validatePageBlocks, type PageBlock } from "../../domain/blocks.ts";
import { validateFormDef } from "../../domain/forms.ts";
import { validateSiteSlug } from "../../domain/sites.ts";
import {
  blocksText, cleanFormInput, exampleTextErrors, friendlyAddress, unfinishedBlocks, cleanNav, cleanTheme, deriveFieldKey, hostFixCss, pathSegments, publicLink, rewriteBlockLinks,
  starterBlocks, starterForm, submissionErrorText, suggestSlug, toPublicApiUrl, MAX_NAV,
} from "../logic.ts";

const FORM_ID = "11111111-2222-4333-8444-555555555555";
const toPublic = (p: string) => `https://one.example/p/acme/marketing/s/bakery${p === "/" ? "" : p}`;

test("deriveFieldKey: from label, unique, starts with a letter", () => {
  assert.equal(deriveFieldKey("Your email"), "your_email");
  assert.equal(deriveFieldKey("Your email", ["your_email"]), "your_email_2");
  assert.equal(deriveFieldKey("Your email", ["your_email", "your_email_2"]), "your_email_3");
  assert.equal(deriveFieldKey("2nd phone"), "field_2nd_phone");
  assert.equal(deriveFieldKey(""), "field");
  assert.ok(deriveFieldKey("x".repeat(100)).length <= 36);
});

test("suggestSlug: valid address or empty", () => {
  assert.equal(suggestSlug("Maple Street Bakery"), "maple-street-bakery");
  assert.equal(suggestSlug("Café Ünïcode"), "cafe-unicode");
  assert.equal(suggestSlug("AB"), "ab-site");
  assert.equal(suggestSlug("!!!"), "");
  for (const n of ["Maple Street Bakery", "AB", "x", "A very long business name that keeps going and going"]) {
    const s = suggestSlug(n);
    assert.equal(validateSiteSlug(s), null, `${n} -> ${s}`);
  }
});

test("cleanNav: keeps good links, drops blank rows, reports bad ones, caps the count", () => {
  assert.deepEqual(cleanNav(undefined), { value: [], errors: [] });
  assert.equal(cleanNav("nope").errors.length, 1);
  const ok = cleanNav([{ label: " About ", href: " /about " }, { label: "", href: "" }, { label: "Shop", href: "https://shop.example" }]);
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.value, [{ label: "About", href: "/about" }, { label: "Shop", href: "https://shop.example" }]);
  assert.equal(cleanNav([{ label: "Bad", href: "javascript:alert(1)" }]).errors.length, 1);
  assert.equal(cleanNav([{ label: "", href: "/x" }]).errors.length, 1);
  const many = cleanNav(Array.from({ length: MAX_NAV + 2 }, (_, i) => ({ label: `L${i}`, href: "/x" })));
  assert.equal(many.value.length, MAX_NAV);
  assert.ok(many.errors.length >= 1);
});

test("cleanTheme: unknown values fall back, never throws", () => {
  const t = cleanTheme({ primary: "#ff0000", font: "comic", radius: 999 } as never);
  assert.equal(t.primary, "#ff0000");
  assert.notEqual(t.font, "comic");
  assert.ok(t.radius <= 32);
  assert.deepEqual(cleanTheme(null), cleanTheme(undefined));
  assert.deepEqual(cleanTheme("x"), cleanTheme({}));
});

test("cleanFormInput: derives keys, defaults labels, rejects junk ids; starter form is valid", () => {
  const { value, errors } = cleanFormInput({
    name: " Quote ", fields: [{ label: "Email", type: "email", required: true }, { label: "Email", type: "text" }, { label: "Size", type: "select", options: ["S", " ", "M"] }],
    addToSegmentId: "not-a-uuid", campaignId: FORM_ID,
  });
  assert.deepEqual(errors, []);
  assert.equal(value.name, "Quote");
  assert.deepEqual(value.fields.map((f) => f.key), ["email", "email_2", "size"]);
  assert.deepEqual(value.fields[2]!.options, ["S", "M"]);
  assert.equal(value.submitLabel, "Send message");
  assert.equal(value.addToSegmentId, null);
  assert.equal(value.campaignId, FORM_ID);
  assert.ok(cleanFormInput({ name: "" }).errors.length > 0);
  assert.ok(cleanFormInput({ name: "x", fields: "nope" }).errors.length > 0);
  // patch keeps existing values when keys are absent; explicit empty consent clears it
  const patched = cleanFormInput({ consentLabel: "" }, { name: "Old", fields: value.fields, consentLabel: "Yes please" });
  assert.equal(patched.value.name, "Old");
  assert.equal(patched.value.consentLabel, null);
  const starter = { name: "Contact", ...starterForm(), addToSegmentId: null, campaignId: null };
  assert.deepEqual(validateFormDef(starter), []);
});

test("starterBlocks: valid drafts; home with a form links to it", () => {
  for (const kind of ["home", "page", "landing"] as const) assert.deepEqual(validatePageBlocks(starterBlocks(kind, "Bakery")), [], kind);
  const home = starterBlocks("home", "Bakery", FORM_ID);
  assert.deepEqual(validatePageBlocks(home), []);
  assert.equal(home.at(-1)!.type, "form");
  assert.equal((home[0] as Extract<PageBlock, { type: "hero" }>).ctaHref, "#form");
  assert.ok(!starterBlocks("home", "Bakery").some((b) => b.type === "form"));
});

test("publicLink + rewriteBlockLinks: site paths become public URLs; anchors, absolute and unsafe stay", () => {
  assert.equal(publicLink("/about", toPublic), `${toPublic("/about")}`);
  assert.equal(publicLink("/about?x=1#top", toPublic), `${toPublic("/about")}?x=1#top`);
  assert.equal(publicLink("/", toPublic), toPublic("/"));
  assert.equal(publicLink("#form", toPublic), "#form");
  assert.equal(publicLink("https://x.example/a", toPublic), "https://x.example/a");
  assert.equal(publicLink("javascript:alert(1)", toPublic), "javascript:alert(1)"); // left for render's safeHref to drop
  assert.equal(publicLink(undefined, toPublic), undefined);
  const out = rewriteBlockLinks([
    { type: "hero", heading: "H", ctaLabel: "Go", ctaHref: "/offer" },
    { type: "cta", heading: "C", label: "Go", href: "#form" },
    { type: "text", body: "t" },
  ], toPublic);
  assert.equal((out[0] as Extract<PageBlock, { type: "hero" }>).ctaHref, toPublic("/offer"));
  assert.equal((out[1] as Extract<PageBlock, { type: "cta" }>).href, "#form");
});

test("pathSegments + toPublicApiUrl", () => {
  assert.deepEqual(pathSegments("/"), []);
  assert.deepEqual(pathSegments("/a/b"), ["a", "b"]);
  assert.equal(toPublicApiUrl("https://one.example/p/acme/marketing/f"), "https://one.example/api/public/acme/marketing/f");
  assert.equal(toPublicApiUrl("/p/acme/marketing/v/123"), "/api/public/acme/marketing/v/123");
});

test("hostFixCss: only validated theme values, no horizontal scroll", () => {
  const css = hostFixCss(cleanTheme({ primary: "red;}</style><script>" } as never));
  assert.ok(!css.includes("<script>"));
  assert.ok(css.includes("overflow-x:hidden"));
});

test("submissionErrorText: labels from the form, never visitor input", () => {
  const fields = starterForm().fields;
  assert.equal(submissionErrorText(fields, ["email"]), "Please check: Email.");
  assert.equal(submissionErrorText(fields, ["name", "email"]), "Please check: Name, Email.");
  assert.match(submissionErrorText(fields, ["_form"]), /email address/);
  assert.match(submissionErrorText(fields, ["<script>"]), /check the form/);
  assert.match(submissionErrorText(fields, [], "rate"), /Too many/);
  assert.match(submissionErrorText(fields, [], "gone"), /no longer available/);
});

test("blocksText: plain text of every block kind, bounded", () => {
  const t = blocksText([
    { type: "hero", heading: "Fresh bread", subheading: "Daily" },
    { type: "features", items: [{ title: "Rye", body: "Sour" }] },
    { type: "faq", items: [{ q: "Open?", a: "Yes" }] },
    { type: "form", formId: FORM_ID, heading: "Order" },
  ]);
  for (const w of ["Fresh bread", "Daily", "Rye", "Sour", "Open?", "Yes", "Order"]) assert.ok(t.includes(w), w);
  assert.ok(blocksText([{ type: "text", body: "x".repeat(9000) }]).length <= 4000);
});

test("friendlyAddress: host + the site's own path, technical middle elided", () => {
  assert.equal(friendlyAddress("http://localhost:3177/p/t-mwx/marketing/s/northwind-studio", "northwind-studio"), "localhost:3177/…/northwind-studio");
  assert.equal(friendlyAddress("https://one.example/p/acme/marketing/s/bakery/spring", "bakery"), "one.example/…/bakery/spring");
  assert.equal(friendlyAddress("https://bakery.example/", "bakery"), "bakery.example");
  assert.equal(friendlyAddress("not a url", "x"), "not a url");
});

test("example text: starter instructions block publishing, real copy and usable starter labels do not", () => {
  const home = starterBlocks("home", "Northwind Studio", FORM_ID);
  const left = unfinishedBlocks(home);
  assert.deepEqual(left.map((u) => u.index), [1, 2, 3], "hero pitch, feature texts and about text are instructions");
  assert.match(exampleTextErrors(home)[0]!, /^Block 1 \(Hero\) still has example text: replace "Say in one sentence/);
  for (const k of ["page", "landing"] as const) assert.ok(unfinishedBlocks(starterBlocks(k, "X")).length > 0, k);
  const done = home.map((b): PageBlock => {
    if (b.type === "hero") return { ...b, subheading: "Kitchens designed around how you cook." };
    if (b.type === "features") return { ...b, items: b.items.map((i) => ({ ...i, body: `${i.title} service, done properly.` })) };
    if (b.type === "text") return { ...b, body: "A small studio in Leeds." };
    return b;
  });
  assert.deepEqual(unfinishedBlocks(done), [], "headings like About us / Why choose us / Get in touch are fine as published copy");
  assert.deepEqual(unfinishedBlocks([{ type: "text", body: "  Write what this page is about.  " }]).map((u) => u.index), [1], "whitespace does not hide it");
});

test("send-again message and legacy blocks never break the example-text scan", () => {
  assert.match(submissionErrorText([], [], "again"), /nothing was sent\. Please fill in the form again and press send/);
  assert.match(submissionErrorText([], [], "fast"), /before the page was ready.*fill in the form again and press send/);
  assert.deepEqual(unfinishedBlocks([{ type: "legacy-thing" } as any, { type: "faq", heading: "Questions" } as any, { type: "features" } as any]), []);
});
