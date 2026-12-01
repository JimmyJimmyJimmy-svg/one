# Helper measurements: when splitting work across sub-agents pays

The handbook `payload/seedling/team/handbook/splitting-work.md` and the `work-plan` size floor come from two
measurements. Both are small; treat the numbers as starting values to refit from your own logs, not as laws.

## Method

**Retrospective (no new spend).** Before any test, we fixed the questions and the scoring, then read our own logs of
earlier multi-agent work: 128 waves of parallel work, 490 parallel units in total. For each wave we counted the
shared objects the parallel units wrote (schemas, shared modules, config) and the integration problems found at the
join.

**Production deployment.** On a production deployment of this harness, during a test window, each test task was sent through the MCP endpoint, under three
helper settings (`/etc/box/harness.json` `arm`): `reference` (a registered plan whose unit briefs must be passed
verbatim), `prose` (a registered plan, briefs written freely) and `single` (helpers switched off). Width caps of 4
and 8 were compared on the same work. Each repetition started from the same role memory; outputs were collected into
blind bundles whose setting was recorded separately and revealed to the grader only after grading. Repetitions were
few: one per cell in the graded round, plus run metrics from a second round whose quality was not graded. Every helper launch was
recorded by the launch hook and recounted independently from the session logs.

## Results

| Finding | Evidence |
|---|---|
| A helper has a fixed cost even for a trivial job: about 25K tokens and about a minute. | production deployment, every cell |
| Coordinating helpers roughly doubled the parent's own token use. | production deployment |
| On small work (a single agent finished in about two minutes) splitting cost 2 to 4 times as much and was slower (about 2 minutes to about 3.5 at width 4). | production deployment |
| Width 4 to 8 on the same work: 44% more cost, no time gained. | production deployment |
| Splitting never reduced cost in any cell. | production deployment |
| Independent checking by a helper that did not build the work was the cheapest helper use and its value did not depend on task size. | production deployment |
| With equal quality, passing a separate reference document cost about 15% more than letting the parent write the shared core (schema, shared module) as code first. | production deployment, n=1 |
| Integration problems tracked the shared objects that parallel units wrote (3.3 times as many where units wrote shared objects; 27% versus 8% of waves). The number of parallel units did not. | retrospective |
| The plan + hook + log check accounted for every helper launch (6 of 6 on independent recount). | production deployment |

## Not established

- That splits above the size floor pay: every test task was small, so the floor (about 5 minutes per unit, 15 in
  total, in `harness_defaults.json`) is extrapolated from the overhead, not observed as a crossover.
- Verbatim reference versus written-out briefs, and blind versus premise-given checking (both arms caught the planted
  fault).
- Anything about running out of context: no task came near the context limit, which is where splitting should earn
  its keep on large builds. The dispatcher records parent context size and helper sizes per run
  (`logs/fanout.jsonl`) so this can be measured from real use.

One model, one harness, one deployment, small samples.
