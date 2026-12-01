/**
 * Public (no sign-in) website surfaces:
 *   publicPage "s"  GET /p/<ws>/marketing/s/<siteSlug>/<path...>     hosted page (published page of a published site)
 *   publicApi  "v"  GET /api/public/<ws>/marketing/v/<pageId>        pageview pixel (1x1 GIF, cookieless)
 *   publicApi  "f"  POST /api/public/<ws>/marketing/f?page=<pageId>  form submission (urlencoded from the page, or JSON)
 * The anonymous ctx only reads published content. Writes happen after validation + rate limit, as the elevated
 * Automations context, in one transaction. IP and user agent are never stored (daily-salted visitor hash only).
 */
import { createHash } from "node:crypto";
import type { ModuleContext, PublicPageMetadata, Sql } from "@one/contract";
import { clientIp, flatBody, isUuid, json } from "../shared/http.ts";
import { recordEvent, upsertContact, visitorSecret, type ContactRow } from "../shared/data.ts";
import type { FormFieldDef, PageBlock } from "../domain/blocks.ts";
import { cleanSubmission } from "../domain/forms.ts";
import { renderPageParts, resolveTheme, type SiteTheme } from "../domain/render.ts";
import { dailySalt, isLikelyBot, parseUtm, visitorHash, type Utm } from "../domain/analytics.ts";
import { escapeHtml, normalizeEmail } from "../domain/text.ts";
import { hostFixCss, pathSegments, publicLink, rewriteBlockLinks, submissionErrorText, toPublicApiUrl, type NavLink } from "./logic.ts";
import { siteUrl, sitemapPages, toForm } from "./service.ts";

type Params = Record<string, string | string[] | undefined>;
/** Same-origin path: the hosted page and its form/beacon endpoints are served by the same app, whatever host the visitor used. */
const pathOnly = (abs: string) => { const u = new URL(abs); return u.pathname + u.search; };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

interface LiveSite { id: string; name: string; slug: string; theme: Partial<SiteTheme>; nav: NavLink[]; footer_text: string; noindex: boolean }
interface LivePage { id: string; site_id: string; kind: "page" | "landing"; path: string; title: string; meta_description: string | null; published_blocks: PageBlock[]; campaign_id: string | null }
interface FormRowLite { id: string; name: string; fields: FormFieldDef[]; submit_label: string; success_message: string; consent_label: string | null; add_to_segment_id: string | null; campaign_id: string | null; created_at: string; updated_at: string }

const FORM_TS_SCOPE = "form_ts";
/** A person needs a few seconds to fill even a two-field form; bots post on load. */
const MIN_FILL_MS = 2000;
/** Render-time token lifetime: a tab older than this gets a fresh form (was 7 days). */
const FORM_TS_TTL_S = 86_400;

/** The render time signed for one page; a token from another page (or the old unbound form) does not count. */
function verifyRenderTs(ctx: ModuleContext, raw: unknown, pageId: string): { t: number } | null {
  if (typeof raw !== "string" || !raw || raw.length > 1000) return null;
  const v = ctx.tokens.verify<{ t: number; p?: string }>(raw, FORM_TS_SCOPE);
  const t = v ? Number(v.t) : NaN;
  return v && v.p === pageId && Number.isFinite(t) ? { t } : null;
}

/** A signed render time passed back on a too-fast retry: used only if it verifies for this page and is not in the future. */
function reusableRenderTs(ctx: ModuleContext, raw: string | undefined, pageId: string): string | null {
  const v = verifyRenderTs(ctx, raw, pageId);
  return v && v.t <= Date.now() ? raw! : null;
}

/** Thrown inside the submission tx when a concurrent post with the same render time won: roll back, answer "sent". */
class DuplicatePost extends Error {}

/** Stored form of a used render-time token (single use). */
const tsHash = (raw: string) => createHash("sha256").update(raw).digest("hex").slice(0, 40);

function NotAvailable() {
  return (
    <main style={{ fontFamily: "system-ui, sans-serif", maxWidth: 560, margin: "15vh auto", padding: 24, color: "#14161a", textAlign: "center" }}>
      <h1 style={{ fontSize: 28, margin: "0 0 12px" }}>This page is not available</h1>
      <p style={{ color: "#5b616e", fontSize: 17 }}>It may have moved, or it is not published yet.</p>
    </main>
  );
}

/** Server-rendered <title>/<meta> for a hosted page (contract v1 publicPageMetadata). */
export async function hostedPageMetadata(ctx: ModuleContext, params: string[]): Promise<PublicPageMetadata | null> {
  const [slug, ...rest] = params;
  if (!slug || !ctx.modules.isActive("marketing")) return { title: "Page not available", robots: "noindex, nofollow" };
  const path = "/" + rest.map((s) => s.toLowerCase()).join("/");
  const row = await ctx.db.tx(async (sql) => {
    const [r] = await sql<{ title: string; meta_description: string | null; noindex: boolean; site_name: string; slug: string; path: string }>`
      select p.title, p.meta_description, s.noindex, s.name site_name, s.slug, p.path from one_marketing.pages p
      join one_marketing.sites s on s.id = p.site_id
      where s.slug = ${slug} and s.status = 'published' and p.path = ${path} and p.status = 'published' and p.published_blocks is not null`;
    return r ?? null;
  });
  if (!row) return { title: "Page not available", robots: "noindex, nofollow" };
  return {
    title: row.path === "/" || row.title === row.site_name ? row.title : `${row.title} · ${row.site_name}`,
    description: row.meta_description ?? undefined,
    robots: row.noindex ? "noindex, nofollow" : "index, follow",
    canonical: siteUrl(ctx, row.slug, row.path),
  };
}

/** Hosted page. */
export async function hostedPage(ctx: ModuleContext, params: string[], searchParams: Params) {
  const [slug, ...rest] = params;
  if (!slug || !ctx.modules.isActive("marketing")) return <NotAvailable />;
  const path = "/" + rest.map((s) => s.toLowerCase()).join("/");
  const data = await ctx.db.tx(async (sql) => {
    const [site] = await sql<LiveSite>`select id, name, slug, theme, nav, footer_text, noindex from one_marketing.sites where slug = ${slug} and status = 'published'`;
    if (!site) return null;
    const [page] = await sql<LivePage>`
      select id, site_id, kind, path, title, meta_description, published_blocks, campaign_id from one_marketing.pages
      where site_id = ${site.id} and path = ${path} and status = 'published' and published_blocks is not null`;
    if (!page) return null;
    const ids = [...new Set(page.published_blocks.flatMap((b) => (b.type === "form" && isUuid(b.formId) ? [b.formId] : [])))];
    const forms = ids.length ? await sql<FormRowLite>`select * from one_marketing.forms where id in ${sql(ids)}` : [];
    const [home] = page.kind === "landing"
      ? await sql<{ id: string }>`select id from one_marketing.pages where site_id = ${site.id} and path = '/' and status = 'published' and published_blocks is not null`
      : [];
    return { site, page, forms, homeLive: !!home };
  });
  if (!data) return <NotAvailable />;
  const { site, page, forms, homeLive } = data;

  const toPublic = (p: string) => siteUrl(ctx, site.slug, p);
  const submittedId = one(searchParams.submitted);
  const errorId = one(searchParams.error);
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const doneMarker = `__done_${nonce}__`;
  let blocks = rewriteBlockLinks(page.published_blocks, toPublic);
  const doneHeadings = new Map<string, string>();
  if (submittedId) {
    const f = forms.find((x) => x.id === submittedId);
    if (f) {
      blocks = blocks.map((b) => {
        if (b.type !== "form" || b.formId !== f.id) return b;
        doneHeadings.set(doneMarker, b.heading || "Thank you");
        return { type: "text", heading: doneMarker, body: f.success_message };
      });
    }
  }
  const theme = resolveTheme(site.theme);
  const parts = renderPageParts({
    site: {
      name: site.name, slug: site.slug, theme,
      nav: (Array.isArray(site.nav) ? site.nav : []).map((n) => ({ label: n.label, href: publicLink(n.href, toPublic) ?? n.href })),
      footerText: site.footer_text,
    },
    page: { title: page.title, metaDescription: page.meta_description, kind: page.kind, path: page.path },
    blocks,
    forms: Object.fromEntries(forms.map((f) => [f.id, { id: f.id, fields: f.fields, submitLabel: f.submit_label, consentLabel: f.consent_label }])),
    submitUrl: `${pathOnly(toPublicApiUrl(ctx.publicHref("f")))}?page=${page.id}`,
    canonicalUrl: toPublic(page.path),
    noindex: site.noindex,
    beaconUrl: pathOnly(toPublicApiUrl(ctx.publicHref("v", page.id))),
    homeHref: toPublic("/"),
    landingHomeLink: homeLive,
  });
  let body = parts.bodyHtml;
  // Signed render time on every form: posts that arrive faster than a person can type are dropped quietly (spam).
  // A post refused as too fast comes back with its own render time (?ts=): the retry is timed from the first view, so a
  // quick autofill user is not refused twice, and a bot gains nothing it could not get by waiting MIN_FILL_MS itself.
  // bound to this page, one day, and single use (see submitForm).
  const ts = reusableRenderTs(ctx, one(searchParams.ts), page.id) ?? ctx.tokens.sign({ t: Date.now(), p: page.id }, { scope: FORM_TS_SCOPE, expiresInSeconds: FORM_TS_TTL_S });
  body = body.replace(/(<input type="hidden" name="_form" value="[0-9a-f-]{36}">)/g, `$1<input type="hidden" name="_ts" value="${escapeHtml(ts)}">`);
  for (const [marker, heading] of doneHeadings) {
    body = body.replace(`<section class="blk text"><h2>${marker}</h2>`, `<section class="blk text done" id="form" role="status"><h2>${escapeHtml(heading)}</h2>`);
  }
  if (errorId && isUuid(errorId)) {
    const f = forms.find((x) => x.id === errorId);
    const at = body.indexOf(`name="_form" value="${errorId}"`);
    const formAt = at >= 0 ? body.lastIndexOf(`<form method="post"`, at) : -1;
    if (f && formAt >= 0) {
      const keys = (one(searchParams.fields) ?? "").split(",").filter(Boolean).slice(0, 20);
      const msg = submissionErrorText(f.fields, keys, one(searchParams.reason));
      body = `${body.slice(0, formAt)}<p class="form-error" role="alert">${escapeHtml(msg)}</p>${body.slice(formAt)}`;
    }
  }
  return (
    <>
      <meta property="og:type" content="website" />
      <meta property="og:title" content={parts.title} />
      <meta property="og:site_name" content={site.name} />
      <meta property="og:url" content={parts.canonicalUrl} />
      {parts.metaDescription ? <meta property="og:description" content={parts.metaDescription} /> : null}
      {parts.ogImageUrl ? <meta property="og:image" content={parts.ogImageUrl} /> : null}
      <style>{parts.css + hostFixCss(theme)}</style>
      <div className="one-hosted-site" dangerouslySetInnerHTML={{ __html: body }} />
    </>
  );
}

/* ───────────── pageview pixel ───────────── */

const GIF = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"), (c) => c.charCodeAt(0));
const gif = () => new Response(GIF, { status: 200, headers: { "content-type": "image/gif", "cache-control": "no-store, max-age=0" } });

export async function pageviewPixel(req: Request, ctx: ModuleContext, params: string[]): Promise<Response> {
  const pageId = params[0];
  if (!isUuid(pageId) || !ctx.modules.isActive("marketing")) return gif();
  const ua = req.headers.get("user-agent") ?? "";
  if (isLikelyBot(ua)) return gif();
  const ip = clientIp(req);
  if (!(await ctx.rateLimit(`v:${ip}`, 120, 60))) return gif();
  const [page] = await ctx.db.tx((sql) => sql<{ id: string; site_id: string; campaign_id: string | null; path: string }>`
    select p.id, p.site_id, p.campaign_id, p.path from one_marketing.pages p join one_marketing.sites s on s.id = p.site_id
    where p.id = ${pageId} and p.status = 'published' and s.status = 'published'`);
  if (!page) return gif();
  const sys = await ctx.elevate("pageview on a published page");
  const hash = visitorHash(dailySalt(await visitorSecret(sys), new Date()), ip, ua, page.site_id);
  await sys.db.tx((sql) => recordEvent(sql, sys, {
    kind: "pageview", siteId: page.site_id, pageId: page.id, campaignId: page.campaign_id, visitorHash: hash,
    utm: parseUtm(req.headers.get("referer") ?? ""), path: page.path,
  }));
  return gif();
}

/* ───────────── form submission ───────────── */

function redirect(url: string): Response {
  return new Response(null, { status: 303, headers: { location: url, "cache-control": "no-store" } });
}

export async function submitForm(req: Request, ctx: ModuleContext): Promise<Response> {
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);
  const isJson = (req.headers.get("content-type") ?? "").includes("application/json");
  const input = await flatBody(req);
  const url = new URL(req.url);
  const formId = typeof input._form === "string" ? input._form : typeof input.formId === "string" ? input.formId : "";
  const pageParam = url.searchParams.get("page") ?? (typeof input._page === "string" ? input._page : null);
  if (!isUuid(formId) || !ctx.modules.isActive("marketing")) return json({ error: "Form not found." }, 404);
  const pageId = isUuid(pageParam) ? pageParam : null;

  const loaded = await ctx.db.tx(async (sql) => {
    const [form] = await sql<FormRowLite>`select * from one_marketing.forms where id = ${formId}`;
    if (!form) return null;
    // Only a published page of a published site that actually shows this form counts as the source page.
    const [page] = pageId
      ? await sql<{ id: string; site_id: string; campaign_id: string | null; path: string; slug: string; published_blocks: PageBlock[] }>`
          select p.id, p.site_id, p.campaign_id, p.path, s.slug, p.published_blocks from one_marketing.pages p
          join one_marketing.sites s on s.id = p.site_id where p.id = ${pageId} and p.status = 'published' and s.status = 'published'`
      : [];
    const onPage = page && page.published_blocks.some((b) => b.type === "form" && b.formId === formId) ? page : null;
    return { form, page: onPage };
  });
  if (!loaded) return isJson ? json({ error: "Form not found." }, 404) : new Response("This form is no longer available.", { status: 404 });
  const { form, page } = loaded;
  // Every post, JSON included, must come from a published page that shows the form:
  // a form that is not on a live page (draft, removed) takes no public posts. Agents and integrations add people
  // through the signed-in API (records.contact, audience), not this anonymous endpoint.
  if (!page) return isJson ? json({ error: "Form not found." }, 404) : new Response("This form is no longer available.", { status: 404 });
  const back = (q: Record<string, string>, hash = "#form") => {
    const base = pathOnly(siteUrl(ctx, page!.slug, page!.path));
    return redirect(`${base}?${new URLSearchParams(q).toString()}${hash}`);
  };

  const ip = clientIp(req);
  if (!(await ctx.rateLimit(`f:${ip}:${form.id}`, 10, 600))) {
    return isJson ? json({ error: "Too many submissions. Try again in a few minutes." }, 429) : back({ error: form.id, reason: "rate" });
  }
  const def = toForm({ ...form });
  // Time-to-fill (every post, JSON included since the form fix): the page's signed render time must be present, valid and
  // at least MIN_FILL_MS old. Missing/expired/too fast -> nothing is stored and the form comes back asking to send
  // again (a person on a week-old tab or a very fast autofill gets a fresh form; a bot that strips or races it gets nothing).
  {
    const ts = verifyRenderTs(ctx, input._ts, page.id);
    const elapsedMs = ts && Number.isFinite(Number(ts.t)) ? Date.now() - Number(ts.t) : NaN;
    const hp = input._hp;
    const honeypot = hp !== undefined && hp !== null && !(typeof hp === "string" && hp.trim() === "");
    if (!honeypot && !(elapsedMs >= MIN_FILL_MS)) {
      const fast = Number.isFinite(elapsedMs) && elapsedMs >= 0;
      if (isJson) return json({ error: fast ? "Sent too quickly. Wait a moment and send again." : "Load the page and send the form again." }, 400);
      // Valid but too quick (fast autofill): say so and keep the first render time for the retry. Missing/expired: fresh form.
      return fast ? back({ error: form.id, reason: "fast", ts: input._ts as string }) : back({ error: form.id, reason: "again" });
    }
  }
  const result = cleanSubmission({ id: def.id, fields: def.fields, consentLabel: def.consentLabel }, input);
  if (!result.ok && result.spam) return isJson ? json({ ok: true }) : back({ submitted: form.id });
  if (!result.ok) {
    if (isJson) return json({ error: "Some fields need attention.", details: { errors: result.errors } }, 400);
    return back({ error: form.id, fields: Object.keys(result.errors).join(",") });
  }
  const v = result.value;
  const referrer = req.headers.get("referer");
  const utm: Utm = { ...parseUtm(referrer ?? ""), ...(isJson && input.utm && typeof input.utm === "object" ? parseUtm(new URLSearchParams(input.utm as Record<string, string>).toString()) : {}) };
  const ua = req.headers.get("user-agent") ?? "";

  const sys = await ctx.elevate("validated public form submission");
  const hash = page ? visitorHash(dailySalt(await visitorSecret(sys), new Date()), ip, ua, page.site_id) : null;
  const campaignId = page?.campaign_id ?? form.campaign_id;
  const usedTs = typeof input._ts === "string" ? tsHash(input._ts) : null;
  // one page load, one submission. A token already used (a replay, a double click, the back button) stores
  // nothing and gets the same "sent" answer: the first post was stored, so the visitor must not be told it failed.
  // Two posts at the same moment: the unique index lets one in; the other rolls back (DuplicatePost) and gets "sent" too.
  const stored = await sys.db.tx(async (sql: Sql) => {
    if (usedTs) {
      // Posts carrying the same token run one after the other (first statement, held to the end of the tx): the second
      // then sees the first's row below, instead of colliding on the new contact's unique email and failing.
      await sql`select pg_advisory_xact_lock(hashtextextended(${`one_marketing.form_ts:${usedTs}`}, 0))`;
      const [seen] = await sql`select 1 from one_marketing.form_submissions where workspace_id = ${sys.workspace.id} and ts_hash = ${usedTs} limit 1`;
      if (seen) return false;
    }
    const attrs: Record<string, string> = {};
    if (v.phone) attrs.phone = v.phone;
    if (v.company) attrs.company = v.company;
    // An anonymous form cannot prove the visitor owns the address, so it may opt in new or pending people only.
    // Someone who unsubscribed, complained or bounced stays that way until they come back through a confirmed path.
    const [prior] = await sql<ContactRow>`select * from one_marketing.contacts where workspace_id = ${sys.workspace.id} and email = ${normalizeEmail(v.email) ?? v.email} for update`;
    // for an existing person only "pending" -> subscribed; an already subscribed person's consent record
    // (basis, source, date) is not rewritten by an anonymous post.
    const mayOptIn = v.consentGiven && (!prior || prior.consent === "pending");
    // an existing contact is never edited by an anonymous post: no name/phone/company/utm, no bringing an
    // archived contact back, no unlinking its CRM record. What the visitor typed stays on the submission row for staff
    // to copy over. Only the opt-in above applies (and not to an archived contact, which stays hidden).
    const { contact, consentChanged } = !prior
      ? await upsertContact(sql, sys, { email: v.email, name: v.name, attrs, utm, consentEvent: mayOptIn ? { type: "opt_in", basis: "express" } : undefined, consentSource: `form:${form.id}` })
      : mayOptIn && !prior.archived_at
        ? await upsertContact(sql, sys, { email: prior.email, consentEvent: { type: "opt_in", basis: "express" }, consentSource: `form:${form.id}` })
        : { contact: prior, consentChanged: false };
    const [sub] = await sql<{ id: string }>`
      insert into one_marketing.form_submissions (workspace_id, form_id, page_id, contact_id, data, consent_given, utm, referrer, visitor_hash, ts_hash)
      values (${sys.workspace.id}, ${form.id}, ${page?.id ?? null}, ${contact.id}, ${sql.json(v.fields)}, ${v.consentGiven}, ${sql.json(utm)},
        ${referrer ? referrer.slice(0, 2000) : null}, ${hash}, ${usedTs})
      on conflict (workspace_id, ts_hash) where ts_hash is not null do nothing
      returning id`;
    if (!sub) throw new DuplicatePost();
    await recordEvent(sql, sys, { kind: "form_submit", siteId: page?.site_id ?? null, pageId: page?.id ?? null, campaignId, contactId: contact.id, visitorHash: hash, utm, path: page?.path ?? null });
    const archived = !!prior?.archived_at;
    if (form.add_to_segment_id && !archived) {
      await sql`
        insert into one_marketing.segment_members (workspace_id, segment_id, contact_id)
        select ${sys.workspace.id}, s.id, ${contact.id} from one_marketing.segments s where s.id = ${form.add_to_segment_id} and s.kind = 'static'
        on conflict do nothing`;
    }
    await sys.audit.log({ action: "marketing.form.submission_received", targetType: "form_submission", targetId: sub!.id, data: { formId: form.id, pageId: page?.id ?? null } });
    // an archived person stays archived: no event (CRM would file a new lead from it and the mirror would
    // bring the contact back). For any existing person CRM gets the contact's own name, not what the visitor typed;
    // the typed values stay on the submission row for staff.
    if (!archived) {
      await sys.events.publish("marketing.form.submitted", {
        formId: form.id, pageId: page?.id ?? null, campaignId, contactId: contact.id,
        contact: prior ? { email: prior.email, name: prior.name, phone: null, company: null } : { email: v.email, name: v.name, phone: v.phone, company: v.company },
        // Only a new person, or a real pending -> subscribed change, carries the yes to CRM; otherwise CRM would rewrite an
        // existing consent record (implied -> express) from an anonymous post.
        fields: v.fields, consentGiven: v.consentGiven && (!prior || consentChanged), utm,
      });
    }
    if (consentChanged) {
      await sys.events.publish("marketing.contact.consent_changed", { contactId: contact.id, email: contact.email, crmContactId: contact.crm_contact_id, consent: contact.consent });
    }
    return true;
  }).catch((e: unknown) => { if (e instanceof DuplicatePost) return false; throw e; });
  if (!stored) return isJson ? json({ ok: true }) : back({ submitted: form.id });
  return isJson ? json({ ok: true }) : back({ submitted: form.id });
}

/* ───────────── sitemap.xml ───────────── */

/** GET /api/public/<ws>/marketing/s/<siteSlug>/sitemap.xml: published pages of a published, indexable site. */
export async function siteFiles(req: Request, ctx: ModuleContext, params: string[]): Promise<Response> {
  const [slug, file, ...rest] = params;
  if (req.method !== "GET" || !slug || file !== "sitemap.xml" || rest.length || !ctx.modules.isActive("marketing")) return json({ error: "Not found" }, 404);
  const data = await sitemapPages(ctx, slug.toLowerCase());
  if (!data || data.site.noindex) return json({ error: "Not found" }, 404);
  const urls = data.pages
    .map((p) => `<url><loc>${escapeHtml(siteUrl(ctx, data.site.slug, p.path))}</loc><lastmod>${p.updatedAt.slice(0, 10)}</lastmod></url>`)
    .join("");
  const xml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>`;
  return new Response(xml, { status: 200, headers: { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=300" } });
}
