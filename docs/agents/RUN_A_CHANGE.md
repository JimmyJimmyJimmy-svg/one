# Run one change end to end

This page walks through one small change from your request to your merge, with every command and every file the
team writes. The change: **add an optional "Pronouns" field to CRM contacts.** It stays inside one module, so it
needs no wave and no contract change: one role builds it, one reviewer checks it
([HOW_THE_SWARM_WORKS.md](HOW_THE_SWARM_WORKS.md#waves-and-the-frozen-contract)).

The run mode is **standalone**: you start each role with an agent CLI in your checkout, by hand or through the wake
gate ([HARNESS_SETUP.md](HARNESS_SETUP.md)). Times in the examples are invented; real files take their time from the
clock.

```
you ──request──> coordinator ──handoff──> crm ── builds on a branch, runs the gates
                     │                     └──review-request──> coordinator
                     ├──request + BRIEF.md──> reviewer (a fresh session) ── REPORT.md, verdicts.json, RESULT.json
                     └──result──> you ── read diff, gates, report ── merge
```

## 0. Once per checkout

You need One running locally first (`docs/developer/LOCAL_DEV.md`: Postgres, `.env.local`, `pnpm install`,
`pnpm db:migrate`, `pnpm dev`), and one agent CLI signed in ([HARNESS_SETUP.md](HARNESS_SETUP.md#keys)).

```bash
export ONE_REPO=~/one                 # your fork checkout
export ONE_TEAM=$ONE_REPO/swarm       # the team's static files (default)
export ONE_WORK=$ONE_REPO/.one-team   # run-time state (default)
mkdir -p "$ONE_WORK/walls"
cd "$ONE_REPO" && git check-ignore -q .one-team && echo "run-time state is ignored by git"
```

Define the `write_handoff` shell function from [COORDINATION.md](COORDINATION.md#writing-a-handoff-by-hand); it
writes a valid handoff file atomically with the time taken from the clock.

Work happens on a branch. One checkout has one branch at a time, so create it before the team starts and do not
switch branches while a role is running:

```bash
cd "$ONE_REPO" && git switch -c crm/contact-pronouns
```

## 1. You file the request

Write the body (payload, citations, anti-binder) and let `write_handoff` add the envelope:

```bash
cat > /tmp/req.json <<'EOF'
{
  "payload": {
    "summary": "Add an optional Pronouns field to CRM contacts: shown and editable on the contact page, importable from CSV.",
    "in_reply_to": null,
    "detail": "Free text, at most 40 characters, never required, never used to match or deduplicate contacts. Branch: crm/contact-pronouns.",
    "done_when": "Typecheck, unit tests and the CRM records e2e spec pass; an independent review says PASS or PASS WITH FIXES."
  },
  "citations": ["F-CT-6: the maintainer decides scope; the team asks before widening it"],
  "anti_binder": {
    "statement": "A fixed list of pronoun options.",
    "why_rejected": "A list never covers everyone and needs a migration for every addition.",
    "resurrection_condition": "Reports or filters need grouped values."
  }
}
EOF
write_handoff maintainer coordinator request REQUEST_CONTACT_PRONOUNS /tmp/req.json
# -> $ONE_WORK/walls/maintainer-to-coordinator/2026-05-04T09-00-00Z_REQUEST_CONTACT_PRONOUNS.json
```

`citations` and `anti_binder` are part of every handoff ([COORDINATION.md](COORDINATION.md#schema)): the rule ids
the sender relies on, and the main alternative it rejected, so the next reader sees the decision instead of
re-deriving it. Rule ids are defined in [`swarm/theory/FORMULAS.md`](../../swarm/theory/FORMULAS.md).

## 2. The coordinator wakes

Either start it yourself ([HARNESS_SETUP.md](HARNESS_SETUP.md#start-a-role-by-hand)), or let the wake gate do it.
The gate only takes files at least `WAKE_SETTLE_MIN` minutes old (default 2), so their writer has finished:

```bash
cd "$ONE_REPO"
swarm/tools/wake-gate/wake_gate.sh --dry-run
# would wake coordinator for 1 file(s): walls/maintainer-to-coordinator/2026-05-04T09-00-00Z_REQUEST_CONTACT_PRONOUNS.json

WAKE_DISPATCH='"$ONE_TEAM/tools/run-role/run-role.sh" "$ROLE" "$TASK" --cli claude' swarm/tools/wake-gate/wake_gate.sh --once-role coordinator
```

The gate starts the role's CLI in `swarm/roles/coordinator/` with `ROLE`, `TASK`, `ONE_REPO`, `ONE_TEAM` and
`ONE_WORK` in its environment. The gate's output goes to `$ONE_WORK/wake-gate/coordinator.out`; the CLI's own log to
`$ONE_WORK/runs/coordinator/`. On a timer, every
later step wakes the next role the same way (requests and results both wake their addressee); by hand, you start each role yourself.

## 3. The coordinator plans

The coordinator writes no product code. For this request it decides: one module, no contract change, so no wave and
no split; `crm` owns every file involved (ownership table: [`swarm/CLAUDE.md`](../../swarm/CLAUDE.md), section 2).
It appends to `$ONE_WORK/program/DECISIONS.md`:

```
2026-05-04 Contact pronouns: CRM-only change, no contract change, no wave, one role. PRELIMINARY.
2026-05-04 Field shown on the contact page and in CSV import; not in search or CSV export. NEEDS MAINTAINER CONFIRMATION.
```

and sends the work to `crm` (`$ONE_WORK/walls/coordinator-to-crm/2026-05-04T09-06-10Z_BUILD_CONTACT_PRONOUNS.json`):

```json
{
  "id": "coordinator-to-crm::2026-05-04T09-06-10Z::BUILD_CONTACT_PRONOUNS",
  "from": "coordinator",
  "to": "crm",
  "type": "handoff",
  "status": "PENDING",
  "created_at": "2026-05-04T09:06:10Z",
  "payload": {
    "summary": "Add optional contact field 'pronouns' (text, max 40) on branch crm/contact-pronouns.",
    "in_reply_to": "2026-05-04T09-00-00Z_REQUEST_CONTACT_PRONOUNS.json",
    "goal": "Users can record a contact's pronouns on the contact page and import them from CSV.",
    "may_write": "packages/crm/** only",
    "constraints": ["Never required; never a match or dedupe key", "No contract change", "Tell integrations the field shape before shipping (seam: importable record type)"],
    "done_when": "CRM charter, Definition of done; then file a review request",
    "return_to": "coordinator"
  },
  "citations": ["SA-1: one owner, crm, for every file", "SA-2: below the split floor, no helpers", "F-CT-7: goal and limits given, design left to crm"],
  "anti_binder": {
    "statement": "Add the field through a contract change so every module sees it.",
    "why_rejected": "No other module needs it; a contract change would force a wave for a one-module field.",
    "resurrection_condition": "Another module needs contact pronouns."
  }
}
```

## 4. The CRM role builds

`crm` reads the shared rules, its charter and its notes, then the handoff (it never edits it; it answers later by
naming it in its own result). It reads before it builds [F-CT-14]: an existing optional text field,
`telegram_username`, already passes through every layer, so the new field follows it:

```bash
cd "$ONE_REPO" && grep -rln telegram_username packages/crm/src
```

That lists the domain field list, the record-type server code, the record handlers, the CSV import, the import
mapping labels and the contact form. The core of the change:

**Test first.** A new test must fail on the old code before it passes on the new code (test rule T-21 in
[`swarm/handbook/test-rules.md`](../../swarm/handbook/test-rules.md)).
`packages/crm/src/domain/__tests__/contact-pronouns.test.ts`:

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONTACT_FIELDS } from "../records.ts";

test("contact pronouns: optional text field, importable by alias, never a match key", () => {
  const f = CONTACT_FIELDS.find((x) => x.key === "pronouns");
  assert.ok(f, "pronouns is a contact field");
  assert.equal(f.type, "string");
  assert.notEqual(f.required, true);
  assert.notEqual(f.matchKey, true, "pronouns never identifies a contact");
  assert.ok(f.aliases?.includes("pronoun"));
});
```

```bash
node --test --experimental-strip-types packages/crm/src/domain/__tests__/contact-pronouns.test.ts   # fails: no such field yet
```

**Migration.** The next free number in `packages/crm/migrations/`. Applied files are immutable, so this is a new
file. `packages/crm/migrations/0015_contact_pronouns.sql`:

```sql
-- Optional pronouns on contacts: free text, at most 40 characters, never used for matching.
alter table one_crm.contacts add column if not exists pronouns text;
alter table one_crm.contacts drop constraint if exists contacts_pronouns_len;
alter table one_crm.contacts add constraint contacts_pronouns_len check (pronouns is null or char_length(pronouns) <= 40);
```

No new table, so no `one.harden(...)` call; a new table would need one in the same file
([`swarm/handbook/database-hardening.md`](../../swarm/handbook/database-hardening.md)).

**Field definition** in `packages/crm/src/domain/records.ts`, after the `telegram_username` line of `CONTACT_FIELDS`:

```ts
  { key: "pronouns", label: "Pronouns", type: "string", aliases: ["pronoun"] },
```

Then the same additions `telegram_username` has in the other files the grep listed: the column in the insert and
update statements and the row mapping, a 40-character limit in the record-type text list, the CSV column and
alias, and a `<Field label="Pronouns">` input on the contact form.

**The seam.** The importable record type is read by the `integrations` role. Before shipping, `crm` tells it the
exact shape and ends its run; the answer is a `result` addressed to `crm`, which wakes it again. That exchange is the worked example in
[COORDINATION.md](COORDINATION.md#worked-example-a-field-that-crosses-a-seam).

**Gates, in the checkout.** Apply only CRM's own pending migration, never a bare run that would apply other roles'
half-written files:

```bash
cd "$ONE_REPO"
pnpm db:migrate --only crm          # lints first; refuses protected databases
pnpm typecheck                      # tsc + module boundary + frozen contract; 0 errors
pnpm test                           # the new test now passes, with all the others
$ONE_TEAM/tools/devslot/devslot.sh crm -- sh -c 'ONE_E2E_URL=$DEVSLOT_URL npx playwright test packages/crm/e2e/records.spec.ts --workers=1'
```

`devslot.sh` queues for a dev-server slot, starts the CRM dev server, runs the command against it and stops it
([`swarm/tools/devslot/README.md`](../../swarm/tools/devslot/README.md)). If the contact-form flow has no e2e
coverage yet, `crm` adds a step to its own spec. What each gate checks: [GATES.md](GATES.md).

**Commit on the branch**, only its own paths:

```bash
git add packages/crm && git commit -m "crm: optional pronouns field on contacts" -- packages/crm
git rev-parse --short HEAD          # 3f2a9c1: the build the reviewer will pin
```

**Ask for a review** (`$ONE_WORK/walls/crm-to-coordinator/2026-05-04T11-58-30Z_review-request.json`):

```json
{
  "id": "crm-to-coordinator::2026-05-04T11-58-30Z::review-request",
  "from": "crm",
  "to": "coordinator",
  "type": "request",
  "status": "PENDING",
  "created_at": "2026-05-04T11:58:30Z",
  "payload": {
    "summary": "Review request: contact pronouns field, commit 3f2a9c1 on crm/contact-pronouns.",
    "in_reply_to": "2026-05-04T09-06-10Z_BUILD_CONTACT_PRONOUNS.json",
    "what": "packages/crm: migration 0015, CONTACT_FIELDS, record handlers, CSV import, contact form",
    "build": "commit 3f2a9c1 is checked out in $ONE_REPO; $ONE_TEAM/tools/devslot/devslot.sh crm -- <your command>",
    "claims": ["typecheck 0 errors", "pnpm test green incl. contact-pronouns.test.ts", "records.spec.ts green at desktop", "integrations confirmed no connector change"],
    "handbook": ["review-adversarial.md", "review-design-pro.md (one new form field)"],
    "not_verified": ["@mobile run of records.spec.ts"]
  },
  "citations": ["SA-2b: done only after an independent session checks it", "F-CT-12: claims above are from runs at 11:40-11:55 UTC"],
  "anti_binder": {
    "statement": "Report done on the green suite.",
    "why_rejected": "Suites miss what users find; permission holes here were found only by review.",
    "resurrection_condition": "None."
  }
}
```

`crm` answers its inbound handoff only with its final result, after the review (step 7): that result names it in
`in_reply_to`, which closes it for the wake gate.

## 5. The coordinator briefs a reviewer

The coordinator writes the brief from the template in
[`swarm/handbook/checker-brief.md`](../../swarm/handbook/checker-brief.md):
`$ONE_WORK/reviews/2026-05-04T12-05-00Z_crm-contact-pronouns/BRIEF.md`.

```markdown
# Independent function check: CRM contact pronouns (commit 3f2a9c1)

You are an independent checker of One, a business web app. You did not build this. Use it like a sales user and
like a security reviewer. Report exactly what you see. Read the source read-only; edit nothing.

## Access (never print secrets)
- Build: commit 3f2a9c1. Prove it with `git rev-parse --short HEAD` (you start inside the checkout). If it differs, stop and say so.
- Run it: `$ONE_TEAM/tools/devslot/devslot.sh crm -- <your command>` (path typed in full); devslot loads CRON_SECRET from `.env.local`, never printed.
- Accounts: create your own, addresses `rv0504-...@example.com`. Workspace A with an owner and a guest; workspace B.
- AI calls: none.

## Claims (from crm; test them, do not trust them)
- the review-request handoff: walls/crm-to-coordinator/2026-05-04T11-58-30Z_review-request.json

## Check
1. Create, edit, clear the field; 41 characters is refused with a readable message.
2. CSV import with a "Pronoun" column fills it; a blank cell never erases a value.
3. A guest and workspace B cannot read the field through the UI or by replaying the owner's request.
4. Merge two contacts: the field is not used to match.

## Write only here
REPORT.md, verdicts.json, RESULT.json, evidence/ in this folder.
```

and starts a fresh reviewer session by sending it a request
(`$ONE_WORK/walls/coordinator-to-reviewer/2026-05-04T12-05-40Z_REVIEW_CRM_CONTACT_PRONOUNS.json`, `type: request`,
`payload.brief` = the BRIEF.md path). Fresh means a new CLI process that has never seen the build session, not a
resumed one [SA-3]. The brief gives artifacts and labels the author's statements as claims to test.

## 6. The reviewer checks

The reviewer uses the build as its users would, and writes only in the review folder:

```
$ONE_WORK/reviews/2026-05-04T12-05-00Z_crm-contact-pronouns/
  BRIEF.md        the coordinator's
  REPORT.md       verdict at the top, item x check table, findings with steps and evidence, what was not tested,
                  accounts it created, every file it wrote
  verdicts.json   one item per brief item and finding: PASS | FAIL | FIX, with evidence paths
  RESULT.json     the summary, in the handoff schema
  evidence/       screenshots, request logs, scripts it ran
```

`RESULT.json`:

```json
{
  "id": "reviewer-to-coordinator::2026-05-04T13-10-12Z::RESULT_CRM_CONTACT_PRONOUNS",
  "from": "reviewer",
  "to": "coordinator",
  "type": "result",
  "status": "COMPLETED",
  "created_at": "2026-05-04T13:10:12Z",
  "payload": {
    "summary": "PASS WITH FIXES. 0 blocker, 0 major, 1 minor.",
    "in_reply_to": "2026-05-04T12-05-40Z_REVIEW_CRM_CONTACT_PRONOUNS.json",
    "verdict": "PASS WITH FIXES",
    "counts": {"blocker": 0, "major": 0, "minor": 1},
    "blockers": [],
    "report": "REPORT.md"
  },
  "citations": ["SA-2b: separate session from the author", "F-CT-12: every item run against commit 3f2a9c1"],
  "anti_binder": {
    "statement": "Rerun the author's suites and pass on green.",
    "why_rejected": "That re-checks the author's claims with the author's tools.",
    "resurrection_condition": "None."
  }
}
```

The reviewer never edits what it reviewed and never writes a handoff file; `RESULT.json` is its reply.

## 7. Fixes and the result

The wake gate wakes the coordinator for the new `RESULT.json`. The coordinator sends the minor finding to `crm` as a
handoff. `crm` fixes it in its own files, commits, and the coordinator has a fresh reviewer recheck the failed item
plus a sample of the rest (a delta recheck). Minor findings do not block; the coordinator may instead put them on
your list. Rounds are capped at five.

`crm` then sends its result to the coordinator: what changed (files), tests and results, the migration file name,
the review path, open items. It may append a line to its own notes, `swarm/roles/crm/NOTES.md`
(append-only; evidence label `seen-once`, `repeated` or `confirmed`):

```
2026-05-04: a contact text field touches 6 files; grep for telegram_username to find them. seen-once
```

The coordinator writes to you (`$ONE_WORK/walls/coordinator-to-maintainer/2026-05-04T14-02-00Z_RESULT_CONTACT_PRONOUNS.json`,
`type: result`): branch and commit, gates run with results, the review verdict and report path, what was not
verified (here: the `@mobile` run), and the one decision still open (export and search, from `DECISIONS.md`) with a
recommendation and the safe default if you do not answer.

## 8. You check and merge

You merge; the team never pushes or merges [F-CT-6]. Check the result yourself before you trust it [F-CT-12]:

```bash
cd "$ONE_REPO"
git diff --stat main...crm/contact-pronouns     # only packages/crm/ paths: the write set held
git log --oneline main..crm/contact-pronouns
pnpm typecheck && pnpm test && pnpm db:check
less "$ONE_WORK/reviews/2026-05-04T12-05-00Z_crm-contact-pronouns/REPORT.md"
```

(`main` stands for your default branch.) Then merge, or send it back with a request to the coordinator:

```bash
git switch main && git merge --no-ff crm/contact-pronouns
```

Answer the open decision in a file (`write_handoff maintainer coordinator result ANSWER_CONTACT_PRONOUNS ...`) or
by talking to the coordinator; a result addressed to the coordinator wakes it, and it records your answer in
`DECISIONS.md`. Pushing, deploying and releasing are
yours ([GATES.md](GATES.md#6-snapshot-and-deploy)).

## What this example skips

- **Staging.** The coordinator's definition of done for a wave includes an integration build and a staging smoke
  run by `core`. A fork with no staging reviews on a dev slot at a pinned commit, and the coordinator records that
  as a decision.
- **Waves.** A change that touches the contract or two modules goes through a wave with a frozen contract
  ([HOW_THE_SWARM_WORKS.md](HOW_THE_SWARM_WORKS.md#waves-and-the-frozen-contract)).
- **Parallel roles on one branch.** Roles in a wave share the wave's branch; disjoint write sets keep their edits
  apart, and each commits only its own paths.
