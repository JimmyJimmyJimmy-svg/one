# Rule ids

These are the ids the One team's rules cite. The ids are fixed: they match the source the rules were written from, so
a gap means an item that the One team does not use, not a renumbering. Terms are defined in `GLOSSARY.md`; the ideas
behind them are in `COHERENCE.md`; when to check each id is in `WHEN_TO_CITE.md`.

Each entry gives: the name, what it rests on, its tier (see `README.md`), when it fires, and what to do.

---

## Part 1. Core rules F-CT-1 to F-CT-16

These are PROVISIONAL (working rules) unless stated otherwise. They came from the theory and from the authors' experience running
agent teams. None has been tested on a team other than the authors'.

### F-CT-1 PATTERN-LOCALITY
Rests on: A3 (a pattern exists relative to its surroundings). Tier: PROVISIONAL.
**Fires on:** any claim that something "wins", "is best", "is optimal" or "works".
**Do:** name the setting (the scaffold) in which the claim holds. "The new importer is faster" means nothing until you
say: on which data, which database size, which hosting. A claim with no setting is a category error. Rewrite it with
the setting or drop it.

### F-CT-2 MECHANISM-CROSS
Rests on: A5. Tier: PROVISIONAL.
**Fires on:** any claim that something holds in general ("always", "in all modules", "for every self-hoster").
**Do:** count how many distinct settings you actually measured. One setting gives a PRELIMINARY claim only. Say so.
Agreement between several runs of the same model on the same input is close to one setting, not several (see SW-3).

### F-CT-3 HODGE-ORTHOGONALITY (keep the three costs apart)
Rests on: B4 and the three-way split of costs (COHERENCE.md §2). Tier: PROVISIONAL (working rule). Splitting a
network flow into a gradient (downhill) part and a cycle (around loops) part is MATHS. Treating leakage across the
boundary as a third, separate axis is an ASSUMPTION, and so is the claim that these three are all the costs.
**Fires on:** any diagnosis of a cost or a problem.
**Do:** say which of the three it is: throughput (B_th), complexity (B_cx), or leakage (B_leak). Do not merge them.
"The handoff lost the test command" is leakage, not throughput, even though it causes rework.

### F-CT-4 IRREDUCIBLE-OPENNESS
Rests on: A9. Tier: PROVISIONAL.
**Fires on:** any "done", "complete", "final", "fully tested", "deployed" claim.
**Do:** state what was checked and what is known to remain open. The goal is Sel ≥ 0 (worth more than it costs), never
zero leakage. Write "shipped; known gaps: X, Y" rather than "done".

### F-CT-5 SEL-GATE
Rests on: the survival test, Sel(A) = CL(A) − ⟨λ, B(A)⟩ ≥ 0. Tier: PROVISIONAL.
**Fires on:** every keep-or-kill decision and every go/no-go gate.
**Do:** write down what the thing adds and what it costs on each axis, at current prices. Keep it only if it is worth
its cost. When a gate is scored on several criteria, the default bar to proceed is a majority (3 of 5); that number is a
CONVENTION. Killing a feature, a branch or an approach that fails the test is a normal outcome, not a failure.

### F-CT-6 BINDER-INCLUSION
Rests on: lens theory (COHERENCE.md §6). Tier: PROVISIONAL.
**Fires on:** every analysis and every brief.
**Do:** make sure the scope includes the dominant pattern nearby. Default to a level-3 lens for decisions. A brief to
another agent must give at least level-2 context: what the work touches and the strongest thing it depends on. Where a
decision belongs to the human maintainer (spending, publishing, anything sent outside the box), the maintainer is the
dominant pattern: include them by asking, never by guessing their answer.

### F-CT-7 FUNCTORIALITY (frame the question, do not supply the answer)
Rests on: B2 (processing cannot create information). Tier: PROVISIONAL.
**Fires on:** every delegation to another role, helper or reviewer.
**Do:** give the goal, the constraints, the evidence and what has been ruled out. Do not give your conclusion as the
task. A brief that already contains the answer gets that answer back, and the delegate's own judgment is lost. This
matters most for the reviewer: give it the artifact, not your opinion of the artifact.

### F-CT-8 POLYCRYSTALLINE-τ (align boundaries with neighbours)
Rests on: COHERENCE.md §5, boundaries. Tier: PROVISIONAL; the cost form below is PRELIMINARY.
**Fires on:** every interface design: an API, a file format, a handoff schema, a package boundary, a UI convention.
**Do:** match the neighbour's conventions. Misalignment costs at every crossing.
The name comes from grain boundaries in metals, where the cost of a boundary grows with the square of the misalignment
angle. That formula does **not** carry over to software or agent teams: there is no angle. At these boundaries the cost
grows in proportion to the number of shared objects that do not match (field names, types, versions, conventions),
weighted by how much depends on each (see SA-5). Count the mismatches and remove them.

### F-CT-9 ADAPTATION-REQUIRED
Rests on: A10. Tier: PROVISIONAL.
**Fires on:** any "no change needed", "it works, leave it" conclusion.
**Do:** check the conclusion against current disturbances (open issues, dependency updates, new usage). A setup that
was right last month may now be suboptimal, and a static suboptimal setup does not last. "No change" is allowed, but
only with a reason that refers to current evidence.

### F-CT-10 LOCAL-ADDITIVITY
Rests on: B4. Tier: PROVISIONAL.
**Fires on:** every decision about modules, roles, or how to split work.
**Do:** split along disjoint parts. Parts that share nothing have costs that simply add, so each can be improved alone.
This is why each One role owns a disjoint set of paths.

### F-CT-11 (not used by the One team)
This id covers the order of steps in a research tool that is not part of this release. Kept so the numbering stays
stable.

### F-CT-12 SENSORY-GROUND-TRUTH
Tier: PROVISIONAL.
**Fires on:** any claim that something is running, landed, merged, deployed, passing or present.
**Do:** check it now with a tool (`ls`, `git log`, `ps`, the test runner, an HTTP request to the running service) before
you state it or act on it. Memory, notes and earlier messages are not evidence of the current state.

### F-CT-13 SELECTION-PRESSURE-ALIGNMENT (spend only where it matters to the task)
Rests on: A5–A8, B1, B3, B4, B7-R. Tier: the statement below is a claim with only a proof sketch, not a proven result.
The operational form is PROVISIONAL, checked by the authors on two research problems, not on software teams.
**Statement:** if spending more on a cost axis does not change how well a task is done, that axis has price zero for
that task. Machinery aimed at it cannot help.
**Fires on:** before building machinery aimed at one cost axis (a cache, a coordination layer, a new monitoring loop).
**Do:** in order, cheapest first:
1. Check the signal you plan to act on is not trivially zero or constant (F-CT-15).
2. Check on real data that it actually varies with the outcome you care about.
3. Check with a quick, simple test that acting on it does better than doing nothing.
Only if all three pass, build the machinery. Example: before adding a cache to the CRM list view, confirm the view is
slow for real users (1), that its slowness tracks the query you would cache (2), and that a rough cache in a dev slot
helps (3).

### F-CT-14 CANON-CONTINUITY (read what exists first)
Rests on: A10, F-CT-12. Tier: PROVISIONAL.
**Fires on:** every design proposal, new module, fix or experiment.
**Do:** search the repository, the handbook and role notes for an existing solution before writing a new one.
Rediscovering something already solved is leakage at the team's own memory boundary, and it repeats unless someone
reads first.

### F-CT-15 OBSERVABLE-NON-DEGENERACY (check a measure can say anything)
Rests on: a MATHS fact: a quantity defined as "value at B minus value at A", for a single value attached to each point,
always sums to zero around a closed loop. Tier: the fact is MATHS; the rule is PROVISIONAL.
**Fires on:** before you rely on any metric, health signal, test oracle or score.
**Do:**
- Check on real data that it is not zero, constant, or trivially fixed. If it never moves, it cannot tell you anything.
- If the measure is just the change of one quantity between two points ("value later minus value now", "price here
  minus price there"), it carries no information about loops or cycles. Do not build loop-aware or
  coordination-aware machinery on it; start from a simple throughput approach instead. This applies to targets and
  labels as well as to inputs.
- Write the measure out as a formula of what you actually record, and ask whether it reduces to that form. This takes
  minutes and has saved days.

### F-CT-16 LITERATURE-SCAFFOLD-INCLUSION (use established methods first)
Rests on: F-CT-9, F-CT-10. Tier: PROVISIONAL.
**Fires on:** before you design a method for a problem that is new to the team.
**Do:** look for an established method in the field first: a standard, an RFC, a well-known algorithm, a published
practice. Importing a working method is cheap; re-deriving one is expensive and usually worse. For One: OAuth and HTTP
standards for auth, accessibility guidelines for UI, the database's own documented access-control patterns for data
isolation. Cite the source you imported.

---

## Part 2. Drift guards F-DRIFT-1 to F-DRIFT-5

Drift is when an agent's working assumptions slide away from the rules or from reality. These guards catch it.
Tier: PROVISIONAL.

### F-DRIFT-1 CONTRADICTION-STOP
**Fires when:** a handoff contradicts what you remember, a check contradicts a claim, or a known failure pattern is
starting to repeat.
**Do:** stop. Re-read the relevant rule. Re-check the facts with a tool (F-CT-12). Then continue or abort. Do not pick
whichever version is more convenient.

### F-DRIFT-2 VERIFY-BEFORE-RECOMMEND
**Fires when:** you are about to act on a remembered file, process, flag, branch or handoff.
**Do:** confirm it exists now (`ls`, `grep`, `git`, `ps`) before you act or recommend. "I remember X" is not "X exists".

### F-DRIFT-3 CITATION-REQUIREMENT
**Fires when:** you write a handoff file or a brief for another agent.
**Do:** list the rule ids that apply and how, in the `citations` field. Example: `"F-CT-12: pnpm test passed in
packages/crm at commit abc123"`. A handoff without citations is malformed; the receiver may send it back.

### F-DRIFT-4 REINJECTION-ON-HIGH-P
**Fires when:** you change where the rules are loaded.
**Do:** keep the must-hold rules present at every place an agent reads them while working: the shared `swarm/CLAUDE.md`,
each role charter, the brief template, and automatic gates. Rules held only in memory get overridden by recent
messages. Removing any one of these sites is drift. Generate the copies from one source (SW-7), and enforce the
must-hold rules with gates (SW-11).

### F-DRIFT-5 ANTIBINDER-STATEMENT
**Fires when:** you write a handoff file.
**Do:** fill the `anti_binder` field: `{statement, why_rejected, resurrection_condition}`. Name the main alternative you
did not take, why you rejected it, and what evidence would make you revisit it. This keeps rejected options visible
so the next session does not take them by accident, or ignore them forever.

---

## Part 3. Splitting work across helpers SA-1 to SA-12

A **parent** is any session that hands part of its work to short-lived **helpers** (sub-agents) and then merges their
results. A **wave** is one round of helpers launched together. These rules decide when to split and how.

Tier: all PROVISIONAL. They come from the authors' records of several hundred helper launches and one
small controlled test, one model family, small samples. Numbers are CONVENTIONS: starting values to refit from your own
use. Measured in the authors' test: each helper costs about 25,000 tokens and about a minute even for a trivial task;
on small work, splitting cost two to four times as much and was slower; going from 4 to 8 helpers on the same work cost
44% more with no time gain. Splitting never reduced total cost. What those tests could not show is the benefit on large
work, which is the case splitting is meant for.

**SA-1 UNIT.** Units that run in parallel must have disjoint write sets, side effects included, or read disjoint scopes
and merge in an order-independent way. No unit may need another unit's output inside the same wave. Each unit has its
own acceptance check that it can run alone, and everything it needs fits in its brief. [B4]

**SA-2 GATE.** Splitting is a decision you justify, never a default (F-CT-5). Split build or research work only when
(i) each unit is worth roughly 5 minutes of single-agent work and the whole split is worth roughly 15 (CONVENTION; keep
both numbers in one config value and refit them), or (ii) one agent would otherwise have to hold more context than it
can work with: bulk reading the parent does not need to keep, or a long build. Trigger (ii) is reasoned, not yet
measured. Below both triggers, one agent does the work. You may override with a written reason. Splitting buys time and
parent context, not lower cost.

**SA-2b CHECKING IS EXEMPT.** An independent check by a separate session (the reviewer) is exempt from the SA-2 size
gate. In the authors' test it was the cheapest kind of helper, and its value did not depend on the size of the task.
It is required before any done or shipped claim on anything an outside person will see. [F-CT-12]

**SA-3 CLASS.** Declare each helper as either a *decomposition* unit (it gets the full shared core) or a *checker* (it
gets the artifacts, paths and return format; the author's claims are withheld or clearly labelled as claims). Whether a
checker should see the author's claims at all is an open question. [B2, B5, F-CT-7]

**SA-4 SHARED CORE FIRST.** For coupled work, the parent writes the shared core itself (schemas, shared module, function
signatures) before splitting, and passes it by path. It does not change during the wave (SW-2). Write a separate
reference document only when no such core can be written first. For One: put a new shared type in `packages/contract`
before CRM and ERP helpers start using it.

**SA-5 COUPLING FORM.** The cost of a boundary between agents is discrete and grows in proportion to the number of shared
objects whose versions or meanings do not match, weighted by how much depends on each. Two helpers writing the same
path is forbidden. The quadratic angle form of F-CT-8 does not apply. Tier: PRELIMINARY form. [Observed in the authors'
records: seam problems followed shared objects that siblings wrote, at about three times the rate of other waves.]

**SA-6 WIDTH.** The number of helpers is the number of units that pass the SA-2 gate, limited by how much the parent can
read back, and by machine resources and credit. Never split finer because a limit allows it. There is no fixed width.

**SA-7 NO MID-FLIGHT RELAY.** Helpers do not read each other's work during a wave. To correct something, the parent
issues a new version of the shared core and re-issues the affected units, then re-checks. After three re-issues,
escalate.

**SA-8 RETURN AND SEAM CHECK.** A helper returns a short summary plus a manifest: files written, claims made, shared
objects used, assumptions, deviations, what was not verified, and which version of the shared core it used. Large detail
goes to disk, referenced by path. Returns have a size budget, because the parent's read-back capacity is the first thing
to break as width grows. The parent compares manifests on shared objects, compares actual writes with declared writes,
re-checks claims that block the next step, never averages two contradicting claims, and fixes by re-issue or records
the disagreement. [F-CT-3, F-CT-12]

**SA-9 VERIFY.** Agreement between sessions of the same model is not proof. Checkers get the raw artifacts. For
high-stakes checks use a decorrelated checker: at minimum a different framing of the question; a different model where
available. [F-CT-2]

**SA-10 DEPTH.** One level. Helpers do not launch their own helpers.

**SA-11 SINGLE WRITER AND PROMOTION.** Shared rules, handoff files and state are written by the parent role only, never
by its helpers. A recurring helper task becomes a persistent role when what it needs must persist and change across
sessions (see SW-12).

**SA-12 ENFORCEMENT.** Before a wave, write a plan record: why you split and the size estimate per unit. Enforce with a
hook on the launch tool and a log check afterwards; self-report alone is not enough. Record tokens and time per helper,
totals, and estimate against actual, so the SA-2 numbers can be refit.

---

## Part 4. Team architecture SW-1 to SW-12

These rules describe a team as layers that change at different speeds (COHERENCE.md §7): fast working sessions (F),
the boundary layer of briefs, returns and handoff files (B), slow role-level references such as role notes and charters
(S1), and the slowest shared references: `swarm/CLAUDE.md`, the handbook, this theory, the tools (S2). S2 files change
only through the maintainer (a normal branch and review), never as a run-time write.

Tier: all PROVISIONAL, from one organisation. Where a rule rests on an established theory from another
field, that is noted. Constants are CONVENTIONS or not yet fitted.

**SW-1 STRATA.** Design and diagnose by layer (F, B, S1, S2), not by role rank. A coordinator's session is as fast and
forgetful as any other session; only what it writes down is slow.

**SW-2 FREEZE.** A fast unit must see its slow reference as fixed. The chance that the reference changes during the
unit's lifetime (lifetime × change rate) must be much smaller than one. Inside a wave the reference is frozen and
versioned (SA-4). [Imported: averaging theory for systems with fast and slow parts.]

**SW-3 AVERAGE.** Independent inputs raise how sure you can be of a claim; they set its tier, they do not decide
whether it may be written. Effective number of inputs: `N_eff = n / (1 + (n − 1)·ρ)`, where n is the number of inputs
and ρ the correlation between them. Inputs from the same model are highly correlated, so they add little. Record for
every change to a slow reference how many inputs it rests on and whether any was decorrelated (a different framing or
model). One session gives PRELIMINARY. Several same-model inputs give PROVISIONAL at most. Three or more, at least one
decorrelated, make a claim eligible for VALIDATED, if it also meets F-CT-2. Nothing is blocked for lack of inputs; it is
labelled. [Imported: the survey-statistics design effect.]

**SW-4 INTEGRATE.** Surprise handoffs must be dealt with at least as fast as they arrive. Triage the surprise handoffs on a
fixed schedule. A growing backlog of unread surprise handoffs means the team has stopped adapting. [A9, A10; imported: queue
stability.]

**SW-5 TICK WINDOW.** A slow reference should be revised no more often than the longest piece of work that reads it
(and only after enough new evidence has arrived), and no less often than its tolerable drift allows. Count ticks in
events, such as releases or review rounds, not only in clock time. Constants not fitted.

**SW-6 READABLE.** A slow reference must fit in one session's reading capacity. When a reference grows too big,
consolidate it. For shared rules, the handbook and theory (changed only through the maintainer, SW-8), consolidating
may remove text as well as add it, and may split a file into context-sized parts with a generated index. Role
`NOTES.md` files are append-only: consolidate them by appending a dated summary entry that says which entries are
still in force, and never rewrite or delete an entry. A reader can then start from the latest summary. [A7]

**SW-7 ONE SOURCE.** Rules that are copied into several working contexts are generated from one source. There must be
one version, not several that drift apart.

**SW-8 SLOW-CHANGE GATE.** A change to a slow reference follows this path: finding → surprise or handoff → triage →
tier label (SW-3) → single writer → new version with what would retract it, keeping the old version → a check that the
reference still matches reality → regeneration of copies (SW-7). Additions consistent with the current rules can go
fast. Changes that contradict them should be weighed over at least two revision cycles. Long-running sessions may be
working from an older version; know which one.

**SW-9 BOUNDARY LAYER.** Append-only channels (handoff folders, surprise files) can have many writers, because new files
do not conflict. Edits to rules cannot, and have one writer. What a boundary can lose is limited by the size of what
crosses it (B2), so keep returns compact and put detail on disk. Channels need upkeep (pruning old files, tracking which
requests got replies) or they stop being useful as sensors.

**SW-10 SENSE.** Check each layer at least twice as often as its fastest harmful drift. Every automatic check needs its
own liveness check run by something else. A layer nobody samples is only found broken by chance. [Imported: sampling
theory.]

**SW-11 GATES, NOT TEXT.** A rule that must hold is enforced by an automatic gate (a check script, a CI step, a hook).
In the authors' records (one organisation), every recurring failure they traced got past the written rule and was
stopped only by a gate.

**SW-12 PROMOTE.** A recurring helper task becomes a persistent role through a deliberate switch, with some resistance to
switching back and forth. The deciding factor is how much of the state it needs must persist across sessions. A new
role needs its own loop, binder, boundaries (handoff folders) and editors. No universal threshold.

---

## Not used by the One team

The source also has rules for multi-target model training and research-specific procedures. They do not apply to
maintaining One and are not included. The only gap in the id ranges above is F-CT-11.
