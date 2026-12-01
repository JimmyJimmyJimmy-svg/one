/**
 * Block model shared by site pages and emails. Blocks are typed JSON, validated on write and rendered with
 * every piece of text escaped (there is deliberately no raw-HTML block). Defaults look right untouched.
 */
import { safeHref } from "./text.ts";

export interface FormFieldDef {
  key: string;
  label: string;
  type: "text" | "email" | "tel" | "textarea" | "select" | "checkbox";
  required?: boolean;
  options?: string[];
}

export type PageBlock =
  | { type: "hero"; heading: string; subheading?: string; ctaLabel?: string; ctaHref?: string; imageUrl?: string; imageAlt?: string }
  | { type: "text"; heading?: string; body: string }
  | { type: "image"; url: string; alt: string; caption?: string }
  | { type: "features"; heading?: string; items: Array<{ title: string; body: string }> }
  | { type: "cta"; heading: string; body?: string; label: string; href: string }
  | { type: "form"; formId: string; heading?: string }
  | { type: "faq"; heading?: string; items: Array<{ q: string; a: string }> };

export type EmailBlock =
  | { type: "heading"; text: string }
  | { type: "text"; body: string }
  | { type: "button"; label: string; href: string }
  | { type: "image"; url: string; alt: string; href?: string }
  | { type: "divider" };

export type PageBlockType = PageBlock["type"];
export type EmailBlockType = EmailBlock["type"];

export const PAGE_BLOCK_TYPES: PageBlockType[] = ["hero", "text", "image", "features", "cta", "form", "faq"];
export const EMAIL_BLOCK_TYPES: EmailBlockType[] = ["heading", "text", "button", "image", "divider"];
export const MAX_BLOCKS = 40;
const MAX_TEXT = 5000;

/** Sensible starting content for a newly added block. */
export function defaultPageBlock(type: PageBlockType): PageBlock {
  switch (type) {
    case "hero": return { type, heading: "A clear promise in a few words", subheading: "One sentence on who it is for and what they get.", ctaLabel: "Get started", ctaHref: "#form" };
    case "text": return { type, heading: "About us", body: "Tell visitors what you do and why it matters to them." };
    case "image": return { type, url: "", alt: "" };
    case "features": return { type, heading: "Why choose us", items: [
      { title: "Fast", body: "Say what is quick about working with you." },
      { title: "Reliable", body: "Say what people can count on." },
      { title: "Local", body: "Say where you work and who you serve." },
    ] };
    case "cta": return { type, heading: "Ready when you are", label: "Contact us", href: "#form" };
    case "form": return { type, formId: "", heading: "Get in touch" };
    case "faq": return { type, heading: "Questions", items: [{ q: "How much does it cost?", a: "Explain how pricing works." }] };
  }
}

export function defaultEmailBlock(type: EmailBlockType): EmailBlock {
  switch (type) {
    case "heading": return { type, text: "A short, specific headline" };
    case "text": return { type, body: "Write like you talk. One idea per email." };
    case "button": return { type, label: "Read more", href: "https://" };
    case "image": return { type, url: "", alt: "" };
    case "divider": return { type };
  }
}

/** Blocks a new email starts with (POST templates without blocks). */
export function starterEmailBlocks(): EmailBlock[] {
  return [
    { type: "heading", text: "A short, specific headline" },
    { type: "text", body: "Hi there,\n\nWrite like you talk. One idea per email, and one clear next step." },
    { type: "button", label: "Find out more", href: "https://example.com" },
  ];
}

/** Starter labels that read fine in a real email; the other starter strings are instructions. */
const USABLE_EMAIL_STARTER_TEXT = new Set(["find out more", "read more"]);
const normText = (s: unknown) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().toLowerCase() : "");

/** Sample text a new email or a newly added block starts with. Derived, so new starter copy is covered. */
const RAW_EMAIL_EXAMPLES: string[] = [...starterEmailBlocks(), ...EMAIL_BLOCK_TYPES.map((t) => defaultEmailBlock(t))]
  .flatMap((b) => (b.type === "heading" ? [b.text] : b.type === "text" ? [b.body] : []));
export const EMAIL_EXAMPLE_TEXT: ReadonlySet<string> = new Set(
  RAW_EMAIL_EXAMPLES.map(normText).filter((s) => s && !USABLE_EMAIL_STARTER_TEXT.has(s)),
);
/** The starter button link exactly (a real page on any domain is fine). */
const EXAMPLE_LINK = /^https?:\/\/(www\.)?example\.com\/?$/i;
/**
 * The sample SENTENCES (instructions) inside the starter text, so a half-edited block ("Hi Sam," kept, the
 * "Write like you talk..." instruction left in) is still caught. Greetings and labels ("Hi there,") are not instructions.
 */
const EMAIL_EXAMPLE_SENTENCES: string[] = [...new Set(
  RAW_EMAIL_EXAMPLES.flatMap((t) => t.split(/\n+|(?<=[.!?])\s+/)).map((x) => normText(x).replace(/[.!?]+$/, ""))
    .filter((x) => x.length >= 12 && !/^(hi|hello|dear)\b/.test(x)),
)];
function sampleIn(v: unknown): string | null {
  const n = normText(v);
  if (!n) return null;
  if (EMAIL_EXAMPLE_TEXT.has(n)) return n;
  return EMAIL_EXAMPLE_SENTENCES.find((x) => n.includes(x)) ?? null;
}

const EMAIL_BLOCK_NAMES: Record<EmailBlockType, string> = { heading: "Heading", text: "Text", button: "Button", image: "Image", divider: "Divider" };

/**
 * Plain-language send errors for blocks that still hold the sample text or the sample link (one per block).
 * Sending, scheduling and turning a sequence on refuse these; test sends and previews do not.
 */
export function emailExampleTextErrors(blocks: unknown): string[] {
  if (!Array.isArray(blocks)) return [];
  const out: string[] = [];
  blocks.forEach((raw, i) => {
    const b = raw as Record<string, unknown> | null;
    if (!b || typeof b !== "object" || !EMAIL_BLOCK_TYPES.includes(b.type as EmailBlockType)) return;
    const name = EMAIL_BLOCK_NAMES[b.type as EmailBlockType];
    const hit = [b.text, b.body].map(sampleIn).find((x): x is string => !!x);
    if (hit) {
      const low = (EMAIL_EXAMPLE_SENTENCES.find((x) => hit.includes(x)) ?? hit).slice(0, 60);
      const shown = low.charAt(0).toUpperCase() + low.slice(1);
      out.push(`Block ${i + 1} (${name}) still has the sample text "${shown}". Replace it with your own words, or remove the block.`);
      return;
    }
    const links = [b.href].filter((v): v is string => typeof v === "string" && EXAMPLE_LINK.test(v.trim()));
    if (links.length) out.push(`Block ${i + 1} (${name}) still links to the sample address ${links[0]!.trim().slice(0, 60)}. Add your own link.`);
  });
  return out;
}

type Check = (cond: boolean, msg: string) => void;

function str(check: Check, where: string, v: unknown, required: boolean, max = MAX_TEXT): void {
  if (v === undefined || v === null || v === "") {
    check(!required, `${where} is required.`);
    return;
  }
  check(typeof v === "string", `${where} must be text.`);
  if (typeof v === "string") check(v.length <= max, `${where} is too long (max ${max} characters).`);
}

function href(check: Check, where: string, v: unknown, required: boolean): void {
  if (v === undefined || v === "") return check(!required, `${where} is required.`);
  check(safeHref(v) !== null, `${where} must be a web address (https://...), a page path (/...) or #section.`);
}

function list(check: Check, where: string, v: unknown, min: number, max: number): v is unknown[] {
  const ok = Array.isArray(v) && v.length >= min && v.length <= max;
  check(ok, `${where} needs between ${min} and ${max} items.`);
  return ok;
}

/** Validate a page block list. `publish` mode also requires content that drafts may leave empty. */
export function validatePageBlocks(blocks: unknown, opts: { publish?: boolean } = {}): string[] {
  const errors: string[] = [];
  if (!Array.isArray(blocks)) return ["Blocks must be a list."];
  if (blocks.length > MAX_BLOCKS) errors.push(`A page can have at most ${MAX_BLOCKS} blocks.`);
  if (opts.publish && blocks.length === 0) errors.push("Add at least one block before publishing.");
  const pub = !!opts.publish;
  blocks.forEach((raw, i) => {
    const b = raw as Record<string, unknown>;
    const at = `Block ${i + 1}`;
    const check: Check = (c, m) => { if (!c) errors.push(`${at}: ${m}`); };
    if (!b || typeof b !== "object" || !PAGE_BLOCK_TYPES.includes(b.type as PageBlockType)) {
      errors.push(`${at}: unknown block type.`);
      return;
    }
    switch (b.type as PageBlockType) {
      case "hero":
        str(check, "Heading", b.heading, true, 120);
        str(check, "Subheading", b.subheading, false, 300);
        str(check, "Button label", b.ctaLabel, false, 40);
        href(check, "Button link", b.ctaHref, !!b.ctaLabel);
        if (b.imageUrl) { href(check, "Image", b.imageUrl, true); str(check, "Image description", b.imageAlt, pub, 200); }
        break;
      case "text":
        str(check, "Heading", b.heading, false, 120);
        str(check, "Text", b.body, true);
        break;
      case "image":
        href(check, "Image", b.url, pub);
        str(check, "Image description", b.alt, pub, 200);
        str(check, "Caption", b.caption, false, 300);
        break;
      case "features":
        str(check, "Heading", b.heading, false, 120);
        if (list(check, "Features", b.items, 1, 6)) {
          (b.items as Array<Record<string, unknown>>).forEach((it, j) => {
            str(check, `Feature ${j + 1} title`, it?.title, true, 80);
            str(check, `Feature ${j + 1} text`, it?.body, true, 600);
          });
        }
        break;
      case "cta":
        str(check, "Heading", b.heading, true, 120);
        str(check, "Text", b.body, false, 600);
        str(check, "Button label", b.label, true, 40);
        href(check, "Button link", b.href, true);
        break;
      case "form":
        str(check, "Form", b.formId, pub, 64);
        str(check, "Heading", b.heading, false, 120);
        break;
      case "faq":
        str(check, "Heading", b.heading, false, 120);
        if (list(check, "Questions", b.items, 1, 20)) {
          (b.items as Array<Record<string, unknown>>).forEach((it, j) => {
            str(check, `Question ${j + 1}`, it?.q, true, 200);
            str(check, `Answer ${j + 1}`, it?.a, true, 2000);
          });
        }
        break;
    }
  });
  return errors;
}

export function validateEmailBlocks(blocks: unknown): string[] {
  const errors: string[] = [];
  if (!Array.isArray(blocks)) return ["Blocks must be a list."];
  if (blocks.length === 0) errors.push("Add at least one block.");
  if (blocks.length > MAX_BLOCKS) errors.push(`An email can have at most ${MAX_BLOCKS} blocks.`);
  blocks.forEach((raw, i) => {
    const b = raw as Record<string, unknown>;
    const at = `Block ${i + 1}`;
    const check: Check = (c, m) => { if (!c) errors.push(`${at}: ${m}`); };
    if (!b || typeof b !== "object" || !EMAIL_BLOCK_TYPES.includes(b.type as EmailBlockType)) {
      errors.push(`${at}: unknown block type.`);
      return;
    }
    switch (b.type as EmailBlockType) {
      case "heading": str(check, "Heading", b.text, true, 200); break;
      case "text": str(check, "Text", b.body, true); break;
      case "button": str(check, "Button label", b.label, true, 40); href(check, "Button link", b.href, true); break;
      case "image": href(check, "Image", b.url, true); str(check, "Image description", b.alt, true, 200); href(check, "Image link", b.href, false); break;
      case "divider": break;
    }
  });
  return errors;
}

/** Move a block up/down; out-of-range moves are no-ops. Returns a new array. */
export function moveBlock<T>(blocks: T[], from: number, to: number): T[] {
  if (from < 0 || from >= blocks.length || to < 0 || to >= blocks.length || from === to) return blocks;
  const next = [...blocks];
  const [b] = next.splice(from, 1);
  next.splice(to, 0, b as T);
  return next;
}

/** Form ids referenced by a page (so publish can check they exist and the renderer can load them). */
export function referencedFormIds(blocks: PageBlock[]): string[] {
  return [...new Set(blocks.flatMap((b) => (b.type === "form" && b.formId ? [b.formId] : [])))];
}
