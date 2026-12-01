/**
 * Agent tools and entity cards of the plan area. Each tool is a thin wrapper over ./service.ts (same validation,
 * permission checks and audit as the UI and the HTTP API).
 */
import type { AgentTool, EntityCard, ModuleContext } from "@one/contract";
import { PERM } from "../shared/types.ts";
import { badRequest } from "../shared/http.ts";
import * as svc from "./service.ts";
import { CHANNELS, METRICS, SCOPES } from "./validate.ts";

const obj = (input: unknown): Record<string, unknown> => {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw badRequest("Send an object.");
  return input as Record<string, unknown>;
};
const id = (input: Record<string, unknown>, k: string): string => {
  const v = input[k];
  if (typeof v !== "string" || !/^[0-9a-f-]{36}$/i.test(v)) throw badRequest(`${k} must be an id.`, { field: k });
  return v;
};
const uuid = { type: "string", format: "uuid" } as const;
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });

export const planTools: AgentTool[] = [
  {
    id: "marketing.plan_overview",
    description: "Marketing at a glance: last-30-day numbers (visits, form submissions, conversion, email open/click rates), running tests with current vs target, and calendar items for the next 7 days.",
    inputSchema: schema({}),
    permission: PERM.view,
    destructive: false,
    run: async (_input, ctx) => {
      const o = await svc.overview(ctx);
      return { tiles: o.tiles, running: o.running, upcoming: o.upcoming, timeZone: o.timeZone };
    },
  },
  {
    id: "marketing.list_goals",
    description: "List marketing goals with counts of tests and campaigns. Pass goalId to get one goal with its tests (current value, target, status, suggestion) and campaigns.",
    inputSchema: schema({ goalId: uuid, includeArchived: { type: "boolean" } }),
    permission: PERM.view,
    destructive: false,
    run: async (input, ctx) => {
      const i = obj(input ?? {});
      if (i.goalId !== undefined) return svc.getGoal(ctx, id(i, "goalId"));
      return { goals: await svc.listGoals(ctx, { includeArchived: i.includeArchived === true }) };
    },
  },
  {
    id: "marketing.create_goal",
    description: "Create a marketing goal (what the business wants more of, optionally for a period).",
    inputSchema: schema({ title: { type: "string", maxLength: 120 }, goal: { type: "string", maxLength: 1000 }, periodStart: { type: "string", format: "date" }, periodEnd: { type: "string", format: "date" } }, ["title"]),
    permission: PERM.plan,
    destructive: false,
    run: async (input, ctx) => svc.createGoal(ctx, obj(input)),
  },
  {
    id: "marketing.add_test",
    description: `Add a test (hypothesis) under a goal: what you expect, the number to watch and a target. metricKey: ${METRICS.map((m) => m.key).join(", ")} (rates are percentages 0-100). scopeType: ${SCOPES.map((s) => s.key).join(", ")}; scopeIds optional (empty = linked campaigns, or all of that type).`,
    inputSchema: schema({
      strategyId: uuid, statement: { type: "string", maxLength: 300 }, metricKey: { type: "string", enum: METRICS.map((m) => m.key) },
      scopeType: { type: "string", enum: SCOPES.map((s) => s.key) }, scopeIds: { type: "array", items: uuid, maxItems: 50 },
      baseline: { type: "number" }, target: { type: "number" },
    }, ["strategyId", "statement", "metricKey", "target"]),
    permission: PERM.plan,
    destructive: false,
    run: async (input, ctx) => {
      const { id: hid } = await svc.createHypothesis(ctx, obj(input));
      return svc.getHypothesis(ctx, hid);
    },
  },
  {
    id: "marketing.set_test_status",
    description: "Start, pause or resume a test (action start|pause). Starting begins measuring from now.",
    inputSchema: schema({ hypothesisId: uuid, action: { type: "string", enum: ["start", "pause"] } }, ["hypothesisId", "action"]),
    permission: PERM.plan,
    destructive: false,
    run: async (input, ctx) => {
      const i = obj(input);
      if (i.action !== "start" && i.action !== "pause") throw badRequest("action must be start or pause.", { field: "action" });
      return svc.moveHypothesis(ctx, id(i, "hypothesisId"), i.action === "start" ? "running" : "paused");
    },
  },
  {
    id: "marketing.decide_test",
    description: "Record the decision on a running or paused test: outcome validated (it worked) or invalidated (it didn't), with a note on what was learned. A person should confirm.",
    inputSchema: schema({ hypothesisId: uuid, outcome: { type: "string", enum: ["validated", "invalidated"] }, note: { type: "string", minLength: 3, maxLength: 2000 } }, ["hypothesisId", "outcome", "note"]),
    permission: PERM.plan,
    destructive: true,
    run: async (input, ctx) => {
      const i = obj(input);
      return svc.decide(ctx, id(i, "hypothesisId"), i);
    },
  },
  {
    id: "marketing.list_campaigns",
    description: "List campaigns (optionally by status draft|active|completed|archived). Pass campaignId for one campaign with its linked test and results since it started.",
    inputSchema: schema({ campaignId: uuid, status: { type: "string", enum: ["draft", "active", "completed", "archived"] } }),
    permission: PERM.view,
    destructive: false,
    run: async (input, ctx) => {
      const i = obj(input ?? {});
      if (i.campaignId !== undefined) return svc.campaignDetail(ctx, id(i, "campaignId"));
      const status = typeof i.status === "string" && ["draft", "active", "completed", "archived"].includes(i.status) ? (i.status as "draft") : undefined;
      return { campaigns: await svc.listCampaigns(ctx, status ? { status } : {}) };
    },
  },
  {
    id: "marketing.save_campaign",
    description: `Create a campaign (no campaignId) or update one (with campaignId). Link it to a goal and/or test so results count. channels: ${CHANNELS.map((c) => c.key).join(", ")}. status changes: draft->active->completed, any->archived.`,
    inputSchema: schema({
      campaignId: uuid, name: { type: "string", maxLength: 120 }, strategyId: { type: ["string", "null"] }, hypothesisId: { type: ["string", "null"] },
      startsAt: { type: ["string", "null"] }, endsAt: { type: ["string", "null"] },
      channels: { type: "array", items: { type: "string", enum: CHANNELS.map((c) => c.key) } }, status: { type: "string", enum: ["draft", "active", "completed", "archived"] },
    }),
    permission: PERM.campaign,
    destructive: false,
    run: async (input, ctx) => {
      const { campaignId, ...rest } = obj(input);
      if (campaignId !== undefined) return svc.updateCampaign(ctx, id({ campaignId }, "campaignId"), rest);
      return svc.createCampaign(ctx, rest);
    },
  },
  {
    id: "marketing.add_creative",
    description: "Add a piece of creative (kind copy|ad|email_snippet) to a campaign: title plus body {headline, primary, cta, notes}. Images are uploaded through the HTTP API.",
    inputSchema: schema({
      campaignId: uuid, kind: { type: "string", enum: ["copy", "ad", "email_snippet"] }, title: { type: "string", maxLength: 120 },
      body: { type: "object", properties: { headline: { type: "string" }, primary: { type: "string" }, cta: { type: "string" }, notes: { type: "string" } } },
    }, ["campaignId", "kind", "title"]),
    permission: PERM.campaign,
    destructive: false,
    run: async (input, ctx) => {
      const { campaignId, ...rest } = obj(input);
      return svc.createAsset(ctx, id({ campaignId }, "campaignId"), rest);
    },
  },
  {
    id: "marketing.list_calendar",
    description: "Calendar items between from and to (ISO dates; to exclusive; at most about a year).",
    inputSchema: schema({ from: { type: "string" }, to: { type: "string" } }, ["from", "to"]),
    permission: PERM.view,
    destructive: false,
    run: async (input, ctx) => {
      const i = obj(input);
      const f = typeof i.from === "string" ? Date.parse(i.from) : NaN;
      const t = typeof i.to === "string" ? Date.parse(i.to) : NaN;
      if (Number.isNaN(f) || Number.isNaN(t) || t <= f) throw badRequest("from and to must be dates, from before to.");
      if (t - f > 400 * 86_400_000) throw badRequest("Ask for at most about a year at a time.");
      return { items: await svc.listCalendar(ctx, new Date(f).toISOString(), new Date(t).toISOString()), timeZone: await svc.timeZoneOf(ctx) };
    },
  },
  {
    id: "marketing.save_calendar_item",
    description: "Add (no itemId) or update a calendar item. Time: scheduledAt (ISO instant) or date (YYYY-MM-DD) + time (HH:MM, business time zone). status planned|ready|done|skipped. To move to another day keeping the time, pass itemId + moveToDate.",
    inputSchema: schema({
      itemId: uuid, moveToDate: { type: "string", format: "date" }, title: { type: "string", maxLength: 160 },
      channel: { type: "string", enum: CHANNELS.map((c) => c.key) }, scheduledAt: { type: "string" }, date: { type: "string" }, time: { type: "string" },
      campaignId: { type: ["string", "null"] }, assetId: { type: ["string", "null"] }, notes: { type: "string" }, status: { type: "string", enum: ["planned", "ready", "done", "skipped"] },
    }),
    permission: PERM.campaign,
    destructive: false,
    run: async (input, ctx) => {
      const { itemId, moveToDate, ...rest } = obj(input);
      if (itemId === undefined) return svc.createCalendarItem(ctx, rest);
      const kid = id({ itemId }, "itemId");
      if (moveToDate !== undefined) return svc.moveCalendarItem(ctx, kid, { date: moveToDate });
      return svc.updateCalendarItem(ctx, kid, rest);
    },
  },
];

const TONE = { draft: "neutral", active: "accent", completed: "success", archived: "neutral" } as const;
const C_LABEL = { draft: "Draft", active: "Running", completed: "Finished", archived: "Archived" } as const;
const H_LABEL = { proposed: "Not started", running: "Running", paused: "Paused", validated: "Worked", invalidated: "Didn't work" } as const;
const H_TONE = { proposed: "neutral", running: "accent", paused: "warning", validated: "success", invalidated: "danger" } as const;

async function safe<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof Error && "status" in e && (e as { status: number }).status === 404) return null;
    throw e;
  }
}

export const planEntities: Record<string, (id: string, ctx: ModuleContext) => Promise<EntityCard | null>> = {
  campaign: async (cid, ctx) => {
    if (!ctx.can(PERM.view)) return null;
    if (!/^[0-9a-f-]{36}$/i.test(cid)) return null;
    const d = await safe(() => svc.campaignDetail(ctx, cid));
    if (!d) return null;
    const { campaign: c, stats } = d;
    return {
      title: c.name,
      subtitle: c.strategyTitle ?? "Campaign",
      status: { label: C_LABEL[c.status], tone: TONE[c.status] },
      fields: [
        { label: "Visits", value: String(stats.totals.visits) },
        { label: "Form submissions", value: String(stats.totals.submissions) },
        ...(c.hypothesisStatement ? [{ label: "Test", value: c.hypothesisStatement }] : []),
      ],
      url: ctx.href("campaigns", c.id),
      icon: "send",
    };
  },
  hypothesis: async (hid, ctx) => {
    if (!ctx.can(PERM.view)) return null;
    if (!/^[0-9a-f-]{36}$/i.test(hid)) return null;
    const h = await safe(() => svc.getHypothesis(ctx, hid));
    if (!h) return null;
    return {
      title: h.statement,
      subtitle: h.strategyTitle,
      status: { label: H_LABEL[h.status], tone: H_TONE[h.status] },
      fields: [
        { label: "Now", value: h.status === "proposed" ? "Not started" : h.currentLabel },
        { label: "Target", value: h.targetLabel },
        ...(h.baseline !== null ? [{ label: "Started at", value: h.baselineLabel }] : []),
      ],
      url: ctx.href("plan", h.strategyId),
      icon: "flask-conical",
    };
  },
};
