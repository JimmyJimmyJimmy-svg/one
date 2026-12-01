# Coherence: the ideas behind the rules

This page explains the ideas in order. Each section ends with what it means for One (the product) and for the team
of agents that maintains it. Terms in **bold** are defined in `GLOSSARY.md`.

## 1. Patterns, disturbances, ticks

A **pattern** is anything you can recognise again: a regularity that stays the same enough to be called the same
thing. A product is a pattern. So is a user's daily workflow, a module of code, a role on the team, and a single agent
session.

A **disturbance** (the theory calls it a "poke") is a local push on a pattern from something next to it. A bug report,
a failing test, a dependency upgrade, a user who cannot find the save button, a session that runs out of context: all
disturbances. Disturbances are local. They reach a pattern only through something it touches. Nothing acts at a
distance.

A **tick** is a disturbance that repeats on a schedule, so it can serve as a clock: a test run, a release, a review
cycle, a timer that wakes the team. There is no single global clock. Each part of the system counts its own ticks.

**Coherence**, written **CL**, is how well a pattern keeps its defining features under the worst disturbances it is
likely to meet. A CRM module with high coherence keeps contacts correct across bad imports, concurrent edits, slow
networks and odd user habits. Low coherence means it breaks under stress.

*For One:* the unit you reason about is always a pattern in some setting. "The CRM import" is a pattern; "a 50,000-row
CSV from a spreadsheet tool with mixed date formats" is a disturbance it must survive.

## 2. The three costs

Every pattern pays to keep existing. The theory counts that cost on three separate axes, called **budgets**:

| Budget | Symbol | What it measures | In software | In an agent team | Reduced by |
|---|---|---|---|---|---|
| Throughput | **B_th** | Moving things from A to B: transport, I/O, calls | API calls, database queries, data copied between modules, build and test time | Tokens spent, wall-clock time, files read | Caching, removing redundant hops, running independent work in parallel |
| Complexity | **B_cx** | Internal coordination: things that must agree with each other | Abstractions, cross-package imports, branches, configuration flags, shared types | Number of roles, handoffs, shared objects that several agents depend on | Fewer dependencies, no cycles in the wiring, deleting code |
| Leakage | **B_leak** | Loss across the boundary with the outside | Unvalidated input, unhandled errors, missing access rules, confusing UI, data loss on export | Information lost in a handoff, context lost between sessions, drift away from the rules | Validation, error handling, clear interfaces, writing things down |

**Keep the three apart.** They are different kinds of cost. Leakage is not "wasted throughput". A system can move a lot
of data with no leakage (a sealed internal pipeline), or move almost nothing and still leak badly (a form that accepts
any input). Fixing one does not fix another, although changing one does change how much the others are worth.

Where the three axes come from, and how sure that is:

- **MATHS.** Any flow on a network splits into a part that runs downhill from sources to sinks (the gradient part) and
  a part that circulates around loops (the cycle part). This is the standard Hodge decomposition of a graph. (If the network
  also has filled-in faces, the loop part splits further into a "curl" part and a "harmonic" part. Neither is the
  leakage axis.)
- **ASSUMPTION.** The third axis, loss across the edge of the system (leakage), is not part of that standard result.
  The theory adds it as a separate boundary term. That is a choice of the theory, not a theorem.
- **ASSUMPTION.** The claim that these three are the *only* costs of persistence (see section 4).

Use the split as a discipline even so: when you diagnose a cost, name which axis it is on.

**Find the bottleneck first.** At any time one budget limits a pattern more than the others. Call it the bottleneck
budget (the source text calls it H_min). Optimising a budget that is not the bottleneck wastes effort. A slow page whose
real problem is a confusing form (leakage) is not fixed by caching (throughput).

## 3. The survival test

Each budget has a **price**, written λ (lambda): how expensive one unit of that cost is right now. Prices change with
the setting. When the team is short of model credit, throughput is expensive. When One is about to ship to many
self-hosters, leakage (bugs that escape) is expensive.

The theory's central statement:

```
Sel(A) = CL(A) − λ_th·B_th(A) − λ_cx·B_cx(A) − λ_leak·B_leak(A)
```

**Sel(A)** is the net worth of pattern A: its coherence minus its costs, each cost weighted by its price. The theory
claims that **a pattern keeps existing only if Sel(A) ≥ 0.** For software and agent teams this is an ASSUMPTION used
as a decision test; it is not proven there. Patterns that sit exactly at zero are on the edge, the **frontier**.

The theory assumes that only the ratios between prices matter (B7-R): what decides how to spend is how expensive one
cost is compared with another, not the units you count them in.

**The balance point.** On the frontier, look for an option where the last unit spent on each budget buys the same
amount of coherence per unit of price. At such a point no cost-neutral shift of effort between budgets would help.
There is exactly one such point only if the costs are strictly convex. B1 assumes only convexity, so there may be
several equally good points, or a flat stretch of them.
In practice: when you have one more unit of effort to spend, put it where it buys the most coherence per unit of price.

This is a test, not a calculation. You will rarely have numbers for CL or λ. Use it as a question you must answer in
words: "What does this change add? What does it cost on each of the three axes? At current prices, is it worth it?"

*For One:* a new setting in the ERP module adds a little coherence for a few users and adds complexity for every
future change. If no one uses it, it fails the test. Kill it.

*For the team:* splitting a task across three helper agents adds speed and frees the parent's context; it costs tokens
and adds handoffs. Below a certain size it fails the test (rule SA-2).

## 4. Starting assumptions

The theory starts from ten assumptions (priors A1 to A10) and seven working axioms derived from them (B1 to B7-R).
They are not proven. Each comes with what would show it false. Rule entries in `FORMULAS.md` cite them by id.

| Id | Assumption | It would be false if |
|---|---|---|
| A1 | Patterns are the basic things we reason about. | Nothing could ever be recognised again. |
| A2 | Some patterns persist. | Everything were pure noise. |
| A3 | A pattern exists relative to its surroundings. Coherence is measured against neighbours. | A perfectly isolated pattern had measurable coherence. |
| A4 | Disturbances are local. Ticks are disturbances. | Something acted instantly at a distance. |
| A5 | Some patterns survive more than others, and coherence predicts which. | Everything survived equally. |
| A6 | Persisting has a cost. | Something kept its identity with no constraint at all. |
| A7 | That cost has a finite limit. | Something endured unlimited disturbance. |
| A8 | The cost has more than one dimension. | One number captured every cost. |
| A9 | There are always disturbances you have not anticipated. | Something endured every disturbance indefinitely. |
| A10 | Survivors must keep adapting. | A static, suboptimal pattern lasted forever. |

**A9 matters most in daily work.** No product is complete. There is always another edge case, user type, platform
change or competitor move. So: ship imperfect work, improve it under real pressure, and never claim you are done.
In the theory's terms, a product with zero leakage could not be observed at all, because observing it is itself a
crossing of its boundary.

The axioms, in plain terms:

| Id | Axiom | Meaning for software and teams |
|---|---|---|
| B1 | Costs are well behaved (convex, bounded below, grow without limit far from good options). | Optimisation problems have answers. |
| B2 | Processing cannot create information. A cost after processing is at most the cost before. | Every handoff, summary or transformation can only lose detail, never add it. Pass raw evidence where it matters. |
| B3 | Adding an unused part does not reduce cost. | Feature creep. An unused feature adds complexity and buys nothing. |
| B4 | Independent parts have costs that add. | Split work along disjoint boundaries and you can reason about each part alone. |
| B5 | Renaming that changes nothing real changes no cost. | Formats and labels should be standard, so that relabelling is free. |
| B6 | Near a good option, cost rises with the square of the distance from it. | Small deviations are cheap; large ones get expensive fast. |
| B7-R | Only ratios of prices matter. | Absolute scales wash out. |

**Do not smuggle.** The theory tries not to assume what it later concludes. Do the same. Do not assume, without
evidence: that users want X (check), that a market or audience exists (look for real demand), that a technology works
(test it), that nobody has solved this already (search), or that adoption will follow from shipping (model the path).
If you find one of these in your reasoning unsupported, go back and find the evidence.

## 5. The six parts of a working system

The theory claims that any working system of reasonable size has six parts. That claim is an ASSUMPTION of the
theory, not something shown for software. We use the list as a PROVISIONAL working rule: a checklist the authors
found useful. When you analyse One, a module, a feature or the team itself, name all six. In the authors' experience,
a missing part is often where the trouble is.

| Part | What it is | In One | In the One team |
|---|---|---|---|
| **Scaffold** | The stable structure everything sits on. Each step across it costs some throughput. If it shifts under you, costs keep growing. | The monorepo layout, the toolchain, the database, the deploy path. | The repository, the agent CLI, `swarm/CLAUDE.md`, the handoff channel. |
| **Binder** | The single strongest pattern, the reason the rest holds together. If you cannot state it in one sentence, there is no binder. | "Anyone can run One for free." For a feature: the one thing that makes users come back to it. | Each role's charter opens with its binder. |
| **Loops** | Feedback cycles. They sense disturbances and carry information around at low cost. Each loop adds some complexity. | Error monitoring → fix → release → monitoring. User feedback → change → behaviour. | Test → fix → test. Author → reviewer → author. Notes updated after each session. |
| **Boundaries** | The interfaces with neighbours. Misalignment at a boundary is a cost. | Where One meets the user's existing tools: file formats, vocabulary, import and export. | Write-set boundaries between roles; the handoff file format. |
| **Editors** | Parts that detect misalignment between sub-parts and repair it. Needed wherever sub-parts exist. | Type checks, tests, access-rule checks, CI. | The reviewer role; release gates; the coordinator reading handoffs. |
| **Leakage** | Always above zero (A9). The goal is leakage low enough that Sel ≥ 0, not zero. | Bugs, churn, misunderstanding. | Lost context, misread handoffs, drift from the rules. |

**Editors must keep up.** If misalignment is produced faster than editors repair it, the sub-parts drift apart.
This is why the reviewer is a separate role and release gates are automatic (rules SA-2b, SW-11).

**Boundaries: align with your neighbour.** A part whose inputs and outputs match its neighbours' conventions has a cheap
boundary. One that makes its neighbours change pays at every crossing. For One: accept the file formats people already
use, use the words they already use, fit the rhythm of their week. For the team: every role uses the same handoff
schema, the same package conventions, the same contract types. Rule F-CT-8 and SA-5 say how this cost behaves at agent
boundaries: it grows with the number of shared things that do not match, weighted by how much depends on each.

**Keep parts independent.** The theory claims that at a good configuration each part's costs depend mainly on that
part, and that cross-dependencies carry an extra complexity cost. That is a claim resting on the assumptions; use it as a PROVISIONAL working
rule. Small couplings cost little; large ones cost a lot. For One: the CRM should not reach into ERP internals; both go through `packages/contract`.

## 6. Lenses

Any analysis looks at a system through a **lens**: a chosen scope, method and resolution. A lens is itself a pattern
with its own costs: time to run (throughput), its own complexity, and how much it misses at the edge of its scope
(leakage). Before you analyse anything, state your lens.

**Include the dominant neighbour.** The theory's argument: if you accept B6 (an ASSUMPTION), the cost of leaving a
neighbour out grows with the square of how strong it is, while the cost of including it grows only in proportion.
So past some crossover strength, including it is cheaper. Below that crossover, leaving a weak neighbour out can be
the cheaper lens. The dominant neighbour is the one most likely to be past the crossover, so include it. Tier: the
argument rests on an assumption; the advice is PROVISIONAL.

Example: analysing why a One module is slow while ignoring the one database query every page makes.

Lens levels:

| Level | Scope | Reliability |
|---|---|---|
| 0 | Excludes all neighbours | Little or no predictive power |
| 1 | Local only, no dominant neighbour | Fragile |
| 2 | Includes the dominant neighbour | Good for a medium horizon |
| 3 | All neighbours that exert real pressure | Captures competing pressures |
| 4 | Calibrated to the balance point | Best available |

**Default to level 3 for decisions. Give a delegated agent at least level-2 context.** A helper that does not know what
the module it is changing depends on will break that dependency.

## 7. Two speeds: sessions and references

An agent team has two kinds of thing that change at very different rates.

- **Fast:** working sessions. Every agent session, of every role, is fast. A context window loses what is not written
  down. Nearly everything in it is gone when the session ends.
- **Slow:** written references. Role notes and charters change over days; the shared rules, handbook, theory and tools
  change more rarely still.
- **The boundary layer:** briefs, returns, handoff files, state files. This is where fast evidence becomes slow change.

In the authors' records (one organisation), most of the team's failures sat at the boundary between the two speeds:
a session working from a stale reference, a lesson never written into a reference, or a reference that grew too large
to read. Rules SW-1 to SW-12 handle this.

## 8. Red lines

Never:

- Add a fourth cost axis on the spot. Decompose the cost first into throughput, complexity and leakage. If it still
  does not fit, file a surprise handoff that describes it. The three-axis claim is an assumption (section 2), and a
  cost that truly does not fit is evidence about it.
- Treat leakage as wasted throughput.
- Optimise a budget that is not the bottleneck.
- Assume demand without evidence.
- Skip naming the six parts when you analyse a system.
- Ship something whose binder you cannot state in one sentence.
- Hand over an intermediate result when the final artifact could be produced mechanically from it.
- Claim zero leakage.

Always:

- State your lens first.
- Find the bottleneck budget before optimising.
- Make predictions that could turn out false, and check them.
- Kill what fails the test.
- Give every feature a human surface and a surface agents can call (an API or tool), because agent use of business
  software is a disturbance you should expect and design for (A9, A10). Whether agents already use One is a demand
  claim: check it before you rely on it.
