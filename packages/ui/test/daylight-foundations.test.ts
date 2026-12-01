// W6 U1: contrast pairs from CONTRAST.md, recomputed from packages/ui/src/styles.css (both themes); font budget.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const css = readFileSync(here("../src/styles.css"), "utf8");

function tokens(block: string): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const m of block.matchAll(/--one-([a-z-]+):\s*(\d+)\s+(\d+)\s+(\d+)\s*;/g)) out[m[1]!] = [+m[2]!, +m[3]!, +m[4]!];
  return out;
}
const darkAt = css.indexOf("@media (prefers-color-scheme: dark)");
const light = tokens(css.slice(0, darkAt));
const dark = { ...light, ...tokens(css.slice(darkAt)) };

function lum([r, g, b]: number[]): number {
  const f = (c: number) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r!) + 0.7152 * f(g!) + 0.0722 * f(b!);
}
const ratio = (a: number[], b: number[]) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };

// [fg, bg, floor]: the contrast floors of the Daylight design foundations
const PAIRS: [string, string, number][] = [
  ["fg", "bg", 4.5], ["fg", "surface", 4.5], ["muted", "surface", 4.5], ["muted", "subtle", 4.5],
  ["faint", "bg", 4.7], ["faint", "surface", 4.7], ["faint", "subtle", 4.7], ["faint", "accent-soft", 4.7],
  ["accent", "surface", 4.5], ["accent", "bg", 4.5], ["accent-fg", "accent", 4.5], ["ink-fg", "ink", 4.5],
  ["success", "success-soft", 4.5], ["warning", "warning-soft", 4.5], ["danger", "danger-soft", 5.2],
  ["danger-fg", "danger", 4.5], ["control", "surface", 3], ["control", "bg", 3],
];

for (const [name, t] of [["light", light], ["dark", dark]] as const) {
  test(`contrast floors hold (${name})`, () => {
    for (const [a, b, floor] of PAIRS) {
      assert.ok(t[a] && t[b], `${name}: missing token ${t[a] ? b : a}`);
      const r = ratio(t[a]!, t[b]!);
      assert.ok(r >= floor, `${name}: ${a} on ${b} = ${r.toFixed(2)} < ${floor}`);
    }
  });
}

test("light contrast matches CONTRAST.md (fg on bg 15.17, control on bg 3.06)", () => {
  assert.equal(ratio(light.fg!, light.bg!).toFixed(2), "15.17");
  assert.equal(ratio(light.control!, light.bg!).toFixed(2), "3.06");
});

test("fonts: only the two subset files, <= 35 KB total, swap", () => {
  const files = ["one-sans-var.woff2", "one-display-500.woff2"];
  const total = files.reduce((s, f) => s + statSync(here(`../../../apps/web/public/fonts/${f}`)).size, 0);
  assert.ok(total <= 35 * 1024, `fonts ${total} bytes > 35 KB`);
  assert.equal((css.match(/@font-face/g) ?? []).length, 2);
  assert.equal((css.match(/font-display:\s*swap/g) ?? []).length, 2);
});
