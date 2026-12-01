/** Demo workspace data (fictional names, .example domains). Runs only on an empty CRM. Deterministic. */
import type { ModuleContext } from "@one/contract";
import { DEFAULT_STAGES, ensureDefaultPipeline } from "./deals.ts";
import { newToken } from "./outreach.ts";
import type { Row } from "./records.ts";
import { sha256Hex } from "./agreements.ts";
import { backfillMoves, dropTriggerMovesOfThisTx, seedDemoLoops } from "./health.ts";

const FIRST = ["Ava", "Liam", "Maya", "Noah", "Zoe", "Ethan", "Iris", "Owen", "Leah", "Kai", "Nora", "Felix", "Ruby", "Jonah", "Elena", "Theo", "Mila", "Arjun", "Sofia", "Malik"];
const LAST = ["Chen", "Okafor", "Novak", "Rossi", "Haddad", "Lindqvist", "Moreau", "Tanaka", "Silva", "Kowalski", "Brennan", "Duarte", "Fischer", "Nguyen", "Abara"];
const CO = ["Northwind Supply", "Bluepeak Analytics", "Cedar & Stone", "Harbor Logistics", "Lumen Dental", "Brightside Roofing", "Quarry Labs", "Juniper Health", "Tidewater Foods",
  "Ironleaf Studio", "Summit Legal", "Copperline Electric", "Meridian Travel", "Oakridge Realty", "Pinecrest Clinics", "Redwood Fitness", "Silverline Media", "Trailhead Gear",
  "Upland Coffee", "Vantage Security", "Willow Interiors", "Atlas Freight", "Beacon Accounting", "Crescent Bakery", "Driftwood Marine"];
const IND = ["Distribution", "Software", "Construction", "Logistics", "Healthcare", "Home services", "Research", "Healthcare", "Food", "Design", "Legal", "Trades", "Travel", "Real estate", "Healthcare", "Fitness", "Media", "Retail", "Food", "Security", "Design", "Logistics", "Finance", "Food", "Marine"];
const TITLES = ["Owner", "Operations Manager", "Head of Finance", "CEO", "Office Manager", "Purchasing Lead", "COO", "Marketing Director"];
const DEALS = ["Annual service plan", "Pilot rollout", "Team onboarding", "Fleet upgrade", "Q1 order", "Renewal", "Expansion to 2nd site", "Website + booking", "Maintenance contract", "Custom integration"];

const slug = (s: string) => s.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "");
/** The demo's company domains: the demo loops touch only records of these companies. */
export const DEMO_DOMAINS = CO.map((n) => `${slug(n)}.example`);
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)]!;

export async function seedDemo(ctx: ModuleContext) {
  seed = 7;
  // When core's demo hook runs us as the automations agent, give the records to the workspace owner instead.
  let owner = ctx.principal.id;
  if (ctx.principal.kind === "agent") {
    const ms = await ctx.members().catch(() => []);
    owner = ms.find((m) => m.roleId === "owner" && m.principal.kind !== "agent")?.principal.id ?? owner;
  }
  return ctx.db.tx(async (sql) => {
    const [{ n }] = (await sql<Row>`select count(*)::int as n from one_crm.contacts`) as [Row];
    // Contract 1.3.0: a demo seeded before the health view gets its recent history once (no-op elsewhere).
    if (n > 0) return { seeded: false, reason: "The CRM already has contacts.", loops: await seedDemoLoops(sql, ctx, owner) };
    const me = owner;
    const pid = await ensureDefaultPipeline(sql);
    const stages = await sql<Row>`select * from one_crm.stages where pipeline_id = ${pid} order by position`;
    const [pp] = await sql<Row>`insert into one_crm.pipelines (workspace_id, name, position) values (one.current_workspace_id(), 'Partnerships', 1) returning id`;
    const pstages = [{ name: "Intro", probability: 20, kind: "open" }, { name: "Exploring", probability: 50, kind: "open" }, { name: "Signed", probability: 100, kind: "won" }, { name: "Passed", probability: 0, kind: "lost" }];
    for (const [i, s] of pstages.entries()) await sql`insert into one_crm.stages (workspace_id, pipeline_id, name, position, probability, kind) values (one.current_workspace_id(), ${pp!.id}, ${s.name}, ${i}, ${s.probability}, ${s.kind})`;

    const ws = ctx.workspace.id;
    const companies = await sql<Row>`insert into one_crm.companies ${sql(CO.map((name, i) => ({ workspace_id: ws, name, domain: `${slug(name)}.example`, industry: IND[i]!, website: `https://${slug(name)}.example`, owner_id: me }))) as any} returning *`;
    const contactRows = Array.from({ length: 60 }, (_, i) => {
      const co = companies[i % companies.length]!;
      const first = FIRST[i % FIRST.length]!, last = LAST[(i * 7) % LAST.length]!;
      return { workspace_id: ws, company_id: co.id, first_name: first, last_name: last, email: `${first}.${last}${i >= FIRST.length ? i : ""}@${co.domain}`.toLowerCase(),
        title: pick(TITLES), timezone: pick(["America/Toronto", "America/New_York", "America/Vancouver", "Europe/London"]), lifecycle: pick(["lead", "lead", "prospect", "customer"]),
        owner_id: me, source: "import", consent_basis: "implied", consent_recorded_at: new Date(), last_activity_at: new Date(Date.now() - Math.floor(rnd() * 40) * 86_400_000) };
    });
    const contacts = await sql<Row>`insert into one_crm.contacts ${sql(contactRows) as any} returning *`;
    contacts.sort((a, b) => contactRows.findIndex((r) => r.email === a.email) - contactRows.findIndex((r) => r.email === b.email));
    const openStages = stages.filter((s) => s.kind === "open"), won = stages.find((s) => s.kind === "won")!, lost = stages.find((s) => s.kind === "lost")!;
    const dealRows = Array.from({ length: 30 }, (_, i) => {
      const c = contacts[(i * 2) % contacts.length]!;
      const co = companies.find((x) => x.id === c.company_id)!;
      const created = new Date(Date.now() - (5 + Math.floor(rnd() * 80)) * 86_400_000);
      const closed = i % 6 === 0 ? won : i % 6 === 1 ? lost : null;
      const target = closed ?? openStages[i % openStages.length]!;
      return { workspace_id: ws, pipeline_id: pid, stage_id: target.id, title: `${co.name.split(" ")[0]} — ${DEALS[i % DEALS.length]}`, amount_cents: (2 + Math.floor(rnd() * 48)) * 50_000,
        currency: "USD", owner_id: me, company_id: co.id, primary_contact_id: c.id, status: target.kind, lost_reason: target.kind === "lost" ? "Went with a cheaper option" : null,
        board_position: (i + 1) * 1024, stage_entered_at: new Date(created.getTime() + 3 * 86_400_000), closed_at: closed ? new Date(created.getTime() + 20 * 86_400_000) : null,
        created_at: created, expected_close_on: new Date(Date.now() + (10 + i) * 86_400_000).toISOString().slice(0, 10) };
    });
    const deals = await sql<Row>`insert into one_crm.deals ${sql(dealRows) as any} returning *`;
    const history: Record<string, unknown>[] = [];
    for (const d of deals) {
      let prev: string | null = null;
      for (const s of stages) {
        if (s.kind !== "open" && s.id !== d.stage_id) continue;
        history.push({ workspace_id: ws, deal_id: d.id, from_stage_id: prev, to_stage_id: s.id, changed_by: me, changed_at: new Date(new Date(d.created_at).getTime() + s.position * 86_400_000) });
        prev = s.id;
        if (s.id === d.stage_id) break;
      }
    }
    await sql`insert into one_crm.stage_history ${sql(history) as any}`;
    // Record dates follow the history (checker M6): entered = last move, closed = the move into Won/Lost.
    await sql`update one_crm.deals d set stage_entered_at = h.at, closed_at = case when d.status = 'open' then null else h.at end
      from (select deal_id, max(changed_at) as at from one_crm.stage_history group by deal_id) h where h.deal_id = d.id`;
    const types = ["note", "call", "meeting", "note", "task"];
    // Tasks: each on a different person with a varied subject (checker 9: every demo task was on one "Kowalski" and
    // read "Follow up with <first name>"). Tasks already due when the demo is made count as reminded, so a fresh demo
    // does not open with a burst of "Task due" notifications at the same minute.
    const TASKS = ["Follow up with", "Send the proposal to", "Call", "Confirm the visit with", "Check in with", "Send references to", "Book a demo with"];
    await sql`insert into one_crm.activities ${sql(Array.from({ length: 80 }, (_, i) => {
      const t = types[i % types.length]!;
      const k = Math.floor(i / types.length); // task number when t === "task"
      const c = t === "task" ? contacts[(k * 7 + 2) % contacts.length]! : contacts[(i * 3) % contacts.length]!;
      const due = t === "task" ? new Date(Date.now() + ((k % 7) - 2) * 86_400_000 + (k % 5) * 3_600_000) : null;
      return { workspace_id: ws, type: t, subject: t === "task" ? `${TASKS[k % TASKS.length]} ${c.first_name} ${c.last_name}` : t === "call" ? "Discovery call" : t === "meeting" ? "On-site visit" : null,
        body: t === "note" ? pick(["Interested in a spring start.", "Budget approved for Q1.", "Wants references from similar businesses.", "Prefers email over calls."]) : null,
        contact_id: c.id, company_id: c.company_id, assignee_id: t === "task" ? me : null, due_at: due,
        reminded_at: due && due.getTime() <= Date.now() ? new Date() : null,
        occurred_at: new Date(Date.now() - Math.floor(rnd() * 30) * 86_400_000), created_by: me };
    })) as any}`;
    await sql`insert into one_crm.relationships ${sql(Array.from({ length: 12 }, (_, i) => ({ workspace_id: ws, from_kind: "member", from_id: me, to_contact_id: contacts[i * 5]!.id, kind: ["knows", "worked_with", "introduced"][i % 3]!, strength: 1 + (i % 3) }))) as any} on conflict do nothing`;
    await ctx.jobs.enqueue("crm.search.reindex", {}, { key: "reindex" });
    const [t1] = await sql<Row>`insert into one_crm.templates (workspace_id, kind, name, subject, body) values (one.current_workspace_id(), 'email', 'Intro', 'Quick question, {{contact.first_name | "there"}}',
      ${"Hi {{contact.first_name | \"there\"}},\n\nI help businesses like {{company.name | \"yours\"}} spend less time on admin. Worth a 15-minute call next week?\n\n{{sender.name}}"}) returning id`;
    const [seq1] = await sql<Row>`insert into one_crm.sequences (workspace_id, name, status) values (one.current_workspace_id(), 'New lead follow-up', 'active') returning id`;
    const steps = [
      { channel: "email", delay: 0, subject: null, body: null, template: t1!.id },
      { channel: "email", delay: 3 * 1440, subject: "Following up", body: "Hi {{contact.first_name | \"there\"}}, just bumping this in case it got buried. Happy to send a short overview instead.\n\n{{sender.name}}", template: null },
      { channel: "task", delay: 4 * 1440, subject: "Call if no reply", body: "Try a quick call.", template: null },
    ];
    for (const [i, s] of steps.entries()) await sql`insert into one_crm.sequence_steps (workspace_id, sequence_id, position, channel, delay_minutes, template_id, subject, body) values (one.current_workspace_id(), ${seq1!.id}, ${i}, ${s.channel}, ${s.delay}, ${s.template}, ${s.subject}, ${s.body})`;
    const [seq2] = await sql<Row>`insert into one_crm.sequences (workspace_id, name, status) values (one.current_workspace_id(), 'Renewal reminder', 'draft') returning id`;
    await sql`insert into one_crm.sequence_steps (workspace_id, sequence_id, position, channel, delay_minutes, subject, body) values (one.current_workspace_id(), ${seq2!.id}, 0, 'email', 0, 'Your renewal is coming up', ${"Hi {{contact.first_name | \"there\"}}, your plan renews soon. Reply if anything should change.\n\n{{sender.name}}"})`;
    const propStage = stages.find((s) => s.name === "Proposal") ?? openStages[Math.min(2, openStages.length - 1)]!;
    const autos = [
      { name: "Big deal reaches Proposal: follow-up task", trigger: { event: "crm.deal.stage_changed", filter: { toStageId: propStage.id } }, conditions: [{ field: "deal.amount", op: "gte", value: 10000 }], actions: [{ type: "create_task", subject: "Check in on the proposal", dueInDays: 2, assignTo: "deal_owner" }], enabled: true },
      { name: "Deal won: mark contact as customer", trigger: { event: "crm.deal.won" }, conditions: [], actions: [{ type: "update_field", field: "contact.lifecycle", value: "customer" }], enabled: true },
      { name: "New contact: welcome sequence", trigger: { event: "crm.contact.created" }, conditions: [{ field: "contact.source", op: "eq", value: "form" }], actions: [{ type: "enroll_sequence", sequenceId: seq1!.id }], enabled: false },
    ];
    for (const a of autos) await sql`insert into one_crm.automations (workspace_id, name, enabled, trigger, conditions, actions) values (one.current_workspace_id(), ${a.name}, ${a.enabled}, ${sql.json(a.trigger) as any}, ${sql.json(a.conditions) as any}, ${sql.json(a.actions) as any})`;
    const agreementBody = "# Service agreement\n\n**Between** {{workspace.legal_name}} (\"Provider\") and {{company.name | \"the Client\"}} (\"Client\").\n\n**Date:** {{agreement.date}}\n\n## 1. Services\nProvider will deliver: {{deal.title}}.\n\n## 2. Fees\nClient pays {{deal.amount | \"the agreed fee\"}}, due within 30 days of invoice.\n\n## 3. Term and termination\nThis agreement lasts 12 months. Either party may end it with 30 days' written notice.\n\n## 4. Confidentiality\nEach party keeps the other's non-public information confidential.\n\n## 5. Governing law\nThe laws of the Provider's province or state apply.\n";
    await sql`insert into one_crm.templates (workspace_id, kind, name, body) values (one.current_workspace_id(), 'agreement', 'Service agreement', ${agreementBody})`;
    await sql`insert into one_crm.templates (workspace_id, kind, name, body) values (one.current_workspace_id(), 'agreement', 'Mutual NDA', ${"# Mutual non-disclosure agreement\n\n{{workspace.legal_name}} and {{company.name | \"the other party\"}} agree to keep each other's confidential information private for 2 years from {{agreement.date}}.\n"})`;
    const [sentDeal] = await sql<Row>`select d.*, co.name as company_name from one_crm.deals d left join one_crm.companies co on co.id = d.company_id where d.status = 'open' order by d.created_at limit 1`;
    const body = agreementBody.replace("{{workspace.legal_name}}", "Your business").replace('{{company.name | "the Client"}}', sentDeal!.company_name).replace("{{agreement.date}}", new Date().toISOString().slice(0, 10))
      .replace("{{deal.title}}", sentDeal!.title).replace('{{deal.amount | "the agreed fee"}}', `${(Number(sentDeal!.amount_cents) / 100).toFixed(2)} USD`);
    const hash = await sha256Hex(body);
    const [ag] = await sql<Row>`insert into one_crm.agreements (workspace_id, deal_id, contact_id, title, body_md, status, legal_ack_by, legal_ack_at, sent_content_sha256, sent_at, expires_at)
      values (one.current_workspace_id(), ${sentDeal!.id}, ${sentDeal!.primary_contact_id}, 'Service agreement', ${body}, 'sent', ${me}, now(), ${hash}, now(), ${new Date(Date.now() + 30 * 86_400_000)}) returning id`;
    const c0 = contacts.find((c) => c.id === sentDeal!.primary_contact_id)!;
    await sql`insert into one_crm.agreement_signers (workspace_id, agreement_id, name, email) values (one.current_workspace_id(), ${ag!.id}, ${`${c0.first_name} ${c0.last_name}`}, ${c0.email})`;
    await sql`insert into one_crm.enrollments ${sql(contacts.slice(0, 4).map((c) => ({ workspace_id: ws, sequence_id: seq1!.id, contact_id: c.id, status: "active", current_position: 1, next_run_at: new Date(Date.now() + 2 * 86_400_000), reply_token: newToken() }))) as any}`;
    // Dated history is written here (backfill + loops); the rows the triggers stamped "now" for these inserts go first.
    await dropTriggerMovesOfThisTx(sql);
    await backfillMoves(sql);
    const loops = await seedDemoLoops(sql, ctx, owner);
    await ctx.audit.log({ action: "crm.demo.seeded", data: { companies: companies.length, contacts: contacts.length, deals: 30, stagesInDefault: DEFAULT_STAGES.length } });
    return { seeded: true, companies: companies.length, contacts: contacts.length, deals: deals.length, activities: 80, loops };
  });
}
