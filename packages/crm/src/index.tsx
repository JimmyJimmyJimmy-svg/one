/** @one/crm — contacts, companies, deal pipelines, outreach sequences, inbox, automations, agreements, reports. */
import { defineModule, job, on, type AgentTool, type EntityCard, type ModuleContext } from "@one/contract";
import "./server/events.ts";
import { AUTOMATION_TRIGGERS, EMITS } from "./server/events.ts";
import { api, publicApi } from "./server/api.ts";
import { onAgentReplied, runAutomationsFor } from "./server/automations.ts";
import { createContact, createCompany, getContactRow, listContacts, contactName, reindexAll, type Row } from "./server/records.ts";
import { createDeal, ensureDefaultPipeline, logActivity, moveDealTo, remindTasks } from "./server/deals.ts";
import { enroll, handleDelivery, handleInbound, sendMessage, tick, wakeSnoozed } from "./server/outreach.ts";
import { canSee, PERMISSIONS, P } from "./server/perm.ts";
import { seedDemo } from "./server/seed.ts";
import { attention, flows } from "./server/health.ts";
import { RECORD_TYPES } from "./server/record-types.ts";
import { cleanLead } from "./domain/consent.ts";
import { onMarketingConsentChanged, onMarketingFormSubmitted, onMarketingUnsubscribed } from "./server/marketing.ts";
import { consentOf } from "./server/events.ts";
import { applyInvoiceStatus } from "./server/finance.ts";
import { holdOverdueSteps, replayAware } from "./server/offline.ts";
import { money, personName, label } from "./ui/format.ts";
import { Router } from "./ui/router.tsx";
import { PublicRouter } from "./ui/public.tsx";
import { HomeWidget } from "./ui/pages/work.tsx";

const tool = (t: AgentTool) => t;
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const S = { type: "string" }, ID = { type: "string", format: "uuid" };

async function onMemberRemoved(ev: { payload: { principalId: string } }, ctx: ModuleContext) {
  const sys = await ctx.elevate("member removed");
  await sys.db.tx(async (sql) => {
    const who = ev.payload.principalId;
    await sql`update one_crm.contacts set owner_id = null where owner_id = ${who}`;
    await sql`update one_crm.companies set owner_id = null where owner_id = ${who}`;
    await sql`update one_crm.deals set owner_id = null where owner_id = ${who}`;
    await sql`update one_crm.activities set assignee_id = null where assignee_id = ${who} and completed_at is null`;
    await sys.audit.log({ action: "crm.member_records.unassigned", targetType: "principal", targetId: who });
  });
}

const crm = defineModule({
  id: "crm",
  name: "CRM",
  description: "Contacts, deals, follow-ups and agreements in one pipeline.",
  icon: "handshake",
  nav: [
    { label: "Pipeline", path: "", icon: "kanban-square", also: ["deals", "pipelines", "offline"] },
    { label: "People", path: "contacts", icon: "users", also: ["companies", "import"] },
    { label: "Inbox", path: "inbox", icon: "inbox" },
    { label: "Tasks", path: "tasks", icon: "check-square" },
    { label: "Outreach", path: "sequences", icon: "send", also: ["templates", "agreements"] },
    { label: "Automations", path: "automations", icon: "workflow", permission: P.automations },
    { label: "Reports", path: "reports", icon: "bar-chart-3", permission: P.reports },
  ],
  permissions: PERMISSIONS,
  events: {
    emits: [...EMITS],
    consumes: [
      // Deliveries that arrived while CRM was off (replayed) are applied as data and listed for review; no automatic actions.
      on("inbound-message", "core.channel.inbound", replayAware(handleInbound, (ev) => ({ summary: `Reply from ${ev.payload.from}` }))),
      on("email-delivery", "core.email.delivery", replayAware(handleDelivery, (ev) => ev.payload.status === "delivered" ? null : { summary: `Email ${ev.payload.status}` })),
      on("member-removed", "core.member.removed", replayAware(onMemberRemoved)),
      on("marketing-unsubscribed", "marketing.contact.unsubscribed", replayAware(onMarketingUnsubscribed, (ev) => ({ summary: `Unsubscribed: ${ev.payload.email}` }))),
      on("marketing-consent", "marketing.contact.consent_changed", replayAware(onMarketingConsentChanged, (ev) => ({ summary: `Email status changed to ${ev.payload.consent}: ${ev.payload.email}` }))),
      on("marketing-form-lead", "marketing.form.submitted", replayAware(onMarketingFormSubmitted, (ev) => ({ summary: `Form lead: ${ev.payload.contact?.email ?? "no email"}` }))),
      on("erp-invoice-issued", "erp.invoice.issued", replayAware((ev, ctx) => applyInvoiceStatus(ctx, ev, "issued", ev.payload), (ev) => ({ summary: `Invoice ${ev.payload.number ?? ""} sent` }))),
      on("erp-invoice-paid", "erp.invoice.paid", replayAware((ev, ctx) => applyInvoiceStatus(ctx, ev, "paid", ev.payload), (ev) => ({ summary: `Invoice ${ev.payload.number} paid`, dealId: ev.payload.crmDealId }))),
      on("erp-invoice-overdue", "erp.invoice.overdue", replayAware((ev, ctx) => applyInvoiceStatus(ctx, ev, "overdue", ev.payload), (ev) => ({ summary: `Invoice ${ev.payload.number ?? ""} overdue` }))),
      on("erp-invoice-voided", "erp.invoice.voided", replayAware((ev, ctx) => applyInvoiceStatus(ctx, ev, "voided", ev.payload), (ev) => ({ summary: `Invoice ${ev.payload.number ?? ""} voided` }))),
      // Contract 1.2.1: an agent answered a "Message an agent" step; replies that arrived while CRM was off are data too.
      on("agent-replied", "messaging.agent.replied", replayAware(onAgentReplied)),
      ...AUTOMATION_TRIGGERS.map((t) => on(`automation-${t.event}`, t.event as "crm.deal.won", runAutomationsFor as any)),
    ],
  },
  jobs: [
    job("crm.sequences.tick", async (_p, ctx) => { await tick(ctx); await wakeSnoozed(ctx); }, "*/5 * * * *"),
    job("crm.tasks.remind", async (_p, ctx) => { await remindTasks(ctx); }, "*/15 * * * *"),
    job("crm.search.reindex", async (_p, ctx) => { await reindexAll(ctx); }),
  ],
  ai: [
    { id: "crm.research", label: "Research companies and people", description: "Look up public information and suggest field values with sources. You choose what to keep." },
    { id: "crm.write_assist", label: "Writing help", description: "Draft or improve emails and messages from the record's context. Never sends on its own." },
    { id: "crm.agreement_draft", label: "Draft agreements", description: "Draft or redraft an agreement from your template and instructions." },
    { id: "crm.agreement_review", label: "Review agreements", description: "Point out missing terms, unclear wording and one-sided clauses. Not legal advice." },
    { id: "crm.automation_ai_action", label: "Assistant steps in automations", description: "Let an automation hand a step to your assistant." },
  ],
  notifications: [
    { kind: "crm.deal_assigned", label: "A deal or contact is assigned to me", defaultChannels: ["in_app", "email"] },
    { kind: "crm.task_assigned", label: "Someone gives me a task", defaultChannels: ["in_app"] },
    { kind: "crm.task_due", label: "My task is due", defaultChannels: ["in_app", "email"] },
    { kind: "crm.reply_received", label: "A contact replies", defaultChannels: ["in_app", "email"] },
    { kind: "crm.agreement_signed", label: "An agreement is signed or declined", defaultChannels: ["in_app", "email"] },
    { kind: "crm.automation", label: "Automation messages", defaultChannels: ["in_app"] },
  ],
  onActivate: async (ctx) => {
    // Core calls this with the workspace's system context; elevating again would only re-read it (~4 round trips).
    // Setup is one transaction with two statements (default pipeline + stages; hold overdue sequence steps).
    const sys = ctx.principal.system ? ctx : await ctx.elevate("CRM activated");
    await sys.db.tx(async (sql) => { await ensureDefaultPipeline(sql); await holdOverdueSteps(sql); });
  },
  authorizeChannel: async (_key, ctx) => ctx.can(P.view),
  exports: {
    getContact: async (input: { id?: string; email?: string }, ctx) => ctx.db.tx(async (sql) => {
      const [c] = input.id ? await sql<Row>`select c.*, co.name as company_name from one_crm.contacts c left join one_crm.companies co on co.id = c.company_id where c.id = ${input.id} and c.deleted_at is null`
        : input.email ? await sql<Row>`select c.*, co.name as company_name from one_crm.contacts c left join one_crm.companies co on co.id = c.company_id where c.email = ${input.email.trim().toLowerCase()} and c.deleted_at is null` : [];
      if (!c || !canSee(ctx, c.owner_id)) return null;
      return { id: c.id, name: contactName(c), email: c.email, phone: c.phone ?? null, companyId: c.company_id, companyName: c.company_name ?? null, optedOutEmail: !!c.email_opt_out_at, consent: consentOf(c) };
    }),
    getCompany: async (input: { id: string }, ctx) => ctx.db.tx(async (sql) => {
      const [c] = await sql<Row>`select * from one_crm.companies where id = ${input.id} and deleted_at is null`;
      return c && canSee(ctx, c.owner_id) ? { id: c.id, name: c.name, domain: c.domain, address: c.address, phone: c.phone } : null;
    }),
    getDeal: async (input: { id: string }, ctx) => ctx.db.tx(async (sql) => {
      const [d] = await sql<Row>`select * from one_crm.deals where id = ${input.id} and deleted_at is null`;
      return d && canSee(ctx, d.owner_id) ? { id: d.id, title: d.title, status: d.status, amountCents: d.amount_cents == null ? null : Number(d.amount_cents), currency: d.currency, companyId: d.company_id, primaryContactId: d.primary_contact_id } : null;
    }),
    /** Lead capture from other apps (forms, sites): upsert by email, log a note. */
    upsertLead: async (input: { email: string; firstName?: string; lastName?: string; company?: string; phone?: string; note?: string; source?: "form" | "api" }, ctx) => {
      const lead = cleanLead(input);
      if (!lead) throw new Error("A valid email is required.");
      const existing = await ctx.db.tx(async (sql) => (await sql<Row>`select id from one_crm.contacts where email = ${lead.email} and deleted_at is null`)[0]);
      const sys = await ctx.elevate("lead capture"); // system capture: the note is filed by the app, not the caller
      let id = existing?.id as string | undefined, created = false;
      if (!id) { const c = await createContact(sys, { email: lead.email, firstName: lead.firstName, lastName: lead.lastName, phone: lead.phone }, { source: input.source ?? "form", unowned: true }); id = c.id; created = true; }
      if (input.note) await logActivity(sys, { type: "note", body: String(input.note).slice(0, 5000), contactId: id });
      return { contactId: id!, created };
    },
  },
  entities: {
    deal: async (id, ctx): Promise<EntityCard | null> => ctx.db.tx(async (sql) => {
      const [d] = await sql<Row>`select d.*, s.name as stage_name, co.name as company_name from one_crm.deals d join one_crm.stages s on s.id = d.stage_id left join one_crm.companies co on co.id = d.company_id where d.id = ${id} and d.deleted_at is null`;
      if (!d) return null;
      if (!canSee(ctx, d.owner_id)) ctx.requirePermission(P.viewAll);
      const coOwner = d.company_id ? (await sql<Row>`select owner_id from one_crm.companies where id = ${d.company_id}`)[0]?.owner_id : null;
      return { title: d.title, subtitle: d.company_id && canSee(ctx, coOwner) ? d.company_name ?? undefined : undefined, icon: "handshake", url: ctx.href("deals", d.id),
        status: { label: d.status === "open" ? d.stage_name : label(d.status), tone: d.status === "won" ? "success" : d.status === "lost" ? "neutral" : "accent" },
        fields: [{ label: "Amount", value: money(d.amount_cents, d.currency) }, ...(d.expected_close_on ? [{ label: "Expected close", value: String(d.expected_close_on).slice(0, 10) }] : [])] };
    }),
    contact: async (id, ctx): Promise<EntityCard | null> => ctx.db.tx(async (sql) => {
      const c = await getContactRow(sql, id);
      if (!c) return null;
      if (!canSee(ctx, c.owner_id)) ctx.requirePermission(P.viewAll);
      return { title: personName(c), subtitle: [c.title, c.company_name].filter(Boolean).join(" · ") || undefined, icon: "user", url: ctx.href("contacts", c.id),
        fields: [...(c.email ? [{ label: "Email", value: c.email }] : []), ...(c.phone ? [{ label: "Phone", value: c.phone }] : [])] };
    }),
    company: async (id, ctx): Promise<EntityCard | null> => ctx.db.tx(async (sql) => {
      const [c] = await sql<Row>`select * from one_crm.companies where id = ${id} and deleted_at is null`;
      if (!c) return null;
      if (!canSee(ctx, c.owner_id)) ctx.requirePermission(P.viewAll);
      return { title: c.name, subtitle: c.domain ?? undefined, icon: "building-2", url: ctx.href("companies", c.id) };
    }),
  },
  // every tool that writes or sends needs a person's approval (destructive: true); only reads run without one.
  tools: [
    tool({ id: "crm.search_contacts", description: "Find contacts by name, email or company.", permission: P.view, destructive: false,
      inputSchema: obj({ query: S }, ["query"]), run: async (i, ctx) => (await listContacts(ctx, { q: String((i as any).query), limit: 20 })).map((c) => ({ id: c.id, name: personName(c), email: c.email, company: c.company_name })) }),
    tool({ id: "crm.create_contact", description: "Create a contact.", permission: P.edit, destructive: true,
      inputSchema: obj({ firstName: S, lastName: S, email: S, phone: S, title: S, companyId: ID }), run: async (i, ctx) => createContact(ctx, i as Record<string, unknown>) }),
    tool({ id: "crm.create_company", description: "Create a company.", permission: P.edit, destructive: true,
      inputSchema: obj({ name: S, domain: S }, ["name"]), run: async (i, ctx) => createCompany(ctx, i as Record<string, unknown>) }),
    tool({ id: "crm.create_deal", description: "Create a deal in the default pipeline (or a given one).", permission: P.edit, destructive: true,
      inputSchema: obj({ title: S, amount: { type: "number" }, currency: S, companyId: ID, primaryContactId: ID, pipelineId: ID, stageId: ID }, ["title"]), run: async (i, ctx) => createDeal(ctx, i as Record<string, unknown>) }),
    tool({ id: "crm.move_deal", description: "Move a deal to another stage. Lost needs a reason.", permission: P.edit, destructive: true,
      inputSchema: obj({ dealId: ID, stageId: ID, lostReason: S }, ["dealId", "stageId"]), run: async (i, ctx) => { const x = i as Record<string, unknown>; return moveDealTo(ctx, String(x.dealId), x); } }),
    tool({ id: "crm.log_activity", description: "Log a note, call, meeting or task on a contact or deal.", permission: P.edit, destructive: true,
      inputSchema: obj({ type: { enum: ["note", "call", "meeting", "task"] }, subject: S, body: S, contactId: ID, dealId: ID, dueAt: S }, ["type"]), run: async (i, ctx) => logActivity(ctx, i as Record<string, unknown>) }),
    tool({ id: "crm.enroll_in_sequence", description: "Add contacts to an outreach sequence.", permission: P.seqEnroll, destructive: true,
      inputSchema: obj({ sequenceId: ID, contactIds: { type: "array", items: ID } }, ["sequenceId", "contactIds"]), run: async (i, ctx) => enroll(ctx, i as Record<string, unknown>) }),
    tool({ id: "crm.send_message", description: "Send an email, text or Telegram message to a contact. Contacts marked \"No permission\" may get a one-to-one email only as a reply to something they asked (no promotions); unsubscribed contacts are refused.", permission: P.send, destructive: true,
      inputSchema: obj({ contactId: ID, channel: { enum: ["email", "sms", "telegram"] }, subject: S, body: S }, ["contactId", "channel", "body"]), run: async (i, ctx) => sendMessage(ctx, i as Record<string, unknown>) }),
  ],
  page: (props) => <Router {...props} />,
  api: async (req, args) => {
    if (args.path[0] === "demo" && args.path[1] === "seed" && req.method === "POST") {
      args.ctx.requirePermission(P.settings);
      return Response.json(await seedDemo(args.ctx));
    }
    return api(req, args);
  },
  publicApi,
  publicPage: (props) => <PublicRouter {...props} />,
  homeWidget: (props) => <HomeWidget {...props} />,
  // Contract 1.3.0: Home "Needs your attention" + admin "Business health" (server/health.ts).
  attention,
  flows,
  // Contract 1.3.1 (W5): import / export / sync of contacts, companies and deals (server/record-types.ts).
  records: RECORD_TYPES,
});

/** Core demo hook (CR-E2): runs on POST /api/core/dev/seed; idempotent (seeds only an empty CRM). */
export default Object.assign(crm, { seedDemo: async (ctx: ModuleContext) => { await seedDemo(ctx); } });
