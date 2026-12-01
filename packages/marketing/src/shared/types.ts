/**
 * FROZEN FOR THE BUILD WAVE (shared core): event/job/call registrations, permission keys, AI feature ids and the
 * Part interface that each area (plan/, email/, sites/) implements. Only the parent (marketing) edits this.
 */
import type { ModuleContext, PermissionKey, EventSubscription, JobDefinition, AgentTool, EntityCard, PublicPageMetadata } from "@one/contract";
import type { ReactNode } from "react";
import type { Utm } from "../domain/analytics.ts";

declare module "@one/contract" {
  interface OneEvents {
    /** A visitor submitted a marketing form. CRM turns it into a lead (source "form", utm attached). */
    "marketing.form.submitted": {
      formId: string;
      pageId: string | null;
      campaignId: string | null;
      contactId: string;
      contact: { email: string; name: string | null; phone: string | null; company: string | null };
      fields: Record<string, string | boolean>;
      consentGiven: boolean;
      utm: Utm;
    };
    "marketing.contact.unsubscribed": { contactId: string; email: string; crmContactId: string | null; reason: string };
    "marketing.contact.consent_changed": { contactId: string; email: string; crmContactId: string | null; consent: string };
    "marketing.email.engaged": { kind: "open" | "click"; contactId: string; email: string; crmContactId: string | null; campaignId: string | null; url: string | null };
    "marketing.campaign.status_changed": { campaignId: string; name: string; from: string; to: string };
    "marketing.hypothesis.decided": { hypothesisId: string; statement: string; outcome: "validated" | "invalidated"; metricKey: string; value: number | null };
    "marketing.page.published": { siteSlug: string; path: string; url: string };
  }
  interface OneJobs {
    /** Fan out one chunk of a broadcast (deterministic key per chunk). */
    "marketing.send.chunk": { sendId: string; offset: number; after?: string };
    /** Start due scheduled broadcasts + run due sequence steps. */
    "marketing.email.tick": Record<string, never>;
    /** Recompute daily_stats for recent days + hypothesis current values. */
    "marketing.stats.rollup": Record<string, never>;
    /** Deliver one queued "Message an agent" message of a sequence (contract 1.2.1). */
    "marketing.agent.message": { id: string; attempt?: number };
  }
  interface OneModuleCalls {
    /** Audience size + consent breakdown (for other modules' dashboards). */
    "marketing.audienceSummary": { input: Record<string, never>; output: { total: number; subscribed: number } };
  }
}

export const PERM = {
  view: "marketing.view.access",
  plan: "marketing.plan.manage",
  campaign: "marketing.campaign.manage",
  audience: "marketing.audience.manage",
  audienceExport: "marketing.audience.export",
  email: "marketing.email.manage",
  send: "marketing.email.send",
  site: "marketing.site.manage",
  publish: "marketing.site.publish",
} as const satisfies Record<string, PermissionKey>;

export const AI = {
  copy: "marketing.ai_copy",
  adVariants: "marketing.ai_ad_variants",
  emailDraft: "marketing.ai_email_draft",
  pageDraft: "marketing.ai_page_draft",
  hypotheses: "marketing.ai_hypotheses",
  insights: "marketing.ai_insights",
} as const;

export type ApiHandler = (req: Request, ctx: ModuleContext, params: string[]) => Promise<Response>;
export type PageRenderer = (ctx: ModuleContext, params: string[], searchParams: Record<string, string | string[] | undefined>) => ReactNode | Promise<ReactNode>;

/**
 * One area of the module. Routes are matched on the first path segment(s) given in the keys:
 *   pages:      "campaigns" handles /w/<ws>/marketing/campaigns/...  ("" = module home)
 *   api:        "campaigns" handles /api/w/<ws>/marketing/campaigns/...
 *   publicApi:  "f" handles /api/public/<ws>/marketing/f/...
 *   publicPage: "s" handles /p/<ws>/marketing/s/...
 * params = remaining segments. Keys must not collide across parts (index.tsx throws at load).
 */
export interface Part {
  pages?: Record<string, PageRenderer>;
  api?: Record<string, ApiHandler>;
  publicApi?: Record<string, ApiHandler>;
  publicPage?: Record<string, PageRenderer>;
  /** Same route keys as publicPage: server-rendered title/description for crawlers and link previews. */
  publicPageMetadata?: Record<string, (ctx: ModuleContext, params: string[], searchParams: Record<string, string | string[] | undefined>) => Promise<PublicPageMetadata | null>>;
  consumes?: EventSubscription<any>[];
  jobs?: JobDefinition<any>[];
  tools?: AgentTool[];
  entities?: Record<string, (id: string, ctx: ModuleContext) => Promise<EntityCard | null>>;
  onActivate?: (ctx: ModuleContext) => Promise<void>;
  onDeactivate?: (ctx: ModuleContext) => Promise<void>;
}
