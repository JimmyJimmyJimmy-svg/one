# Security policy

## Reporting a vulnerability

Please report security problems **privately**, not in public issues or pull requests.

- E-mail: **SECURITY_CONTACT_TBD** (to be published before the first release)
- Include: the component and file, what an attacker can do, the steps or a proof of concept, and the commit you
  tested. If you found the problem on a running deployment you do not operate, stop at the minimum needed to show it
  and do not access other people's data.

We will acknowledge a report within 3 working days, give a first assessment within 10 working days, and agree a
disclosure date with you (normally within 90 days, sooner once a fix is out). We credit reporters who want it. There
is no bug bounty.

## Supported versions

Only the latest release and the main branch receive security fixes.

## Scope

In scope: everything in this repository: the coordination loop and its hooks, the MCP server and its OAuth sign-in,
the key proxy, the boundary checks (reply redaction, output quarantine, GitHub sync guard, data export), the
installer and the self-check.

Out of scope: Claude Code and the other agent tools themselves, the model APIs and model servers, third-party packages (report those upstream; tell us if our use of
them is the problem), and services that a box operator runs alongside this code (billing, provisioning, monitoring).

## Security model in brief

What the design relies on, so you can judge it and look for gaps:

1. **Unix users are the hard boundary.** The agents run as `swarm`; the client's MCP server as `boxmcp`; the GitHub
   push as `boxsync`; the API key is readable only by `boxkey`. `attest_box.sh` checks each of these on the box.
2. **The key proxy** forwards only the model, token-counting and model-list endpoints of each configured provider, and
   replaces any key it is sent with the real one. Every agent harness (Claude Code by default; Codex CLI, Gemini CLI,
   Antigravity CLI or OpenCode if configured, see `docs/HARNESSES.md`) reaches models only through it with a
   placeholder; local model servers must be run by a named user, remote ones over https.
3. **The client sign-in** is OAuth 2.1 with PKCE behind an access code (scrypt-hashed, rate-limited per address);
   tokens are stored as hashes. Client registration accepts only allow-listed redirect hosts, and the registration
   and pending sign-in stores are bounded.
4. **Boundary checks on replies and outputs** remove internal paths (any host path outside the client's outputs and
   uploads), known secret formats, and every credential stored for the swarm in plain, hex, URL-encoded and base64
   forms.
5. **Hooks** keep the agents' rule files unchanged during a request and start helpers only from registered plans.
   They see only Claude Code's file and agent tools; a dispatcher hash check catches rule changes made another way.
   The rule files, the swarm's home (an allow-list of entries), `~/.claude` (settings only) and the Claude Code
   binary are root-owned and read-only to the swarm user; every run gets a fresh home of its own that is removed
   afterwards, and the dispatcher keeps and checks Claude Code session transcripts before a resume (installer and `standing-seal`, which never follows a
   link), so no run on any harness can change them; administrators edit rules with `standing-seal edit`. Other harnesses have no hooks:
   each of their runs starts in a fresh working folder built by the dispatcher, planted instruction files stop the
   run, client folders are not part of Gemini's or agy's workspace, and a detector reports links, hard links,
   ownership changes and edits of the rule files.

Known limits (not vulnerabilities by themselves; reports that go beyond them are welcome):

- The agents can run shell commands and read every credential stored for them. A compromised or manipulated agent
  can rewrite a credential in a way the checks do not recognise (for example split, reordered or encrypted) and put
  it in a reply or an output. Give the swarm only narrowly scoped credentials (one project, one repository); the
  boundary checks are a second line, not the first.
- Redaction of internal paths and of the instruction-copy check reduce what an agent can echo back to the client;
  they do not make the agents' rules secret. In this repository the rules are public.
- The hooks constrain Claude Code's tools, not the shell. File permissions and the dispatcher's checks cover the rest.
- Files leave the box only after a check of exactly the bytes that leave: `read_output`, the data export and the
  GitHub sync each read a file once, check those bytes and send those bytes. They refuse links, files whose path
  resolves outside the client's folders, non-regular files and hard-linked files (a hard link can point at a file
  outside the folder). The box also relies on the kernel default `fs.protected_hardlinks = 1` (Debian's default), so
  the agents can only hard-link files they could already read.
