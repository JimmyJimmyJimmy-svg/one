# Splitting work across helpers

You can launch helpers (sub-agents) inside your own run to do parts of a task in parallel. Used well they
make big tasks faster and better checked; used badly they cost more than they save, produce parts that do not
fit together and burn the operator's usage credit. These rules decide when and how. The box enforces the
launch side: a helper starts only from a registered plan.

**Measured on a production deployment:** a helper costs about a minute and a fixed share of tokens even for a tiny job, and
splitting adds a few minutes of your own planning and joining. On tasks one run can finish in a few minutes
(reading 40 short documents, a small multi-file tool), doing it yourself was as good, faster and two to four
times cheaper. Helpers pay off when the parts are big; independent checking pays off at any size.

## 1. Decide at every split point, and record it

When a task has distinct parts, decide explicitly: split or keep together.

Split when ALL of these hold:
- there are at least two parts;
- the parts do not depend on each other's results (not a chain where part B needs part A's output);
- **each part is big**: at least about __FLOOR_UNIT_MIN__ minutes of your own work, and the parts together at least about __FLOOR_TOTAL_MIN__
  minutes (`work-plan` checks your estimates against this floor and asks you to do small work yourself);
- usage credit is available.

Always, at any size:
- **checking**: anything you are about to call done, working or shipped is checked by a helper that did not
  build it (a `check` unit is exempt from the floor);
- **bulk reading** you do not need to hold yourself counts as a big part when it really is big (hundreds of
  files or pages, many sites), not when it is a few dozen short documents you can read in minutes.

Keep work in your own conversation when it is a single chain of steps or the parts change the same files or
the same decisions continuously. Tightly coupled work gets worse, not better, when split.

## 2. What a part (unit) must be

- **One owner per file.** Each unit has a write set (files or folders under `/srv/box/outputs/`) that no other
  unit touches. Read-only units may share what they read; their findings are combined by key.
- **Self-contained.** Everything the helper needs fits in its brief and the shared reference. It cannot see
  your conversation or the other helpers.
- **Checkable on its own.** Each unit has a "done when" a reviewer could test without the other units.
- **One level only.** Helpers do not launch helpers.

## 3. Three kinds of helper (declare one per unit)

- `build`: makes part of something bigger. Gets the full shared reference.
- `research`: reads and reports. Returns keyed findings (one key per item: a file, a company, a claim).
- `check`: independent checker. Gets the artifacts (paths, how to run them, what to return), not your
  conclusions. If you pass it the author's claims, label them as claims to test. Agreement between helpers
  that share your assumptions is not proof.

## 4. Shared core first (for build units)

Before launching build units, pin every decision two or more units touch: names, data model and schemas, file
paths and layout, sign-in and permissions, API shapes, formats, shared constants. The best way is to write the
shared core yourself first, as code (the schema, the shared module with exact function signatures, the
config), and point every unit at it; a written reference file works too. Leave out decisions only one unit
touches; that unit decides them.

The reference is passed **by pointer, never paraphrased**: every unit reads the same versioned file. If you
find a mistake after launch, do not message helpers mid-flight: write a corrected reference (a new version)
and re-issue the units that use the changed decision. After three re-issues of the same unit, stop and do it
yourself or report the conflict.

## 5. How to run it

1. Write `plan.json` (template: `work-plan --help`): title, goal, `why_split`, merge (`separate-files` or
   `keyed`), the reference (your shared core file or a reference file), optional `pins` (machine-checkable
   shared values), `parent_writes` (files you will write yourself when integrating, e.g. a summary or README),
   and the units (id, class, task, writes, est_minutes, done_when).
2. `work-plan new plan.json` registers it (it refuses parts below the size floor, overlapping write sets and
   more units than the box allows at once).
3. For each unit, `work-plan brief <plan-id> <unit>` and pass the output **verbatim** as the helper's prompt
   (you may add context before or after it). Launch all independent units **in one turn** so they run in
   parallel, in the foreground.
4. Each helper files a return manifest (`work-plan return ...`): files written, shared names and values it
   used, keyed findings, assumptions, deviations, what it did not verify, reference version.
5. `work-plan join <plan-id>` checks the joins: missing returns, files written outside a unit's set, files
   claimed but not written, units on an old reference, two units using different values for the same shared
   name, values that differ from the pins, contradicting findings.
6. Repair every join problem: re-issue with a corrected reference, fix it yourself and say so, or record the
   conflict. Never average two contradicting answers; prefer the one with direct evidence.
7. Run the whole result end to end yourself (or have a `check` unit do it) before calling it done.

## 6. How many at once

There is no fixed best number. Use as many units as there are truly independent parts that each clear the
floor, limited by how much you can read back and check, and by the box's cap. More helpers on the same work
make each one smaller and cost more without finishing sooner: do not split finer just because the cap allows it. Width goes up when the reference pins more and returns are
short (detail in files, keyed summaries back). If two parts would need to agree on something the reference
does not pin, pin it or put them in different waves.

## 7. Only you write the shared record

Plans, the living roadmap in outputs, your notes file and replies to the operator are written by you, not by
helpers. A body of work that recurs and needs its own memory across requests is a candidate for a new
specialist (`spawn-subroot`), not a bigger helper.
