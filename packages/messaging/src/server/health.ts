/**
 * Contract 1.3.0 (W4): ModuleManifest.attention + ModuleManifest.flows for Chat. Pure shaping in lib/replies.ts.
 * attention: one query (my unanswered DMs + mentions, last 14 days, oldest first) + the member list (memoized per render).
 * flows: "questions to teammates" = @mentions of a person in PUBLIC channels only, replayed from the messages table
 * (the messages ARE the history; no extra log). DMs and private channels never reach the admin health view: who
 * messaged whom privately is not workspace health data. Index: messages_ws_user_created (migration 0007).
 */
import type { AttentionItem, FlowOpenRecord, FlowTransition, ModuleContext, ModuleFlows } from "@one/contract";
import {
  ATTENTION_DAYS, attentionFromRows, FLOW_DEFINITIONS, inRange, LOOKBACK_DAYS, openRecord, parseQuestionId, QUESTION,
  replayQuestions, type ChatRow, type ReactionRow, type WaitingRow,
} from "../lib/replies";
import { plainText, snippet } from "../lib/text";
import { P, People } from "./service";

const DAY = 86_400_000;

export async function attention(ctx: ModuleContext): Promise<AttentionItem[]> {
  if (!ctx.can(P.use)) return [];
  const me = ctx.principal.id;
  const ws = ctx.workspace.id;
  // The member list first (memoized per render: Home's nav badge already loaded it), so agents are excluded in SQL
  // and cannot use up the row limit.
  const people = await People.load(ctx);
  const agents = people.all().filter((m) => m.principal.kind !== "user").map((m) => m.principal.id);
  // One query, two index paths: my DMs (channel_members_principal -> messages (channel_id, seq)) and my mentions
  // (messages_mentions GIN via @>). Oldest first: the longest waits matter most. Same answer rule as lib/replies.ts.
  const rows = await ctx.db.tx((sql) => sql<{ id: string; channel_id: string; thread_root_id: string | null; author_id: string; body: string; created_at: Date; ckind: WaitingRow["channelKind"]; cname: string | null; mentioned: boolean }>`
    with mine as (
      select m.channel_id, c.kind, c.name from one_messaging.channel_members m
        join one_messaging.channels c on c.id = m.channel_id and c.workspace_id = m.workspace_id
             and c.archived_at is null and c.automation_agent_id is null
       where m.workspace_id = ${ws} and m.principal_id = ${me} and not m.muted
    ), cand as (
      select x.*, mine.kind as ckind, mine.name as cname from one_messaging.messages x join mine on mine.channel_id = x.channel_id
       where x.workspace_id = ${ws} and mine.kind = 'dm'
         and x.created_at > now() - ${`${ATTENTION_DAYS} days`}::interval
      union all
      select x.*, mine.kind as ckind, mine.name as cname from one_messaging.messages x join mine on mine.channel_id = x.channel_id
       where x.workspace_id = ${ws} and mine.kind <> 'dm' and x.mentions @> array[${me}]::uuid[]
         and x.created_at > now() - ${`${ATTENTION_DAYS} days`}::interval
    )
    select x.id, x.channel_id, x.thread_root_id, x.author_id, x.body, x.created_at, x.ckind, x.cname,
           (x.mentions @> array[${me}]::uuid[]) as mentioned
      from cand x
     where x.kind = 'user' and x.deleted_at is null and x.author_id <> ${me} and not (x.author_id = any(${agents}::uuid[]))
       and not exists (select 1 from one_messaging.messages r
             where r.workspace_id = x.workspace_id and r.channel_id = x.channel_id and r.author_id = ${me}
               and r.seq > x.seq and r.kind = 'user' and r.deleted_at is null
               and (x.ckind = 'dm'
                    or (r.thread_root_id is not null and (r.thread_root_id = x.thread_root_id or r.thread_root_id = x.id))
                    or (r.thread_root_id is null and x.thread_root_id is null
                        and (cardinality(r.mentions) = 0 or x.author_id = any(r.mentions)))))
       and not exists (select 1 from one_messaging.reactions e
             where e.workspace_id = x.workspace_id and e.message_id = x.id and e.principal_id = ${me})
     order by x.created_at
     limit 60`);
  const name = (id: string) => people.name(id) ?? "Someone";
  // The quote drops a leading "@me": the item is already addressed to the reader.
  const selfLead = new RegExp(`^\\s*<@${me}>[\\s,:]*`, "i");
  return attentionFromRows(
    rows.map((r) => ({ id: r.id, channelId: r.channel_id, threadRootId: r.thread_root_id, authorId: r.author_id, body: r.body, at: new Date(r.created_at), channelKind: r.ckind, channelName: r.cname, mentioned: r.mentioned })),
    {
      name,
      isPerson: (id) => people.has(id) && people.get(id).kind === "user",
      text: (b) => snippet(plainText(b.replace(selfLead, ""), (id) => people.name(id)), 90),
      href: (r) => (r.threadRootId ? ctx.href("c", r.channelId, "t", r.threadRootId) : `${ctx.href("c", r.channelId)}?m=${r.id}`),
    },
  );
}

/**
 * Every public-channel user message in [since, until) (asks and the posts that can answer them; messages_ws_user_created)
 * and the reactions on them. Newest 20,000 messages kept: on a busier workspace the oldest asks of the lookback drop out.
 */
async function publicRows(ctx: ModuleContext, since: Date, until: Date): Promise<{ rows: ChatRow[]; reactions: ReactionRow[]; channelName: Map<string, string> }> {
  const ws = ctx.workspace.id;
  const [rows, reacts] = await ctx.db.tx(async (sql) => {
    const m = await sql<{ id: string; channel_id: string; thread_root_id: string | null; author_id: string; mentions: string[]; created_at: Date; cname: string }>`
      select x.id, x.channel_id, x.thread_root_id, x.author_id, x.mentions, x.created_at, c.name as cname
        from one_messaging.messages x
        join one_messaging.channels c on c.id = x.channel_id and c.workspace_id = x.workspace_id
             and c.kind = 'public' and c.automation_agent_id is null
       where x.workspace_id = ${ws} and x.kind = 'user' and x.deleted_at is null
         and x.created_at >= ${since} and x.created_at < ${until}
       order by x.created_at desc
       limit 20000`;
    const asks = m.filter((r) => r.mentions?.length).map((r) => r.id);
    // reactions_ws (workspace_id, message_id): only reactions on asking messages can answer.
    const e = asks.length ? await sql<{ message_id: string; principal_id: string; created_at: Date }>`
      select message_id, principal_id, min(created_at) as created_at from one_messaging.reactions
       where workspace_id = ${ws} and message_id = any(${asks}::uuid[]) and created_at < ${until}
       group by message_id, principal_id` : [];
    return [m, e] as const;
  });
  const channelName = new Map<string, string>();
  for (const r of rows) channelName.set(r.channel_id, r.cname);
  return {
    rows: rows.map((r) => ({ id: r.id, channelId: r.channel_id, threadRootId: r.thread_root_id, authorId: r.author_id, mentions: r.mentions ?? [], at: new Date(r.created_at) })),
    reactions: reacts.map((x) => ({ messageId: x.message_id, principalId: x.principal_id, at: new Date(x.created_at) })),
    channelName,
  };
}

async function personTest(ctx: ModuleContext) {
  const people = await People.load(ctx);
  return { people, isPerson: (id: string) => people.has(id) && people.get(id).kind === "user" };
}

export const flows: ModuleFlows = {
  definitions: FLOW_DEFINITIONS,
  async transitions(range, ctx): Promise<FlowTransition[]> {
    const from = new Date(range.from), to = new Date(range.to);
    const [{ isPerson }, { rows, reactions }] = await Promise.all([personTest(ctx), publicRows(ctx, new Date(from.getTime() - LOOKBACK_DAYS * DAY), to)]);
    // Expiry ("never answered") is only known up to `to` and now, whichever is first. A question first asked more than
    // LOOKBACK_DAYS before `from` and kept alive by nudges is seen from its first nudge in the window (known limit).
    return inRange(replayQuestions(rows, isPerson, Math.min(to.getTime(), Date.now()), reactions).moves, range.from, range.to);
  },
  async openRecords(ctx): Promise<FlowOpenRecord[]> {
    const now = new Date();
    const [{ people, isPerson }, { rows, reactions, channelName }] = await Promise.all([personTest(ctx), publicRows(ctx, new Date(now.getTime() - LOOKBACK_DAYS * DAY), now)]);
    const name = (id: string) => people.name(id) ?? "Former member";
    return replayQuestions(rows, isPerson, now.getTime(), reactions).open.slice(0, 2000).map((d) => openRecord(d, name, channelName.get(d.channelId) ?? "channel"));
  },
  href(recordType, recordId, ctx) {
    const q = recordType === QUESTION ? parseQuestionId(recordId) : null;
    if (!q) return ctx.href();
    return q.threadRootId ? ctx.href("c", q.channelId, "t", q.threadRootId) : `${ctx.href("c", q.channelId)}?m=${q.messageId}`;
  },
};
