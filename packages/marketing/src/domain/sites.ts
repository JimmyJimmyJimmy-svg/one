/**
 * Hosted sites: slugs, page paths, publish checks, sitemap.xml and robots.txt.
 * Public URLs are `/s/<siteSlug><path>` on the app origin (custom domains later).
 */
import { referencedFormIds, validatePageBlocks, type PageBlock } from "./blocks.ts";
import { escapeHtml } from "./text.ts";

/** Site slugs that would collide with app routes or read as official. */
export const RESERVED_SITE_SLUGS = new Set([
  "admin", "api", "app", "assets", "auth", "help", "login", "logout", "new", "settings", "signup", "static", "support", "www",
]);

export function validateSiteSlug(slug: string): string | null {
  if (!/^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/.test(slug)) return "Use 3-40 lowercase letters, digits or hyphens.";
  if (slug.includes("--")) return "Avoid double hyphens.";
  if (RESERVED_SITE_SLUGS.has(slug)) return "That address is reserved. Try another.";
  return null;
}

/** Normalize a page path: leading slash, lowercase, no trailing slash (except home "/"), safe segments only. */
export function normalizePath(input: string): string | null {
  const segs = input.trim().toLowerCase().split("/").filter(Boolean);
  if (segs.length > 4) return null;
  for (const s of segs) if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(s)) return null;
  if (segs[0] === "sitemap.xml" || segs[0] === "robots.txt") return null;
  return "/" + segs.join("/");
}

export function publicUrl(origin: string, siteSlug: string, path: string): string {
  return `${origin.replace(/\/+$/, "")}/s/${siteSlug}${path === "/" ? "" : path}`;
}

export interface PublishablePage {
  title: string;
  metaDescription?: string | null;
  path: string;
  blocks: PageBlock[];
}

/** Errors that block publishing, plus SEO warnings that don't. */
export function publishCheck(page: PublishablePage, existingFormIds: Set<string>): { errors: string[]; warnings: string[] } {
  const errors = validatePageBlocks(page.blocks, { publish: true });
  const warnings: string[] = [];
  if (!page.title.trim()) errors.push("Add a page title.");
  else if (page.title.length > 60) warnings.push("Titles over 60 characters get cut off in search results.");
  if (normalizePath(page.path) !== page.path) errors.push("The page address is not valid.");
  for (const id of referencedFormIds(page.blocks)) if (!existingFormIds.has(id)) errors.push("A form on this page no longer exists.");
  const desc = page.metaDescription?.trim() ?? "";
  if (!desc) warnings.push("Add a description: search engines show it under your title.");
  else if (desc.length > 160) warnings.push("Descriptions over 160 characters get cut off.");
  const h1s = page.blocks.filter((b) => b.type === "hero").length;
  if (h1s === 0) warnings.push("Pages usually start with a hero block (it holds the main heading).");
  if (h1s > 1) warnings.push("More than one hero block means more than one main heading.");
  return { errors, warnings };
}

export function sitemapXml(origin: string, siteSlug: string, pages: Array<{ path: string; updatedAt: string }>): string {
  const urls = pages
    .map((p) => `<url><loc>${escapeHtml(publicUrl(origin, siteSlug, p.path))}</loc><lastmod>${p.updatedAt.slice(0, 10)}</lastmod></url>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;
}

/**
 * robots.txt for a site served on its OWN domain (custom domains, later). On the shared app origin crawlers only
 * read the origin's /robots.txt (owned by the app shell); there, the per-page noindex meta is what applies.
 */
export function robotsTxt(origin: string, siteSlug: string, noindex: boolean): string {
  if (noindex) return "User-agent: *\nDisallow: /\n";
  return `User-agent: *\nAllow: /s/${siteSlug}\nSitemap: ${publicUrl(origin, siteSlug, "/sitemap.xml")}\n`;
}
