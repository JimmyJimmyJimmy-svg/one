/** Agent tools and entity cards for the website area. Every tool runs the same service function as the UI/api. */
import type { AgentTool, EntityCard, ModuleContext } from "@one/contract";
import { PERM } from "../shared/types.ts";
import { HttpError } from "../shared/http.ts";
import * as svc from "./service.ts";

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === "string" ? v : "");

const blocksSchema = { type: "array", description: "Page blocks: hero, text, image, features, cta, form ({type:'form',formId}), faq.", items: { type: "object" } };

export const siteTools: AgentTool[] = [
  { id: "marketing.list_sites", description: "List websites with their pages count and public address.", inputSchema: obj({}), permission: PERM.view, destructive: false,
    run: async (_i, ctx) => ({ sites: await svc.listSites(ctx) }) },
  { id: "marketing.create_site", description: "Create a website (starts with a home page and a contact form, offline until published).",
    inputSchema: obj({ name: { type: "string" }, slug: { type: "string", description: "Web address, 3-40 lowercase letters/digits/hyphens" } }, ["name"]),
    permission: PERM.site, destructive: false, run: async (i, ctx) => svc.createSite(ctx, rec(i)) },
  { id: "marketing.list_pages", description: "List pages of a site (or recent pages of all sites).", inputSchema: obj({ siteId: { type: "string" } }),
    permission: PERM.view, destructive: false, run: async (i, ctx) => ({ pages: await svc.listPages(ctx, str(rec(i).siteId) || undefined) }) },
  { id: "marketing.create_page", description: "Create a draft page on a site.",
    inputSchema: obj({ siteId: { type: "string" }, title: { type: "string" }, path: { type: "string" }, kind: { enum: ["page", "landing"] }, metaDescription: { type: "string" }, campaignId: { type: "string" }, blocks: blocksSchema }, ["siteId", "title", "path"]),
    permission: PERM.site, destructive: false, run: async (i, ctx) => ({ page: await svc.createPage(ctx, rec(i)) }) },
  { id: "marketing.update_page", description: "Save a page draft (title, description, address, type, campaign, blocks). The live page changes only on publish.",
    inputSchema: obj({ id: { type: "string" }, title: { type: "string" }, path: { type: "string" }, kind: { enum: ["page", "landing"] }, metaDescription: { type: "string" }, campaignId: { type: "string" }, blocks: blocksSchema }, ["id"]),
    permission: PERM.site, destructive: false, run: async (i, ctx) => { const { id, ...rest } = rec(i); return { page: await svc.updatePage(ctx, str(id), rest) }; } },
  { id: "marketing.publish_page", description: "Publish a page's draft so it is live on the site. Returns suggestions for the page.",
    inputSchema: obj({ id: { type: "string" } }, ["id"]), permission: PERM.publish, destructive: false, run: async (i, ctx) => svc.publishPage(ctx, str(rec(i).id)) },
  { id: "marketing.unpublish_page", description: "Take a page offline.", inputSchema: obj({ id: { type: "string" } }, ["id"]),
    permission: PERM.publish, destructive: true, run: async (i, ctx) => ({ page: await svc.unpublishPage(ctx, str(rec(i).id)) }) },
  { id: "marketing.create_form", description: "Create a form (fields default to name, email, message with an opt-in checkbox).",
    inputSchema: obj({ name: { type: "string" }, fields: { type: "array", items: { type: "object" } }, submitLabel: { type: "string" }, successMessage: { type: "string" }, consentLabel: { type: "string" }, addToSegmentId: { type: "string" }, campaignId: { type: "string" } }, ["name"]),
    permission: PERM.site, destructive: false, run: async (i, ctx) => ({ form: await svc.createForm(ctx, rec(i)) }) },
  { id: "marketing.list_form_responses", description: "Latest responses to a form, newest first.", inputSchema: obj({ formId: { type: "string" }, limit: { type: "number" } }, ["formId"]),
    permission: PERM.view, destructive: false, run: async (i, ctx) => ({ submissions: await svc.listSubmissions(ctx, str(rec(i).formId), Number(rec(i).limit) || 50) }) },
];

async function orNull<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  }
}

export const siteEntities: Record<string, (id: string, ctx: ModuleContext) => Promise<EntityCard | null>> = {
  page: async (id, ctx) => {
    const d = await orNull(() => svc.getPage(ctx, id));
    if (!d) return null;
    const live = d.page.status === "published" && d.site.status === "published";
    return {
      title: d.page.title, subtitle: `${d.site.name} ${d.page.path}`, icon: "globe", url: d.page.editUrl,
      status: live ? { label: "Live", tone: "success" } : { label: d.page.status === "draft" ? "Draft" : "Offline", tone: "neutral" },
      fields: [{ label: "Visits (30 days)", value: String(d.stats.visits) }, { label: "Responses (30 days)", value: String(d.stats.submissions) }],
    };
  },
  form: async (id, ctx) => {
    const d = await orNull(() => svc.getForm(ctx, id));
    if (!d) return null;
    const siteId = d.usedOn[0]?.siteId;
    const sites = siteId ? null : await svc.listSites(ctx);
    const target = siteId ?? sites?.[0]?.id;
    return {
      title: d.form.name, icon: "clipboard-list",
      url: target ? ctx.href("sites", target, "forms", id) : ctx.href("sites"),
      fields: [{ label: "Responses", value: `${d.submissions.length}${d.submissions.length === 200 ? "+" : ""}` }, { label: "Fields", value: String(d.form.fields.length) }],
    };
  },
};
