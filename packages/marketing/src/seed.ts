/**
 * Demo data for @one/marketing (core's demo hook, CONTRACT.md §6). Idempotent: does nothing once any goal exists.
 * Goes through the area services so validation, audit and search stay identical to what a person would create.
 * No email is sent: broadcasts end as drafts or cancelled and the sequence stays paused.
 * Business health (contract 1.3.0) needs history, so the demo also walks some records through real loops (back-steps,
 * a reopened item, an unsubscribe and re-subscribe, lost and stalled records). The moves are written by the same
 * triggers as real use (migration 0005); only their timestamps are then spread over the past three weeks.
 */
import type { ModuleContext } from "@one/contract";
import { seedSystemSegments } from "./email/server/db.ts";
import { addContact } from "./email/server/audience.ts";
import { createBroadcast, createSequence, createTemplate } from "./email/server/content.ts";
import { createCalendarItem, createCampaign, createGoal, createHypothesis } from "./plan/service.ts";
import { createSite } from "./sites/service.ts";
import { CONTENT, EMAIL, SUBSCRIBER } from "./health.ts";

const PEOPLE: Array<[string, string, "express" | "implied" | "none"]> = [
  ["Ava Chen", "ava.chen@example.com", "express"],
  ["Ben Okafor", "ben.okafor@example.com", "express"],
  ["Carla Ruiz", "carla.ruiz@example.com", "implied"],
  ["Dev Patel", "dev.patel@example.com", "express"],
  ["Elif Kaya", "elif.kaya@example.com", "implied"],
  ["Finn Murphy", "finn.murphy@example.com", "none"],
  ["Grace Lee", "grace.lee@example.com", "express"],
  ["Hugo Martin", "hugo.martin@example.com", "express"],
];

const day = (offset: number) => {
  const d = new Date(Date.now() + offset * 86_400_000);
  return d.toISOString().slice(0, 10);
};

export async function seedDemo(ctx: ModuleContext): Promise<void> {
  const [{ n }] = (await ctx.db.tx((sql) => sql<{ n: number }>`select count(*)::int as n from one_marketing.strategies`)) as [{ n: number }];
  if (n === 0) await seedBase(ctx);
  // Also runs once on demo workspaces seeded before the history existed (marker: the "Customer story video" item).
  await seedHistory(ctx);
}

async function seedBase(ctx: ModuleContext): Promise<void> {
  await ctx.db.tx((sql) => seedSystemSegments(sql, ctx));
  // The site goes first: its web address is the one step that can clash with existing data. The "already seeded"
  // marker (a goal) is only written after it succeeds, so a failed run can simply be retried.
  let formId = "";
  for (const slug of ["northwind", `northwind-${Date.now().toString(36)}`]) {
    try { ({ formId } = await createSite(ctx, { name: "Northwind Studio", slug })); break; }
    catch (e) { if (slug !== "northwind") throw e; }
  }

  const goal = await createGoal(ctx, {
    title: "More booked consultations",
    goal: "Turn website visitors into booked consultations this quarter.",
    periodStart: day(-14),
    periodEnd: day(76),
  });
  const campaign = await createCampaign(ctx, {
    name: "Spring consultation offer",
    strategyId: goal.id,
    startsAt: new Date(Date.now() - 7 * 86_400_000).toISOString(),
    endsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    channels: ["email", "web", "social"],
    status: "active",
  });
  await createHypothesis(ctx, {
    strategyId: goal.id,
    statement: "A shorter form on the offer page gets more people to book.",
    metricKey: "form_conversion_rate",
    scopeType: "campaign",
    scopeIds: [campaign.id],
    baseline: 3,
    target: 5,
  });

  for (const [name, email, consent] of PEOPLE) await addContact(ctx, { name, email, consent, tags: ["demo"] });

  const welcome = await createTemplate(ctx, {
    name: "Welcome",
    subject: "Thanks for getting in touch",
    preheader: "Here is what happens next.",
    blocks: [
      { type: "heading", text: "Thanks for getting in touch" },
      { type: "text", body: "We will reply within one working day. Meanwhile, here are a few recent projects." },
      { type: "button", label: "See our work", href: "https://example.com/work" },
    ],
  });
  const followUp = await createTemplate(ctx, {
    name: "Follow-up: book a call",
    subject: "Want to talk it through?",
    preheader: "A free 20-minute consultation.",
    blocks: [
      { type: "heading", text: "A free 20-minute call" },
      { type: "text", body: "If you are still weighing options, a short call usually answers most questions." },
      { type: "button", label: "Book a time", href: "https://example.com/book" },
    ],
  });
  await createBroadcast(ctx, { name: "Spring offer announcement", templateId: welcome.template.id, campaignId: campaign.id });
  await createSequence(ctx, {
    name: "New enquiry follow-up",
    trigger: { type: "form", formId },
    campaignId: campaign.id,
    steps: [
      { delayMinutes: 0, templateId: welcome.template.id },
      { delayMinutes: 3 * 24 * 60, templateId: followUp.template.id },
    ],
  });

  for (const [title, channel, offset] of [
    ["Announce the spring offer", "email", 2],
    ["Before/after post", "social", 4],
    ["Refresh the offer page", "web", 6],
  ] as const) {
    await createCalendarItem(ctx, { title, channel, campaignId: campaign.id, date: day(offset), time: "10:00" });
  }
}

const DAY = 86_400_000;

/**
 * Walk demo records through the moves a real team makes, then give each record's moves the given ages (days ago,
 * oldest first; one age per move incl. the "entered" move). Runs once per workspace, also on demo workspaces seeded
 * before this existed. Records are created idempotently by name first; then every move, the ages and the marker
 * (the cancelled "Holiday hours notice") happen in ONE transaction, so a failure leaves nothing half-walked and no
 * broadcast is ever left scheduled. Moves are plain status updates (the triggers log them); nothing is sent.
 */
async function seedHistory(ctx: ModuleContext) {
  const look = () => ctx.db.tx(async (sql) => ({
    done: (await sql`select 1 from one_marketing.email_sends where name = 'Holiday hours notice' and status = 'cancelled' limit 1`).length > 0,
    campaign: (await sql<{ id: string }>`select id from one_marketing.campaigns where name = 'Spring consultation offer' order by created_at limit 1`)[0]?.id ?? null,
    templates: Object.fromEntries((await sql<{ id: string; name: string }>`select id, name from one_marketing.email_templates
      where name in ('Welcome', 'Follow-up: book a call')`).map((t) => [t.name, t.id])) as Record<string, string>,
    sends: Object.fromEntries((await sql<{ id: string; name: string; status: string }>`select id, name, status from one_marketing.email_sends
      where name in ('Spring offer announcement', 'Last-chance reminder', 'Holiday hours notice') order by created_at`).map((t) => [t.name, t])) as Record<string, { id: string; status: string }>,
    people: Object.fromEntries((await sql<{ id: string; email: string }>`select id, email from one_marketing.contacts
      where email = any(${PEOPLE.map((x) => x[1])}::text[])`).map((c) => [c.email, c.id])) as Record<string, string>,
    items: Object.fromEntries((await sql<{ id: string; title: string }>`select id, title from one_marketing.calendar_items
      where title in ('Announce the spring offer', 'Before/after post', 'Refresh the offer page', 'Winter recap newsletter',
        'Update the pricing page', 'Customer story video') order by created_at`).map((k) => [k.title, k.id])) as Record<string, string>,
  }));
  let f = await look();
  if (f.done || !f.campaign) return;
  const welcome = f.templates["Welcome"], followUp = f.templates["Follow-up: book a call"];
  if (!f.sends["Last-chance reminder"] && followUp) await createBroadcast(ctx, { name: "Last-chance reminder", templateId: followUp, campaignId: f.campaign });
  if (!f.sends["Holiday hours notice"] && welcome) await createBroadcast(ctx, { name: "Holiday hours notice", templateId: welcome });
  for (const [title, channel, offset] of [
    ["Winter recap newsletter", "email", -12],
    ["Update the pricing page", "web", -3],
    ["Customer story video", "social", -10],
  ] as const) {
    if (!f.items[title]) await createCalendarItem(ctx, { title, channel, campaignId: f.campaign, date: day(offset), time: "10:00" });
  }
  f = await look();
  const holiday = f.sends["Holiday hours notice"];
  if (!holiday || holiday.status !== "draft") return; // the marker would be meaningless; leave the workspace as it is
  const spring = f.sends["Spring offer announcement"]?.status === "draft" ? f.sends["Spring offer announcement"]!.id : null;
  const p = f.people, k = f.items;

  await ctx.db.tx(async (sql) => {
    const consent = (id: string | undefined, c: string) => id ? sql`update one_marketing.contacts set consent = ${c},
      unsubscribed_at = ${c === "unsubscribed" ? new Date().toISOString() : null},
      consent_source = case when ${c} = 'subscribed' then 'form' else consent_source end, updated_at = now() where id = ${id}` : null;
    const send = (id: string | null, st: string) => id ? sql`update one_marketing.email_sends set status = ${st},
      scheduled_at = ${st === "scheduled" ? new Date(Date.now() + 30 * DAY).toISOString() : null},
      finished_at = ${st === "cancelled" ? new Date().toISOString() : null}, updated_at = now() where id = ${id}` : null;
    const item = (id: string | undefined, st: string) => id ? sql`update one_marketing.calendar_items set status = ${st}, updated_at = now() where id = ${id}` : null;

    // Subscribers: a re-subscribe loop, an unsubscribe, a bounce; the rest just arrived.
    for (const c of ["unsubscribed", "subscribed"]) await consent(p["grace.lee@example.com"], c);
    await consent(p["hugo.martin@example.com"], "unsubscribed");
    await consent(p["dev.patel@example.com"], "bounced");
    // Calendar: a back-step and redo, a reopened item, a skipped one, one ready but never done (stalled).
    for (const st of ["ready", "planned", "ready"]) await item(k["Before/after post"], st);
    for (const st of ["ready", "done", "ready", "done"]) await item(k["Customer story video"], st);
    await item(k["Winter recap newsletter"], "skipped");
    await item(k["Update the pricing page"], "ready");
    // Emails: scheduled and pulled back twice (ends as a draft), one stopped while sending, one draft left alone (stalled).
    for (const st of ["scheduled", "draft", "scheduled", "draft"]) await send(spring, st);
    for (const st of ["scheduled", "sending", "cancelled"]) await send(holiday.id, st);

    const ages: Array<[string, string | null | undefined, number[]]> = [
      [SUBSCRIBER, p["grace.lee@example.com"], [20, 9, 3]],
      [SUBSCRIBER, p["hugo.martin@example.com"], [19, 6]],
      [SUBSCRIBER, p["dev.patel@example.com"], [18, 5]],
      ...PEOPLE.filter(([, e]) => !["grace.lee@example.com", "hugo.martin@example.com", "dev.patel@example.com"].includes(e))
        .map(([, e], i): [string, string | undefined, number[]] => [SUBSCRIBER, p[e], [20 - i]]),
      [CONTENT, k["Announce the spring offer"], [16]],
      [CONTENT, k["Before/after post"], [15, 8, 6, 2]],
      [CONTENT, k["Refresh the offer page"], [14]],
      [CONTENT, k["Customer story video"], [19, 13, 10, 7, 4]],
      [CONTENT, k["Winter recap newsletter"], [21, 12]],
      [CONTENT, k["Update the pricing page"], [17, 11]],
      [EMAIL, spring, [16, 12, 10, 5, 4]],
      [EMAIL, f.sends["Last-chance reminder"]?.id, [18]],
      [EMAIL, holiday.id, [14, 9, 2, 2]],
    ];
    for (const [type, id, days] of ages) {
      if (!id) continue;
      // Only the moves of this walk (and the record's entry) are re-dated: the last days.length moves, oldest first.
      const moves = (await sql<{ id: string }>`select id from one_marketing.state_moves where record_type = ${type} and record_id = ${id}
        order by id desc limit ${days.length}`).reverse();
      const off = days.length - moves.length;
      for (let i = 0; i < moves.length; i++) {
        const at = new Date(Date.now() - days[i + off]! * DAY + i * 60_000).toISOString(); // same-day moves keep order
        await sql`update one_marketing.state_moves set at = ${at} where id = ${moves[i]!.id}`;
      }
    }
  });
}
