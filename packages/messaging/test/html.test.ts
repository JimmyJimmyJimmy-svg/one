import { test } from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown } from "../../ui/src/components/md.ts";
import { decorateHtml, encodeMentions, tokensToNames } from "../src/lib/html.ts";

const A = "0b6f1d1e-1111-4a4a-8a8a-000000000001";
const render = (b: string) => decorateHtml(renderMarkdown(b), { [A]: "Ada <b>" }, A);

test("reviewer XSS payload: no attribute injection, no nested anchors", () => {
  const out = render("[**b**](https://a.com/(https://x.y/onmouseover=window.onerror=alert;throw/**/1//)");
  assert.ok(!/<a [^>]*<a /.test(out), out);
  assert.ok(!/\sonmouseover=/i.test(out.replace(/href="[^"]*"/g, "")), out);
  const anchors = out.match(/<a /g) ?? [];
  assert.ok(anchors.length <= 1, out);
});

test("bare links in text become anchors; inside code and existing links they don't", () => {
  assert.match(render("see https://ex.com/a, ok"), /<a href="https:\/\/ex\.com\/a" /);
  assert.ok(!render("`https://ex.com`").includes("<a "));
  assert.equal((render("[https://ex.com](https://ex.com)").match(/<a /g) ?? []).length, 1);
  assert.ok(!render('https://ex.com/"onload=x').includes('"onload'));
});

test("mention chips escape names and mark me; @here highlighted", () => {
  const out = render(`hi <@${A}> @here`);
  assert.match(out, /@Ada &lt;b&gt;<\/span>/);
  assert.ok(out.includes("text-warning"));
  assert.match(out, />@here<\/span>/);
  assert.ok(!render(`\`<@${A}>\``).includes("<span"));
});

test("mention encoding respects word boundaries; edit round-trip", () => {
  const map = new Map([["@Ada", A]]);
  assert.equal(encodeMentions("@Ada and @Adam", map), `<@${A}> and @Adam`);
  const { text, map: m2 } = tokensToNames(`ping <@${A}>!`, { [A]: "Ada" });
  assert.equal(text, "ping @Ada!");
  assert.equal(encodeMentions(text, m2), `ping <@${A}>!`);
});

test("markTerms highlights words in text only, never in tags or code, and ignores markup-like terms", async () => {
  const { markTerms } = await import("../src/lib/html.ts");
  const html = '<p>Check the <a href="/invoice">invoice</a> and <code>invoice</code> now</p>';
  const out = markTerms(html, "Invoice from:ben");
  assert.ok(out.includes('href="/invoice"'));
  assert.ok(out.includes('<a href="/invoice"><mark class="rounded-sm bg-warning/30 px-0.5 font-semibold text-fg">invoice</mark></a>'));
  assert.ok(out.includes("<code>invoice</code>"));
  assert.equal(markTerms(html, '<img onerror=x> " a'), html);
  assert.equal(markTerms(html, ""), html);
});
