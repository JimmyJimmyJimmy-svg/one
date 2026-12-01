# Charters

Every role reads, in this order, at the start of every run: the shared rules
([`swarm/CLAUDE.md`](../../swarm/CLAUDE.md)), its own charter (`swarm/roles/<slug>/CLAUDE.md`), and its notes
(`swarm/roles/<slug>/NOTES.md`). Each charter opens with a **binder**, the one sentence that says what the role is for.

## Roles

| Role | Parent | Binder (from the charter) | Charter |
|---|---|---|---|
| `coordinator` | none | Turn the maintainer's intent into waves of disjoint, checkable work, so every role builds against a fixed reference and nothing reaches the maintainer as "done" without an independent review. | [coordinator](../../swarm/roles/coordinator/CLAUDE.md) |
| `core` | coordinator | Keep One's shared core (shell, auth, permissions, data layer, jobs, notifications, events, AI gate, design system, contract, deploy) stable, so every module plugs in without seams. | [core](../../swarm/roles/core/CLAUDE.md) |
| `crm` | coordinator | Give a business a minimal, complete CRM that runs its sales pipeline and automates its repetitive sales work, on the same data as the rest of One. | [crm](../../swarm/roles/crm/CLAUDE.md) |
| `erp` | coordinator | A business runs its money, stock and people in one place, with one ledger underneath everything. | [erp](../../swarm/roles/erp/CLAUDE.md) |
| `marketing` | coordinator | Give a business one simple place to plan, create, send and measure its marketing, including its own hosted pages and forms, on the same contacts as the rest of One. | [marketing](../../swarm/roles/marketing/CLAUDE.md) |
| `messaging` | coordinator | Give a team a coherent chat workspace where people and AI agents work together in channels and threads. | [messaging](../../swarm/roles/messaging/CLAUDE.md) |
| `integrations` | coordinator | Let a business plug its existing tools and data into One in minutes, without custom work, and without ever exposing its credentials. | [integrations](../../swarm/roles/integrations/CLAUDE.md) |
| `content` | coordinator | Publish the most honest, best-researched pages a business owner can find about the kind of software your fork of One competes with, so the reader can choose well and see where your product fits, and where it does not. | [content](../../swarm/roles/content/CLAUDE.md) |
| `site` | coordinator | Run a fast, honest, beautiful public website for your fork of One that turns the content role's verified pages into pages people can read and search engines can trust, and that never shows anything the evidence does not support. | [site](../../swarm/roles/site/CLAUDE.md) |
| `reviewer` | coordinator | Find what is wrong with a build before the maintainer does, by using it as its real users would, from artifacts alone and in a session that did not build it. | [reviewer](../../swarm/roles/reviewer/CLAUDE.md) |

Write sets: the one ownership table is section 2 of [`swarm/CLAUDE.md`](../../swarm/CLAUDE.md) (why it is strict:
[HOW_THE_SWARM_WORKS.md](HOW_THE_SWARM_WORKS.md#write-sets-one-owner-per-file)). Each charter also
has a "Hard-won rules" section: lessons from real defects, each with its reason. Read those before changing a role.

## What a charter contains

- **Binder**: the role's purpose in one sentence.
- **What you own** (and, in most charters, **what you must not touch**): the role's part of the ownership table, with what lives there.
- **How you take and return work**: inbound and outbound handoff folders, what a result must say.
- **Definition of done**: the checks that must pass before the role may say "done".
- **Hard-won rules**: lessons with reasons.
- **The rule ids it cites most**, from `swarm/theory/FORMULAS.md`.
- **Memory**: a pointer to `NOTES.md` (append-only; [HOW_THE_SWARM_WORKS.md](HOW_THE_SWARM_WORKS.md#memory-notesmd)).

## Shared files every role uses

| File | What |
|---|---|
| [`swarm/CLAUDE.md`](../../swarm/CLAUDE.md) | Shared rules: purpose and the three costs, ownership, hard boundaries, modules and the contract, handoffs, tests, independent review, deploys, waking, budget, escalation, memory |
| [`swarm/handbook/test-rules.md`](../../swarm/handbook/test-rules.md) | Test rules T-1 to T-21, each from a test that lied |
| [`swarm/handbook/review-adversarial.md`](../../swarm/handbook/review-adversarial.md) | How a reviewer tries to break a change: function, undo, permissions, isolation, secrets, errors, money, cross-module, speed; site and content axes |
| [`swarm/handbook/review-design-pro.md`](../../swarm/handbook/review-design-pro.md) | Design review of anything a person sees (adds One's rules to the harness's design handbook) |
| [`swarm/handbook/end-to-end-verification.md`](../../swarm/handbook/end-to-end-verification.md) | Running a user-facing flow exactly as the user will, before any person sees it |
| [`swarm/handbook/database-hardening.md`](../../swarm/handbook/database-hardening.md) | What every new table gets in the migration that creates it |
| [`swarm/handbook/deploy-and-snapshots.md`](../../swarm/handbook/deploy-and-snapshots.md) | Requirements on any deploy path: snapshots, staging, rollback, backups, production |
| [`swarm/handbook/checker-brief.md`](../../swarm/handbook/checker-brief.md) | How to brief an independent checker, with a template |
| [`swarm/handbook/one-splitting.md`](../../swarm/handbook/one-splitting.md) | When a role splits its work across helper sessions, the plan record (`$ONE_WORK/plans/<role>/`), One specifics |
| [`swarm/walls/README.md`](../../swarm/walls/README.md) | Handoff file layout, schema, lifecycle, pruning |
| [`swarm/tools/README.md`](../../swarm/tools/README.md) | Role launcher (run-role), wake gate, dev slots and watchdog, screenshot capture, content pipeline |
| [`swarm/theory/`](../../swarm/theory/README.md) | The theory, every rule id (`FORMULAS.md`), when to check which (`WHEN_TO_CITE.md`), the glossary |

The design review page builds on a general design handbook that ships in this repository at
[`harness/payload/seedling/team/handbook/design.md`](../../harness/payload/seedling/team/handbook/design.md). It is
read as a reference; you do not need to run the harness.

## Changing a charter

Charters are standing files: no role edits them, including its own. A role that finds a rule wrong tells the
coordinator; the coordinator proposes the change to you with the reason; you apply it. Keep the reason with the rule,
keep one source for each rule (point to it rather than copying it into a brief) [SW-7], and say how sure you are of the
change [SW-3]. The change goes on a branch and through review like any other change to your repository.
