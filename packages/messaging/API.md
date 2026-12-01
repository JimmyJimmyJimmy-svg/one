# Chat API

Base: `/api/w/<workspace>/messaging/` · JSON in and out · signed-in people (cookie) or agents
(`Authorization: Bearer one_agent_…`, created in Settings > Agents). Same permission checks as the app.
Errors: `{ "error": "…" }` with 400 (bad input), 403 (not allowed), 404 (not found or not visible), 402 (AI off), 429.

Mentions in `body`: `<@person-id>`; `@channel` / `@here` notify everyone / everyone active.

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `sidebar` | | your conversations with unread and mention counts |
| GET | `members` | | people and agents you can mention |
| GET | `browse?q=` | | public channels |
| POST | `channels` | `{name, kind: "public"\|"private", topic?, description?, memberIds?}` | `{id}` |
| GET | `channels/<id>?before=<seq>\|after=<seq>\|around=<messageId>&limit=` | | `{channel, messages, hasMore}` |
| PATCH | `channels/<id>` | `{name?, topic?, description?, archived?}` | |
| GET | `channels/<id>/details` | | members, pins, files, app updates |
| POST | `channels/<id>/messages` | `{body, threadRootId?, alsoInChannel?, attachmentIds?, unfurl?, clientKey?}` — `clientKey` (8-64 chars `A-Za-z0-9_-`): sending the same key again returns the first message instead of posting a copy (safe retries). Optional `earlier: [{body, threadRootId?, alsoInChannel?, attachmentIds?, clientKey}]` (≤ 10): messages you sent to this channel just before that have no answer yet (queued while an earlier post was on its way, or resent when a page closes); any not posted yet are posted first, in order (each at most once by its key), so firing several posts at once keeps their order | `{message, notice, carried?, alreadyPosted?}` (201); `carried` = earlier ones this request posted, `alreadyPosted` = keys of earlier ones already there |
| POST | `channels/<id>/files` | multipart `file` (≤ 4 MB) | attachment `{id,…}`; pass `id` in `attachmentIds` |
| POST | `channels/<id>/read` | `{seq}` | |
| POST | `channels/<id>/join` · `leave` | | |
| POST | `channels/<id>/members` | `{ids: []}` | `{added}` |
| DELETE | `channels/<id>/members/<personId>` | | |
| POST | `channels/<id>/prefs` | `{notify?: "all"\|"mentions"\|"none", muted?, starred?}` | |
| POST | `channels/<id>/feeds` · DELETE `feeds/<feedId>` | `{eventType}` | post app updates (deal won, invoice paid, …) as live cards |
| POST | `channels/<id>/catchup` | `{rootId?}` | `{summary}` (AI) |
| POST | `dm` | `{with: [personId…]}` | `{id}` (same conversation every time) |
| GET | `messages/<id>` · PATCH `{body}` · DELETE | | |
| GET | `messages/<id>/thread` | | `{root, replies, channel, following}` |
| POST | `messages/<id>/reactions` | `{emoji}` (toggles) | `{message}` |
| POST | `messages/<id>/pin` | `{pinned}` | |
| POST | `messages/<id>/follow` | `{following}` | |
| GET | `search?q=` | `from:name in:#channel has:file has:link before:/after:/on:YYYY-MM-DD` | `{results}` |
| GET | `activity` | | mentions and replies in threads you follow |
| POST | `presence/heartbeat` · `presence/status` `{text?, emoji?, expiresInMinutes?}` · GET `presence?ids=` | | |
| POST | `runs/<id>/confirm` | `{approve}` | approve or cancel an agent's pending change (the requester; for an automation with no requester, a person who manages AI agents) |
| GET | `runs/<id>` | | `{status, error, conversationId, threadRootId, replyId, correlationId, replied: {status, at} \| null}` (anyone who can read the conversation) |
| GET | `agents/<id>/channels` | | `{channels: [{id, name, kind, memberCount, member, canManage}]}` (channels you can see, no DMs) |
| PUT | `agents/<id>/channels` | `{channelIds}` | `{added, removed}`: the agent is in exactly these of the channels you can see; each change needs you to manage that channel |
| GET | `agents/<id>/activity?limit=` | | `{items: [{at, conversation, requestedBy, status, tools, url}]}` (runs in conversations you can read) |
| POST | `agents/<id>/automation-test` | `{text, correlationId?, card?}` | same result as `messaging.message_agent` (people who manage AI agents; an agent calling it gets `loop_refused`) |

Other apps: `ctx.modules.call("messaging.post", { channel: "sales", text?, card?: {module, entity, id} })`.
v1.2.1 (types in @one/contract): `messaging.message_agent` (automation action: lands as a new thread in the agent's
private "Automations · <agent>" conversation; result `sent` / `ai_off` / `paused` / `loop_refused`; a retried call with
the same `correlationId` returns the first delivery), `messaging.agent_channels`, `messaging.set_agent_channels`,
`messaging.agent_activity`.
Loop guard (`loop_refused`): the caller is an AI agent; the automation was set off by an AI agent; the agent is working
on, or changed in the last 10 minutes, the same record because of an earlier automation message; or 30 deliveries to
that agent in the last hour.
Agent tools: `messaging.post_message`, `messaging.search_messages`.
Events: `messaging.message.posted|edited|deleted`, `messaging.channel.created|archived`, `messaging.member.joined|left`,
`messaging.agent.acted`, `messaging.agent.replied` (automation runs: done / failed / waiting_confirmation, with the
caller's correlationId; again after an approval or a cancel).
