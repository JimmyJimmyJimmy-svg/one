# The theory behind the One team's rules

This folder holds the theory that the One team's rules cite. It is short on purpose. It covers only what you need to
run the team that builds and maintains One. It is not a research text.

## What this is

The team's rules (in `swarm/CLAUDE.md`, the handbook and each role charter) often end with a reason in brackets, such
as `[F-CT-12]` or `[SA-2]`. Those ids point here:

| File | What it holds |
|---|---|
| `COHERENCE.md` | The ideas: patterns, disturbances, the three costs, the survival test, the six parts of a working system, lenses. Applied to software and to agent teams, with One examples. |
| `FORMULAS.md` | Every rule id the team cites: F-CT-1..16, F-DRIFT-1..5, SA-1..12, SW-1..12. What triggers each one and what to do. |
| `WHEN_TO_CITE.md` | Which ids to check at which moment of the work (session start, handoff, split, done claim, and so on). |
| `GLOSSARY.md` | Every term and symbol, defined once. |

## Why an agent team carries theory

An agent works from what is in its context. A rule with no reason attached is easy to drop when a recent message
pushes the other way. A rule that says why it exists is easier to apply to a case the rule did not foresee, and easier
to challenge when it is wrong.

The theory gives every rule the same small set of reasons. "Verify before you claim it shipped" and "split work only
when the pieces are big enough" look unrelated. Both follow from one test: keep a change only if what it adds is worth
more than what it costs, with the costs counted on three separate axes. When agents share that test, their decisions
stay consistent across roles and sessions.

We do not know yet how much the theory itself improves an agent team's results compared with the same rules stated
without it. We ship it because the rules were written with it, and an agent that knows the reason applies a rule better
than one that only knows the words. If you measure otherwise on your team, tell us.

## How roles use it

1. **Cite the rule you are applying.** Handoff files carry a `citations` list. Each entry names a rule id and says how it
   applied, for example `"F-CT-12: ran the test suite, 0 failures, log in reports/crm-123.txt"`. A citation is to a
   public id or a handbook page, never to a private file.
2. **Check the event table.** At each moment listed in `WHEN_TO_CITE.md`, read the listed ids before the next action.
3. **Use the vocabulary when you reason, not when you write for users.** The theory's terms belong in team files
   (`swarm/`, agent docs). They never appear in One's code, user interface, or user docs. There, write plain
   professional language.
4. **If you cannot map a decision to a rule id in about ten seconds, stop.** Re-read `COHERENCE.md` sections 1 to 3 and
   the relevant rules. Then continue.

## How sure we are: tiers

Not everything here has the same standing. Each rule in `FORMULAS.md` carries one of these labels.

| Tier | Meaning |
|---|---|
| **MATHS** | A standard mathematical fact with a known proof. Example: a quantity defined as "value at B minus value at A" sums to zero around any closed loop. Few items are at this tier. |
| **ASSUMPTION** | A starting point of the theory (the priors and axioms in `COHERENCE.md`), or a claim of the theory that rests on one. Not proven. The priors and axioms each come with what would show them false. |
| **PRELIMINARY** | A rule from one session or one case. Use with care. |
| **PROVISIONAL** (working rule) | A rule the authors used and found useful while running agent teams, backed by the theory and by their own records. Not tested on other teams. Most rules here are at this tier. "Working rule" and "PROVISIONAL" name the same tier. |
| **VALIDATED** | A rule with three or more independent inputs, at least one decorrelated, that holds in more than one setting (SW-3, F-CT-2). No rule here has reached it. |
| **CONVENTION** | A chosen starting value (a number, a threshold) with no derivation behind it. Change it when your own data say so. |

These tier words are for rules and claims in the theory. Role notes record evidence with different words:
`seen-once`, `repeated`, `confirmed` (see `GLOSSARY.md`). Do not mix the two.

Three honest limits apply to everything here:

- The theory was developed and used inside one organisation, mostly with one family of models. One organisation is one
  case. A rule that held there may not hold for you.
- The theory says its three costs are the only three. That is a claim of the theory, not a result proven for software
  or for agent teams. Only two of the three (downhill and around loops) come from standard maths; the third
  (leakage across the boundary) is an assumption. Treat the three-way split as a bookkeeping discipline that keeps different costs from being
  confused. It is useful even if the claim behind it is wrong.
- No rule here guarantees a good outcome. The rules are there to make certain known mistakes less likely.

## What was left out

The full theory goes further: it derives results in physics from the same starting points. None of that is here. It is
not needed to run the One team, and it is outside what this release can support. Rules that only make sense for
research programmes we do not ship are kept by id with a note, so the numbering stays stable.
