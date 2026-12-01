# Handoff files (`$ONE_WORK/walls/`)

This README ships at `$ONE_TEAM/walls/README.md` and is cited from there. The handoff files themselves live at run
time in `$ONE_WORK/walls/` (default `$ONE_REPO/.one-team/walls/`, git-ignored), never in `$ONE_TEAM`.

Roles coordinate through small JSON files in that folder. Files, not messages, because a file survives the end of a
run, can be read by a role that starts later, and leaves a record anyone can audit [SW-9]. This README ships with the
team; the channel folders are created when the first handoff is written and are not part of the release.

## Layout

```
$ONE_WORK/walls/
  <from>-to-<to>/<UTC>_<slug>.json     one file per handoff
  coordinator-to-maintainer/           escalations (only the coordinator writes here)
  wake-gate-to-maintainer/             the wake gate's pause notice (the one machine writer)
  maintainer-to-coordinator/           your answers and directives, if you write them as files
  _archive/<YYYY-MM>/                  pruned handoffs (optional; see Pruning)
```

- `<from>` and `<to>` are role slugs (`coordinator`, `core`, `crm`, `erp`, `marketing`, `messaging`, `integrations`,
  `content`, `site`, `reviewer`) or `maintainer`.
  The reviewer receives handoffs but never writes one: it replies with `RESULT.json` in its review folder
  (`$ONE_WORK/reviews/<UTC>_<slug>/`).
- `<UTC>` is the write time, `YYYY-MM-DDTHH-MM-SSZ`, taken from the clock when you write the file (`date -u`), not
  typed by hand. Tools trust the file's modification time, but people sort by name, and a name older than the file
  hides later edits from them.
- `<slug>` is a short upper-case description: `CONTRACT_1_4_0`, `REQUEST_INVOICE_EVENT`, `FIX_ARCHIVE_UNDO`,
  `RESULT_W3_DONE`.
- Write the file once, atomically (write to a temporary name in the same folder, then rename).

## Schema

```json
{
  "id": "crm-to-core::2026-05-04T10-12-00Z::REQUEST_INVOICE_EVENT",
  "from": "crm",
  "to": "core",
  "type": "request",
  "status": "PENDING",
  "created_at": "2026-05-04T10:12:00Z",
  "payload": {
    "summary": "Add an optional dueDate to crm.deal.won so Operations can date the draft invoice.",
    "in_reply_to": null,
    "detail": "...",
    "evidence": ["packages/crm/src/events.ts:41"],
    "needs_by": "next wave"
  },
  "citations": ["SW-2", "SA-4"],
  "anti_binder": {
    "statement": "Let Operations read the deal row directly to get the date.",
    "why_rejected": "A module must not read another module's schema; it couples the two and breaks the module gate.",
    "resurrection_condition": "None while modules stay separate packages."
  }
}
```

| Field | Rule |
|---|---|
| `id` | `<from>-to-<to>::<UTC>::<slug>`; unique |
| `type` | `handoff` (work or information passed on), `request` (asks the receiver to do something), `result` (answers a handoff or request, or reports finished work), `ack` (closes a file you have nothing more to say about; names it in `in_reply_to`), `info` (for the record; needs no answer), `surprise` (something nobody planned for). `ack` and `info` never wake anyone |
| `status` | set once by the sender: `PENDING` (request), `COMPLETED` or `FAILED` (result), `ESCALATED` (coordinator) |
| `payload` | free-form but **self-contained**: the receiver acts without reading the sender's notes [F-CT-7]. Always include `summary`; include `in_reply_to` (the file name answered) on every reply |
| `citations` | rule ids the handoff relies on (from `theory/FORMULAS.md`) [F-DRIFT-3] |
| `anti_binder` | the main alternative rejected, why, and what would bring it back [F-DRIFT-5] |

Never put secrets, real people's data, or long logs in a handoff. Point to files instead.

These folders hold One handoffs only. Never put another tool's task files here, and never use the fields `source`
or `target` in a handoff: other agent tools use those fields for their own task files, and the wake gate skips any
JSON file that has either of them, so a handoff carrying them wakes nobody.

Results that claim done carry the evidence object their handbook page asks for (`adversarial_review`,
`design_pro_review`, `e2e_evidence`, `db_hardening_evidence`). A done claim without it is sent back.

## Lifecycle

```
request (PENDING) --> answered: a later file from the receiver names it in payload.in_reply_to (a result or an ack)
result (COMPLETED | FAILED) --> answered the same way; FAILED -> re-sent by the sender (at most 3 times) -> ESCALATED
```

- The sender writes the file once: `PENDING` for a request, `COMPLETED` or `FAILED` for a result; the result's
  `created_at` is the time of the outcome. Nobody edits a handoff afterwards, the receiver included (one writer per
  file; the channel is append-only).
- A handoff counts as answered when a later file from the receiver names it in `payload.in_reply_to` (file name or
  `id`, or a list). A role that started and crashed has not answered and is woken again.
- Results wake their addressee like requests; `ack` and `info` never wake anyone. Close a file you have nothing more
  to say about with an `ack` that names it.
- A role that cannot finish sends a `FAILED` result explaining why. The sender may re-send (a new file naming the old
  one), at most three times, waiting longer each time. After the third failure the sender hands it to the
  coordinator, which records it as `ESCALATED` in its own handoff and resolves it, going to the maintainer only if it
  cannot.
- Handoffs of `type: surprise` go to the coordinator, which triages them on a fixed cadence: integrate (a rule, test
  or note changes), defer (with a reason and a revisit condition), or reject. A surprise channel nobody empties stops
  being a sensor [SW-4].

## Pruning

- Answered handoffs older than 7 days are moved to `_archive/<YYYY-MM>/` (or deleted, if you keep no archive), together
  with the files that answered them. Open handoffs (`swarm/tools/wake-gate/wake_gate.sh --list-open`) stay, and so do
  the files that answer anything that stays. Everything a role must remember belongs in its `NOTES.md`, not in old
  handoffs. The script is in `docs/agents/COORDINATION.md` (Pruning).
- Contract version notices (`CONTRACT_*`) are kept until the next version supersedes them, with their acks.
- A channel whose open list keeps growing while few replies arrive is broken, not busy: the coordinator looks at why.

## Lifecycle

```
request (PENDING) --> answered: a later file from the receiver names it in payload.in_reply_to (a result or an ack)
result (COMPLETED | FAILED) --> answered the same way; FAILED -> re-sent by the sender (at most 3 times) -> ESCALATED
```

- The sender writes the file once: `PENDING` for a request, `COMPLETED` or `FAILED` for a result; the result's
  `created_at` is the time of the outcome. Nobody edits a handoff afterwards, the receiver included (one writer per
  file; the channel is append-only).
- A handoff counts as answered when a later file from the receiver names it in `payload.in_reply_to` (file name or
  `id`, or a list). A role that started and crashed has not answered and is woken again.
- Results wake their addressee like requests; `ack` and `info` never wake anyone. Close a file you have nothing more
  to say about with an `ack` that names it.
- A role that cannot finish sends a `FAILED` result explaining why. The sender may re-send (a new file naming the old
  one), at most three times, waiting longer each time. After the third failure the sender hands it to the
  coordinator, which records it as `ESCALATED` in its own handoff and resolves it, going to the maintainer only if it
  cannot.
- Handoffs of `type: surprise` go to the coordinator, which triages them on a fixed cadence: integrate (a rule, test
  or note changes), defer (with a reason and a revisit condition), or reject. A surprise channel nobody empties stops
  being a sensor [SW-4].

## Pruning

- `COMPLETED` and `FAILED` handoffs older than 7 days, and resolved `ESCALATED` ones older than 24 hours, are moved to
  `_archive/<YYYY-MM>/` (or deleted, if you keep no archive). Everything a role must remember belongs in its
  `NOTES.md`, not in old handoffs.
- Contract version notices (`CONTRACT_*`) are kept until the next version supersedes them.
- A channel with many `PENDING` files and few replies is broken, not busy: the coordinator looks at why.
