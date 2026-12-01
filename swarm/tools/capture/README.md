# Design inventory capture

Screenshots every screen of your One fork, in every state that matters, at three widths and two themes, so a
reviewer (human or vision model) can judge the design from evidence instead of from code. The same screenshots
feed the content pipeline (product screenshots on the marketing site) and the facts sheet.

This is the team's capture tool, owned by the `site` role: it writes the screenshots that design reviews and the
content pipeline use (`$ONE_SITE_REPO/content/screenshots/`). The app's own specs under `tests/`
(`tests/design-inventory*.spec.ts`) are the app's regression captures, run with the app's suites; leave them to the
app roles and use this tool for team work.

It is read-only navigation: it never signs in during a capture, never submits a form, and logs any non-GET request
it sees so a route list that does write data is caught (F-CT-12: the log, not the intention, says what happened).

Files:

| File | What |
|---|---|
| `capture.config.ts` | Playwright config for these two specs only (never runs with the normal suites) |
| `auth-setup.spec.ts` | signs in once per account and saves storage states; optionally creates an empty workspace |
| `capture.spec.ts` | walks a route list and writes `<app>__<route>__<state>__<width>__<theme>.png` + a JSONL log |
| `summarize.mjs` | offline report: missing / failed / skipped shots, horizontal overflow, mutating requests |
| `example.routes.json` | a small route list showing every field |

## Run

Against a running One (local dev server through `../devslot`, or your staging), from the repo root:

```bash
export INV_BASE_URL=http://127.0.0.1:3178 INV_AUTH=$ONE_WORK/capture/auth   # ONE_WORK default: $ONE_REPO/.one-team
INV_AUTH_SETUP=1 INV_EMPTY=1 ONE_DEMO_PASSWORD=... npx playwright test -c swarm/tools/capture/capture.config.ts auth-setup
INV_ROUTES=$PWD/design-inventory/routes_crm.json npx playwright test -c swarm/tools/capture/capture.config.ts capture
node swarm/tools/capture/summarize.mjs design-inventory/capture_routes_crm.jsonl --routes design-inventory/routes_crm.json
```

Re-shoot a subset: `INV_ONLY=deal-detail,deal-new-dialog INV_WIDTHS=390 INV_THEMES=dark`. Other variables
(`INV_OUT`, `INV_LOG`, `INV_DEMO_WS`, `INV_EMPTY_WS`, `INV_SCROLL`, `INV_HEADERS`) are listed at the top of
`capture.spec.ts`. `INV_HEADERS` takes a JSON object, for example a preview-protection bypass header of your host;
pass the value from your environment.

Keep the auth folder out of git (`$ONE_WORK` is git-ignored): storage states are live session cookies. Screenshots of a workspace with
real data are private; capture only demo or test workspaces.

## Route list

One JSON file per app (`routes_<app>.json`):

```json
{ "app": "crm", "routes": [
  { "app": "crm", "id": "deal-detail", "path": "/w/{ws}/crm/deals/{dealId}",
    "from": { "page": "/w/{ws}/crm", "linkPattern": "^/w/{ws}/crm/deals/[0-9a-f-]{36}$" },
    "states": ["populated", "error"], "account": "owner",
    "open": [ { "click": { "role": "tab", "name": "Task", "exact": true } } ],
    "errorPath": "/w/{ws}/crm/deals/00000000-0000-0000-0000-000000000000", "note": "free text" } ] }
```

- `id`: kebab-case, unique per app, no `__`. One entry per dialog, drawer or tab worth a designer's look.
- `path`: `{ws}` = workspace slug (demo workspace for populated / error / loading, the empty workspace for empty).
  Other `{param}`s are resolved from the first link on `from.page` whose href matches `from.linkPattern`.
- `states` (only those the screen really has): `populated`, `empty`, `error` (default path: ids replaced by
  `does-not-exist`), `loading` (client data requests held 8 s; screens rendered on the server look populated).
- `account`: `owner` (default), `member`, or `public` (signed out). Member-only differences get their own entry.
- `open`: steps after load: `click` (by role + name), `press`, `scroll: "bottom"`, `wait` (ms). Never a step that
  submits, sends, deletes or connects.

## Checking coverage

A capture is only as good as its route list. Have a different session (the reviewer) list every screen from the
code (page files, module routers, query values that switch a tab) and compare both ways with the route list:
screens missing from the list, list paths the code does not serve, and screens captured only in their error state.
Record the method so the next check repeats it.
