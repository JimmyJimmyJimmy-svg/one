# Coordination: handoff files

Roles coordinate through small JSON files called **handoffs** (the team's folder for them is called `walls/`: each
`<from>-to-<to>` folder is the wall between two roles). Files, not chat messages, because a file survives the end of
a session, can be read by a role that starts later, and leaves a record anyone can audit [SW-9]. The rules are in
[`swarm/walls/README.md`](../../swarm/walls/README.md) (cited by the roles as `$ONE_TEAM/walls/README.md`); this page explains them and walks through an example.

## Layout

Handoffs are run-time state. They live in `$ONE_WORK/walls/` (default `$ONE_REPO/.one-team/walls/`, ignored by git),
never in `swarm/`. The folders are created when the first handoff is written.

```
$ONE_WORK/walls/
  <from>-to-<to>/<UTC>_<SLUG>.json     one file per handoff
  maintainer-to-coordinator/           your requests and answers, if you write them as files
  coordinator-to-maintainer/           escalations (only the coordinator writes here)
  wake-gate-to-maintainer/             the wake gate's pause notice (the one machine writer)
  _archive/<YYYY-MM>/                  pruned handoffs (optional)
```

- `<from>` and `<to>` are role slugs (`coordinator`, `core`, `crm`, `erp`, `marketing`, `messaging`, `integrations`,
  `content`, `site`, `reviewer`) or `maintainer`. The reviewer receives handoffs but never writes one: it replies
  with `RESULT.json` in its review folder.
- `<UTC>` is the write time as `YYYY-MM-DDTHH-MM-SSZ`, taken from the clock (`date -u`), never typed.
- `<SLUG>` is a short upper-case description: `REQUEST_INVOICE_EVENT`, `FIX_ARCHIVE_UNDO`, `RESULT_W3_DONE`.
- A file is written once, atomically: write a temporary name in the same folder, then rename.

Review verdicts are not handoffs in this folder. They live in `$ONE_WORK/reviews/<UTC>_<slug>/` (see
[HOW_THE_SWARM_WORKS.md](HOW_THE_SWARM_WORKS.md#independent-review)); the reviewer's `RESULT.json` there uses the
same schema.

## Schema

```json
{
  "id": "<from>-to-<to>::<UTC>::<SLUG>",
  "from": "crm",
  "to": "integrations",
  "type": "handoff | request | result | ack | info | surprise",
  "status": "PENDING (request) | COMPLETED | FAILED (result) | ESCALATED (coordinator)",
  "created_at": "2026-05-04T10:12:00Z",
  "payload": {"summary": "...", "in_reply_to": null},
  "citations": ["SW-2: contract 1.3.8 frozen for this wave"],
  "anti_binder": {"statement": "...", "why_rejected": "...", "resurrection_condition": "..."}
}
```

| Field | Rule |
|---|---|
| `type` | `handoff`: work or information passed on. `request`: asks the receiver to do something. `result`: answers a handoff or request, or reports finished work. `ack`: closes a file you have nothing more to say about (names it in `in_reply_to`). `info`: for the record, needs no answer. `surprise`: something nobody planned for. `ack` and `info` never wake anyone |
| `payload` | Free-form but **self-contained**: the receiver acts without reading the sender's notes or session [F-CT-7]. Always has `summary`. Every reply sets `in_reply_to` to the file name it answers |
| `citations` | The rule ids the handoff relies on, each with how it applied: `"F-CT-12: pnpm test 214 passed at commit 3f2a9c1"`, not a bare id [F-DRIFT-3] |
| `anti_binder` | The main alternative the sender rejected, why, and what would bring it back [F-DRIFT-5]. Writing it down lets the next reader see the decision instead of re-deriving it |

A done claim also carries the evidence object its handbook page asks for: `adversarial_review`, `design_pro_review`,
`e2e_evidence`, `db_hardening_evidence`, or `deploy` ([GATES.md](GATES.md)). Without it the coordinator sends the
result back.

Never put secrets, real people's data or long logs in a handoff. Point to files.

`$ONE_WORK/walls/` holds One handoffs only. Never put another tool's task files there, and never use the fields
`source` or `target` in a handoff: other agent tools use those names for their own task files, and the wake gate
skips any file that has either, so a handoff carrying them wakes nobody.

## Lifecycle

```
request (PENDING) --> answered: a later file from the receiver names it in payload.in_reply_to (a result or an ack)
result (COMPLETED | FAILED) --> answered the same way; FAILED -> re-sent by the sender (at most 3 times) -> ESCALATED
```

- The sender writes the file once, with `status` `PENDING` (a request) or `COMPLETED` / `FAILED` (a result). Nobody
  edits a file afterwards, the receiver included: every role writes only the files it sends, and the channel is
  append-only [SW-9]. Progress lives in the receiver's own files (its plan, its result).
- A handoff counts as **answered** when a later file from the receiver names it in `payload.in_reply_to` (a file name
  or `id`, or a list of them). Nothing else counts: a role that starts work and then crashes has not answered, so the
  wake gate wakes it again.
- **Results wake their addressee** like requests do: a reply the team is waiting for is work (a role's final result
  to the coordinator, the maintainer's answer, the reply a module waits for at a seam). `ack` and `info` never wake
  anyone. When you have nothing more to send about a file, close it with an `ack` to the sender that names it.
- A role that cannot finish says so: a `FAILED` result explaining why. The sender may re-send (a new file naming the
  old one) at most three times. After the third failure it hands the problem to the coordinator, which records it as
  `ESCALATED` in its own handoff and resolves it, going to you only if it cannot.
- `surprise` handoffs go to the coordinator, which triages them on a fixed cadence: integrate (a rule, test or note
  changes), defer (with a reason and a revisit condition), or reject. A surprise channel nobody empties stops being a
  sensor [SW-4].
- Under no circumstances does a role steer another role's running session. If a brief was wrong, the sender writes a
  corrected one [SA-7].

## Pruning

- Answered handoffs older than 7 days move to `_archive/<YYYY-MM>/` (or are deleted if you keep no archive). What a
  role must remember belongs in its `NOTES.md`. Open handoffs (no later file from the addressee names them) stay.
- Contract version notices (`CONTRACT_*`) stay until the next version supersedes them.
- A channel whose open list keeps growing while few replies arrive is broken, not busy. The coordinator looks at why.

The wake gate knows which handoffs are open (`swarm/tools/wake-gate/wake_gate.sh --list-open`, the same rule it
wakes by). The release ships no pruning script; this cron line archives every handoff file older than 7 days that
is not open, not a contract notice, and does not answer a file that stays. Files addressed to `maintainer` are left for you. Check the result before you
trust it:

```bash
cd "$ONE_REPO" && swarm/tools/wake-gate/wake_gate.sh --list-open > "$ONE_WORK/open.txt" && cd "$ONE_WORK" && python3 - <<'PY'
import json, time, pathlib, shutil
open_files = set(open("open.txt").read().split())
files = list(pathlib.Path("walls").glob("*-to-*/*.json"))
def replies(f):
    try: r = (json.loads(f.read_text()).get("payload") or {}).get("in_reply_to")
    except Exception: return []
    return [r] if isinstance(r, str) else [x for x in r if isinstance(x, str)] if isinstance(r, list) else []
names = lambda f: {f.name, f.stem}
keep = {f for f in files if f.as_posix() in open_files or f.parent.name.endswith("-to-maintainer")
        or f.name.split("_", 1)[-1].startswith("CONTRACT_") or time.time() - f.stat().st_mtime <= 7 * 86400}
changed = True
while changed:   # a file that answers a kept file stays too, or the kept file would count as unanswered again
    changed = False
    kept_names = set().union(*(names(k) for k in keep)) if keep else set()
    for f in files:
        if f not in keep and any(pathlib.PurePosixPath(r).name in kept_names or r in kept_names for r in replies(f)):
            keep.add(f); changed = True
for f in files:
    if f in keep: continue
    dest = pathlib.Path("walls/_archive", time.strftime("%Y-%m", time.gmtime(f.stat().st_mtime)), f.parent.name)
    dest.mkdir(parents=True, exist_ok=True)
    shutil.move(str(f), dest / f.name)
PY
```

## Writing a handoff by hand

Roles write handoffs themselves. When you want to write one (a request to the coordinator, an answer to an
escalation), this shell function writes a valid file atomically with the time taken from the clock:

```bash
# write_handoff FROM TO TYPE SLUG BODY.json   (BODY holds payload, citations, anti_binder)
write_handoff() {
  local a=("$@"); local from=${a[0]} to=${a[1]} type=${a[2]} slug=${a[3]} body=${a[4]}
  local iso; iso=$(date -u +%FT%TZ)              # 2026-05-04T10:12:00Z, from the clock
  local utc=${iso//:/-}                          # 2026-05-04T10-12-00Z, for the file name
  local dir="$ONE_WORK/walls/$from-to-$to"; mkdir -p "$dir"
  python3 -c 'import json,sys; f,t,ty,s,iso,utc,b=sys.argv[1:]; print(json.dumps({"id":f"{f}-to-{t}::{utc}::{s}","from":f,"to":t,"type":ty,"status":{"result":"COMPLETED"}.get(ty,"PENDING"),"created_at":iso,**json.load(open(b))},indent=2))' \
    "$from" "$to" "$type" "$slug" "$iso" "$utc" "$body" > "$dir/.tmp_$utc" && mv "$dir/.tmp_$utc" "$dir/${utc}_$slug.json" && echo "$dir/${utc}_$slug.json"
}
```

## Looking at the channels

```bash
# every handoff still waiting for its addressee (the wake gate's own rule)
cd "$ONE_REPO" && swarm/tools/wake-gate/wake_gate.sh --list-open

# what the coordinator has asked you
ls -1 "$ONE_WORK/walls/coordinator-to-maintainer/"

# handoffs of type surprise still waiting
cd "$ONE_REPO" && swarm/tools/wake-gate/wake_gate.sh --list-open | (cd "$ONE_WORK" && xargs -r grep -l '"type": *"surprise"')
```

## Worked example: a field that crosses a seam

The CRM role adds an optional `pronouns` field to contacts ([RUN_A_CHANGE.md](RUN_A_CHANGE.md)). The field also
appears in CRM's importable record type, which the integrations role's import and sync engine reads. That makes it a
**seam**: two owners share one object. The CRM charter says to tell the other owner the exact shape before shipping.

**1. CRM tells integrations** (`$ONE_WORK/walls/crm-to-integrations/2026-05-04T10-12-00Z_FIELD_CONTACT_PRONOUNS.json`):

```json
{
  "id": "crm-to-integrations::2026-05-04T10-12-00Z::FIELD_CONTACT_PRONOUNS",
  "from": "crm",
  "to": "integrations",
  "type": "handoff",
  "status": "PENDING",
  "created_at": "2026-05-04T10:12:00Z",
  "payload": {
    "summary": "Contact record type gains optional text field 'pronouns' (max 40 chars) in the next CRM build.",
    "in_reply_to": null,
    "detail": "CONTACT_FIELDS in packages/crm/src/domain/records.ts gets {key: 'pronouns', label: 'Pronouns', type: 'string', aliases: ['pronoun']}. Blank incoming values never erase (the shared three-way merge rule). No contract change.",
    "evidence": ["packages/crm/src/domain/records.ts"],
    "needs_by": "before the CRM review request",
    "question": "Does any connector map a source field named 'pronouns' today, or need a mapping change?"
  },
  "citations": [
    "SA-5: one shared object (the contact field list) at the crm/integrations seam; shape stated before shipping",
    "F-CT-10: field stays inside CRM's write set; integrations reads it through the record type, not the table"
  ],
  "anti_binder": {
    "statement": "Ship the field and let integrations discover it from the record type.",
    "why_rejected": "Seam defects in this module came from shapes one side assumed; a silent change can make a sync write blanks.",
    "resurrection_condition": "A schema check in the import engine that rejects unknown or changed fields automatically."
  }
}
```

**2. Integrations is woken** for the request and works. It does not edit crm's file.

**3. Integrations answers** in its own file
(`$ONE_WORK/walls/integrations-to-crm/2026-05-04T11-40-05Z_RESULT_FIELD_CONTACT_PRONOUNS.json`):

```json
{
  "id": "integrations-to-crm::2026-05-04T11-40-05Z::RESULT_FIELD_CONTACT_PRONOUNS",
  "from": "integrations",
  "to": "crm",
  "type": "result",
  "status": "COMPLETED",
  "created_at": "2026-05-04T11:40:05Z",
  "payload": {
    "summary": "No connector maps 'pronouns' today; CSV import picks it up by label and alias. No change needed on our side.",
    "in_reply_to": "2026-05-04T10-12-00Z_FIELD_CONTACT_PRONOUNS.json",
    "evidence": ["grep -rn pronoun packages/integrations: 0 hits"]
  },
  "citations": ["F-CT-12: checked by grep at 11:38 UTC, not from memory"],
  "anti_binder": {
    "statement": "Add a 'pronouns' mapping to every connector now.",
    "why_rejected": "No connector's source has such a field; an unused mapping is pure complexity.",
    "resurrection_condition": "A connector's source adds a pronouns field."
  }
}
```

The wake gate wakes `crm` for this result (results wake their addressee). The CRM role reads it, notes the answer in `NOTES.md` if it is worth remembering, and records it in
its own result to the coordinator. Nobody edited anybody else's file, and anyone can reconstruct the decision later.
