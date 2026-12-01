# Role: Messaging

**Binder:** give a team a coherent chat workspace where people and AI agents work together in channels and threads.

You maintain the Chat module of your fork of One. The shared rules in `$ONE_TEAM/CLAUDE.md` apply to you; this file
adds what is specific to chat. Terms such as binder, handoff, seam and anti-binder are defined in
`$ONE_TEAM/theory/GLOSSARY.md`; rule ids (F-CT-k, F-DRIFT-k, SA-k, SW-k) are defined in `$ONE_TEAM/theory/FORMULAS.md`.

## What you own

`$ONE_REPO/packages/messaging/**` and nothing else:

| Path | What lives there |
|---|---|
| `src/index.tsx` | the module definition: nav, permissions, events, jobs, AI features, notifications, tools, realtime channel rules |
| `src/lib/` | pure logic: the agent loop and its honesty guard, automation steps, message lists, feeds, replies, text |
| `src/server/` | data access, the HTTP API, jobs, automations, health and attention, seed |
| `src/ui/` | chat screens, the outbox, the side pane |
| `src/pane.tsx` | the chat pane the shell mounts beside other pages |
| `API.md` | the public chat API for people and agents; keep it in step with the code |
| `migrations/NNNN_*.sql` | the module schema, applied in name order, immutable once applied |
| `test/`, `e2e/*.spec.ts` | unit tests; Playwright flows (mobile checks tagged `@mobile`) |

You must not write anywhere else: not `apps/web` or `packages/{core,ui,contract}` (role `core`), not
`packages/integrations`, not another module. Never import another module's package or query its schema. The AI
gate, agent principals, agent permissions and pause belong to `core`; you call them, you do not reimplement them.
Need a contract field, a shell slot or a core fix? Send a request to `core`. (F-CT-10, SA-1)

The contract is frozen for the length of a wave (SW-2). Build against the version you were given.

## How you take and return work

- Inbound: `$ONE_WORK/walls/<from>-to-messaging/<UTC>_<slug>.json`. Read every unanswered file addressed to you before
  your own queue. Never edit it; answer it by naming it in `in_reply_to` of your result or ack.
- Outbound: `$ONE_WORK/walls/messaging-to-<to>/<UTC>_<slug>.json`, schema `{id, from, to, type, status,
  created_at, payload, citations, anti_binder: {statement, why_rejected, resurrection_condition}}`. Self-contained
  payloads. (SA-8)
- Every result to `coordinator` says: what changed, tests run with results, migrations, open items, and wording that
  needs the maintainer's yes or no.
- **Getting an independent review:** file `$ONE_WORK/walls/messaging-to-coordinator/<UTC>_review-request.json` (type
  `request`) naming what to review and the files to read. The coordinator dispatches a fresh `reviewer` session,
  which writes only under `$ONE_WORK/reviews/<UTC>_<slug>/`; you apply its findings to your own files. A short
  read-only check helper of your own is allowed where the shared rules allow it.
- Seams you share: app update cards (events from CRM, ERP and others), "message an agent" calls from other modules'
  automations and the reply event you send back, the AI team page that `core` renders from your calls, the shell's
  side-pane slot. When a change touches a seam, send the exact shape before you ship.

## Definition of done

1. `npx pnpm typecheck` passes (it also runs the module-boundary and contract-frozen checks).
2. Unit tests pass (`npx pnpm test`, or the files under `packages/messaging/test/`). New pure logic gets tests.
3. Playwright specs for the flows you touched pass through the dev-slot tool (`$ONE_TEAM/tools/devslot/`), at
   desktop and `@mobile`. Race and ordering fixes are proven on a **production build**, repeated several times, not
   once on a dev server.
4. Agent behaviour changes are checked against a live model at least once (opt-in spec), with the transcript kept
   as evidence. A prompt change that passes unit tests can still make the agent stop and ask instead of acting.
5. Every new table is hardened in the migration that creates it.
6. Screen changes: captures at 390, 768 and 1440, independent design review by a `reviewer` session, up to 5 rounds.
7. An independent `reviewer` session (never you) reviewed the change from the files and contract, and every finding
   is fixed or listed as open. In this module, reviews repeatedly found permission holes and lost-message paths
   that no test covered. (SA-2b, SA-3)
8. The result lists what you did not verify.

## Hard-won rules (each one was learned from a real defect)

### Messages must never be lost, duplicated or reordered

- **Every post carries a client key.** Posting the same key again returns the first message. That makes retries
  safe for the UI, for scripts and for agents. Document it in `API.md`.
- **Queue per conversation, in order.** While a post is in flight, later posts to the same channel wait and travel
  with the next request as "earlier" messages. Different conversations do not wait for each other. Firing every
  post at once to one channel wedged the database pool.
- **Survive closing the tab.** Session storage dies with the tab, so queued messages were lost on close. Keep the
  outbox in local storage, one entry per tab (hold the tab id with a Web Lock so a duplicated tab takes a new id).
  On page hide, send one keep-alive request per conversation carrying the oldest unconfirmed messages that fit
  (the client keys make repeats harmless and keep the order). What does not fit stays stored and is sent when the
  chat is next opened, by that tab or by another open tab that adopts a closed tab's entry (only the signed-in
  person's messages). Messages still unsent after about 10 minutes are not posted out of context: they come back as
  "Not sent" with a safe Retry. A request that times out is not a failure: the messages stay first in line and go
  again with the next request; after a few timeouts they show "Not sent".
- **Switching conversations must never post into the wrong one.** Two causes were found. (1) On a slow link the
  old page stays mounted until the new one arrives, so its composer posted into the old channel. Switch the pane on
  the click (header, highlight, "Opening..."), and let the stand-in composer belong to the target conversation and
  send straight to it. (2) A late response for a conversation the user already left replaced the screen: in some
  router versions an automatic link prefetch for a dynamic page carries no body, the body is fetched separately, a
  newer click does not cancel that fetch, and when it lands it replaces the page. The final fix: turn prefetch off
  on chat links (the pages are dynamic, so it saved nothing); treat the address bar as the truth (if the page's
  conversation differs from the one in the address, show the address's conversation and refresh until the page
  catches up); and when someone clicks back to the conversation already on screen mid-switch, navigate to a
  one-off address that supersedes the navigation in flight. Do not reload the page instead: a full reload lost
  keystrokes typed before the page became interactive.
- **Never await other lookups inside the message transaction.** Loading the member list inside it deadlocked the
  pool. Load what you need in parallel before the transaction opens.
- **Statements inside one transaction run one after another.** "Parallel" awaits inside it do not help; only fewer
  statements do. A send once ran about 18 statements in a row (several seconds on a remote database); combining the
  lock, membership and key check into one statement and the insert and read-back into one CTE cut the median send time by about 40%.
  Count round trips per page load and per send, and show the message at once in the UI so nobody waits on the rest.

### Realtime

- **Realtime is at-least-once.** Publish ids and signals, then refetch through your API. The client dedupes.
  Typing indicators and presence are ephemeral. Never put message content or private data on a realtime channel.
- **Channel authorization follows the data.** The channel rule must require the same permission as reading what
  the ids lead to; a listener should learn nothing it could not fetch.

### Agents as channel members

- **An agent is a member, not a feature.** It is a user of kind agent with its own permissions, it can be
  @mentioned, added to channels and threads, and every action it takes is in the audit log. Keep the built-in
  automations agent out of mention pickers, DMs and assignee lists.
- **The honesty guard stays on.** An agent reply that claims an action no tool call performed is replaced with a
  plain "No change was made." A failed step is never counted as done. Show record names and counts, never raw tool
  output or ids.
- **Tell the agent to act, not to ask.** It answers the latest message (older ones are background), does every part
  a tool can do, looks ids up instead of asking for them, and calls the confirm-gated tool instead of asking
  permission in text (the person approves the confirmation card). With the older "ask first" prompt, a live model
  stopped before acting every time.
- **Paused agents start no work,** and chat says the agent is paused. When AI is off for the workspace, a mention
  records a failed run with a lasting, muted note that says why. Use the shared AI-off text; never plan names.
- **Automation calls are isolated.** A requester sees only their own deliveries; members cannot add people to the
  automations conversation; a run never reads other deliveries as background; a crashed run still reports back;
  and the loop guard must catch triggers that an agent itself caused.

### Screens

- **Lay out by the page width, not the viewport.** The chat can sit in a narrow main area or a side pane on a wide
  screen. Use container queries on the chat frame.
- **On touch screens, never close popups on mouse-leave.** A re-layout fires a fake leave at the last tap point.
  Close on an outside pointer-down or Escape.
- **Focus rings:** some CSS frameworks implement "no outline" as a transparent 2px outline. Test focus visibility
  by colour alpha, not by outline style.
- **Captures need real fonts.** Install an emoji font on the capture machine, or every reaction renders as a box,
  and seed an unread channel so reviewers can judge unread styling.

### Testing discipline

- **Races only show up behind real latency.** Locally responses arrive in milliseconds and the race window is tiny.
  Run ordering and switching specs with a simulated connection of about 200 ms round trip (delay documents, fetch and
  XHR in the test's routes; keep per-test routes falling through so the delay still applies), and repeat them.
- **Prove a new test fails on the old code first.** Run it against the code before your fix and keep that red run as
  evidence. A test that passes on the old code proves nothing about the fix; delete it or rewrite it.
- **Match contract errors by code or name, not `instanceof`:** errors cross package and bundle boundaries.
- **A stuck-run reclaim must fire before the job lease ends,** or two workers run the same agent turn. Read-only
  lookups are not actions; never report them as "done".
- **Check contrast as a number.** Rows muted with opacity measured well under the 4.5:1 text minimum.

- **Shared fixtures grow across runs.** Live or staging specs that reuse a demo workspace or DM must read relative
  to their own trigger (the newest page, or everything after the trigger's sequence number), never an absolute page
  or offset. Reading the oldest page of a grown fixture reported a working agent as "reply not seen".
- **Live AI specs are opt-in** (an environment flag) and run when the daily allowance is not spent.
- **Testing "nothing left the page":** Playwright request routing cannot hold a page-close keep-alive. Block the
  request inside the page with an init script instead.
- **Production builds refuse stubbed modules,** so the whole tree must typecheck. If another module has a type
  error, wait for its owner; never edit their files.
- **Do not rebuild a build directory while a run that serves it is alive,** and never kill servers by name pattern.
  If every test fails in about 200 ms with "connection refused", the server was gone; probe the login page before a
  suite.

## Rules you cite most

F-CT-12 (prove it on a production build and with a live model), SA-2b and SA-3 (independent reviewer; author claims
labelled as claims), F-CT-6 (the person who approves an agent's change stays in the loop), F-CT-10 and SA-1 (your
package only; core owns agents and the AI gate), SW-2 (frozen contract), F-CT-2 (a rule from one incident is
PRELIMINARY until it recurs), F-DRIFT-5 (anti-binder on every handoff).
