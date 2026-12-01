/**
 * Pure helpers for the website area (no DB, no core): input cleaning for site settings and forms, link rewriting
 * for hosted pages, starter content, and the host-style fixups. Unit-tested in ./test/logic.test.ts.
 */
import { defaultPageBlock, type FormFieldDef, type PageBlock } from "../domain/blocks.ts";
import { resolveTheme, textOn, type SiteTheme } from "../domain/render.ts";
import { validateSiteSlug } from "../domain/sites.ts";
import { safeHref, slugify } from "../domain/text.ts";

export const FIELD_TYPES: FormFieldDef["type"][] = ["text", "email", "tel", "textarea", "select", "checkbox"];
export const MAX_NAV = 8;

export interface NavLink { label: string; href: string }

/** Field key from a label ("Your email" -> "your_email"), unique among `taken`. */
export function deriveFieldKey(label: string, taken: Iterable<string> = []): string {
  const used = new Set(taken);
  let base = slugify(label, 36).replace(/-/g, "_");
  if (!/^[a-z]/.test(base)) base = `field_${base}`.replace(/_+$/, "");
  base = base.slice(0, 36).replace(/_+$/, "") || "field";
  let key = base;
  for (let n = 2; used.has(key); n++) key = `${base}_${n}`;
  return key;
}

/** Suggest a site address from its name. Returns "" when nothing usable remains. */
export function suggestSlug(name: string): string {
  let s = slugify(name, 40);
  if (s.length < 3) s = s ? `${s}-site` : "";
  return s && !validateSiteSlug(s) ? s : s ? `${s}-site`.slice(0, 40) : "";
}

export function cleanNav(input: unknown): { value: NavLink[]; errors: string[] } {
  const errors: string[] = [];
  if (input === undefined || input === null) return { value: [], errors };
  if (!Array.isArray(input)) return { value: [], errors: ["Menu links must be a list."] };
  if (input.length > MAX_NAV) errors.push(`Use at most ${MAX_NAV} menu links.`);
  const value: NavLink[] = [];
  input.slice(0, MAX_NAV).forEach((raw, i) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const label = typeof r.label === "string" ? r.label.trim() : "";
    const href = typeof r.href === "string" ? r.href.trim() : "";
    if (!label && !href) return;
    if (!label || label.length > 40) errors.push(`Menu link ${i + 1}: add a label (up to 40 characters).`);
    if (!safeHref(href)) errors.push(`Menu link ${i + 1}: use a page address like /about, a web address or #section.`);
    value.push({ label, href });
  });
  return { value, errors };
}

/** Theme from user input; unknown values fall back to defaults (never an error). */
export function cleanTheme(input: unknown): SiteTheme {
  return resolveTheme(input && typeof input === "object" ? (input as Partial<SiteTheme>) : null);
}

export interface FormInput {
  name: string;
  fields: FormFieldDef[];
  submitLabel: string;
  successMessage: string;
  consentLabel: string | null;
  addToSegmentId: string | null;
  campaignId: string | null;
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const optId = (v: unknown) => (typeof v === "string" && UUID.test(v) ? v : null);

/** Shape-clean a form definition from the editor/API. Keys are derived from labels when missing. Validation is domain/forms. */
export function cleanFormInput(raw: Record<string, unknown>, existing?: Partial<FormInput>): { value: FormInput; errors: string[] } {
  const errors: string[] = [];
  const has = (k: string) => Object.hasOwn(raw, k);
  const name = has("name") ? str(raw.name) : existing?.name ?? "";
  if (!name) errors.push("Give the form a name.");
  if (name.length > 80) errors.push("Form names can be up to 80 characters.");
  let fields: FormFieldDef[] = existing?.fields ?? [];
  if (has("fields")) {
    if (!Array.isArray(raw.fields)) {
      errors.push("Fields must be a list.");
      fields = [];
    } else {
      const taken: string[] = [];
      fields = raw.fields.map((f) => {
        const r = (f ?? {}) as Record<string, unknown>;
        const label = str(r.label).slice(0, 120);
        const type = FIELD_TYPES.includes(r.type as FormFieldDef["type"]) ? (r.type as FormFieldDef["type"]) : (str(r.type) as FormFieldDef["type"]);
        const key = str(r.key) || deriveFieldKey(label, taken);
        taken.push(key);
        const out: FormFieldDef = { key, label, type, required: r.required === true };
        if (type === "select") out.options = Array.isArray(r.options) ? r.options.map(str).filter(Boolean).slice(0, 30) : [];
        return out;
      });
    }
  }
  const submitLabel = (has("submitLabel") ? str(raw.submitLabel) : existing?.submitLabel ?? "") || "Send message";
  if (submitLabel.length > 40) errors.push("The button label can be up to 40 characters.");
  const successMessage = (has("successMessage") ? str(raw.successMessage) : existing?.successMessage ?? "") || "Thanks! We will be in touch soon.";
  if (successMessage.length > 500) errors.push("The thank-you message can be up to 500 characters.");
  const consentLabel = has("consentLabel") ? str(raw.consentLabel) || null : existing?.consentLabel ?? null;
  if (consentLabel && consentLabel.length > 300) errors.push("The permission text can be up to 300 characters.");
  const addToSegmentId = has("addToSegmentId") ? optId(raw.addToSegmentId) : existing?.addToSegmentId ?? null;
  const campaignId = has("campaignId") ? optId(raw.campaignId) : existing?.campaignId ?? null;
  return { value: { name, fields, submitLabel, successMessage, consentLabel, addToSegmentId, campaignId }, errors };
}

/** Starter form: name, email (required), message, with an opt-in checkbox. */
export function starterForm(): Pick<FormInput, "fields" | "consentLabel" | "submitLabel" | "successMessage"> {
  return {
    fields: [
      { key: "name", label: "Name", type: "text", required: true },
      { key: "email", label: "Email", type: "email", required: true },
      { key: "message", label: "Message", type: "textarea", required: false },
    ],
    consentLabel: "Send me occasional news and offers by email.",
    submitLabel: "Send message",
    successMessage: "Thanks! We will be in touch soon.",
  };
}

/** Good-looking starting blocks for a new site's home page (with its contact form) or a new page. */
export function starterBlocks(kind: "home" | "page" | "landing", siteName: string, formId?: string): PageBlock[] {
  if (kind === "home") {
    const hero: Extract<PageBlock, { type: "hero" }> = { type: "hero", heading: `Welcome to ${siteName}`.slice(0, 120), subheading: "Say in one sentence who you help and what they get." };
    const blocks: PageBlock[] = [
      formId ? { ...hero, ctaLabel: "Get in touch", ctaHref: "#form" } : hero,
      defaultPageBlock("features"),
      { type: "text", heading: "About us", body: "Tell visitors who you are, where you work and why people choose you." },
    ];
    if (formId) blocks.push({ type: "form", formId, heading: "Get in touch" });
    return blocks;
  }
  if (kind === "landing") return [defaultPageBlock("hero"), defaultPageBlock("text")];
  return [{ type: "text", heading: "A heading for this page", body: "Write what this page is about." }];
}

/**
 * Hosted-page links: site-relative paths ("/about") point at the site's public URL; anchors and absolute URLs stay.
 * `toPublic(path)` builds the public URL of a site path.
 */
export function publicLink(href: string | undefined, toPublic: (path: string) => string): string | undefined {
  if (!href) return href;
  const safe = safeHref(href);
  if (!safe || !safe.startsWith("/")) return href;
  const [pathPart, rest = ""] = splitOnce(safe);
  return toPublic(pathPart || "/") + rest;
}

function splitOnce(href: string): [string, string] {
  const i = href.search(/[?#]/);
  return i < 0 ? [href, ""] : [href.slice(0, i), href.slice(i)];
}

export function rewriteBlockLinks(blocks: PageBlock[], toPublic: (path: string) => string): PageBlock[] {
  return blocks.map((b) => {
    switch (b.type) {
      case "hero": return { ...b, ctaHref: publicLink(b.ctaHref, toPublic) };
      case "cta": return { ...b, href: publicLink(b.href, toPublic) ?? b.href };
      default: return b;
    }
  });
}

/** Path segments of a site path ("/a/b" -> ["a","b"], "/" -> []). */
export const pathSegments = (path: string) => path.split("/").filter(Boolean);

/** Absolute public API URL from a publicHref (publicHref targets /p/...; public API routes live at /api/public/...). */
export function toPublicApiUrl(publicHref: string): string {
  return publicHref.replace(/\/p\/([^/]+)\//, "/api/public/$1/");
}

const FONT_STACKS: Record<SiteTheme["font"], string> = {
  sans: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
  serif: "Georgia, 'Times New Roman', serif",
  rounded: "ui-rounded, 'SF Pro Rounded', system-ui, sans-serif",
};

/**
 * The hosted page is served inside the app's root layout, whose global styles (Tailwind preflight, body classes,
 * dark color-scheme) would otherwise leak in. These rules restore a standalone small-business page look.
 * Only validated theme values are interpolated.
 */
export function hostFixCss(theme: SiteTheme): string {
  const t = theme;
  const on = textOn(t.primary);
  // Restores what the host app's CSS reset takes away; layout and component styles come from the page stylesheet.
  return `:root{color-scheme:light}html{background:${t.background}}
body.font-sans,body{font-family:${FONT_STACKS[t.font]};font-size:17px;line-height:1.65;color:${t.text};background:${t.background}}
main p{margin:0 0 1em}main p:last-child{margin-bottom:0}h1,h2,h3{font-weight:700}
figure{margin:0}a{color:${t.primary}}.btn,a.btn{color:${on}}header.site a.brand,header.site nav a,footer.site a{color:inherit}
.form-error{background:#fef2f2;color:#991b1b;border-radius:${t.radius}px;padding:12px 14px;margin:0 0 18px}
.done{scroll-margin-top:24px}
html,body{max-width:100%;overflow-x:hidden}img{max-width:100%}`;
}

/** Human-readable error for a rejected public submission (labels from the form; never echoes visitor input). */
export function submissionErrorText(fields: FormFieldDef[], keys: string[], reason?: string): string {
  if (reason === "rate") return "Too many tries. Please wait a minute and send again.";
  if (reason === "gone") return "This form is no longer available.";
  if (reason === "fast") return "That was sent before the page was ready, so nothing was sent. Please fill in the form again and press send.";
  if (reason === "again") return "Sorry, something went wrong, so nothing was sent. Please fill in the form again and press send.";
  const labels = keys.map((k) => fields.find((f) => f.key === k)?.label).filter((l): l is string => !!l);
  if (keys.includes("_form") && labels.length === 0) return "Please add your email address and send again.";
  return labels.length ? `Please check: ${labels.join(", ")}.` : "Please check the form and send again.";
}

/** Plain text of a page's blocks, for internal search. */
export function blocksText(blocks: PageBlock[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    switch (b.type) {
      case "hero": parts.push(b.heading, b.subheading ?? ""); break;
      case "text": parts.push(b.heading ?? "", b.body); break;
      case "features": parts.push(b.heading ?? "", ...b.items.flatMap((i) => [i.title, i.body])); break;
      case "cta": parts.push(b.heading, b.body ?? ""); break;
      case "faq": parts.push(b.heading ?? "", ...b.items.flatMap((i) => [i.q, i.a])); break;
      case "image": parts.push(b.alt, b.caption ?? ""); break;
      case "form": parts.push(b.heading ?? ""); break;
    }
  }
  return parts.filter(Boolean).join(" ").slice(0, 4000);
}

/**
 * Short, readable form of a public site address for screens: host plus the site's own part of the path, with the
 * technical middle elided ("one.example/…/northwind-studio/spring"). The full link stays available to copy/open.
 */
export function friendlyAddress(url: string, siteSlug: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  const segs = u.pathname.split("/").filter(Boolean);
  const at = segs.findIndex((s, i) => s === "s" && segs[i + 1] === siteSlug);
  const tail = at >= 0 ? segs.slice(at + 1) : segs;
  const mid = at > 0 ? "/…" : "";
  return `${u.host}${mid}${tail.length ? "/" + tail.join("/") : ""}`;
}

/* ───────────── example (starter) text ───────────── */

/** Starter headings and labels that read fine on a real page; everything else in the starters is an instruction. */
const USABLE_STARTER_TEXT = new Set([
  "About us", "Why choose us", "Get in touch", "Contact us", "Get started", "Questions", "Fast", "Reliable", "Local",
  "Ready when you are", "How much does it cost?", "#form",
]);
const SENTINEL = "\u0000site";

function blockStrings(b: PageBlock): string[] {
  switch (b.type) {
    case "hero": return [b.heading, b.subheading ?? "", b.ctaLabel ?? ""];
    case "text": return [b.heading ?? "", b.body];
    case "image": return [b.alt, b.caption ?? ""];
    case "features": return [b.heading ?? "", ...(Array.isArray(b.items) ? b.items : []).flatMap((i) => [i?.title ?? "", i?.body ?? ""])];
    case "cta": return [b.heading, b.body ?? "", b.label];
    case "form": return [b.heading ?? ""];
    case "faq": return [b.heading ?? "", ...(Array.isArray(b.items) ? b.items : []).flatMap((i) => [i?.q ?? "", i?.a ?? ""])];
    default: return []; // unknown/legacy block types never break a page listing
  }
}

/** Instruction text the starters put on new pages ("Say in one sentence who you help..."). Derived, so new starter copy is covered. */
export const EXAMPLE_TEXT: ReadonlySet<string> = new Set(
  [
    ...(["home", "page", "landing"] as const).flatMap((k) => starterBlocks(k, SENTINEL, "f")),
    ...(["hero", "text", "image", "features", "cta", "form", "faq"] as const).map((t) => defaultPageBlock(t)),
  ]
    .flatMap(blockStrings)
    .map((s) => s.trim())
    .filter((s) => s && !s.includes(SENTINEL) && !USABLE_STARTER_TEXT.has(s)),
);

const BLOCK_NAMES: Record<PageBlock["type"], string> = {
  hero: "Hero", text: "Text", image: "Image", features: "Features", cta: "Call to action", form: "Form", faq: "Questions",
};

/** Blocks that still contain unedited example text, in page order (block number is 1-based, as people count). */
export function unfinishedBlocks(blocks: PageBlock[]): Array<{ index: number; type: PageBlock["type"]; name: string; examples: string[] }> {
  const out: Array<{ index: number; type: PageBlock["type"]; name: string; examples: string[] }> = [];
  blocks.forEach((b, i) => {
    if (!b || typeof b !== "object") return;
    const examples = blockStrings(b).map((s) => (typeof s === "string" ? s.trim() : "")).filter((s) => EXAMPLE_TEXT.has(s));
    if (examples.length) out.push({ index: i + 1, type: b.type, name: BLOCK_NAMES[b.type] ?? "Block", examples });
  });
  return out;
}

/** Plain-language publish errors for unfinished example text (one per block). */
export function exampleTextErrors(blocks: PageBlock[]): string[] {
  return unfinishedBlocks(blocks).map((u) => `Block ${u.index} (${u.name}) still has example text: replace "${u.examples[0]}"${u.examples.length > 1 ? ` and ${u.examples.length - 1} more` : ""} with your own words, or remove the block.`);
}
