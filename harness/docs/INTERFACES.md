# Interfaces to parts you run yourself

The box calls three things it does not implement in full here. Each has a small file or HTTP contract, so you can
plug in your own.

## 1. Model-key proxy (`payload/keyproxy/keyproxy.mjs`)

**Contract with the swarm.** Claude Code runs with `ANTHROPIC_BASE_URL=http://127.0.0.1:3200` and a placeholder key
(`ANTHROPIC_API_KEY=box-local-proxy`); the other harnesses get the same address with a provider prefix
(`/openai`, `/gemini`, `/open/<endpoint>`) and the same placeholder (`docs/HARNESSES.md`). The proxy:

- runs as its own user (`boxkey`), the only one that can read `/etc/box/keyproxy.env`;
- drops any `x-api-key` / `authorization` / `x-goog-api-key` header (and a `key=` query parameter) it receives and
  sends the real key for that provider upstream; a keyless open endpoint gets no credential at all;
- forwards only `POST /v1/messages`, `POST /v1/messages/count_tokens` and `GET /v1/models[/id]` for Anthropic, and the
  model routes listed in `docs/HARNESSES.md` for the other providers; everything else gets `403` (so a key cannot be
  used for batch, file or admin endpoints); a provider without a key answers `403`;
- sends a local endpoint's traffic only if the configured user owns the listening socket, and a remote endpoint's
  only over https (plain http only for keyless endpoints, when the providers file says so);
- never logs or stores request bodies, prompts or replies.

**Credit status** (`$KEYPROXY_PUBLISH/status.json`, default `/var/lib/box-credit/status.json`, mode 0644):

```json
{"state": "ok", "updated_at": "2026-01-01T00:00:00.000Z"}
```

| Field | Required | Meaning |
|---|---|---|
| `state` | yes | `ok`, `low` or `exhausted`. The dispatcher starts no new run while `exhausted`, and parks (does not fail) a run that stopped for that reason. |
| `updated_at` | yes | ISO time. Older than 180 s = `unavailable`: the dispatcher starts nothing (the proxy is probably down). Republish at least every minute. |
| `remaining_usd` | no | Dollars left, shown to the client by `usage_summary` when present. |

The dispatcher emits `credit_low`, `credit_exhausted` and `credit_restored` delivery events on state changes.
The edition in this repository always publishes `ok` and does not meter; a metering proxy keeps the same contract.

## 2. Managed hosting and databases (`payload/dispatcher/request-infra`)

A role asks for a Vercel project or a Supabase database with `request-infra`. The command only writes a request file;
something outside the box fulfils it.

**Request** (`/home/swarm/team/infra/requests/<id>.json`, written by the swarm):

```json
{"id": "infra_20260101T000000000000Z_ab12cd", "kind": "vercel-project", "name": "lead-portal",
 "purpose": "client lead intake form", "status": "PENDING", "requested_by": "app-builder",
 "request_id": "r_...", "requested_at": "2026-01-01T00:00:00Z"}
```

`kind` is `vercel-project` or `supabase-db`. A fulfiller sets `status` to `CREATING`, then `READY` (or `FAILED` with
a `note`), and writes the credential file, readable by the `boxinfra` group only:

- `/etc/box/infra/vercel/<name>.json`: `project_id`, `project_name`, `team_id`, `token`, `url`
- `/etc/box/infra/supabase/<name>.json`: `project_ref`, `url`, `anon_key`, `service_role_key`, `db_url`, `region`

Fields named `token`, `service_role_key`, `db_url`, `db_password`, `secret_key` are treated as secrets: replies,
outputs and the GitHub sync are checked for them. Scope every credential to the one project it serves; the boundary
checks catch known values, not every way a value can be rewritten (see `SECURITY.md`).

Without a fulfiller, requests stay `PENDING` and the shared rules tell the roles to use credentials the client stored
instead.

## 3. Activity fingerprint (`payload/fingerprint/box_fingerprint.py`)

Hourly, the fingerprint service writes `/home/swarm/team/fingerprints/fp_<day>.json` (schema
`box_fingerprint_v1`): run counts, error rate, tool and command-category counts, risk-flag counts, token and cost
totals. No request text, file names, content or URLs. Collecting it (for example over SSH) is up to the box
administrator; nothing in the box sends it anywhere.

## Other files the box reads

| File | Written by | Purpose |
|---|---|---|
| `/etc/box/harness.json` | administrator | helper settings: `arm` (`reference`, `prose` or `single`), `width_cap`, per-role overrides |
| `/etc/box/harnesses.json` | administrator (root-owned) | which agent harness runs each role, model ids, pins; see `docs/HARNESSES.md` |
| `/etc/box/keyproxy-providers.json` | administrator (root:boxkey) | OpenAI-compatible endpoints and model allow-lists for the key proxy |
| `/srv/box/state/promises.json` | administrator or onboarding | recurring outputs promised to the client: `[{id, title, cadence_s, grace_s?, output_glob, start_at?}]`; each gets `on_time` / `missed` tracking |
| `/root/box-install/attest_markers.conf` | administrator (optional) | file patterns that must never exist on the box (`name <glob>` or `path <glob>` per line); checked by `attest_box.sh` |
