/**
 * @one/marketing: plan, create, send and measure marketing, including the website.
 * This file only composes the three areas (plan/, email/, sites/). FROZEN for the build wave (parent-owned).
 */
import { defineModule, type ModuleContext } from "@one/contract";
import { Icon, NotFoundState } from "@one/ui";
import "./shared/types.ts";
import { AI, PERM, type ApiHandler, type PageRenderer, type Part } from "./shared/types.ts";
import { handle, json } from "./shared/http.ts";
import { plan } from "./plan/index.tsx";
import { email } from "./email/index.tsx";
import { sites } from "./sites/index.tsx";
import { seedDemo } from "./seed.ts";
import { HomeWidget } from "./home.tsx";
import { attention, flows } from "./health.ts";
import { contactRecord } from "./email/server/records.ts";

const PARTS: Part[] = [plan, email, sites];

function merge<T>(pick: (p: Part) => Record<string, T> | undefined, what: string): Record<string, T> {
  const out: Record<string, T> = {};
  for (const p of PARTS) {
    for (const [k, v] of Object.entries(pick(p) ?? {})) {
      if (k in out) throw new Error(`marketing: duplicate ${what} route "${k}"`);
      out[k] = v;
    }
  }
  return out;
}

const pages = merge((p) => p.pages, "page");
const api = merge((p) => p.api, "api");
const publicApi = merge((p) => p.publicApi, "publicApi");
const publicPages = merge((p) => p.publicPage, "publicPage");
const publicMeta = merge((p) => p.publicPageMetadata, "publicPageMetadata");

/** Longest-prefix match: "sites/pages" beats "sites". */
function route<T>(table: Record<string, T>, path: string[]): { fn: T; rest: string[] } | null {
  for (let n = Math.min(path.length, 3); n >= 0; n--) {
    const key = path.slice(0, n).join("/");
    const fn = table[key];
    if (fn) return { fn, rest: path.slice(n) };
  }
  return null;
}

const notFoundPage = () => <NotFoundState icon="search" title="Page not found" description="This marketing page does not exist." />;

const all = <T,>(pick: (p: Part) => T[] | undefined) => PARTS.flatMap((p) => pick(p) ?? []);

const marketing = defineModule({
  id: "marketing",
  name: "Marketing",
  description: "Plan campaigns, send email, build your website and see what works.",
  icon: "megaphone",
  nav: [
    { label: "Overview", path: "", icon: "layout-dashboard" },
    { label: "Plan", path: "plan", icon: "target", permission: PERM.view },
    { label: "Campaigns", path: "campaigns", icon: "send", permission: PERM.view },
    { label: "Calendar", path: "calendar", icon: "calendar", permission: PERM.view },
    { label: "Email", path: "email", icon: "mail", permission: PERM.view },
    { label: "Website", path: "sites", icon: "globe", permission: PERM.view },
  ],
  permissions: [
    { key: PERM.view, label: "See marketing", defaultRoles: ["admin", "member"] },
    { key: PERM.plan, label: "Edit goals and hypotheses", defaultRoles: ["admin"] },
    { key: PERM.campaign, label: "Edit campaigns, creative and calendar", defaultRoles: ["admin", "member"] },
    { key: PERM.audience, label: "Manage contacts and segments", defaultRoles: ["admin"] },
    { key: PERM.audienceExport, label: "Export contacts", defaultRoles: [] },
    { key: PERM.email, label: "Edit emails and sequences", defaultRoles: ["admin", "member"] },
    { key: PERM.send, label: "Send emails and turn on sequences", defaultRoles: ["admin"] },
    { key: PERM.site, label: "Edit website pages and forms", defaultRoles: ["admin", "member"] },
    { key: PERM.publish, label: "Publish website pages", defaultRoles: ["admin"] },
  ],
  settings: [
    { key: "staging_allowlist", label: "Test recipients", type: "text", description: "Comma-separated addresses (or @domain) that may receive email outside production." },
  ],
  events: {
    emits: [
      "marketing.form.submitted", "marketing.contact.unsubscribed", "marketing.contact.consent_changed",
      "marketing.email.engaged", "marketing.campaign.status_changed", "marketing.hypothesis.decided", "marketing.page.published",
    ],
    consumes: all((p) => p.consumes),
  },
  jobs: all((p) => p.jobs),
  ai: [
    { id: AI.copy, label: "Write copy", description: "Headlines, body text and calls to action from a short brief." },
    { id: AI.adVariants, label: "Ad variants", description: "Several ad versions sized for each channel." },
    { id: AI.emailDraft, label: "Draft emails", description: "An email plus subject line ideas from your campaign." },
    { id: AI.pageDraft, label: "Draft pages", description: "A full landing page from one paragraph." },
    { id: AI.hypotheses, label: "Suggest tests", description: "Ideas for what to test next, with realistic targets." },
  ],
  notifications: [
    { kind: "marketing.hypothesis_ready", label: "A test I own has enough data to decide", defaultChannels: ["in_app"] },
    { kind: "marketing.send_finished", label: "An email I sent has finished sending", defaultChannels: ["in_app"] },
  ],
  exports: {
    audienceSummary: async (_input: Record<string, never>, ctx: ModuleContext) => {
      ctx.requirePermission(PERM.view);
      const [r] = await ctx.db.tx((sql) => sql<{ total: number; subscribed: number }>`
        select count(*)::int as total, count(*) filter (where consent = 'subscribed')::int as subscribed from one_marketing.contacts where archived_at is null`);
      return r ?? { total: 0, subscribed: 0 };
    },
  },
  tools: all((p) => p.tools),
  entities: Object.assign({}, ...PARTS.map((p) => p.entities ?? {})),
  onActivate: async (ctx) => {
    for (const p of PARTS) await p.onActivate?.(ctx);
  },
  onDeactivate: async (ctx) => {
    for (const p of PARTS) await p.onDeactivate?.(ctx);
  },
  page: async ({ ctx, path, searchParams }) => {
    ctx.requirePermission(PERM.view);
    const m = route<PageRenderer>(pages, path);
    return m ? m.fn(ctx, m.rest, searchParams) : notFoundPage();
  },
  api: async (req, { ctx, path }) => {
    const m = route<ApiHandler>(api, path);
    if (!m) return json({ error: "Not found" }, 404);
    return handle(async () => {
      ctx.requirePermission(PERM.view);
      return m.fn(req, ctx, m.rest);
    });
  },
  publicApi: async (req, { ctx, path }) => {
    const m = route<ApiHandler>(publicApi, path);
    if (!m) return json({ error: "Not found" }, 404);
    return handle(() => m.fn(req, ctx, m.rest));
  },
  publicPageMetadata: async ({ ctx, path, searchParams }) => {
    const m = route(publicMeta, path);
    return m ? m.fn(ctx, m.rest, searchParams) : null;
  },
  homeWidget: (props) => <HomeWidget {...props} />,
  attention,
  flows,
  // contract 1.3.1: subscriber lists from other apps / files (integrations); consent chosen per list.
  records: { contact: contactRecord },
  publicPage: async ({ ctx, path, searchParams }) => {
    const m = route<PageRenderer>(publicPages, path);
    return m ? m.fn(ctx, m.rest, searchParams) : <PublicNotFound />;
  },
});

/** Unknown public link (website visitors): centred card, same look as the CRM public not-found. Public routes render
 *  outside the app shell but with the app stylesheet, so theme tokens apply (light and dark). */
function PublicNotFound() {
  return (
    <main className="min-h-dvh bg-bg px-4 py-10 sm:py-16">
      <meta name="robots" content="noindex" />
      <div className="mx-auto w-full max-w-[440px] rounded-lg bg-surface p-6 text-center shadow-card sm:p-8">
        <span className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-subtle text-muted"><Icon name="circle-help" size={26} /></span>
        <h1 className="font-display text-[26px] font-medium leading-[31px] text-fg">This page does not exist.</h1>
      </div>
    </main>
  );
}

/** Demo data hook (CONTRACT.md §6; typed manifest field in v1). */
export default Object.assign(marketing, { seedDemo });
