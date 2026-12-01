/**
 * HTML rendering for hosted pages and emails. Pure string output; every user string goes through escapeHtml
 * and every link through safeHref. Pages get a small inline stylesheet built from the site theme; emails use
 * table layout + inline styles, and ALWAYS end with the compliance footer (sender address + unsubscribe).
 */
import type { EmailBlock, FormFieldDef, PageBlock } from "./blocks.ts";
import { escapeHtml as e, safeHref } from "./text.ts";

export interface SiteTheme {
  /** Hex colours. */
  primary: string;
  text: string;
  background: string;
  muted: string;
  font: "sans" | "serif" | "rounded";
  radius: number;
}

export const DEFAULT_THEME: SiteTheme = {
  primary: "#2457f5",
  text: "#14161a",
  background: "#ffffff",
  muted: "#5b616e",
  font: "sans",
  radius: 10,
};

const FONTS: Record<SiteTheme["font"], string> = {
  sans: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
  serif: "Georgia, 'Times New Roman', serif",
  rounded: "ui-rounded, 'SF Pro Rounded', system-ui, sans-serif",
};

const HEX = /^#[0-9a-fA-F]{6}$/;

/** Fill missing/invalid theme values with defaults (themes are user-editable JSON). */
export function resolveTheme(input: Partial<SiteTheme> | null | undefined): SiteTheme {
  const t = input ?? {};
  const color = (v: unknown, d: string) => (typeof v === "string" && HEX.test(v) ? v : d);
  return {
    primary: color(t.primary, DEFAULT_THEME.primary),
    text: color(t.text, DEFAULT_THEME.text),
    background: color(t.background, DEFAULT_THEME.background),
    muted: color(t.muted, DEFAULT_THEME.muted),
    font: typeof t.font === "string" && Object.hasOwn(FONTS, t.font) ? t.font : DEFAULT_THEME.font,
    radius: typeof t.radius === "number" && t.radius >= 0 && t.radius <= 32 ? Math.round(t.radius) : DEFAULT_THEME.radius,
  };
}

/** Paragraphs from plain text: blank line = new paragraph, single newline = <br>. */
function paragraphs(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${e(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

const link = (href: string | undefined) => safeHref(href) ?? "#";

export interface PageRenderInput {
  site: { name: string; slug: string; theme?: Partial<SiteTheme> | null; nav?: Array<{ label: string; href: string }>; footerText?: string };
  page: { title: string; metaDescription?: string | null; kind: "page" | "landing"; path: string; ogImageUrl?: string | null };
  blocks: PageBlock[];
  forms: Record<string, { id: string; fields: FormFieldDef[]; submitLabel: string; consentLabel?: string | null }>;
  /** Absolute URL of the form submit endpoint. */
  submitUrl: string;
  canonicalUrl: string;
  noindex: boolean;
  /** Optional pageview beacon URL (image pixel; no script needed). */
  beaconUrl?: string;
  /** Link for the site name in the header (default /s/<slug>; hosted route passes its real public URL). */
  homeHref?: string;
  /** Landing pages: link the business name to the home page (only when that page is live, so the link never dead-ends). */
  landingHomeLink?: boolean;
}

function renderForm(block: Extract<PageBlock, { type: "form" }>, input: PageRenderInput): string {
  const form = input.forms[block.formId];
  if (!form) return "";
  const fields = form.fields
    .map((f) => {
      const id = `f-${e(form.id)}-${e(f.key)}`;
      const req = f.required ? " required" : "";
      const label = `<label for="${id}">${e(f.label)}${f.required ? ' <span class="req" aria-hidden="true">*</span>' : ""}</label>`;
      switch (f.type) {
        case "textarea": return `<div class="fld">${label}<textarea id="${id}" name="${e(f.key)}" rows="4"${req}></textarea></div>`;
        case "select": return `<div class="fld">${label}<select id="${id}" name="${e(f.key)}"${req}><option value=""></option>${(f.options ?? []).map((o) => `<option>${e(o)}</option>`).join("")}</select></div>`;
        case "checkbox": return `<div class="fld chk"><input type="checkbox" id="${id}" name="${e(f.key)}" value="yes"${req}>${label}</div>`;
        default: return `<div class="fld">${label}<input id="${id}" name="${e(f.key)}" type="${e(["text", "email", "tel"].includes(f.type) ? f.type : "text")}"${f.type === "email" ? ' autocomplete="email"' : f.type === "tel" ? ' autocomplete="tel"' : f.key === "name" ? ' autocomplete="name"' : ""}${req}></div>`;
      }
    })
    .join("");
  const consent = form.consentLabel
    ? `<div class="fld chk"><input type="checkbox" id="f-${e(form.id)}-consent" name="_consent" value="yes"><label for="f-${e(form.id)}-consent">${e(form.consentLabel)}</label></div>`
    : "";
  // Honeypot: hidden from people (and from screen readers), filled in by naive bots.
  const honeypot = `<div class="hp" aria-hidden="true"><label>Leave empty<input name="_hp" tabindex="-1" autocomplete="off"></label></div>`;
  const reqNote = form.fields.some((f) => f.required) ? `<p class="req-note"><span class="req" aria-hidden="true">*</span> Required</p>` : "";
  const fine = `<p class="fine">Your details go to ${e(input.site.name)} only.${form.consentLabel ? " You can unsubscribe from emails at any time." : ""}</p>`;
  return `<section class="blk form" id="form"><div class="form-card">${block.heading ? `<h2>${e(block.heading)}</h2>` : ""}${reqNote}<form method="post" action="${e(input.submitUrl)}"><input type="hidden" name="_form" value="${e(form.id)}">${fields}${consent}${honeypot}<button type="submit" class="btn">${e(form.submitLabel)}</button>${fine}</form></div></section>`;
}

export function renderPageBlock(b: PageBlock, input: PageRenderInput): string {
  switch (b.type) {
    case "hero": {
      const img = b.imageUrl ? safeHref(b.imageUrl) : null;
      const copy = `<div class="hero-copy"><h1>${e(b.heading)}</h1>${b.subheading ? `<p class="lead">${e(b.subheading)}</p>` : ""}${b.ctaLabel ? `<a class="btn btn-lg" href="${e(link(b.ctaHref))}">${e(b.ctaLabel)}</a>` : ""}</div>`;
      return `<section class="blk hero${img ? " has-img" : ""}">${copy}${img ? `<div class="hero-media"><img src="${e(img)}" alt="${e(b.imageAlt ?? "")}"></div>` : ""}</section>`;
    }
    case "text":
      return `<section class="blk text">${b.heading ? `<h2>${e(b.heading)}</h2>` : ""}${paragraphs(b.body)}</section>`;
    case "image":
      return safeHref(b.url)
        ? `<figure class="blk image"><img src="${e(safeHref(b.url))}" alt="${e(b.alt)}" loading="lazy">${b.caption ? `<figcaption>${e(b.caption)}</figcaption>` : ""}</figure>`
        : "";
    case "features":
      return `<section class="blk features">${b.heading ? `<h2>${e(b.heading)}</h2>` : ""}<div class="grid">${b.items.map((it) => `<div class="card"><h3>${e(it.title)}</h3><p>${e(it.body)}</p></div>`).join("")}</div></section>`;
    case "cta":
      return `<section class="blk cta"><h2>${e(b.heading)}</h2>${b.body ? `<p>${e(b.body)}</p>` : ""}<a class="btn btn-lg" href="${e(link(b.href))}">${e(b.label)}</a></section>`;
    case "form":
      return renderForm(b, input);
    case "faq":
      return `<section class="blk faq">${b.heading ? `<h2>${e(b.heading)}</h2>` : ""}${b.items.map((it) => `<details><summary>${e(it.q)}</summary>${paragraphs(it.a)}</details>`).join("")}</section>`;
  }
}

/** Relative luminance of a validated #rrggbb colour (WCAG). */
function luminance(hex: string): number {
  const ch = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
}

/** Readable text colour on a theme colour: white on dark colours, near-black on light ones. */
export function textOn(hex: string): string {
  return HEX.test(hex) && luminance(hex) > 0.3 ? "#14161a" : "#ffffff";
}

/** Inline SVGs for the form controls (theme colours are validated hex, url-encoded for the data URI). */
const svg = (body: string) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke-linecap='round' stroke-linejoin='round'>${body}</svg>`)}")`;

function pageCss(t: SiteTheme): string {
  const on = textOn(t.primary);
  const r = t.radius;
  const rIn = Math.max(4, r - 2);
  const pad = (w: number) => `max(20px,calc((100% - ${w}px) / 2))`;
  // Narrow columns (reading measure) keep the shared left edge of the 1120px grid; only the right side is reduced.
  const narrow = (w: number) => `max(20px,calc(100% - ${w}px - ${pad(1120)}))`;
  const check = svg(`<path d='M5 12.5l4.5 4.5L19 7.5' stroke='${on}' stroke-width='3'/>`);
  const chevron = svg(`<path d='M6 9l6 6 6-6' stroke='${t.muted}' stroke-width='2'/>`);
  return `*{box-sizing:border-box}html{scroll-behavior:smooth;-webkit-text-size-adjust:100%}
body{margin:0;font-family:${FONTS[t.font]};color:${t.text};background:${t.background};line-height:1.65;font-size:17px;-webkit-font-smoothing:antialiased}
img{max-width:100%;display:block}a{color:${t.primary}}main{display:block}
h1,h2,h3{font-weight:700;line-height:1.15;letter-spacing:-0.02em;margin:0;text-wrap:balance}
h1{font-size:clamp(2.25rem,1.3rem + 3vw,3.6rem);margin:0 0 20px}h2{font-size:clamp(1.6rem,1.2rem + 1.4vw,2.25rem);margin:0 0 16px}h3{font-size:1.15rem;margin:0 0 8px;letter-spacing:-0.01em}
p{margin:0 0 1em}p:last-child{margin-bottom:0}
.blk{padding:72px ${pad(1120)}}
.blk:where(.text,.image,.features,.faq)+.blk:where(.text,.image,.features,.faq){padding-top:8px}
.text,.faq{padding-right:${narrow(720)}}.image{margin:0;padding-right:${narrow(960)}}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;background:${t.primary};color:${on};border:0;border-radius:${r}px;padding:13px 24px;font:inherit;font-size:16px;font-weight:600;line-height:1.25;text-decoration:none;cursor:pointer;min-height:48px;box-shadow:0 1px 2px #0000001f;transition:filter .15s,transform .15s}
.btn:hover{filter:brightness(.93)}.btn:active{transform:translateY(1px)}.btn:focus-visible{outline:3px solid ${t.primary}66;outline-offset:2px}
.btn-lg{font-size:17px;padding:15px 30px;min-height:54px}
header.site{position:relative;display:flex;gap:16px;align-items:center;justify-content:space-between;min-height:68px;padding:12px ${pad(1120)};border-bottom:1px solid ${t.muted}26;background:${t.background}}
.brand{font-weight:700;font-size:1.15rem;letter-spacing:-0.01em;text-decoration:none;color:${t.text}}
header.site nav{display:flex;gap:8px 28px;flex-wrap:wrap}header.site nav a{color:${t.text};text-decoration:none;font-weight:500;font-size:16px;padding:10px 0}header.site nav a:hover{color:${t.primary}}
.menu-toggle,.menu-cb{display:none}
.hero{padding-top:104px;padding-bottom:104px;text-align:center;background:linear-gradient(180deg,${t.primary}12 0%,${t.background} 100%)}
.hero h1{max-width:18ch;margin-left:auto;margin-right:auto}
.lead{font-size:clamp(1.1rem,1rem + .45vw,1.3rem);line-height:1.55;color:${t.muted};max-width:46ch;margin:0 auto 32px}
.hero-copy>:last-child{margin-bottom:0}
.hero.has-img{display:grid;grid-template-columns:minmax(0,1.05fr) minmax(0,1fr);gap:56px;align-items:center;text-align:left;padding-top:80px;padding-bottom:80px}
.hero.has-img h1,.hero.has-img .lead{margin-left:0;margin-right:0}
.hero-media img{width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:${r + 6}px;box-shadow:0 24px 48px -24px #00000059}
.text h2,.faq h2{margin-bottom:20px}
.image img{width:100%;height:auto;border-radius:${r}px}figcaption{color:${t.muted};font-size:15px;margin-top:10px;text-align:center}
.features h2{margin-bottom:28px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:20px}
.card{background:${t.muted}0d;border:1px solid ${t.muted}1f;border-radius:${r + 4}px;padding:28px}.card p{color:${t.muted};font-size:16px}
.cta{text-align:center;background:${t.primary};color:${on}}.cta h2{color:${on};max-width:24ch;margin-left:auto;margin-right:auto}
.cta p{max-width:56ch;margin:0 auto 28px;opacity:.9}.blk.cta a.btn{background:${on};color:${t.primary};box-shadow:0 2px 8px #00000026}
details{border-bottom:1px solid ${t.muted}33}details:first-of-type{border-top:1px solid ${t.muted}33}
summary{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:44px;padding:18px 0;cursor:pointer;font-weight:600;font-size:1.05rem;list-style:none}
summary::-webkit-details-marker{display:none}summary::after{content:"+";flex:none;font-size:1.5rem;font-weight:400;line-height:1;color:${t.primary}}details[open] summary::after{content:"\\2212"}
details>p{color:${t.muted}}details>p:last-child{padding-bottom:20px}
.form{background:${t.muted}0f}
.form-card{max-width:600px;margin:0 auto;background:${t.background};border:1px solid ${t.muted}26;border-radius:${r + 6}px;padding:40px;box-shadow:0 1px 2px #0000000d,0 16px 40px -20px #00000033}
.form-card h2{font-size:clamp(1.5rem,1.25rem + .9vw,1.9rem);margin:0 0 6px}
.req-note{font-size:14px;color:${t.muted};margin:0 0 24px}.req{color:${t.primary}}
form{display:grid;gap:18px}.fld{display:grid;gap:6px}.fld>label{font-weight:600;font-size:15px}
input,select,textarea{font:inherit;font-size:16px;color:${t.text};background:#fff;padding:12px 14px;border:1px solid ${t.muted}59;border-radius:${rIn}px;min-height:48px;width:100%;transition:border-color .15s,box-shadow .15s}
input:focus,select:focus,textarea:focus{outline:none;border-color:${t.primary};box-shadow:0 0 0 3px ${t.primary}33}
textarea{resize:vertical;min-height:120px}
select{appearance:none;-webkit-appearance:none;padding-right:40px;background:#fff ${chevron} no-repeat right 12px center/18px}
.fld.chk{grid-template-columns:24px minmax(0,1fr);align-items:start}
.chk input{grid-area:1/1;position:relative;z-index:1;appearance:none;-webkit-appearance:none;width:24px;height:24px;min-height:0;margin:10px 0;padding:0;border:1.5px solid ${t.muted}99;border-radius:6px;background:#fff center/18px no-repeat;cursor:pointer}
.chk input:checked{background-color:${t.primary};border-color:${t.primary};background-image:${check}}
.chk input:focus-visible{box-shadow:0 0 0 3px ${t.primary}55}
.fld.chk>label{grid-area:1/1/2/3;min-height:44px;padding:10px 0 10px 36px;font-weight:400;font-size:15px;line-height:1.55;cursor:pointer}
form .btn{width:100%;margin-top:6px;font-size:17px;min-height:52px}
.fine{font-size:13.5px;color:${t.muted};text-align:center;margin:0}
.hp{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}
.blk.done{text-align:center;background:${t.muted}0f;padding:64px ${pad(720)}}.done h2{color:${t.primary}}
footer.site{display:flex;flex-wrap:wrap;gap:8px 24px;align-items:center;justify-content:space-between;padding:32px ${pad(1120)};border-top:1px solid ${t.muted}26;color:${t.muted};font-size:14px}
footer.site .brand{font-size:1rem}footer.site a{color:inherit}
@media(max-width:899px){.hero.has-img{grid-template-columns:1fr;gap:36px}}
@media(max-width:767px){.blk{padding-top:52px;padding-bottom:52px}
.hero,.hero.has-img{padding-top:48px;padding-bottom:52px;text-align:left}.hero h1,.hero .lead{margin-left:0;margin-right:0}.lead{margin-bottom:28px}
.form-card{padding:28px 20px}header.site{min-height:64px}
header.site nav{display:none;position:absolute;z-index:10;top:100%;left:0;right:0;background:${t.background};flex-direction:column;gap:0;padding:8px 20px 16px;border-bottom:1px solid ${t.muted}33;box-shadow:0 12px 24px -16px #00000040}
header.site nav a{display:flex;align-items:center;padding:10px 0;min-height:48px}
.menu-cb{display:block;position:absolute;opacity:0;width:1px;height:1px}.menu-cb:checked~nav{display:flex}.menu-cb:focus-visible+.menu-toggle{outline:2px solid ${t.primary}}.menu-toggle{display:inline-flex;cursor:pointer;align-items:center;justify-content:center;min-width:44px;min-height:44px;padding:0 14px;border:1px solid ${t.muted}66;border-radius:${r}px;background:none;font:inherit;font-weight:500;color:inherit}}`;
}

export interface PageParts {
  title: string;
  metaDescription: string | null;
  canonicalUrl: string;
  noindex: boolean;
  ogImageUrl: string | null;
  /** Stylesheet text (theme-derived; contains no user strings except validated hex colours). */
  css: string;
  /** Body markup: header, main, footer, beacon. All user text escaped. */
  bodyHtml: string;
}

/** The pieces of a hosted page, for hosts that own <head> (React 19 hoists <title>/<meta>). */
export function renderPageParts(input: PageRenderInput): PageParts {
  const t = resolveTheme(input.site.theme);
  const showNav = input.page.kind === "page" && (input.site.nav?.length ?? 0) > 0;
  const nav = showNav
    ? `<input type="checkbox" id="menu-cb" class="menu-cb" aria-label="Show menu"><label for="menu-cb" class="menu-toggle">Menu</label><nav id="site-nav">${input.site.nav!.map((n) => `<a href="${e(link(n.href))}">${e(n.label)}</a>`).join("")}</nav>`
    : "";
  const home = input.homeHref ?? `/s/${input.site.slug}`;
  // Every page shows the business name; landing pages have no menu (visitors stay on the offer), only the name back home.
  const header = input.page.kind === "page"
    ? `<header class="site"><a class="brand" href="${e(link(home))}">${e(input.site.name)}</a>${nav}</header>`
    : `<header class="site landing">${input.landingHomeLink ? `<a class="brand" href="${e(link(home))}">${e(input.site.name)}</a>` : `<span class="brand">${e(input.site.name)}</span>`}</header>`;
  const footer = `<footer class="site"><span class="brand">${e(input.site.name)}</span><span>${e(input.site.footerText || `© ${new Date().getUTCFullYear()} ${input.site.name}`)}</span></footer>`;
  const beacon = input.beaconUrl ? `<img src="${e(input.beaconUrl)}" alt="" width="1" height="1" style="position:absolute;left:-9999px">` : "";
  return {
    title: input.page.title,
    metaDescription: input.page.metaDescription ?? null,
    canonicalUrl: input.canonicalUrl,
    noindex: input.noindex,
    ogImageUrl: input.page.ogImageUrl && safeHref(input.page.ogImageUrl) ? safeHref(input.page.ogImageUrl) : null,
    css: pageCss(t),
    bodyHtml: `${header}<main>${input.blocks.map((b) => renderPageBlock(b, input)).join("")}</main>${footer}${beacon}`,
  };
}

/** A complete standalone HTML document for a hosted page (previews, exports, custom domains). */
export function renderPage(input: PageRenderInput): string {
  const p = renderPageParts(input);
  const meta = [
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${e(p.title)}</title>`,
    p.metaDescription ? `<meta name="description" content="${e(p.metaDescription)}">` : "",
    `<link rel="canonical" href="${e(p.canonicalUrl)}">`,
    `<meta property="og:title" content="${e(p.title)}">`,
    p.metaDescription ? `<meta property="og:description" content="${e(p.metaDescription)}">` : "",
    p.ogImageUrl ? `<meta property="og:image" content="${e(p.ogImageUrl)}">` : "",
    p.noindex ? `<meta name="robots" content="noindex, nofollow">` : "",
  ].filter(Boolean).join("");
  return `<!doctype html><html lang="en"><head>${meta}<style>${p.css}</style></head><body>${p.bodyHtml}</body></html>`;
}

/* ───────────────────────────── email ───────────────────────────── */

export interface EmailRenderInput {
  subject: string;
  preheader?: string | null;
  blocks: EmailBlock[];
  theme?: Partial<SiteTheme> | null;
  /** Legal footer: sender identity + postal address are required by CAN-SPAM / CASL. */
  sender: { businessName: string; postalAddress: string };
  unsubscribeUrl: string;
  /** Rewrites a link for click tracking; identity when tracking is off. */
  trackLink?: (href: string) => string;
  openPixelUrl?: string;
}

/** https URL, or http on localhost for development. */
export function isAbsoluteHttpUrl(href: string): boolean {
  if (typeof href !== "string" || /[\s"'<>\u0000-\u001f]/.test(href)) return false;
  try {
    const u = new URL(href);
    return u.protocol === "https:" || (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1"));
  } catch {
    return false;
  }
}

/**
 * The trackable links of an email, normalized exactly as `trackLink` will receive them. The send job stores
 * this list on the message so click-token indexes line up with what was rendered.
 */
export function trackableLinks(blocks: EmailBlock[]): string[] {
  const out: string[] = [];
  for (const b of blocks) {
    const h = b.type === "button" ? b.href : b.type === "image" ? b.href : undefined;
    const safe = h ? safeHref(h) : null;
    if (safe && /^https?:/.test(safe) && !out.includes(safe)) out.push(safe);
  }
  return out;
}

export class MissingComplianceInfoError extends Error {
  constructor(what: string) {
    super(`Add your ${what} in workspace settings before sending email.`);
    this.name = "MissingComplianceInfoError";
  }
}

export function renderEmail(input: EmailRenderInput): { html: string; text: string } {
  if (!input.sender.businessName.trim()) throw new MissingComplianceInfoError("business name");
  if (!input.sender.postalAddress.trim()) throw new MissingComplianceInfoError("postal address");
  if (!isAbsoluteHttpUrl(input.unsubscribeUrl)) throw new MissingComplianceInfoError("unsubscribe link");
  const t = resolveTheme(input.theme);
  const track = (h: string) => {
    const safe = safeHref(h);
    if (!safe) return "#";
    return input.trackLink && /^https?:/.test(safe) ? input.trackLink(safe) : safe;
  };
  const cell = (inner: string) => `<tr><td style="padding:0 32px 16px">${inner}</td></tr>`;
  const textParts: string[] = [];
  const rows = input.blocks.map((b) => {
    switch (b.type) {
      case "heading":
        textParts.push(b.text.toUpperCase());
        return cell(`<h1 style="margin:0;font-size:24px;line-height:1.25;color:${t.text}">${e(b.text)}</h1>`);
      case "text":
        textParts.push(b.body);
        return cell(`<div style="font-size:16px;line-height:1.6;color:${t.text}">${paragraphs(b.body).replace(/<p>/g, '<p style="margin:0 0 12px">')}</div>`);
      case "button":
        textParts.push(`${b.label}: ${safeHref(b.href) ?? ""}`);
        return cell(`<a href="${e(track(b.href))}" style="display:inline-block;background:${t.primary};color:#ffffff;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:${t.radius}px">${e(b.label)}</a>`);
      case "image": {
        const src = safeHref(b.url);
        if (!src) return "";
        const img = `<img src="${e(src)}" alt="${e(b.alt)}" width="536" style="display:block;width:100%;max-width:536px;height:auto;border:0;border-radius:${t.radius}px">`;
        return cell(b.href ? `<a href="${e(track(b.href))}">${img}</a>` : img);
      }
      case "divider":
        textParts.push("---");
        return cell(`<hr style="border:0;border-top:1px solid ${t.muted}44;margin:8px 0">`);
    }
  });
  const footer = `<tr><td style="padding:24px 32px;font-size:12px;line-height:1.5;color:${t.muted};border-top:1px solid ${t.muted}33">${e(input.sender.businessName)} · ${e(input.sender.postalAddress)}<br>You are receiving this because you signed up or are a customer. <a href="${e(input.unsubscribeUrl)}" style="color:${t.muted}">Unsubscribe</a></td></tr>`;
  const pre = input.preheader ? `<div style="display:none;max-height:0;overflow:hidden">${e(input.preheader)}</div>` : "";
  const pixel = input.openPixelUrl ? `<img src="${e(input.openPixelUrl)}" width="1" height="1" alt="" style="display:block;border:0">` : "";
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${e(input.subject)}</title></head><body style="margin:0;background:#f4f5f7;font-family:${FONTS[t.font]}">${pre}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:${t.radius}px"><tr><td style="height:32px"></td></tr>${rows.join("")}${footer}</table>${pixel}</td></tr></table></body></html>`;
  const text = `${textParts.join("\n\n")}\n\n--\n${input.sender.businessName} · ${input.sender.postalAddress}\nUnsubscribe: ${input.unsubscribeUrl}\n`;
  return { html, text };
}

/** Headers for one-click unsubscribe (RFC 8058); required by the large mailbox providers for bulk mail. */
export function unsubscribeHeaders(unsubscribeUrl: string): Record<string, string> {
  return {
    "List-Unsubscribe": `<${unsubscribeUrl}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}
