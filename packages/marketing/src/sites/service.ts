/**
 * Website data layer: sites, pages, forms, submissions. Every function checks its permission and does its writes,
 * audit, search and events in ONE ctx.db.tx. The HTTP api, the UI pages, the agent tool and the entity card all go
 * through here, so a human and an agent can do exactly the same things.
 */
import type { ModuleContext, Sql } from "@one/contract";
import { AI, PERM } from "../shared/types.ts";
import { HttpError, badRequest, isUuid, notFound } from "../shared/http.ts";
import { referencedFormIds, validatePageBlocks, type FormFieldDef, type PageBlock } from "../domain/blocks.ts";
import { validateFormDef } from "../domain/forms.ts";
import { normalizePath, publishCheck, validateSiteSlug } from "../domain/sites.ts";
import type { SiteTheme } from "../domain/render.ts";
import {
  blocksText, cleanFormInput, cleanNav, exampleTextErrors, unfinishedBlocks, cleanTheme, pathSegments, starterBlocks, starterForm, suggestSlug, type FormInput, type NavLink,
} from "./logic.ts";

/* ───────────── rows + API shapes ───────────── */

interface SiteRow {
  id: string; name: string; slug: string; status: "draft" | "published"; theme: Partial<SiteTheme>; nav: NavLink[];
  footer_text: string; noindex: boolean; published_at: string | null; created_at: string; updated_at: string;
}
interface PageRow {
  id: string; site_id: string; kind: "page" | "landing"; path: string; title: string; meta_description: string | null;
  draft_blocks: PageBlock[]; published_blocks: PageBlock[] | null; status: "draft" | "published" | "unpublished";
  published_at: string | null; campaign_id: string | null; created_at: string; updated_at: string;
}
interface FormRow {
  id: string; name: string; fields: FormFieldDef[]; submit_label: string; success_message: string; consent_label: string | null;
  add_to_segment_id: string | null; campaign_id: string | null; created_at: string; updated_at: string;
}
interface SubmissionRow {
  id: string; form_id: string; page_id: string | null; contact_id: string | null; data: Record<string, string | boolean>;
  consent_given: boolean; utm: Record<string, string>; referrer: string | null; created_at: string;
}

export interface Site {
  id: string; name: string; slug: string; status: "draft" | "published"; theme: SiteTheme; nav: NavLink[]; footerText: string;
  noindex: boolean; publishedAt: string | null; url: string; updatedAt: string;
}
export interface Page {
  id: string; siteId: string; kind: "page" | "landing"; path: string; title: string; metaDescription: string | null;
  draftBlocks: PageBlock[]; publishedBlocks: PageBlock[] | null; status: "draft" | "published" | "unpublished";
  publishedAt: string | null; campaignId: string | null; url: string; editUrl: string; hasUnpublishedChanges: boolean; updatedAt: string;
  /** Block numbers (1-based) of the draft that still hold example text; publishing is refused until they are finished. */
  unfinishedBlocks: number[];
  /** The live version shows example text to visitors (published before this check existed). */
  liveHasExampleText: boolean;
}
export interface Form {
  id: string; name: string; fields: FormFieldDef[]; submitLabel: string; successMessage: string; consentLabel: string | null;
  addToSegmentId: string | null; campaignId: string | null; updatedAt: string;
}
export interface Submission {
  id: string; formId: string; pageId: string | null; contactId: string | null; data: Record<string, string | boolean>;
  consentGiven: boolean; utm: Record<string, string>; referrer: string | null; createdAt: string;
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v == null ? null : String(v));

export const siteUrl = (ctx: ModuleContext, slug: string, path = "/") => ctx.publicHref("s", slug, ...pathSegments(path));

function toSite(ctx: ModuleContext, r: SiteRow): Site {
  return {
    id: r.id, name: r.name, slug: r.slug, status: r.status, theme: cleanTheme(r.theme), nav: Array.isArray(r.nav) ? r.nav : [],
    footerText: r.footer_text, noindex: r.noindex, publishedAt: iso(r.published_at), url: siteUrl(ctx, r.slug), updatedAt: iso(r.updated_at)!,
  };
}
function toPage(ctx: ModuleContext, r: PageRow, slug: string): Page {
  return {
    id: r.id, siteId: r.site_id, kind: r.kind, path: r.path, title: r.title, metaDescription: r.meta_description,
    draftBlocks: r.draft_blocks ?? [], publishedBlocks: r.published_blocks, status: r.status, publishedAt: iso(r.published_at),
    campaignId: r.campaign_id, url: siteUrl(ctx, slug, r.path), editUrl: ctx.href("sites", r.site_id, "pages", r.id),
    hasUnpublishedChanges: r.status === "published" && JSON.stringify(r.draft_blocks) !== JSON.stringify(r.published_blocks),
    updatedAt: iso(r.updated_at)!,
    unfinishedBlocks: unfinishedBlocks(r.draft_blocks ?? []).map((u) => u.index),
    liveHasExampleText: r.status === "published" && unfinishedBlocks(r.published_blocks ?? []).length > 0,
  };
}
export function toForm(r: FormRow): Form {
  return {
    id: r.id, name: r.name, fields: r.fields ?? [], submitLabel: r.submit_label, successMessage: r.success_message,
    consentLabel: r.consent_label, addToSegmentId: r.add_to_segment_id, campaignId: r.campaign_id, updatedAt: iso(r.updated_at)!,
  };
}
const toSubmission = (r: SubmissionRow): Submission => ({
  id: r.id, formId: r.form_id, pageId: r.page_id, contactId: r.contact_id, data: r.data ?? {}, consentGiven: r.consent_given,
  utm: r.utm ?? {}, referrer: r.referrer, createdAt: iso(r.created_at)!,
});

/** Run a tx; unique violations become a readable 400. */
async function tx<T>(ctx: ModuleContext, fn: (sql: Sql) => Promise<T>, uniqueMessage = "That already exists."): Promise<T> {
  try {
    return await ctx.db.tx(fn);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === "23505") throw new HttpError(400, uniqueMessage);
    if (code === "23503") throw badRequest("A linked item no longer exists.");
    throw e;
  }
}

const strOpt = (v: unknown, max: number, what: string): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string") throw badRequest(`${what} must be text.`);
  const t = v.trim();
  if (t.length > max) throw badRequest(`${what} can be up to ${max} characters.`);
  return t || null;
};

/* ───────────── sites ───────────── */

export async function listSites(ctx: ModuleContext): Promise<Array<Site & { pageCount: number; livePages: number }>> {
  ctx.requirePermission(PERM.view);
  const rows = await ctx.db.tx((sql) => sql<SiteRow & { page_count: number; live_pages: number }>`
    select s.*, (select count(*)::int from one_marketing.pages p where p.site_id = s.id) as page_count,
      (select count(*)::int from one_marketing.pages p where p.site_id = s.id and p.status = 'published') as live_pages
    from one_marketing.sites s order by s.created_at`);
  return rows.map((r) => ({ ...toSite(ctx, r), pageCount: r.page_count, livePages: r.live_pages }));
}

async function siteRow(sql: Sql, id: string): Promise<SiteRow> {
  if (!isUuid(id)) throw notFound("Site not found.");
  const [r] = await sql<SiteRow>`select * from one_marketing.sites where id = ${id}`;
  if (!r) throw notFound("Site not found.");
  return r;
}

export async function getSite(ctx: ModuleContext, id: string): Promise<{ site: Site; pages: Page[] }> {
  ctx.requirePermission(PERM.view);
  return ctx.db.tx(async (sql) => {
    const s = await siteRow(sql, id);
    const pages = await sql<PageRow>`select * from one_marketing.pages where site_id = ${id} order by (path = '/') desc, path`;
    return { site: toSite(ctx, s), pages: pages.map((p) => toPage(ctx, p, s.slug)) };
  });
}

/** New site with a starter contact form and a Home page at "/" that looks finished. */
export async function createSite(ctx: ModuleContext, input: Record<string, unknown>): Promise<{ site: Site; homePageId: string; formId: string }> {
  ctx.requirePermission(PERM.site);
  const name = strOpt(input.name, 80, "Site name");
  if (!name) throw badRequest("Give your site a name.");
  const slug = (typeof input.slug === "string" && input.slug.trim() ? input.slug.trim().toLowerCase() : suggestSlug(name));
  const slugErr = slug ? validateSiteSlug(slug) : "Choose a web address for the site.";
  if (slugErr) throw badRequest(slugErr, { field: "slug" });
  const theme = cleanTheme(input.theme);
  const starter = starterForm();
  return tx(ctx, async (sql) => {
    const [taken] = await sql`select 1 from one_marketing.sites where slug = ${slug}`;
    if (taken) throw badRequest("Another site already uses that address.", { field: "slug" });
    const [s] = await sql<SiteRow>`
      insert into one_marketing.sites (workspace_id, name, slug, theme, nav, footer_text, noindex)
      values (${ctx.workspace.id}, ${name}, ${slug}, ${sql.json(theme)}, ${sql.json([])}, '', true) returning *`;
    const [f] = await sql<{ id: string }>`
      insert into one_marketing.forms (workspace_id, name, fields, submit_label, success_message, consent_label)
      values (${ctx.workspace.id}, ${`Contact form (${name})`.slice(0, 80)}, ${sql.json(starter.fields)}, ${starter.submitLabel},
        ${starter.successMessage}, ${starter.consentLabel}) returning id`;
    const blocks = starterBlocks("home", name, f!.id);
    const [p] = await sql<PageRow>`
      insert into one_marketing.pages (workspace_id, site_id, kind, path, title, meta_description, draft_blocks)
      values (${ctx.workspace.id}, ${s!.id}, 'page', '/', ${name}, ${`${name}: who we are, what we do and how to reach us.`.slice(0, 160)}, ${sql.json(blocks)})
      returning *`;
    await ctx.audit.log({ action: "marketing.site.created", targetType: "site", targetId: s!.id, data: { name, slug } });
    await indexPage(ctx, p!, name);
    return { site: toSite(ctx, s!), homePageId: p!.id, formId: f!.id };
  }, "Another site already uses that address.");
}

export async function updateSite(ctx: ModuleContext, id: string, input: Record<string, unknown>): Promise<Site> {
  ctx.requirePermission(PERM.site);
  const has = (k: string) => Object.hasOwn(input, k);
  const errors: string[] = [];
  let name: string | null | undefined;
  if (has("name")) {
    name = strOpt(input.name, 80, "Site name");
    if (!name) errors.push("Give your site a name.");
  }
  let slug: string | undefined;
  if (has("slug")) {
    slug = typeof input.slug === "string" ? input.slug.trim().toLowerCase() : "";
    const e = validateSiteSlug(slug);
    if (e) errors.push(e);
  }
  const nav = has("nav") ? cleanNav(input.nav) : null;
  if (nav) errors.push(...nav.errors);
  const footer = has("footerText") ? strOpt(input.footerText, 300, "Footer text") ?? "" : undefined;
  if (has("noindex") && typeof input.noindex !== "boolean") errors.push("Hide from search engines must be on or off.");
  if (errors.length) throw badRequest(errors[0]!, { errors });
  return tx(ctx, async (sql) => {
    const cur = await siteRow(sql, id);
    if (slug && slug !== cur.slug) {
      const [taken] = await sql`select 1 from one_marketing.sites where slug = ${slug} and id <> ${id}`;
      if (taken) throw badRequest("Another site already uses that address.", { field: "slug" });
    }
    const [s] = await sql<SiteRow>`
      update one_marketing.sites set
        name = ${name ?? cur.name}, slug = ${slug ?? cur.slug},
        theme = ${sql.json(has("theme") ? cleanTheme(input.theme) : cleanTheme(cur.theme))},
        nav = ${sql.json(nav ? nav.value : cur.nav ?? [])},
        footer_text = ${footer ?? cur.footer_text},
        noindex = ${has("noindex") ? (input.noindex as boolean) : cur.noindex},
        updated_at = now()
      where id = ${id} returning *`;
    await ctx.audit.log({ action: "marketing.site.updated", targetType: "site", targetId: id, data: { fields: Object.keys(input) } });
    return toSite(ctx, s!);
  }, "Another site already uses that address.");
}

export async function setSitePublished(ctx: ModuleContext, id: string, published: boolean): Promise<Site> {
  ctx.requirePermission(PERM.publish);
  return ctx.db.tx(async (sql) => {
    await siteRow(sql, id);
    const [s] = published
      ? await sql<SiteRow>`update one_marketing.sites set status = 'published', published_at = now(), updated_at = now() where id = ${id} returning *`
      : await sql<SiteRow>`update one_marketing.sites set status = 'draft', updated_at = now() where id = ${id} returning *`;
    await ctx.audit.log({ action: published ? "marketing.site.published" : "marketing.site.unpublished", targetType: "site", targetId: id });
    return toSite(ctx, s!);
  });
}

export async function deleteSite(ctx: ModuleContext, id: string): Promise<void> {
  ctx.requirePermission(PERM.publish);
  await ctx.db.tx(async (sql) => {
    const s = await siteRow(sql, id);
    const pages = await sql<{ id: string }>`delete from one_marketing.pages where site_id = ${id} returning id`;
    for (const p of pages) await ctx.search.remove("page", p.id);
    await sql`delete from one_marketing.sites where id = ${id}`;
    await ctx.audit.log({ action: "marketing.site.deleted", targetType: "site", targetId: id, data: { name: s.name, slug: s.slug } });
  });
}

/* ───────────── pages ───────────── */

async function pageWithSite(sql: Sql, id: string): Promise<{ page: PageRow; site: SiteRow }> {
  if (!isUuid(id)) throw notFound("Page not found.");
  const [p] = await sql<PageRow>`select * from one_marketing.pages where id = ${id}`;
  if (!p) throw notFound("Page not found.");
  const site = await siteRow(sql, p.site_id);
  return { page: p, site };
}

async function indexPage(ctx: ModuleContext, p: PageRow, siteName: string): Promise<void> {
  await ctx.search.index({
    type: "page", id: p.id, title: `${p.title} (${siteName})`,
    body: `${p.path} ${p.meta_description ?? ""} ${blocksText(p.draft_blocks ?? [])}`,
    url: ctx.href("sites", p.site_id, "pages", p.id), permission: PERM.view,
  });
}

export async function getPage(ctx: ModuleContext, id: string): Promise<{ page: Page; site: Site; stats: { visits: number; submissions: number } }> {
  ctx.requirePermission(PERM.view);
  return ctx.db.tx(async (sql) => {
    const { page, site } = await pageWithSite(sql, id);
    const [st] = await sql<{ visits: number; submissions: number }>`
      select count(*) filter (where kind = 'pageview')::int as visits, count(*) filter (where kind = 'form_submit')::int as submissions
      from one_marketing.analytics_events where page_id = ${id} and occurred_at > now() - interval '30 days'`;
    return { page: toPage(ctx, page, site.slug), site: toSite(ctx, site), stats: st ?? { visits: 0, submissions: 0 } };
  });
}

export async function listPages(ctx: ModuleContext, siteId?: string): Promise<Page[]> {
  ctx.requirePermission(PERM.view);
  return ctx.db.tx(async (sql) => {
    const rows = siteId
      ? await sql<PageRow & { slug: string }>`select p.*, s.slug from one_marketing.pages p join one_marketing.sites s on s.id = p.site_id where p.site_id = ${isUuid(siteId) ? siteId : null} order by p.path`
      : await sql<PageRow & { slug: string }>`select p.*, s.slug from one_marketing.pages p join one_marketing.sites s on s.id = p.site_id order by p.updated_at desc limit 200`;
    return rows.map((r) => toPage(ctx, r, r.slug));
  });
}

interface PageFields { title?: string; metaDescription?: string | null; path?: string; kind?: "page" | "landing"; campaignId?: string | null; blocks?: PageBlock[] }

function cleanPageInput(input: Record<string, unknown>, creating: boolean): PageFields {
  const has = (k: string) => Object.hasOwn(input, k);
  const out: PageFields = {};
  const errors: string[] = [];
  if (has("title") || creating) {
    const t = typeof input.title === "string" ? input.title.trim() : "";
    if (!t) errors.push("Add a page title.");
    else if (t.length > 120) errors.push("Page titles can be up to 120 characters.");
    out.title = t;
  }
  if (has("metaDescription")) {
    try { out.metaDescription = strOpt(input.metaDescription, 300, "Description"); } catch (e) { errors.push((e as Error).message); }
  }
  if (has("path") || creating) {
    const p = normalizePath(typeof input.path === "string" ? input.path : "");
    if (p === null) errors.push("Page addresses use lowercase letters, digits and hyphens, like /spring-offer.");
    else out.path = p;
  }
  if (has("kind") || creating) {
    const k = input.kind ?? "page";
    if (k !== "page" && k !== "landing") errors.push("Page type must be page or landing.");
    else out.kind = k;
  }
  if (has("campaignId")) {
    if (input.campaignId === null || input.campaignId === "") out.campaignId = null;
    else if (isUuid(input.campaignId)) out.campaignId = input.campaignId;
    else errors.push("Unknown campaign.");
  }
  if (has("blocks")) {
    const errs = validatePageBlocks(input.blocks);
    if (errs.length) errors.push(...errs);
    else out.blocks = input.blocks as PageBlock[];
  }
  if (errors.length) throw badRequest(errors[0]!, { errors });
  return out;
}

export async function createPage(ctx: ModuleContext, input: Record<string, unknown>): Promise<Page> {
  ctx.requirePermission(PERM.site);
  const siteId = input.siteId;
  if (!isUuid(siteId)) throw badRequest("Choose a site for the page.");
  const f = cleanPageInput(input, true);
  return tx(ctx, async (sql) => {
    const site = await siteRow(sql, siteId);
    const blocks = f.blocks ?? starterBlocks(f.kind === "landing" ? "landing" : "page", site.name);
    await assertFormsExist(sql, blocks);
    const [dupe] = await sql`select 1 from one_marketing.pages where site_id = ${siteId} and path = ${f.path!}`;
    if (dupe) throw badRequest("Another page on this site already uses that address.", { field: "path" });
    const [p] = await sql<PageRow>`
      insert into one_marketing.pages (workspace_id, site_id, kind, path, title, meta_description, draft_blocks, campaign_id)
      values (${ctx.workspace.id}, ${siteId}, ${f.kind!}, ${f.path!}, ${f.title!}, ${f.metaDescription ?? null}, ${sql.json(blocks)}, ${f.campaignId ?? null})
      returning *`;
    await ctx.audit.log({ action: "marketing.page.created", targetType: "page", targetId: p!.id, data: { siteId, path: p!.path } });
    await indexPage(ctx, p!, site.name);
    return toPage(ctx, p!, site.slug);
  }, "Another page on this site already uses that address.");
}

async function assertFormsExist(sql: Sql, blocks: PageBlock[]): Promise<void> {
  const ids = referencedFormIds(blocks);
  if (ids.some((i) => !isUuid(i))) throw badRequest("A form on this page does not exist.");
  if (!ids.length) return;
  const rows = await sql<{ id: string }>`select id from one_marketing.forms where id in ${sql(ids)}`;
  if (rows.length !== ids.length) throw badRequest("A form on this page does not exist.");
}

/** Save draft: title/SEO/address/type/campaign and the draft blocks. The live page changes only on publish. */
export async function updatePage(ctx: ModuleContext, id: string, input: Record<string, unknown>): Promise<Page> {
  ctx.requirePermission(PERM.site);
  const f = cleanPageInput(input, false);
  return tx(ctx, async (sql) => {
    const { page, site } = await pageWithSite(sql, id);
    if (f.blocks) await assertFormsExist(sql, f.blocks);
    if (f.path && f.path !== page.path) {
      const [dupe] = await sql`select 1 from one_marketing.pages where site_id = ${page.site_id} and path = ${f.path} and id <> ${id}`;
      if (dupe) throw badRequest("Another page on this site already uses that address.", { field: "path" });
    }
    const [p] = await sql<PageRow>`
      update one_marketing.pages set
        title = ${f.title ?? page.title},
        meta_description = ${f.metaDescription !== undefined ? f.metaDescription : page.meta_description},
        path = ${f.path ?? page.path}, kind = ${f.kind ?? page.kind},
        campaign_id = ${f.campaignId !== undefined ? f.campaignId : page.campaign_id},
        draft_blocks = ${sql.json(f.blocks ?? page.draft_blocks)}, updated_at = now()
      where id = ${id} returning *`;
    await ctx.audit.log({ action: "marketing.page.updated", targetType: "page", targetId: id, data: { fields: Object.keys(input) } });
    await indexPage(ctx, p!, site.name);
    return toPage(ctx, p!, site.slug);
  }, "Another page on this site already uses that address.");
}

export interface PublishResult { page: Page; warnings: string[]; siteLive: boolean; sitePublishedNow: boolean }

/**
 * Publish: blocking errors stop it (400 with the list); warnings are returned. Copies draft -> live. A site that
 * was never published goes live with its first published page (an explicitly unpublished site stays offline).
 */
export async function publishPage(ctx: ModuleContext, id: string): Promise<PublishResult> {
  ctx.requirePermission(PERM.publish);
  return ctx.db.tx(async (sql) => {
    const { page, site } = await pageWithSite(sql, id);
    const formIds = referencedFormIds(page.draft_blocks ?? []).filter(isUuid);
    const existing = formIds.length ? await sql<{ id: string }>`select id from one_marketing.forms where id in ${sql(formIds)}` : [];
    const check = publishCheck({ title: page.title, metaDescription: page.meta_description, path: page.path, blocks: page.draft_blocks ?? [] }, new Set(existing.map((r) => r.id)));
    // Starter instructions ("Say in one sentence...") must never reach visitors.
    check.errors.push(...exampleTextErrors(page.draft_blocks ?? []));
    if (check.errors.length) throw badRequest(check.errors[0]!, { errors: check.errors, warnings: check.warnings });
    const [p] = await sql<PageRow>`
      update one_marketing.pages set published_blocks = draft_blocks, status = 'published', published_at = now(), updated_at = now()
      where id = ${id} returning *`;
    let sitePublishedNow = false;
    if (site.status !== "published" && !site.published_at) {
      await sql`update one_marketing.sites set status = 'published', published_at = now(), updated_at = now() where id = ${site.id}`;
      sitePublishedNow = true;
    }
    const url = siteUrl(ctx, site.slug, p!.path);
    await ctx.audit.log({ action: "marketing.page.published", targetType: "page", targetId: id, data: { url, sitePublishedNow } });
    await indexPage(ctx, p!, site.name);
    await ctx.events.publish("marketing.page.published", { siteSlug: site.slug, path: p!.path, url });
    return { page: toPage(ctx, p!, site.slug), warnings: check.warnings, siteLive: site.status === "published" || sitePublishedNow, sitePublishedNow };
  });
}

export async function unpublishPage(ctx: ModuleContext, id: string): Promise<Page> {
  ctx.requirePermission(PERM.publish);
  return ctx.db.tx(async (sql) => {
    const { site } = await pageWithSite(sql, id);
    const [p] = await sql<PageRow>`update one_marketing.pages set status = 'unpublished', updated_at = now() where id = ${id} returning *`;
    await ctx.audit.log({ action: "marketing.page.unpublished", targetType: "page", targetId: id });
    return toPage(ctx, p!, site.slug);
  });
}

export async function deletePage(ctx: ModuleContext, id: string): Promise<void> {
  ctx.requirePermission(PERM.site);
  await ctx.db.tx(async (sql) => {
    const { page } = await pageWithSite(sql, id);
    if (page.status === "published") ctx.requirePermission(PERM.publish);
    await sql`delete from one_marketing.pages where id = ${id}`;
    await ctx.search.remove("page", id);
    await ctx.audit.log({ action: "marketing.page.deleted", targetType: "page", targetId: id, data: { path: page.path } });
  });
}

/* ───────────── forms ───────────── */

async function formRow(sql: Sql, id: string): Promise<FormRow> {
  if (!isUuid(id)) throw notFound("Form not found.");
  const [r] = await sql<FormRow>`select * from one_marketing.forms where id = ${id}`;
  if (!r) throw notFound("Form not found.");
  return r;
}

export async function listForms(ctx: ModuleContext): Promise<Array<Form & { submissionCount: number; lastSubmissionAt: string | null }>> {
  ctx.requirePermission(PERM.view);
  const rows = await ctx.db.tx((sql) => sql<FormRow & { n: number; last_at: string | null }>`
    select f.*, (select count(*)::int from one_marketing.form_submissions s where s.form_id = f.id) as n,
      (select max(created_at) from one_marketing.form_submissions s where s.form_id = f.id) as last_at
    from one_marketing.forms f order by f.created_at`);
  return rows.map((r) => ({ ...toForm(r), submissionCount: r.n, lastSubmissionAt: iso(r.last_at) }));
}

export async function getForm(ctx: ModuleContext, id: string): Promise<{ form: Form; submissions: Submission[]; usedOn: Array<{ pageId: string; siteId: string; title: string; path: string }> }> {
  ctx.requirePermission(PERM.view);
  return ctx.db.tx(async (sql) => {
    const f = await formRow(sql, id);
    const subs = await sql<SubmissionRow>`select * from one_marketing.form_submissions where form_id = ${id} order by created_at desc limit 200`;
    return { form: toForm(f), submissions: subs.map(toSubmission), usedOn: await pagesUsingForm(sql, id) };
  });
}

async function pagesUsingForm(sql: Sql, formId: string) {
  // Pass as JSON, not a JSON string: a string param cast ::jsonb is a jsonb string scalar and @> never matches.
  const probe = sql.json([{ type: "form", formId }]);
  const rows = await sql<{ id: string; site_id: string; title: string; path: string }>`
    select id, site_id, title, path from one_marketing.pages
    where draft_blocks @> ${probe} or coalesce(published_blocks, '[]'::jsonb) @> ${probe} order by path`;
  return rows.map((r) => ({ pageId: r.id, siteId: r.site_id, title: r.title, path: r.path }));
}

async function checkFormRefs(sql: Sql, v: FormInput): Promise<void> {
  if (v.addToSegmentId) {
    const [s] = await sql<{ kind: string }>`select kind from one_marketing.segments where id = ${v.addToSegmentId}`;
    if (!s) throw badRequest("That list no longer exists.");
    if (s.kind !== "static") throw badRequest("Choose a list you add people to by hand (not an automatic one).");
  }
  if (v.campaignId) {
    const [c] = await sql`select 1 from one_marketing.campaigns where id = ${v.campaignId}`;
    if (!c) throw badRequest("That campaign no longer exists.");
  }
}

function assertValidForm(v: FormInput, errors: string[]): void {
  const all = [...errors, ...validateFormDef(v)];
  if (all.length) throw badRequest(all[0]!, { errors: all });
}

export async function createForm(ctx: ModuleContext, input: Record<string, unknown>): Promise<Form> {
  ctx.requirePermission(PERM.site);
  const withDefaults = { ...starterForm(), ...input };
  const { value: v, errors } = cleanFormInput(withDefaults);
  assertValidForm(v, errors);
  return tx(ctx, async (sql) => {
    await checkFormRefs(sql, v);
    const [f] = await sql<FormRow>`
      insert into one_marketing.forms (workspace_id, name, fields, submit_label, success_message, consent_label, add_to_segment_id, campaign_id)
      values (${ctx.workspace.id}, ${v.name}, ${sql.json(v.fields)}, ${v.submitLabel}, ${v.successMessage}, ${v.consentLabel}, ${v.addToSegmentId}, ${v.campaignId})
      returning *`;
    await ctx.audit.log({ action: "marketing.form.created", targetType: "form", targetId: f!.id, data: { name: v.name } });
    return toForm(f!);
  });
}

export async function updateForm(ctx: ModuleContext, id: string, input: Record<string, unknown>): Promise<Form> {
  ctx.requirePermission(PERM.site);
  return tx(ctx, async (sql) => {
    const cur = toForm(await formRow(sql, id));
    const { value: v, errors } = cleanFormInput(input, cur);
    assertValidForm(v, errors);
    await checkFormRefs(sql, v);
    const [f] = await sql<FormRow>`
      update one_marketing.forms set name = ${v.name}, fields = ${sql.json(v.fields)}, submit_label = ${v.submitLabel},
        success_message = ${v.successMessage}, consent_label = ${v.consentLabel}, add_to_segment_id = ${v.addToSegmentId},
        campaign_id = ${v.campaignId}, updated_at = now()
      where id = ${id} returning *`;
    await ctx.audit.log({ action: "marketing.form.updated", targetType: "form", targetId: id, data: { fields: Object.keys(input) } });
    return toForm(f!);
  });
}

/** Deleting a form also deletes its responses. Forms still placed on a page cannot be deleted. */
export async function deleteForm(ctx: ModuleContext, id: string): Promise<void> {
  ctx.requirePermission(PERM.site);
  await ctx.db.tx(async (sql) => {
    const f = await formRow(sql, id);
    const used = await pagesUsingForm(sql, id);
    if (used.length) throw badRequest(`This form is on ${used.length === 1 ? `the page ${used[0]!.path}` : `${used.length} pages`}. Remove it from ${used.length === 1 ? "that page" : "them"} first.`);
    await sql`delete from one_marketing.forms where id = ${id}`;
    await ctx.audit.log({ action: "marketing.form.deleted", targetType: "form", targetId: id, data: { name: f.name } });
  });
}

export async function listSubmissions(ctx: ModuleContext, formId: string, limit = 200): Promise<Submission[]> {
  ctx.requirePermission(PERM.view);
  return ctx.db.tx(async (sql) => {
    await formRow(sql, formId);
    const rows = await sql<SubmissionRow>`select * from one_marketing.form_submissions where form_id = ${formId} order by created_at desc limit ${Math.min(Math.max(1, limit), 500)}`;
    return rows.map(toSubmission);
  });
}

export async function getSubmission(ctx: ModuleContext, id: string): Promise<Submission & { contact: { id: string; email: string; name: string | null; consent: string } | null }> {
  ctx.requirePermission(PERM.view);
  if (!isUuid(id)) throw notFound("Response not found.");
  return ctx.db.tx(async (sql) => {
    const [r] = await sql<SubmissionRow>`select * from one_marketing.form_submissions where id = ${id}`;
    if (!r) throw notFound("Response not found.");
    const [c] = r.contact_id ? await sql<{ id: string; email: string; name: string | null; consent: string }>`select id, email, name, consent from one_marketing.contacts where id = ${r.contact_id}` : [];
    return { ...toSubmission(r), contact: c ?? null };
  });
}

/** Pickers for the editor: segments you add people to, campaigns, forms. */
export async function pickerOptions(ctx: ModuleContext): Promise<{ segments: Array<{ id: string; name: string }>; campaigns: Array<{ id: string; name: string }>; forms: Form[] }> {
  ctx.requirePermission(PERM.view);
  return ctx.db.tx(async (sql) => {
    const segments = await sql<{ id: string; name: string }>`select id, name from one_marketing.segments where kind = 'static' order by name`;
    const campaigns = await sql<{ id: string; name: string }>`select id, name from one_marketing.campaigns where status <> 'archived' order by created_at desc limit 100`;
    const forms = await sql<FormRow>`select * from one_marketing.forms order by created_at`;
    return { segments: [...segments], campaigns: [...campaigns], forms: forms.map(toForm) };
  });
}

/* ───────────── image upload ───────────── */

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** Store an image for site pages (public, cacheable URL). files.put runs outside db.tx; the audit entry after it. */
export async function uploadImage(ctx: ModuleContext, file: { name: string; type: string; data: Uint8Array }): Promise<{ url: string; fileId: string }> {
  ctx.requirePermission(PERM.site);
  if (!IMAGE_TYPES.has(file.type)) throw badRequest("Upload a PNG, JPG, GIF or WebP image.");
  if (file.data.byteLength === 0) throw badRequest("That file is empty.");
  if (file.data.byteLength > 4 * 1024 * 1024) throw badRequest("Images can be up to 4 MB.");
  const stored = await ctx.files.put({ name: file.name.slice(0, 120) || "image", contentType: file.type, data: file.data, public: true });
  if (!stored.publicUrl) throw new HttpError(500, "The image was stored without a public address.");
  await ctx.db.tx(() => ctx.audit.log({ action: "marketing.site.image_uploaded", targetType: "file", targetId: stored.id }));
  return { url: stored.publicUrl, fileId: stored.id };
}

/* ───────────── AI page draft (AI feature) ───────────── */

/**
 * Draft a landing page (title + blocks) from a short brief. Returns a draft only: nothing is saved or published.
 * Throws AIGateClosedError (402) when the feature is off. Unknown/invalid model output becomes a 400 with a plain message.
 */
export async function draftPage(ctx: ModuleContext, input: Record<string, unknown>): Promise<{ title: string; metaDescription: string; blocks: PageBlock[] }> {
  ctx.requirePermission(PERM.site);
  const brief = strOpt(input.brief, 1500, "Description");
  if (!brief || brief.length < 15) throw badRequest("Describe the page in a sentence or two.");
  const formId = isUuid(input.formId) ? input.formId : null;
  const biz = await ctx.business();
  const out = await ctx.ai.complete({
    feature: AI.pageDraft,
    maxTokens: 1800,
    system: [
      "You write landing pages for small businesses. Reply with JSON only, no prose:",
      '{"title": string (<=60 chars), "metaDescription": string (<=160 chars), "blocks": Block[]}',
      'Block is one of: {"type":"hero","heading","subheading","ctaLabel","ctaHref":"#form"} | {"type":"text","heading","body"} |',
      '{"type":"features","heading","items":[{"title","body"}] (2-4 items)} | {"type":"faq","heading","items":[{"q","a"}]} |',
      '{"type":"cta","heading","body","label","href":"#form"}. Start with one hero. 3-6 blocks. Plain, specific, friendly language.',
      biz.brandVoice ? `Brand voice: ${biz.brandVoice}` : "",
    ].filter(Boolean).join("\n"),
    messages: [{ role: "user", content: `Business: ${biz.name}\nPage brief: ${brief}` }],
  });
  const parsed = parseDraft(out.text);
  if (!parsed) throw badRequest("The draft did not come out right. Try again or start from the standard layout.");
  const blocks: PageBlock[] = parsed.blocks.filter((b) => b.type !== "form" && b.type !== "image");
  if (formId) blocks.push({ type: "form", formId, heading: "Get in touch" });
  if (validatePageBlocks(blocks).length) throw badRequest("The draft did not come out right. Try again or start from the standard layout.");
  return { title: parsed.title.slice(0, 120), metaDescription: parsed.metaDescription.slice(0, 300), blocks };
}

function parseDraft(text: string): { title: string; metaDescription: string; blocks: PageBlock[] } | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    if (typeof v.title !== "string" || !Array.isArray(v.blocks)) return null;
    return { title: v.title, metaDescription: typeof v.metaDescription === "string" ? v.metaDescription : "", blocks: v.blocks as PageBlock[] };
  } catch {
    return null;
  }
}

/** Published pages of a published site, for sitemap.xml (anonymous ctx: reads published content only). */
export async function sitemapPages(ctx: ModuleContext, slug: string): Promise<{ site: { slug: string; noindex: boolean }; pages: Array<{ path: string; updatedAt: string }> } | null> {
  return ctx.db.tx(async (sql) => {
    const [s] = await sql<{ id: string; slug: string; noindex: boolean }>`select id, slug, noindex from one_marketing.sites where slug = ${slug} and status = 'published'`;
    if (!s) return null;
    const rows = await sql<{ path: string; published_at: string }>`select path, published_at from one_marketing.pages where site_id = ${s.id} and status = 'published' order by path`;
    return { site: { slug: s.slug, noindex: s.noindex }, pages: rows.map((r) => ({ path: r.path, updatedAt: iso(r.published_at) ?? new Date().toISOString() })) };
  });
}
