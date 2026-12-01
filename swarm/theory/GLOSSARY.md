# Glossary

Each term is defined once here. Other team files use the term without redefining it.

## Symbols

| Symbol | Read as | Meaning |
|---|---|---|
| CL(A) | coherence of A | How well pattern A keeps its defining features under the worst likely disturbances. |
| B_th | throughput budget | Cost of moving things: transport, I/O, calls, tokens, time. |
| B_cx | complexity budget | Cost of internal coordination: dependencies, abstractions, shared objects, handoffs. |
| B_leak | leakage budget | Cost of loss across the boundary: escaped bugs, unvalidated input, lost context. |
| B(A) | budget vector | The three costs of A together: (B_th, B_cx, B_leak). |
| λ_th, λ_cx, λ_leak (Λ) | prices | How expensive one unit of each cost is in the current setting. Only their ratios matter. |
| ⟨Λ, B(A)⟩ | weighted cost | λ_th·B_th + λ_cx·B_cx + λ_leak·B_leak. |
| Sel(A) | net worth of A | CL(A) − ⟨Λ, B(A)⟩. A pattern keeps existing only if Sel(A) ≥ 0. |
| H_min | bottleneck budget | The one cost axis that limits a pattern most right now. Fix it first. |
| N_eff | effective number of inputs | n / (1 + (n − 1)·ρ): how many truly independent inputs n correlated inputs are worth (SW-3). |
| ρ | correlation | How alike two inputs are. Same model, same prompt: close to 1. |
| A1–A10 | priors | The theory's ten starting assumptions (COHERENCE.md §4). |
| B1–B7-R | axioms | Seven working axioms derived from the priors (COHERENCE.md §4). |
| F, B, S1, S2 | layers | Fast sessions; boundary layer; role-level references; shared references (FORMULAS.md Part 4). |

## Terms

**Anti-binder.** The main alternative you rejected, recorded with why and what would make you revisit it. Every handoff
file has an `anti_binder` field (F-DRIFT-5).

**Assumption (tier).** A starting point of the theory, not proven. See README.md, tiers.

**Balance point.** The option on the frontier where the last unit of effort spent on each cost axis buys the same amount
of coherence per unit of price. The source calls it the selected equalization point (SEP).

**Binder.** The strongest pattern in a system, the reason the rest holds together. State it in one sentence. Each role
charter starts with its binder.

**Bottleneck budget.** See H_min.

**Boundary.** The interface between a pattern and its neighbours (the source calls it a domain wall). Misalignment there
is a cost.

**Boundary layer.** Briefs, returns, handoff files and state files: where fast session work becomes slow written change.

**Brief.** The instructions a parent gives a helper or another role. It should frame the question, not supply the answer
(F-CT-7).

**Checker.** A helper or role that tests another's work from the artifacts, not from the author's claims. The One team's
`reviewer` role is the standing checker.

**Coherence.** See CL(A).

**Convention (tier).** A chosen starting value with no derivation. Refit from your own data. Source label: CONVENTIONAL.

**Coordinator.** The lead role of the One team. It routes work between roles and talks to the maintainer.

**Decorrelated input.** An input unlike the others: a different framing of the question, or a different model. It
raises N_eff more than another same-model run does.

**Disturbance.** A local push on a pattern from a neighbour: a bug report, a failing test, an upgrade, a confused user.
The source calls it a poke.

**Evidence words (notes).** How well an entry in a role's `NOTES.md` is supported. `seen-once`: observed once, in one
session or one case. `repeated`: observed again in a later session or another case, by the same kind of agent.
`confirmed`: checked by an independent means, such as a test that passes or fails on it, a reviewer session, or a
different model or setting. These words describe evidence for a note; the tier words describe rules.

**Drift.** When working assumptions slide away from the rules or from reality. The F-DRIFT rules catch it.

**Editor.** A part of a system that detects misalignment between its sub-parts and repairs it: tests, type checks,
gates, the reviewer.

**Frontier.** The set of patterns whose net worth is exactly zero, on the edge of surviving.

**Gate.** An automatic check that blocks a step when a rule is broken (SW-11).

**Gradient-form measure.** A measure that is just "value at B minus value at A" for one quantity attached to each point.
It sums to zero around every loop, so it says nothing about loops (F-CT-15).

**Handoff file.** A JSON file at `$ONE_WORK/walls/<from>-to-<to>/<UTC>_<slug>.json` that carries a request, result or
surprise between roles. The layout is described in `$ONE_TEAM/walls/README.md`. Fields: `id, from, to, type, status, created_at, payload, citations, anti_binder`.

**Helper.** A short-lived sub-agent launched by a parent to do one unit of work and return.

**Leakage.** See B_leak. Always above zero (A9). The goal is low enough, never zero.

**Lens.** The scope, method and resolution of an analysis. State it first. Levels 0 to 4 (COHERENCE.md §6).

**Loop.** A feedback cycle in a system. It senses disturbances and carries information around (test → fix → test).

**Maintainer.** The human who runs the One team. Decides on spending, publishing, and anything that leaves the machine.

**Maths (tier).** A standard mathematical fact with a known proof.

**Parent.** A session that splits work across helpers and merges the results.

**Pattern.** Anything you can recognise again: a product, a module, a workflow, a role, a session.

**Preliminary (tier).** A rule tier: a rule from one session or one case.

**Provisional (tier).** A rule tier: a working rule, supported by the authors' use, not validated. Used for rules and
theory claims only, never for entries in role notes (see "Evidence words").

**Reference.** A written artifact that sessions read and that changes slowly: charters, notes, shared rules, handbook,
theory, tools.

**Reviewer.** The One team's checker role. Always a separate session from the author.

**Role.** A persistent part of the team with a charter, a write set and handoff folders: `coordinator`, `core`, `crm`,
`erp`, `marketing`, `messaging`, `integrations`, `content`, `site`, `reviewer`.

**Scaffold.** The stable structure a pattern sits on: for One, the repository, toolchain, database and deploy path; for
the team, the agent CLI, shared rules and handoff channel. Also: the setting in which a claim holds (F-CT-1).

**Seam.** The place where two units' work meets. Seam defects come from shared objects that do not match (SA-5).

**Shared core.** The schemas, shared module or signatures the parent writes before a split, frozen for the wave (SA-4).

**Six parts.** Scaffold, binder, loops, boundaries, editors, leakage (COHERENCE.md §5).

**Surprise.** A handoff of `type: surprise`: a disturbance nobody planned for. Not a failure; the team's main sign of
where something new has appeared (SW-4).

**Tick.** A repeating disturbance that serves as a clock: a test run, a release, a review round.

**Tier.** How sure we are of a rule or theory claim: maths, assumption, preliminary, provisional (working rule),
validated, convention (README.md). Not used for notes; notes use evidence words.

**Validated (tier).** A rule or claim with three or more independent inputs, at least one decorrelated,
measured in more than one setting (SW-3, F-CT-2). Nothing in this folder has reached it.

**Wave.** One round of helpers launched together and merged together.

**Working rule (tier).** Another name for the PROVISIONAL tier: found useful in practice and backed by the theory,
not tested on other teams.

**Write set.** The paths a role or helper may write. Write sets of parallel units must be disjoint (SA-1).
