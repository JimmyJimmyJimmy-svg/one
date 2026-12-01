/** Agent tools and entity cards for the email area. Every tool runs the same service function as the UI/api. */
import type { AgentTool, EntityCard, ModuleContext } from "@one/contract";
import { PERM } from "../shared/types.ts";
import { HttpError } from "../shared/http.ts";
import { consentLabel, describeDelay, signedUpAfterNoNote, signedUpWhileOutNote } from "./lib/util.ts";
import * as audience from "./server/audience.ts";
import * as content from "./server/content.ts";

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === "string" ? v : "");
const S = { type: "string" };
const consentSchema = { enum: ["express", "implied", "none"], description: "express = they asked for email; implied = existing customer (2 years); none = don't email yet" };
const blocksSchema = { type: "array", description: "Email blocks: {type:'heading',text} {type:'text',body} {type:'button',label,href} {type:'image',url,alt,href?} {type:'divider'}", items: { type: "object" } };
const ruleSchema = { type: "object", description: "{all|any: [{field, op, value?}]}; fields: email, name, consent, tags, created_at, last_engaged_at, attrs.<key>" };

export const emailTools: AgentTool[] = [
  { id: "marketing.list_contacts", description: "Search the email audience (contacts with their email permission).", inputSchema: obj({ q: S, limit: { type: "number" } }),
    permission: PERM.view, destructive: false, run: async (i, ctx) => audience.listContacts(ctx, { q: str(rec(i).q) || null, limit: Number(rec(i).limit) || 50 }) },
  { id: "marketing.add_contact", description: "Add or update one contact. You must say how they agreed to get email.",
    inputSchema: obj({ email: S, name: S, tags: { type: "array", items: S }, consent: consentSchema }, ["email", "consent"]),
    permission: PERM.audience, destructive: false, run: async (i, ctx) => audience.addContact(ctx, rec(i)) },
  { id: "marketing.import_contacts", description: "Import contacts from CSV text (email, name, tags per line). People who opted out are never resubscribed.",
    inputSchema: obj({ csv: S, consent: consentSchema, tags: { type: "array", items: S } }, ["csv", "consent"]),
    permission: PERM.audience, destructive: false, run: async (i, ctx) => audience.importContacts(ctx, rec(i)) },
  { id: "marketing.unsubscribe_contact", description: "Stop marketing email to a contact (e.g. they asked by phone).", inputSchema: obj({ contactId: S }, ["contactId"]),
    permission: PERM.audience, destructive: true, run: async (i, ctx) => audience.unsubscribeContact(ctx, str(rec(i).contactId)) },
  { id: "marketing.list_segments", description: "List audience segments with their size.", inputSchema: obj({}), permission: PERM.view, destructive: false,
    run: async (_i, ctx) => audience.listSegments(ctx) },
  { id: "marketing.create_segment", description: "Create a segment: kind 'static' (a list you add people to) or 'rule' (updates on its own).",
    inputSchema: obj({ name: S, kind: { enum: ["static", "rule"] }, rule: ruleSchema }, ["name", "kind"]),
    permission: PERM.audience, destructive: false, run: async (i, ctx) => audience.createSegment(ctx, rec(i)) },
  { id: "marketing.list_email_templates", description: "List saved emails (templates).", inputSchema: obj({}), permission: PERM.view, destructive: false,
    run: async (_i, ctx) => ({ templates: await content.listTemplates(ctx) }) },
  { id: "marketing.save_email_template", description: "Create an email (no id) or update one (with id): name, subject, preheader, blocks.",
    inputSchema: obj({ id: S, name: S, subject: S, preheader: S, fromName: S, blocks: blocksSchema }),
    permission: PERM.email, destructive: false,
    run: async (i, ctx) => { const { id, ...rest } = rec(i); return id ? content.updateTemplate(ctx, str(id), rest) : content.createTemplate(ctx, rest); } },
  { id: "marketing.list_broadcasts", description: "List one-off emails (broadcasts) with status and results.", inputSchema: obj({}), permission: PERM.view, destructive: false,
    run: async (_i, ctx) => ({ broadcasts: await content.listBroadcasts(ctx) }) },
  { id: "marketing.create_broadcast", description: "Create a draft broadcast: which email, to which segment (default: everyone subscribed).",
    inputSchema: obj({ name: S, templateId: S, segmentId: S, campaignId: S, subjectOverride: S }, ["name"]),
    permission: PERM.email, destructive: false, run: async (i, ctx) => content.createBroadcast(ctx, rec(i)) },
  { id: "marketing.send_broadcast", description: "Send a broadcast now, or schedule it with 'at' (ISO time). Emails go to real people.",
    inputSchema: obj({ id: S, at: S }, ["id"]), permission: PERM.send, destructive: true,
    run: async (i, ctx) => content.startBroadcast(ctx, str(rec(i).id), { at: rec(i).at }) },
  { id: "marketing.list_sequences", description: "List automatic email sequences.", inputSchema: obj({}), permission: PERM.view, destructive: false,
    run: async (_i, ctx) => ({ sequences: await content.listSequences(ctx) }) },
  { id: "marketing.save_sequence", description: "Create (no id) or update a sequence: trigger {type:'form',formId}|{type:'segment_join',segmentId}|{type:'crm_stage',stage}|{type:'manual'}, steps [{templateId, delayMinutes}], exitOn ['deal_won','replied'].",
    inputSchema: obj({ id: S, name: S, trigger: { type: "object" }, exitOn: { type: "array", items: S }, campaignId: S, steps: { type: "array", items: { type: "object" } } }),
    permission: PERM.email, destructive: false,
    run: async (i, ctx) => { const { id, ...rest } = rec(i); return id ? content.updateSequence(ctx, str(id), rest) : content.createSequence(ctx, rest); } },
  { id: "marketing.set_sequence_status", description: "Turn a sequence on (it starts emailing people) or off.", inputSchema: obj({ id: S, on: { type: "boolean" } }, ["id", "on"]),
    permission: PERM.send, destructive: true, run: async (i, ctx) => content.setSequenceStatus(ctx, str(rec(i).id), rec(i).on === true ? "active" : "paused") },
];

async function orNull<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError && (e.status === 404 || e.status === 400)) return null;
    throw e;
  }
}

const SEND_STATUS: Record<string, { label: string; tone: "neutral" | "accent" | "success" | "warning" | "danger" }> = {
  draft: { label: "Draft", tone: "neutral" }, scheduled: { label: "Scheduled", tone: "accent" }, sending: { label: "Sending", tone: "accent" },
  sent: { label: "Sent", tone: "success" }, cancelled: { label: "Stopped", tone: "warning" },
};

export const emailEntities: Record<string, (id: string, ctx: ModuleContext) => Promise<EntityCard | null>> = {
  contact: async (id, ctx) => {
    const d = await orNull(() => audience.getContact(ctx, id));
    if (!d) return null;
    return {
      title: d.contact.name || d.contact.email, subtitle: d.contact.name ? d.contact.email : undefined, icon: "contact",
      url: ctx.href("email", "audience", "contacts", id), status: consentLabel(d.contact.consent, d.contact.crmMark),
      fields: [{ label: "Emails received", value: String(d.messages.length) },
        ...(signedUpAfterNoNote(d.contact.consent, d.contact.signedUpAfterNoAt) ? [{ label: "Not emailed", value: `${signedUpAfterNoNote(d.contact.consent, d.contact.signedUpAfterNoAt)}; restore in CRM` }] : []), ...(signedUpWhileOutNote(d.contact.consent, d.contact.signedUpWhileOutAt) ? [{ label: "Not emailed", value: signedUpWhileOutNote(d.contact.consent, d.contact.signedUpWhileOutAt)! }] : []), ...(d.contact.tags.length ? [{ label: "Tags", value: d.contact.tags.join(", ") }] : [])],
    };
  },
  send: async (id, ctx) => {
    const d = await orNull(() => content.getBroadcast(ctx, id));
    if (!d) return null;
    const c = d.broadcast.counts;
    return {
      title: d.broadcast.name, subtitle: d.template?.subject, icon: "send", url: ctx.href("email", "broadcasts", id), status: SEND_STATUS[d.broadcast.status],
      fields: [{ label: "Sent", value: String(c.sent ?? 0) }, { label: "Opened", value: String(c.opened ?? 0) }, { label: "Clicked", value: String(c.clicked ?? 0) }],
    };
  },
  template: async (id, ctx) => {
    const d = await orNull(() => content.getTemplate(ctx, id));
    if (!d) return null;
    return { title: d.template.name, subtitle: d.template.subject || "No subject yet", icon: "mail", url: ctx.href("email", "templates", id),
      fields: [{ label: "Used by", value: `${d.usedBy.broadcasts} broadcasts, ${d.usedBy.sequenceSteps} sequence emails` }] };
  },
  sequence: async (id, ctx) => {
    const d = await orNull(() => content.getSequence(ctx, id));
    if (!d) return null;
    return {
      title: d.sequence.name, icon: "workflow", url: ctx.href("email", "sequences", id),
      status: d.sequence.status === "active" ? { label: "On", tone: "success" } : { label: d.sequence.status === "draft" ? "Draft" : "Off", tone: "neutral" },
      fields: [{ label: "Emails", value: d.sequence.steps.map((s) => describeDelay(s.delayMinutes)).join(", ") || "None yet" }, { label: "People in it", value: String(d.enrollments.filter((e) => e.status === "active").length) }],
    };
  },
  segment: async (id, ctx) => {
    const d = await orNull(() => audience.getSegment(ctx, id));
    if (!d) return null;
    return { title: d.segment.name, icon: "users", url: ctx.href("email", "audience", "segments", id),
      fields: [{ label: "People", value: String(d.segment.count) }, { label: "Kind", value: d.segment.kind === "rule" ? "Updates on its own" : "List" }] };
  },
};
