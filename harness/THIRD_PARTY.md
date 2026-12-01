# Third-party components

The harness is Apache-2.0, like the rest of this repository. Nothing below is bundled in this repository: npm
packages are installed from `payload/box-mcp/package-lock.json`; everything else is downloaded or installed on the
server by `install_box.sh` or by the operator. Every open-source dependency below is compatible with Apache-2.0;
the proprietary ones (Claude Code, Antigravity CLI) are never bundled or redistributed.

- **Claude Code is not open source.** The installer downloads it from `claude.ai/install.sh`; the dispatcher runs
  it as a separate program (command line and files, no linking). It is not redistributed here, and its use is
  governed by Anthropic's terms, which each operator must accept.
- **Model APIs.** By default the swarm calls the Anthropic API; a box configured for other harnesses calls the
  OpenAI API, the Google Gemini API or an OpenAI-compatible endpoint of the operator's choosing. Each use is
  governed by that provider's terms; open-weight models are governed by their own model licences, which the
  operator must read.
- **Optional agent harnesses** (`docs/HARNESSES.md`) are installed by the operator, never by this repository, and
  run as separate programs. OpenCode (MIT), OpenAI Codex CLI (Apache-2.0) and Gemini CLI (Apache-2.0) are open
  source; Google Antigravity CLI is proprietary and governed by Google's terms, so it must not be redistributed
  with this repository or a fork of it.
- **Chromium** (downloaded by Playwright at install, BSD-3-Clause plus bundled third-party licences) and
  **Node.js** (MIT plus bundled third-party licences) are installed from their official sources, not
  redistributed.
## Runtime and system components (installed on the server, not redistributed)

| Component | Version | Licence | How it arrives |
|---|---|---|---|
| Node.js | v22.23.4 (tested; any 22.x should work) | MIT (+ bundled third-party) | tarball from nodejs.org |
| Claude Code | pinned by `CLAUDE_VERSION` | proprietary (Anthropic terms) | `claude.ai/install.sh` |
| playwright-core | 1.64.1 (`PLAYWRIGHT_VERSION`) | Apache-2.0 | npm, at install (visual-check) |
| playwright (CLI, for `install chromium` / `install-deps`) | 1.64.1 | Apache-2.0 | npx, at install |
| Chromium (Playwright build) | matches Playwright | BSD-3-Clause (+ bundled) | Playwright download |
| Debian packages: ca-certificates, curl, git, jq, python3, nginx, certbot, python3-certbot-nginx, ufw, fail2ban, postgresql-client, unattended-upgrades, xz-utils, rsync, tar, sudo, openssh-server | Debian 12 | various (MPL-2.0, MIT, GPL-2.0/3.0, BSD-2-Clause, Apache-2.0, PostgreSQL, PSF) | apt |
| Vercel CLI, Supabase CLI | latest at use | Apache-2.0 / MIT | `npx -y`, only when an agent uses them |
| OpenCode (`opencode-ai`, optional harness) | 1.19.6 (pinned by sha256) | MIT | npm, installed by the operator |
| OpenAI Codex CLI (`@openai/codex`, optional) | 0.128.0 (pinned by sha256) | Apache-2.0 | npm, installed by the operator |
| Gemini CLI (`@google/gemini-cli`, optional) | 0.71.1 (pinned by folder hash) | Apache-2.0 | npm, installed by the operator |
| Google Antigravity CLI (`agy`, optional) | 1.5.18 (pinned by sha256) | proprietary (Google terms) | Google's release download, by the operator; never redistributed |
| llama.cpp `llama-server` (optional model server) | any recent release | MIT | release download or build, by the operator |

## Python

All Python code in the repository uses the standard library only (`base64`, `collections`, `datetime`, `fcntl`,
`hashlib`, `http.server`, `importlib`, `json`, `os`, `pathlib`, `re`, `secrets`, `shutil`, `signal`, `subprocess`,
`sys`, `tarfile`, `tempfile`, `threading`, `time`, `urllib`, `uuid`). Licence: PSF-2.0 (Python itself, not
redistributed).

## npm packages (payload/box-mcp, from package-lock.json)

Direct dependencies: `@modelcontextprotocol/sdk` 1.32.2 (MIT), `express` 5.1.0 (MIT), `zod` 4.6.7 (MIT).
All 97 packages in the lockfile: 87 MIT, 7 ISC, 2 BSD-3-Clause, 1 BSD-2-Clause. None is copyleft.

| package | version | licence | dependency |
|---|---|---|---|
| @hono/node-server | 2.1.6 | MIT | transitive |
| @modelcontextprotocol/sdk | 1.32.2 | MIT | direct |
| accepts | 2.0.0 | MIT | transitive |
| ajv | 8.20.0 | MIT | transitive |
| ajv-formats | 3.0.1 | MIT | transitive |
| body-parser | 2.4.0 | MIT | transitive |
| bytes | 3.1.2 | MIT | transitive |
| call-bind-apply-helpers | 1.0.2 | MIT | transitive |
| call-bound | 1.0.4 | MIT | transitive |
| content-disposition | 1.1.0 | MIT | transitive |
| content-disposition | 2.0.1 | MIT | transitive |
| content-type | 1.0.5 | MIT | transitive |
| content-type | 2.1.0 | MIT | transitive |
| content-type | 2.1.0 | MIT | transitive |
| content-type | 2.1.0 | MIT | transitive |
| content-type | 2.1.0 | MIT | transitive |
| cookie | 0.7.2 | MIT | transitive |
| cookie-signature | 1.2.2 | MIT | transitive |
| cors | 2.8.6 | MIT | transitive |
| cross-spawn | 7.0.6 | MIT | transitive |
| debug | 4.4.3 | MIT | transitive |
| depd | 2.0.0 | MIT | transitive |
| dunder-proto | 1.0.1 | MIT | transitive |
| ee-first | 1.1.1 | MIT | transitive |
| encodeurl | 2.0.1 | MIT | transitive |
| es-define-property | 1.0.1 | MIT | transitive |
| es-errors | 1.3.0 | MIT | transitive |
| es-object-atoms | 1.1.2 | MIT | transitive |
| escape-html | 1.0.3 | MIT | transitive |
| etag | 1.8.1 | MIT | transitive |
| eventsource | 3.0.7 | MIT | transitive |
| eventsource-parser | 3.1.1 | MIT | transitive |
| express | 5.1.0 | MIT | direct |
| express | 5.3.0 | MIT | transitive (via @modelcontextprotocol/sdk) |
| express-rate-limit | 8.7.4 | MIT | transitive |
| fast-deep-equal | 3.1.3 | MIT | transitive |
| fast-uri | 3.1.9 | BSD-3-Clause | transitive |
| finalhandler | 2.1.1 | MIT | transitive |
| forwarded | 0.2.0 | MIT | transitive |
| fresh | 2.0.0 | MIT | transitive |
| function-bind | 1.1.2 | MIT | transitive |
| get-intrinsic | 1.3.0 | MIT | transitive |
| get-proto | 1.0.1 | MIT | transitive |
| gopd | 1.2.0 | MIT | transitive |
| has-symbols | 1.1.0 | MIT | transitive |
| hasown | 2.0.4 | MIT | transitive |
| hono | 4.13.17 | MIT | transitive |
| http-errors | 2.0.1 | MIT | transitive |
| iconv-lite | 0.7.3 | MIT | transitive |
| inherits | 2.0.4 | ISC | transitive |
| ip-address | 10.7.6 | MIT | transitive |
| ipaddr.js | 1.9.1 | MIT | transitive |
| is-promise | 4.0.0 | MIT | transitive |
| isexe | 2.0.0 | ISC | transitive |
| jose | 6.2.17 | MIT | transitive |
| json-schema-traverse | 1.0.0 | MIT | transitive |
| json-schema-typed | 8.0.2 | BSD-2-Clause | transitive |
| math-intrinsics | 1.1.0 | MIT | transitive |
| media-typer | 1.1.1 | MIT | transitive |
| merge-descriptors | 2.0.0 | MIT | transitive |
| mime-db | 1.54.0 | MIT | transitive |
| mime-types | 3.0.2 | MIT | transitive |
| ms | 2.1.3 | MIT | transitive |
| negotiator | 1.1.0 | MIT | transitive |
| object-assign | 4.1.1 | MIT | transitive |
| object-inspect | 1.13.4 | MIT | transitive |
| on-finished | 2.4.2 | MIT | transitive |
| once | 1.4.0 | ISC | transitive |
| parseurl | 1.3.3 | MIT | transitive |
| path-key | 3.1.1 | MIT | transitive |
| path-to-regexp | 8.4.2 | MIT | transitive |
| pkce-challenge | 5.0.1 | MIT | transitive |
| proxy-addr | 2.0.8 | MIT | transitive |
| qs | 6.17.1 | BSD-3-Clause | transitive |
| range-parser | 1.3.0 | MIT | transitive |
| raw-body | 3.0.2 | MIT | transitive |
| require-from-string | 2.0.2 | MIT | transitive |
| router | 2.2.0 | MIT | transitive |
| safer-buffer | 2.1.2 | MIT | transitive |
| send | 1.2.1 | MIT | transitive |
| serve-static | 2.2.1 | MIT | transitive |
| setprototypeof | 1.2.0 | ISC | transitive |
| shebang-command | 2.0.0 | MIT | transitive |
| shebang-regex | 3.0.0 | MIT | transitive |
| side-channel | 1.1.1 | MIT | transitive |
| side-channel-list | 1.0.1 | MIT | transitive |
| side-channel-map | 1.0.1 | MIT | transitive |
| side-channel-weakmap | 1.0.2 | MIT | transitive |
| statuses | 2.0.2 | MIT | transitive |
| toidentifier | 1.0.1 | MIT | transitive |
| type-is | 2.1.0 | MIT | transitive |
| unpipe | 1.0.0 | MIT | transitive |
| vary | 1.1.2 | MIT | transitive |
| which | 2.0.2 | ISC | transitive |
| wrappy | 1.0.2 | ISC | transitive |
| zod | 4.6.7 | MIT | direct |
| zod-to-json-schema | 3.25.2 | ISC | transitive |
