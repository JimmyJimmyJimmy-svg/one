# When to check which rule

At each moment below, read the listed ids in `FORMULAS.md` before your next action, and cite the ones you applied in
the handoff's `citations` field. The ids are fixed; the moments are the One team's.

| Moment | Check | The question to answer |
|---|---|---|
| Session start (fresh or resumed) | F-CT-1, F-CT-5, F-CT-12, F-DRIFT-1 | What setting am I in? Is this session's work worth its cost? What is actually true now (git status, open handoffs, running services)? Does anything contradict what I was told? |
| Reading inbound handoffs | F-DRIFT-2, F-DRIFT-1, SW-4 | Does what the handoff refers to still exist? Does it contradict anything? Is any surprise handoff still open and untriaged? |
| Writing a handoff file | F-DRIFT-3, F-DRIFT-5, plus the id for each claim | Did I cite the rules I applied? Did I fill `anti_binder`? |
| Briefing another role, a helper or the reviewer | F-CT-7, F-CT-6, F-CT-14 | Did I frame the question without giving my answer? Does the brief include what the work depends on? Did I point to what already exists? |
| Deciding whether to split work | SA-1, SA-2, SA-6, SA-12 | Are the units disjoint? Is each big enough, or is my context the reason? How many units really pass? Did I write the plan record? |
| Before launching a wave | SA-3, SA-4, SW-2 | Is each helper declared decomposition or checker? Is the shared core written and frozen? |
| Merging helper returns | SA-8, SA-7, SA-9 | Do manifests agree on shared objects? Do actual writes match declared writes? Did I re-check blocking claims instead of trusting them? |
| Claiming done, shipped, merged or deployed | F-CT-4, F-CT-12, SA-2b, SA-9 | What did I check with a tool, just now? What is still open? Has the reviewer, as a separate session, checked anything a user will see? |
| Keep-or-kill decision on a feature, branch or approach | F-CT-5, F-CT-2, F-CT-3 | What does it add, what does it cost on each axis, and in how many settings did I measure that? |
| Diagnosing a problem or a cost | F-CT-3, F-CT-6 | Which axis is it: throughput, complexity or leakage? Is the dominant cause inside my lens? |
| Designing an interface (API, schema, file format, handoff field) | F-CT-8, SA-5, F-CT-10 | Does it match the neighbour's conventions? How many shared objects would not match? |
| Designing a metric, health check or test oracle | F-CT-15, F-CT-13 | Can it ever be non-zero? Does it vary with the outcome on real data? Does acting on it beat doing nothing? |
| Starting a method that is new to the team | F-CT-16, F-CT-14 | Is there an established standard or practice? Is there already code for this in the repository? |
| Concluding "no change needed" | F-CT-9 | Is that true against current issues, dependencies and usage? |
| A check fails or a gate blocks | F-CT-9, F-CT-5 | What must change? Is the work still worth doing, re-scoped? A failed gate starts new work; it does not end the task. |
| Something unexpected happens | F-CT-4, SW-4 | File it as a surprise handoff instead of absorbing it silently. |
| Contradiction between a memory, a note, a handoff and a check | F-DRIFT-1, F-CT-12 | Stop. Re-check with a tool. Then continue or abort. |
| Editing role notes, a charter or the shared rules | SW-3, SW-6, SW-7, SW-8, F-DRIFT-4 | What tier does this change have? Does the file still fit one reading? Is there one source? Did I keep the old version and say what would retract the change? |
| Adding a rule that must always hold | SW-11, F-DRIFT-4 | Which gate enforces it? |

If a decision cannot be mapped to one of these ids in about ten seconds, stop. Re-read `COHERENCE.md` sections 1 to 3
and the rules for the moment you are in. Then continue.

## Citation format

A citation names the id and says how it applied, briefly and checkably:

```json
"citations": [
  "F-CT-12: pnpm test in packages/erp, 214 passed, 0 failed, at commit 3f2a9c1",
  "SA-2b: reviewer session checked the invoice PDF layout; verdict in $ONE_WORK/reviews/<UTC>_invoice-pdf/",
  "F-CT-4: known gap: multi-currency rounding not covered by tests"
]
```

A bare list of ids with no "how" is not a citation.
