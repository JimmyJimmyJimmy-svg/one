/**
 * Website screens (server components), page key "sites":
 *   sites                                   all sites
 *   sites/<siteId>                          site: Pages tab
 *   sites/<siteId>/forms                    site: Forms tab
 *   sites/<siteId>/forms/<formId>           form editor + responses
 *   sites/<siteId>/settings                 site: Settings tab (look, menu, footer, publishing)
 *   sites/<siteId>/pages/<pageId>           page editor
 * Data comes from ./service.ts (the same functions the api calls), so the UI never sees more than an agent can.
 */
import type { ModuleContext } from "@one/contract";
import { Badge, Button, Card, EmptyState, Icon, NotFoundState, PageHeader, Tabs } from "@one/ui";
import { AI, PERM } from "../shared/types.ts";
import { aiState } from "../shared/ai.tsx";
import { HttpError, isUuid } from "../shared/http.ts";
import * as svc from "./service.ts";
import { PageEditor } from "./ui/PageEditor.tsx";
import { FormEditor, NewFormButton, NewPageButton, NewSiteButton, SiteAddress, SiteSettings } from "./ui/clients.tsx";
import { friendlyAddress } from "./logic.ts";

type Params = Record<string, string | string[] | undefined>;

const notFound = (what: string) => <NotFoundState icon="search" title={`${what} not found`} description="It may have been deleted." />;

const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en", { month: "short", day: "numeric", year: "numeric" }) : "");
const fmtDateTime = (iso: string) => new Date(iso).toLocaleString("en", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** Load through the service; a 404 from it becomes null (rendered as "not found"). */
async function load<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  }
}

export async function sitesPage(ctx: ModuleContext, params: string[], _sp: Params) {
  const [siteId, tab, id, ...rest] = params;
  if (!siteId) return <SitesList ctx={ctx} />;
  if (!isUuid(siteId) || rest.length) return notFound("Page");
  if (!tab) return <SiteScreen ctx={ctx} siteId={siteId} tab="pages" />;
  if (tab === "settings" && !id) return <SiteScreen ctx={ctx} siteId={siteId} tab="settings" />;
  if (tab === "forms" && !id) return <SiteScreen ctx={ctx} siteId={siteId} tab="forms" />;
  if (tab === "forms" && id) return <FormScreen ctx={ctx} siteId={siteId} formId={id} />;
  if (tab === "pages" && id) return <EditorScreen ctx={ctx} siteId={siteId} pageId={id} />;
  return notFound("Page");
}

/* ───────────── sites list ───────────── */

async function SitesList({ ctx }: { ctx: ModuleContext }) {
  const sites = await svc.listSites(ctx);
  const slug = ctx.workspace.slug;
  const canEdit = ctx.can(PERM.site);
  return (
    <div>
      <PageHeader title="Website" description="Build pages for your business, collect enquiries and see who visits." actions={canEdit && sites.length ? <NewSiteButton slug={slug} /> : null} />
      {sites.length === 0 ? (
        <EmptyState icon="globe" title="No website yet" description="Create a site in a minute: you get a home page and a contact form to start from."
          action={canEdit ? <NewSiteButton slug={slug} label="Create your site" /> : undefined} />
      ) : (
        <ul className="grid gap-3 @sm/main:grid-cols-2 @lg/main:gap-4 @xl/main:grid-cols-3">
          {sites.map((s) => (
            <li key={s.id} className="relative flex min-h-11 flex-col gap-3 rounded-lg bg-surface p-5 shadow-card transition-shadow hover:shadow-pop @lg/main:p-6">
              <span className="flex items-center justify-between gap-2">
                {/* The name link covers the card; the address buttons sit above it. */}
                <a href={ctx.href("sites", s.id)} className="truncate font-display text-[19px] font-medium text-fg after:absolute after:inset-0 after:rounded-lg">{s.name}</a>
                {s.status === "published" ? <Badge tone="success">Live</Badge> : <Badge>Offline</Badge>}
              </span>
              <span className="text-sm text-muted">{s.pageCount} {s.pageCount === 1 ? "page" : "pages"} · {s.livePages} live</span>
              <div className="relative z-10">
                {s.status === "published"
                  ? <SiteAddress url={s.url} display={friendlyAddress(s.url, s.slug)} compact />
                  : <span className="text-sm text-muted">Not on the web yet. Publish a page to put it live.</span>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ───────────── site screen with tabs ───────────── */

async function SiteScreen({ ctx, siteId, tab }: { ctx: ModuleContext; siteId: string; tab: "pages" | "forms" | "settings" }) {
  const data = await load(() => svc.getSite(ctx, siteId));
  if (!data) return notFound("Site");
  const { site, pages } = data;
  const slug = ctx.workspace.slug;
  const canEdit = ctx.can(PERM.site);
  const forms = await svc.listForms(ctx);
  const aiOff = tab === "pages" && canEdit ? await aiState(ctx, AI.pageDraft) : "off";
  const aiEnabled = aiOff === false;
  const live = site.status === "published";

  const action = !canEdit ? null
    : tab === "pages" ? <NewPageButton slug={slug} siteId={site.id} aiEnabled={aiEnabled} aiOff={aiOff} forms={forms.map((f) => ({ id: f.id, name: f.name }))} />
    : tab === "forms" ? <NewFormButton slug={slug} siteId={site.id} />
    : null;

  const home = pages.find((p) => p.path === "/");
  const homeLive = !!home && home.status === "published";
  return (
    <div>
      <PageHeader
        title={site.name}
        breadcrumbs={[{ label: "Website", href: ctx.href("sites") }, { label: site.name }]}
        description={!live ? "Your site is offline. Publish a page to put it on the web."
          : homeLive ? "Your site is live. Share this address with your customers."
          : "Some pages are live, but your home page is not published yet."}
        actions={action}
      />
      {live ? (
        <div className="mb-5 flex flex-col gap-3 rounded-lg bg-surface p-5 shadow-card">
          <SiteAddress url={site.url} display={friendlyAddress(site.url, site.slug)} />
          {!homeLive ? (
            <div className="flex flex-col gap-2 rounded-[16px] bg-warning-soft py-3 pl-4 pr-3 text-sm text-fg @sm/main:flex-row @sm/main:items-center @sm/main:justify-between">
              <span className="flex items-start gap-3">
                <Icon name="circle-alert" size={16} className="mt-0.5 shrink-0 text-warning" />
                <span>Visitors who open this address see &ldquo;This page is not available&rdquo; until you publish your home page.</span>
              </span>
              {home && canEdit ? <Button variant="secondary" size="sm" href={home.editUrl}>Edit home page</Button> : null}
            </div>
          ) : null}
          {pages.some((p) => p.liveHasExampleText) ? (
            <div className="flex items-start gap-3 rounded-[16px] bg-danger-soft py-3 pl-4 pr-3 text-sm text-fg">
              <Icon name="circle-alert" size={16} className="mt-0.5 shrink-0 text-danger" />
              <span>Some live pages still show example text to visitors. Open them, replace the marked text with your own words and publish again.</span>
            </div>
          ) : null}
        </div>
      ) : null}
      <Tabs tabs={[
        { label: "Pages", href: ctx.href("sites", site.id), active: tab === "pages", count: pages.length },
        { label: "Forms", href: ctx.href("sites", site.id, "forms"), active: tab === "forms", count: forms.length },
        { label: "Settings", href: ctx.href("sites", site.id, "settings"), active: tab === "settings" },
      ]} />
      {tab === "pages" ? <PagesTab pages={pages} siteLive={live} /> : null}
      {tab === "forms" ? <FormsTab ctx={ctx} siteId={site.id} forms={forms} canEdit={canEdit} /> : null}
      {tab === "settings" ? <SiteSettings slug={slug} canEdit={canEdit} canPublish={ctx.can(PERM.publish)} site={site} /> : null}
    </div>
  );
}

function pageBadge(p: svc.Page, siteLive: boolean) {
  if (p.status === "published") {
    if (p.hasUnpublishedChanges) return <Badge tone="warning">Unpublished changes</Badge>;
    return siteLive ? <Badge tone="success">Live</Badge> : <Badge tone="warning">Site offline</Badge>;
  }
  return p.status === "unpublished" ? <Badge>Offline</Badge> : <Badge>Draft</Badge>;
}

const kindLabel = (p: svc.Page) => (p.path === "/" ? "Home page" : p.kind === "landing" ? "Landing page" : "Page");

function PagesTab({ pages, siteLive }: { pages: svc.Page[]; siteLive: boolean }) {
  if (!pages.length) return <EmptyState icon="file-text" title="No pages yet" description="Add a page with New page." />;
  return (
    <ul className="flex flex-col divide-y divide-border rounded-lg bg-surface p-1.5 shadow-card">
      {pages.map((p) => (
        <li key={p.id}>
          <a href={p.editUrl} className="flex min-h-14 flex-col gap-1.5 rounded-md px-4 py-3 hover:bg-subtle focus-visible:outline-offset-[-2px] @sm/main:flex-row @sm/main:items-center @sm/main:justify-between @sm/main:gap-4">
            <span className="flex min-w-0 items-center gap-2">
              <Icon name={p.path === "/" ? "home" : p.kind === "landing" ? "target" : "file-text"} size={16} className="shrink-0 text-muted" />
              <span className="truncate font-semibold text-fg">{p.title}</span>
              <span className="shrink-0 text-xs text-muted">{kindLabel(p)}{p.path === "/" ? "" : ` · ${p.path}`}</span>
            </span>
            <span className="flex shrink-0 flex-wrap items-center gap-2 pl-6 text-xs text-muted @sm/main:pl-0">
              {p.liveHasExampleText ? <Badge tone="danger">Visitors see example text</Badge>
                : p.unfinishedBlocks.length ? <Badge tone="warning">Finish example text</Badge> : null}
              {pageBadge(p, siteLive)}
              <span className="w-auto text-left @sm/main:w-28 @sm/main:text-right">Edited {fmtDate(p.updatedAt)}</span>
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}

function FormsTab({ ctx, siteId, forms, canEdit }: { ctx: ModuleContext; siteId: string; forms: Awaited<ReturnType<typeof svc.listForms>>; canEdit: boolean }) {
  if (!forms.length) {
    return <EmptyState icon="clipboard-list" title="No forms yet" description="Forms collect names and emails on your pages."
      action={canEdit ? <NewFormButton slug={ctx.workspace.slug} siteId={siteId} /> : undefined} />;
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="px-1 text-sm text-muted">Forms can be used on any page of any of your sites.</p>
      <ul className="flex flex-col divide-y divide-border rounded-lg bg-surface p-1.5 shadow-card">
        {forms.map((f) => (
          <li key={f.id}>
            <a href={ctx.href("sites", siteId, "forms", f.id)} className="flex min-h-14 flex-col gap-1 rounded-md px-4 py-3 hover:bg-subtle focus-visible:outline-offset-[-2px] @sm/main:flex-row @sm/main:items-center @sm/main:justify-between">
              <span className="flex min-w-0 items-center gap-2">
                <Icon name="clipboard-list" size={16} className="shrink-0 text-muted" />
                <span className="truncate font-semibold text-fg">{f.name}</span>
              </span>
              <span className="shrink-0 text-xs text-muted">
                {f.submissionCount} {f.submissionCount === 1 ? "response" : "responses"}{f.lastSubmissionAt ? ` · last ${fmtDate(f.lastSubmissionAt)}` : ""}
              </span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ───────────── form screen ───────────── */

async function FormScreen({ ctx, siteId, formId }: { ctx: ModuleContext; siteId: string; formId: string }) {
  const [data, site] = await Promise.all([load(() => svc.getForm(ctx, formId)), load(() => svc.getSite(ctx, siteId))]);
  if (!data || !site) return notFound("Form");
  const { form, submissions, usedOn } = data;
  const opts = await svc.pickerOptions(ctx);
  const label = (k: string) => form.fields.find((f) => f.key === k)?.label ?? k;
  return (
    <div className="flex flex-col gap-3.5 @lg/main:gap-6">
      <PageHeader title={form.name} breadcrumbs={[{ label: "Website", href: ctx.href("sites") }, { label: site.site.name, href: ctx.href("sites", siteId, "forms") }, { label: form.name }]}
        description={usedOn.length ? `On ${usedOn.map((u) => u.path).join(", ")}` : "Not on any page yet. Add a Form block to a page to use it."} />
      <div className="grid gap-3 @lg/main:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] @lg/main:gap-4">
        <Card title="Form">
          <FormEditor slug={ctx.workspace.slug} siteId={siteId} canEdit={ctx.can(PERM.site)} form={form} segments={opts.segments} campaigns={opts.campaigns} usedOnCount={usedOn.length} />
        </Card>
        <Card title={`Responses (${submissions.length}${submissions.length === 200 ? "+" : ""})`} description="Newest first. Each person is also saved to your contacts.">
          {submissions.length === 0 ? (
            <p className="text-sm text-muted">No responses yet. They show up here as soon as someone sends the form.</p>
          ) : (
            <ul className="flex flex-col gap-2" aria-label="Responses">
              {submissions.map((s) => (
                <li key={s.id}>
                  <details className="rounded-[16px] bg-subtle">
                    <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-[16px] px-4 py-2.5">
                      <span className="min-w-0 truncate text-sm font-medium text-fg">{String(s.data.email ?? s.data.name ?? "Response")}</span>
                      <span className="flex shrink-0 items-center gap-2 text-xs text-muted">
                        {s.consentGiven ? <Badge tone="success">Opted in</Badge> : null}
                        {fmtDateTime(s.createdAt)}
                      </span>
                    </summary>
                    <dl className="grid gap-x-3 gap-y-1 border-t border-border px-4 py-3 text-sm @sm/main:grid-cols-[140px_1fr]">
                      {Object.entries(s.data).map(([k, val]) => (
                        <div key={k} className="contents">
                          <dt className="text-muted">{label(k)}</dt>
                          <dd className="whitespace-pre-wrap break-words text-fg">{typeof val === "boolean" ? (val ? "Yes" : "No") : val}</dd>
                        </div>
                      ))}
                      {s.utm.source ? <><dt className="text-muted">Came from</dt><dd className="text-fg">{[s.utm.source, s.utm.medium, s.utm.campaign].filter(Boolean).join(" / ")}</dd></> : null}
                    </dl>
                  </details>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </div>
  );
}

/* ───────────── page editor ───────────── */

async function EditorScreen({ ctx, siteId, pageId }: { ctx: ModuleContext; siteId: string; pageId: string }) {
  const data = await load(() => svc.getPage(ctx, pageId));
  if (!data || data.site.id !== siteId) return notFound("Page");
  const opts = await svc.pickerOptions(ctx);
  const { page, site, stats } = data;
  return (
    <PageEditor
      slug={ctx.workspace.slug}
      canPublish={ctx.can(PERM.publish)}
      site={site}
      page={page}
      forms={opts.forms.map((f) => ({ id: f.id, name: f.name, fields: f.fields, submitLabel: f.submitLabel, consentLabel: f.consentLabel }))}
      campaigns={opts.campaigns}
      stats={stats}
      formsHref={ctx.href("sites", siteId, "forms")}
    />
  );
}
