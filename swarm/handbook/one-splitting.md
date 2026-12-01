# Splitting work across helpers (One team)

A role may start helper sessions inside its own run to do parts of a task in parallel. Used well they make big
tasks faster and better checked; used badly they cost more than they save and produce parts that do not fit
together. The rules are SA-1 to SA-12 in `$ONE_TEAM/theory/FORMULAS.md`; this page says how they apply to One.

## When to split

- Split only when there are at least two parts, the parts do not wait on each other's results, and each part is
  big (several minutes of your own work at least, and the whole split clearly longer than that). Small work is
  cheaper and as good done yourself [SA-2].
- Also split when one session would have to hold far more than it needs (bulk reading of hundreds of files or pages
  you do not need to keep) [SA-2].
- Always, at any size: anything you will call done is checked by a separate session that did not build it [SA-2b].
- Do not split finer because you can: more parallel sessions on small parts cost more and did not finish sooner
  [SA-6].

## The plan record

Before launching helpers, write a plan file in `$ONE_WORK/plans/<your-role>/<UTC>_<slug>.md`: why you split, each
unit's write set and size estimate, what "done" means for each unit, and how you will join the results. Afterwards,
append what each helper actually cost (time, and tokens if your CLI reports them) next to its estimate. The plan
record is what lets anyone see later whether splitting paid [SA-12]. Plans never go next to your notes or anywhere
in `$ONE_TEAM`.

## What a unit must be

- **One owner per file.** Each unit has a write set no other unit touches, inside your own write set (shared rules
  section 2). Read-only units may share what they read; combine their findings by key [SA-1].
- **Self-contained and checkable alone.** Everything the helper needs is in its brief and the shared reference;
  each unit has a "done when" a checker could test without the others.
- **One level only.** Helpers do not start helpers [SA-10].
- **Short returns.** A helper returns a short summary and a list of files; detail stays on disk [SA-8].

## What is specific to One

- **The contract is the shared core** for module work. Units that touch the same event, type or table wait until its
  owner has written it; then they point at the file and version, never a paraphrase [SA-4].
- **Write sets follow package boundaries.** A unit inside a module writes only inside that module's package; a unit
  never needs a file another unit writes. If it does, they are one unit.
- **No mid-flight steering.** If a brief was wrong, write a corrected version and re-issue the affected units [SA-7].
- **Dev servers are a shared, scarce resource.** Units that need a running app queue for the dev slot
  (`$ONE_TEAM/tools/devslot/`); do not give each unit its own server. Captures get their own slot.
- **Checks can run in parallel** on one frozen snapshot if each uses its own workspace prefix: a function check and a
  design check of the same area took about 40 minutes together instead of 65 one after the other.
- **Join check.** After the units return, check the seams yourself: shared names, types and files line up, and
  every unit's "done when" holds [SA-8].
- **Helpers die when your turn ends** in a headless run. Wait for them in the foreground; never end the turn "to
  check back later". Brief helpers to poll in the foreground too.
- **Never kill by pattern.** A helper that ran `pkill -f` on a shared spec name killed four sibling captures. Each
  helper stops only processes it started, by PID.
