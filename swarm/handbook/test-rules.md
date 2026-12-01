# Test rules

Every rule here comes from a test that passed while the product was broken, or failed while it worked. The reason is
given with each rule; keep the reason when you apply it to a case the rule does not name.

## Always

- `pnpm typecheck` at 0 errors (it also runs the module boundary gate and the contract freeze check), `pnpm test`
  green, and the end-to-end specs for every flow you touched. The tree must typecheck before any snapshot.
- A green suite is necessary, not sufficient. An independent user-level check is still required before a done claim
  (shared rules section 7) [SA-2b].
- Rules that people asked for (layout, behaviour, wording) become tests, not notes [SW-11]. A past failure: users saw
  two navigation columns at once; five screenshot reviews never flagged it, and a test that counts the shell's
  navigation columns caught it on the first run.

## Fixtures and data

**T-1 Read relative to your own trigger.** Specs that reuse a shared fixture (the demo workspace, a demo
conversation) read relative to what they just did (the newest page, or everything after their trigger's sequence
number), never an absolute page or offset: fixtures grow across runs. A past failure: a live agent spec read the
oldest 50 messages of a conversation that had grown to 56, and reported a working agent as "no reply".

**T-2 Own your data.** Each spec creates its own workspaces with a recognisable prefix (`e2e-`, a checker's own
prefix), and cleans up what it created. Specs never write into the demo workspace except into objects that already
exist for that purpose, and delete what they add. Past failures: a spec left a private channel and a contact in the
demo workspace on every run, and its first contact made the demo seed skip ("already has contacts"), so the demo
was never seeded. Test workspaces that are never pruned keep their scheduled jobs alive; enough of them outran the
job runner and made real workspaces' background work 30 minutes late. Prune old test workspaces on a schedule
(export first; never the demo).

**T-3 Pick fixtures by name, not position.** "The first agent", "the first contact" changes when someone adds one.

## Assertions

**T-4 Assert what landed, not that the call returned.** Check the record, the field values, the counts per kind,
the email in the delivery log; never only the HTTP status or "the job finished". Past failures: an import test with
an empty field mapping passed with no fields flowing; a sync reported "ok" on a fresh workspace while zero invoices,
bills and payments landed.

**T-5 Make the assertion able to fail** [F-CT-15]. Before asserting "now it is there", assert "it is not there yet"
on the same observable. A check that would pass on an empty or unchanged database tests nothing. A past failure: the
first draft of a cross-module flow test matched field names only and passed while amounts were zero.

**T-6 Undo, teardown and delete get their own assertions**, on data the test itself created and did not touch
otherwise: count before, act, count after, and check that nothing else went with it.

**T-21 A new regression test must fail on the old code.** Before you trust a test written for a bug, run it on the
code without the fix (stash the fix, or check out the previous commit) and watch it fail for the right reason, then
pass with the fix. A test that passes on both proves nothing about the bug [F-CT-15].

## Runner hygiene

**T-7 One output folder per run.** Give every Playwright run its own `--output` (the config reads a per-run
variable). A shared results folder is wiped by any concurrent run and produces false "file not found" failures; two
runs started in the same second also collide on trace files.

**T-8 Never statically import a file across test roots.** A core spec that statically imports a module's e2e helper,
or two specs that import the same script by different relative paths, makes Playwright fail to load the whole run
before any test starts. Inline small helpers; load shared scripts with `await import()` inside the test.

**T-9 Run module specs through the dev-slot tool**, a few at a time: a full-module dev server grows past the
watchdog's memory limit after a handful of tests. Give screenshot captures their own slot. Point the test at the
slot's port, not the default one.

**T-10 Kill by PID.** Never `pkill -f <pattern>`: it has killed sibling captures and the killer's own shell.

## Timing and speed

**T-11 Measure in the page.** Budgets of about 100 ms (click feedback, optimistic updates) are measured inside the
page (`performance.now()` at the event against the DOM change, listener in the capture phase), never with the test
runner's clock, which adds 80-200 ms of round trips.

**T-12 Wait for the save.** Before a reload, wait until an optimistic control has finished saving (control enabled
again); otherwise the test reloads the old value and fails a working feature.

**T-13 Poll, do not sleep.** Waiting for an asynchronous result (an AI reply, a job) polls for the expected text with a
timeout, and reports the time it took. A fixed sleep gives neither a pass you can trust nor a number.

**T-14 One rerun on a cold cache.** A speed spec run right after a deploy may miss a budget by a few percent; rerun
once. A second miss is a regression: hand it to the owning role with both numbers.

**T-15 Speed budgets are specs.** Page, panel, switch and delivery budgets live in the perf specs and run against
staging. Report medians of five, plus all five values.

## Databases and migrations

**T-16 Isolation and hardening are tests.** `pnpm test:isolation` and the migration runner's hardening self-test run
on every change that touches tables (`database-hardening.md`).

**T-17 Unit tests run on the live tree just before a snapshot.** A fresh failure in a module that has not announced
it is done means it is mid-change: take that module from the last served snapshot instead (`deploy-and-snapshots.md`).

## AI, providers and mocks

**T-18 AI in tests runs inside a test run.** Suites open a test run (global setup) so AI usage is marked as test and
capped at the test share. Without a live flag the AI path fails as "not configured" and spends nothing. Live AI checks
only for tests about the AI, and never during the maintainer's own review session.

**T-19 Mocks must reject bad input.** Use faithful mocks (the provider's published mock server or spec-driven mock,
pinned by version and hash). Prove each mock rejects a malformed request (mutate one field; exactly one contract test
should fail). Write down what the mock does not check.

**T-20 Mock evidence is not provider evidence.** A green run against a mock or test host shows One's side works. Say
so, and keep a list of what still needs a real sandbox account.

## Checkers' own safety

- A checker reading configuration lists variable names only; values are loaded by the tool that needs them.
- A checker that saw a secret says so (redacted) so it can be rotated.
