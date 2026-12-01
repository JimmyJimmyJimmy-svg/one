/**
 * Demo workspace content (POST /api/core/dev/seed -> seedDemo). Idempotent: does nothing once #sales has messages.
 * Runs as the Automations agent; writes rows directly so messages can carry each demo person as author.
 */
import type { ModuleContext, Sql } from "@one/contract";
import { People, chatAgents, ensureDefaults } from "./service";
import { QUESTIONS } from "../lib/demoQuestions";

interface Line { who: "owner" | "member" | "agent"; text: string; minutesAgo: number; replies?: Line[]; react?: string[]; pin?: boolean }

const SCRIPT: Record<string, { kind: "public" | "private"; topic: string; lines: Line[]; feeds?: string[] }> = {
  general: {
    kind: "public", topic: "Announcements and company-wide conversation",
    lines: [
      { who: "owner", text: "Welcome to Northwind Studio's workspace. Sales, finance, marketing and chat now live in one place.", minutesAgo: 60 * 26, react: ["🎉", "👍"], pin: true },
      { who: "member", text: "Nice. Is the old spreadsheet still the source of truth for the pipeline?", minutesAgo: 60 * 25 },
      { who: "owner", text: "No, the CRM is. Won deals post into #sales automatically and turn into draft invoices.", minutesAgo: 60 * 25 - 5, replies: [
        { who: "member", text: "Got it. I'll stop updating the sheet.", minutesAgo: 60 * 25 - 10 },
      ] },
    ],
  },
  sales: {
    kind: "public", topic: "Pipeline, wins and follow-ups", feeds: ["crm.deal.won", "erp.invoice.paid"],
    lines: [
      { who: "member", text: "Call with Acme went well. They want the annual plan if we can start before the 15th.", minutesAgo: 60 * 5, react: ["🔥"], replies: [
        { who: "owner", text: "We can. Send them the proposal today and I'll review it.", minutesAgo: 60 * 5 - 12 },
        { who: "member", text: "Sent. Following up Thursday.", minutesAgo: 60 * 4 },
      ] },
      { who: "owner", text: "<@AGENT> can you summarize what we know about Acme before Thursday's call?", minutesAgo: 60 * 3 },
      { who: "agent", text: "Acme: 120 people, logistics software, two open deals with us (annual plan, onboarding package). Last touch was the proposal on Monday. Suggested next step: confirm the start date and who signs.", minutesAgo: 60 * 3 - 1 },
      { who: "member", text: "Reminder: quarter closes in two weeks. Anything stuck in Proposal, flag it here.", minutesAgo: 90 },
    ],
  },
  ops: {
    kind: "public", topic: "Invoices, inventory and day-to-day operations",
    lines: [
      { who: "member", text: "Two invoices are past due. I'll send reminders this afternoon.", minutesAgo: 60 * 8, react: ["✅"] },
      { who: "owner", text: "Thanks. Let's also restock the sample kits, we're down to three.", minutesAgo: 60 * 7 },
    ],
  },
  marketing: {
    kind: "public", topic: "Campaigns, content and the website",
    lines: [
      { who: "owner", text: "Hypothesis for this month: case studies convert better than feature pages. Let's test it on the newsletter.", minutesAgo: 60 * 30 },
      { who: "member", text: "I'll draft the first case study from the Acme rollout once they sign.", minutesAgo: 60 * 29, react: ["👍"] },
    ],
  },
  leadership: {
    kind: "private", topic: "Owners only",
    lines: [
      { who: "owner", text: "Q4 plan: hire one more account manager if the Acme deal closes.", minutesAgo: 60 * 48 },
    ],
  },
};

export async function seedDemo(ctx: ModuleContext): Promise<void> {
  await ensureDefaults(ctx);
  const people = await People.load(ctx);
  const users = people.all().filter((m) => m.principal.kind === "user");
  const owner = users.find((m) => m.roleId === "owner")?.principal.id ?? users[0]?.principal.id;
  const member = users.find((m) => m.principal.id !== owner)?.principal.id ?? owner;
  const agent = chatAgents(people)[0] ?? null;
  if (!owner || !member) return;
  const who = (w: Line["who"]) => (w === "owner" ? owner : w === "member" ? member : agent ?? owner);
  const ws = ctx.workspace.id;

  await ctx.db.tx(async (sql) => {
    const [done] = await sql`select 1 from one_messaging.messages m join one_messaging.channels c on c.id = m.channel_id where c.workspace_id = ${ws} and c.slug = 'sales' and m.kind = 'user' limit 1`;
    if (done) return;
    for (const [slug, spec] of Object.entries(SCRIPT)) {
      await sql`insert into one_messaging.channels (workspace_id, kind, name, slug, topic, created_by) values (${ws}, ${spec.kind}, ${slug}, ${slug}, ${spec.topic}, ${owner}) on conflict do nothing`;
      const [c] = await sql<{ id: string; last_seq: string }>`select id, last_seq from one_messaging.channels where workspace_id = ${ws} and slug = ${slug}`;
      if (!c) continue;
      const members = spec.kind === "private" ? [owner] : [owner, member, ...(agent && slug === "sales" ? [agent] : [])];
      for (const id of members) await sql`insert into one_messaging.channel_members (workspace_id, channel_id, principal_id, role) values (${ws}, ${c.id}, ${id}, ${id === owner ? "owner" : "member"}) on conflict do nothing`;
      let seq = Number(c.last_seq);
      const insert = async (l: Line, root: string | null) => {
        seq++;
        const body = l.text.replace("<@AGENT>", agent ? `<@${agent}>` : "@Research Assistant");
        const mentions = agent && l.text.includes("<@AGENT>") ? [agent] : [];
        const at = new Date(Date.now() - l.minutesAgo * 60_000);
        const [m] = await sql<{ id: string }>`insert into one_messaging.messages (workspace_id, channel_id, seq, thread_root_id, author_id, kind, body, mentions, created_at)
          values (${ws}, ${c.id}, ${seq}, ${root}, ${who(l.who)}, 'user', ${body}, ${mentions}::uuid[], ${at}) returning id`;
        for (const e of l.react ?? []) await sql`insert into one_messaging.reactions (workspace_id, message_id, principal_id, emoji) values (${ws}, ${m!.id}, ${l.who === "owner" ? member : owner}, ${e}) on conflict do nothing`;
        if (l.pin) await sql`insert into one_messaging.pins (workspace_id, channel_id, message_id, pinned_by) values (${ws}, ${c.id}, ${m!.id}, ${owner}) on conflict do nothing`;
        return { id: m!.id, at };
      };
      for (const l of spec.lines) {
        const root = await insert(l, null);
        if (l.replies?.length) {
          const ids = new Set<string>();
          for (const r of l.replies) { await insert(r, root.id); ids.add(who(r.who)); }
          const last = new Date(Date.now() - l.replies[l.replies.length - 1]!.minutesAgo * 60_000);
          await sql`update one_messaging.messages set reply_count = ${l.replies.length}, last_reply_at = ${last}, reply_participants = ${[...ids]}::uuid[] where id = ${root.id} and workspace_id = ${ws}`;
          for (const id of new Set([who(l.who), ...ids])) await sql`insert into one_messaging.thread_follows (workspace_id, root_id, principal_id, last_read_seq) values (${ws}, ${root.id}, ${id}, ${seq}) on conflict do nothing`;
        }
      }
      await sql`update one_messaging.channels set last_seq = ${seq}, last_message_at = now() - interval '90 minutes' where id = ${c.id} and workspace_id = ${ws}`;
      // The owner has read everything; the member has unread messages in #sales to show badges.
      await sql`update one_messaging.channel_members set last_read_seq = ${seq} where channel_id = ${c.id} and workspace_id = ${ws} and (principal_id = ${owner} or ${slug} <> 'sales')`;
      for (const t of spec.feeds ?? []) await sql`insert into one_messaging.channel_feeds (workspace_id, channel_id, event_type, created_by) values (${ws}, ${c.id}, ${t}, ${owner}) on conflict do nothing`;
      // The demo posts these cards in this channel only (not also in the default #general feeds).
      for (const t of spec.feeds ?? []) await sql`delete from one_messaging.channel_feeds where workspace_id = ${ws} and event_type = ${t} and channel_id <> ${c.id}`;
    }
    await seedDm(sql, ws, owner, member);
  });
  // Separate and idempotent on its own: also reaches demo workspaces seeded before contract 1.3.0.
  await ctx.db.tx((sql) => seedQuestions(sql, ws, owner, member));
}

async function seedQuestions(sql: Sql, ws: string, owner: string, member: string) {
  if (owner === member) return;
  const [ch] = await sql<{ id: string }>`insert into one_messaging.channels (workspace_id, kind, name, slug, topic, created_by)
    values (${ws}, 'public', 'projects', 'projects', 'Client projects, handoffs and quick questions', ${owner}) on conflict do nothing returning id`;
  if (!ch) return; // already there (seeded before, or someone made #projects): leave it alone
  for (const id of [owner, member]) await sql`insert into one_messaging.channel_members (workspace_id, channel_id, principal_id, role) values (${ws}, ${ch.id}, ${id}, ${id === owner ? "owner" : "member"}) on conflict do nothing`;
  const steps = [...QUESTIONS].sort((a, b) => b.d - a.d);
  let seq = 0, last = new Date();
  const keyed = new Map<string, string>();
  const rootAuthor = new Map<string, string>();
  for (const st of steps) {
    seq++;
    const author = st.by === "o" ? owner : member;
    const target = st.by === "o" ? member : owner;
    const body = st.text.replace("<@T>", `<@${target}>`);
    const mentions: string[] = st.text.includes("<@T>") ? [target] : [];
    last = new Date(Date.now() - st.d * 86_400_000);
    const root: string | null = st.in ? keyed.get(st.in) ?? null : null;
    const [m] = await sql<{ id: string }>`insert into one_messaging.messages (workspace_id, channel_id, seq, thread_root_id, author_id, kind, body, mentions, created_at, client_key)
      values (${ws}, ${ch.id}, ${seq}, ${root}, ${author}, 'user', ${body}, ${mentions}::uuid[], ${last}, ${`demo-projects-${seq}`}) returning id`;
    if (st.key) { keyed.set(st.key, m!.id); rootAuthor.set(m!.id, author); }
    if (root) {
      await sql`update one_messaging.messages set reply_count = reply_count + 1, last_reply_at = ${last},
        reply_participants = array(select distinct unnest(reply_participants || ${[author]}::uuid[])) where id = ${root} and workspace_id = ${ws}`;
      for (const id of new Set([author, rootAuthor.get(root) ?? author])) await sql`insert into one_messaging.thread_follows (workspace_id, root_id, principal_id, last_read_seq) values (${ws}, ${root}, ${id}, ${seq}) on conflict do nothing`;
    }
  }
  await sql`update one_messaging.channels set last_seq = ${seq}, last_message_at = ${last} where id = ${ch.id} and workspace_id = ${ws}`;
  await sql`update one_messaging.channel_members set last_read_seq = ${seq} where channel_id = ${ch.id} and workspace_id = ${ws}`;
}

async function seedDm(sql: Sql, ws: string, owner: string, member: string) {
  if (owner === member) return;
  const key = [owner, member].sort().join(",");
  const [c] = await sql<{ id: string }>`insert into one_messaging.channels (workspace_id, kind, dm_key) values (${ws}, 'dm', ${key})
    on conflict (workspace_id, dm_key) where dm_key is not null do update set dm_key = excluded.dm_key returning id`;
  for (const id of [owner, member]) await sql`insert into one_messaging.channel_members (workspace_id, channel_id, principal_id, notify) values (${ws}, ${c!.id}, ${id}, 'all') on conflict do nothing`;
  const lines: [string, string, number][] = [[member, "Do you have five minutes before the Acme call?", 40], [owner, "Yes, call me now.", 38]];
  let seq = 0;
  for (const [author, text, ago] of lines) {
    seq++;
    await sql`insert into one_messaging.messages (workspace_id, channel_id, seq, author_id, body, created_at) values (${ws}, ${c!.id}, ${seq}, ${author}, ${text}, ${new Date(Date.now() - ago * 60_000)}) on conflict do nothing`;
  }
  await sql`update one_messaging.channels set last_seq = greatest(last_seq, ${seq}), last_message_at = now() - interval '38 minutes' where id = ${c!.id} and workspace_id = ${ws}`;
  await sql`update one_messaging.channel_members set last_read_seq = ${seq} where channel_id = ${c!.id} and workspace_id = ${ws}`;
}
