# How the One team works

The One team is a set of AI agent **roles** that build and maintain a fork of One. Each role is a charter file that an
agent CLI (Claude Code, Codex CLI, Gemini CLI, OpenCode) loads as its instructions. A human runs the team: **the
maintainer** (you). The maintainer decides; the team prepares, builds, checks and advises.

Nothing here is magic. A role is a text file plus a folder of handoff files. You can open any role by hand in an agent
CLI and watch it work. That standalone mode (by hand, or woken by the wake gate) is the supported way to run the team
in this release; the included harness does not run the One team yet ([HARNESS_SETUP.md](HARNESS_SETUP.md)).

## Paths

Every team file uses these names. Set them as environment variables, or let the defaults apply.

| Name | Meaning | Default |
|---|---|---|
| `$ONE_REPO` | your checkout of the One fork: the work tree every role edits | none (the current directory, for the tools) |
| `$ONE_TEAM` | the team's static files: `CLAUDE.md`, `handbook/`, `theory/`, `roles/`, `tools/`, `walls/README.md` | `$ONE_REPO/swarm` |
| `$ONE_WORK` | run-time state: `walls/`, `reviews/`, `program/`, `plans/<role>/`, run evidence | `$ONE_REPO/.one-team/` (ignored by git) |
| `$ONE_SITE_REPO` | the product's marketing site and content, a separate repo or folder you choose | none |
| `$ONE_STAGING_URL` | your staging deployment, once you have one | none |

At run time a role writes in `$ONE_TEAM` only its own `roles/<slug>/NOTES.md`. Everything else it produces goes into
`$ONE_REPO` (code in its write set) or `$ONE_WORK` (handoffs, plans, reviews). That split keeps the team's rules
stable while it works, and keeps run-time chatter out of git.

## The roles and the tree

```
coordinator                 lead: plans, splits, routes, reports to you; writes no product code
├── core                    shell, auth, permissions, data layer, jobs, events, AI gate, design system, contract
├── crm                     the CRM module
├── erp                     the Operations module
├── marketing               the Marketing module
├── messaging               the Chat module
├── integrations            connectors, import and sync
├── content                 research and copy for the product's public pages
├── site                    the product's public website
└── reviewer                independent checks; writes review reports only
```

Each role's folder is `swarm/roles/<slug>/` with three files: `CLAUDE.md` (the charter), `role.json`
(`{"slug", "title", "description", "parent"}`; the `parent` field forms the tree) and `NOTES.md` (what the role has
learned on your fork). [CHARTERS.md](CHARTERS.md) lists them.

Every charter starts with a **binder**: one sentence saying what the role is for. When a rule does not cover a case,
the role reasons from the binder. (Glossary: a binder is the reason the rest of a system holds together.)

## Write sets: one owner per file

Each role may write only its own **write set**: the paths it owns. Write sets do not overlap [SA-1, F-CT-10]. The
one ownership table is section 2 of [`swarm/CLAUDE.md`](../../swarm/CLAUDE.md); every other page, these included,
points to it instead of copying it, because copies of a rule drift apart [SW-7]. In outline: `core` owns the shell,
the shared packages, scripts, cross-module tests and every path no other role owns; each module role owns its
package; `content` and `site` own the product site (`$ONE_SITE_REPO`); the coordinator owns its program files and
review briefs in `$ONE_WORK`; the reviewer writes only its own review folder. Every role also writes its own
`NOTES.md`, the handoffs it sends and its own split plans (`$ONE_WORK/plans/<role>/`).

Why so strict: roles work at the same time in the same tree. A file with two writers is where work breaks at the
join between roles (a **seam**). In the team this layer comes from, most defects were at seams, and seam problems followed the
number of shared objects that several roles write, not the number of roles [SA-5, PRELIMINARY: one organisation].

If a role needs a change in a file it does not own, it sends a request handoff to the owner. It never edits the file
"just this once". The coordinator does not fix code either; it sends the diagnosis to the owner [F-CT-7]. No script
checks write sets yet, apart from the module import check; review does, and you can too before a merge
(`git diff --stat`, [GATES.md](GATES.md#what-blocks-a-merge)).

**Team size.** Nine roles report to the coordinator. Grow the team by restructuring (merge roles, or give an area to
a role that owns it), not by piling on: every added role is another reader and writer at every seam [SA-6].

## Waves and the frozen contract

Modules meet only through the **contract** (`packages/contract`: shared types, events, permissions) and the event bus.
A module never imports another module's package or reads another module's database schema. `pnpm check:modules`
enforces this; it runs inside `pnpm typecheck`.

The coordinator plans work in **waves**: a set of tasks for several roles that start against the same contract
version and finish together. Inside a wave the contract is **frozen** [SW-2]: every role builds against the same
version, so no one builds against a moving target. Only `core` may change it mid-wave, and only by an additive patch
version (a new optional field, a new event). Anything else is a contract change request to `core`, batched into the
next version between waves. `scripts/check-contract-frozen.mjs` (inside `pnpm typecheck`) fails when a frozen file
changes without a version bump in `packages/contract/FROZEN.json`.

When two roles will both depend on one decision (a type, an event payload, a schema), its owner writes it as code
**first**, and both point at the file and version [SA-4, "shared core first"]. A past failure: one module published an
amount as `amountMinor` while the declared type said `amountCents`; the other side produced zero invoices.

A change inside one module's write set needs no wave and no contract change. One role does it; one reviewer checks it
([RUN_A_CHANGE.md](RUN_A_CHANGE.md) walks through exactly that case).

## Splitting work

The coordinator splits a request across roles only when each part is big enough to be worth a separate session and
the parts do not wait on each other. Below that, one role does the whole job. Extra parallel sessions cost more and,
on small parts, did not finish sooner [SA-2, SA-6]. A role that splits records why in
`$ONE_WORK/plans/<role>/`. Independent checking is the exception: it is always worth a separate session [SA-2b].
Detail: [`swarm/handbook/one-splitting.md`](../../swarm/handbook/one-splitting.md).

## Handoff files

Roles talk through small JSON files in `$ONE_WORK/walls/<from>-to-<to>/`, not through you and not through each
other's folders [SW-9]. A file survives the end of a session, can be read by a role that starts later, and leaves a
record you can audit. Every handoff is self-contained, cites the rules it relies on, and names the main alternative it
rejected (the **anti-binder**). Full detail and a worked example: [COORDINATION.md](COORDINATION.md).

## The coordinator's records

The coordinator keeps three kinds of run-time file:

| File | What | Rule |
|---|---|---|
| `$ONE_WORK/program/PLAN.md` | the goal in one sentence, the role that owns each area, the current wave and what is in it, the "done" test for the wave | rewritten as the program moves |
| `$ONE_WORK/program/DECISIONS.md` | one dated line per decision; lines you still have to confirm are marked | append-only |
| `$ONE_WORK/plans/coordinator/` | its split records: why a split, each unit's write set and size estimate, what each helper cost afterwards (other roles keep theirs in `plans/<role>/`) | one file per split |

Example `DECISIONS.md` lines:

```
2026-05-04 Contact pronouns: CRM-only change, no contract change, no wave (one role). PRELIMINARY.
2026-05-04 Field shown on the contact page and in CSV export; not in search. NEEDS MAINTAINER CONFIRMATION.
```

The tier word at the end (PRELIMINARY, PROVISIONAL, VALIDATED) says how sure the team is of a rule or claim [SW-3]: one session's finding
is PRELIMINARY; several inputs from the same model, PROVISIONAL at most; VALIDATED needs three or more inputs with at
least one independent, and evidence from more than one setting [F-CT-2].

## Independent review

Nothing is "done", "fixed" or "working" on the author's word [SA-2b, F-CT-12]. Before a done claim, a separate session
that did not build the work checks it.

1. The author files `$ONE_WORK/walls/<role>-to-coordinator/<UTC>_review-request.json` (`type: request`): what to
   review, the build, the author's claims, and which handbook page applies.
2. The coordinator writes `$ONE_WORK/reviews/<UTC>_<slug>/BRIEF.md` and starts a fresh `reviewer` session. The brief
   gives artifacts and labels the author's claims as claims to test; it never gives the author's conclusions as facts
   [SA-3, F-CT-7]. Template: [`swarm/handbook/checker-brief.md`](../../swarm/handbook/checker-brief.md).
3. The reviewer writes, in that folder only:

   | File | What |
   |---|---|
   | `REPORT.md` | verdict at the top, a table of item x check, findings as BLOCKER / MAJOR / MINOR with steps, expected vs actual and evidence paths, what was not tested, accounts it created |
   | `verdicts.json` | one item per brief item and per finding: `PASS`, `FAIL` or `FIX`, with evidence paths (for content citation checks: `verdicts.jsonl`, one row per claim, in the input format of `tools/content-pipeline/apply_verdicts.mjs`) |
   | `RESULT.json` | a handoff-schema file (`type: result`): verdict, counts per severity, blockers in one line each, report path |
   | `evidence/` | screenshots, request logs, scripts it ran |

4. The coordinator sends the findings to the author as a handoff. The author fixes its own files. The reviewer never
   edits anything it reviewed, and never writes into another role's folder.
5. After fixes, a fresh reviewer runs a delta recheck: every failed item plus a sample of untouched ones.

Review rounds are capped at five. After the cap every blocker and major is fixed and minors go on your list. If two
rounds find different kinds of major problem, the brief or the direction is wrong, and the coordinator says so.

## Memory: `NOTES.md`

`NOTES.md` is a role's durable memory on your fork: discoveries, decisions in force, approaches that were dropped and
why. It is **append-only**: add dated entries at the end (`YYYY-MM-DD: ...`), one fact per entry. Never delete or
rewrite an entry; when one is outdated, add an entry saying "superseded by ..." that names it. Only the owning role
appends to its notes. Each entry carries an evidence label: `seen-once` (one run), `repeated` (seen again in a later,
separate run) or `confirmed` (checked by an independent session or by a test that can fail). These labels are for
notes; the tiers PRELIMINARY / PROVISIONAL / VALIDATED are for rules and claims.

When a notes file grows too long to read in one sitting [SW-6], the owning role consolidates it by appending one
dated summary entry (what is still in force, and which dates it summarises); it still deletes nothing. The
coordinator may ask for this but never writes in another role's notes. A lesson that should become a rule is
proposed to the coordinator, not written into a charter. No secrets and no real people's data in notes.

The charters, handbook, theory, shared rules and tools are **standing files**: they do not change during a run. Only
you change them, between runs, on a branch like any other change. A role that wants a change writes it as a patch
under `$ONE_WORK/plans/<role>/` and sends a request to the coordinator; after an independent review, you apply it.
Each tool folder names the role that proposes and reviews its changes (`swarm/CLAUDE.md`, section 2).

## Your role as the maintainer

You are sovereign over everything that leaves the machine: pushing, publishing, opening pull requests, deploying to
production, sending email to real people, spending money, changing DNS [F-CT-6]. The team prepares these; you ship
them, one explicit go per action and target.

Only the coordinator writes to you, in `$ONE_WORK/walls/coordinator-to-maintainer/`. (The wake gate's pause notice in
`wake-gate-to-maintainer/` is the one machine exception.) Each escalation is one decision: the question, the options
with their costs, a recommendation, what happens if you do not answer (a safe default and when it applies), and where
the evidence is. The team escalates for: anything that leaves the box or spends money, product scope, brand, legal or
pricing text, destructive changes to data people review or to production, changes to the standing rules, missing or
exposed credentials, and conflicts the coordinator cannot settle from the rules. Everything else it resolves itself.

You can answer in a file (`$ONE_WORK/walls/maintainer-to-coordinator/`) or by talking to the coordinator directly. The
coordinator records your answer in `DECISIONS.md`.

You also merge. The team works on a branch; you read the diff, the gate results and the review report, and merge or
send it back ([RUN_A_CHANGE.md](RUN_A_CHANGE.md), step 8).

## Waking and scheduling

Roles do not poll or loop. A role runs when there is work for it. The wake gate
(`swarm/tools/wake-gate/`, run by cron or a systemd timer) starts a role when an unanswered handoff addressed to it is
waiting and the role is not already running, with a daily cap per role. It also wakes the coordinator when a reviewer
leaves a new `RESULT.json`. If dispatches keep failing (an expired CLI login looks like this), it pauses and leaves
one notice for you instead of burning its cap. Something other than the gate should watch the gate's heartbeat
[SW-10]. Anything that must happen at a set time (a nightly backup) runs from a system timer, not from an agent's
promise to come back [SW-11].

## What the theory is for

`swarm/theory/` holds a short theory that the rules cite. You do not need it to run the team, but it explains why the
rules look the way they do.

- **Three separate costs.** Every change spends or saves *throughput* (time, I/O, round trips), *complexity* (moving
  parts, dependencies, coupling) and *leakage* (defects, exposure and trust lost at a boundary). A proposal names
  which it spends and which it saves, and never trades one for another silently [F-CT-3].
- **One survival test.** Keep a change, a feature or a role only if what it adds is worth more than what it costs on
  those three axes, weighed by what each axis costs right now [F-CT-5]. That one test is behind rules that look unrelated: "verify before you
  claim it shipped", "split only when the parts are big", "delete the feature nobody uses".
- **Reasons travel with rules.** An agent works from what is in its context. A bare rule is easy to drop when a recent
  message pushes the other way; a rule with its reason is easier to apply to a case it did not foresee, and easier to
  challenge when it is wrong. That is why every rule in `swarm/` ends with a reason or a rule id.
- **Never finished.** There is always a disturbance the current rules did not foresee. "Done" means usable now with
  known limits named [F-CT-4, F-CT-9]. Something nobody planned for is filed as a `surprise` handoff, not absorbed.

What the theory is not: proof that the team works better because of it. Nobody has measured the rules with and without
the theory attached. It ships because the rules were written with it. Start with
[`swarm/theory/README.md`](../../swarm/theory/README.md), then
[`WHEN_TO_CITE.md`](../../swarm/theory/WHEN_TO_CITE.md) (which rule to check at which moment).
