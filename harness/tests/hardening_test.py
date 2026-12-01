#!/usr/bin/env python3
"""Tests for the allow-list backings added after the security review (no root, no network).

  reply / output guard   host paths are redacted unless under the client's outputs or uploads; known credential
                         values are caught in hex, URL-encoded and base64 (all three byte alignments) forms
                         (dispatcher scrub + quarantine, box-mcp leakRedact + outputBlockReason, GitHub sync guard)
  standing-gate          inside the swarm folder only NOTES.md (append-only) is writable by file tools; instruction
                         and settings files elsewhere are denied outside outputs/uploads; errors deny
  subagent-gate          a hook error on a launch denies it (fail closed)
  box-mcp OAuth          redirect-host allow-list at registration; bounded client and pending stores; consent page
                         names the redirect host
  fix round 1            binary (NUL) files, files over the old 5 MB / 2000-file limits, unreadable files, backdated
                         files, .github/ in the export, a file created while a sync runs, a held launch-hook lock
  fix round 2            a file or folder swapped for a link during a sync, UTF-16/32-encoded credentials, uploads in
                         the export, FIFO state files in the launch hook, the export's checked open
  fix round 3            read_output against a racing writer, the export against a shared-mmap writer (bytes shipped =
                         bytes checked), hard-linked files refused (sync, read_output, export)
"""
import base64, fcntl, importlib.util, io, json, mmap, os, shutil, subprocess, sys, tarfile, tempfile, threading, time, urllib.error, urllib.parse, urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
P = ROOT / "payload"
T = Path(tempfile.mkdtemp(prefix="box-hard-"))
FAILS = []
SECRET = "vtok_ABCDEFGH12345XYZ"


def check(name, cond, detail=""):
    print(("PASS  " if cond else "FAIL  ") + name + (f"  [{str(detail)[:300]}]" if detail and not cond else ""))
    if not cond:
        FAILS.append(name)


def encodings(v):
    out = {"hex": v.encode().hex(), "HEX": v.encode().hex().upper(), "urlenc": urllib.parse.quote("a/" + v + "=", safe="")}
    for pre in ("", "a", "ab", "token="):
        b = base64.b64encode((pre + v + "-tail").encode()).decode()
        out[f"b64[{pre}]"] = b
        out[f"b64url[{pre}]"] = b.replace("+", "-").replace("/", "_")
    return out


def dispatcher_tests():
    share, org = T / "srv", T / "org"
    (share / "credentials").mkdir(parents=True)
    (share / "outputs").mkdir()
    (share / "credentials" / "VERCEL_TOKEN").write_text(SECRET)
    os.environ.update(BOX_SHARE=str(share), BOX_ORG=str(org), BOX_INFRA_DIR=str(T / "infra"))
    spec = importlib.util.spec_from_file_location("bd", P / "dispatcher" / "box_dispatcher.py")
    bd = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(bd)
    txt = ("see /etc/box/infra/vercel/x.json, /var/lib/box-keyproxy/ledger.jsonl, (/proc/self/environ), /root/box-install/SMOKE_TOKEN, "
           f"/srv/box/outputs/site/index.html, {share}/outputs/a.txt, {share}/credentials/VERCEL_TOKEN, "
           "https://example.com/home/page, src/lib/a.ts, @/lib/utils, the /pricing page")
    out = bd.scrub(txt)
    check("scrub: internal host paths redacted (allow-list)", all(x not in out for x in ("/etc/box", "/var/lib/box-keyproxy", "/proc/self", "/root/box-install", "credentials/VERCEL_TOKEN")), out)
    check("scrub: client outputs paths kept", "outputs/site/index.html" in out and f"{share}/outputs/a.txt" in out, out)
    check("scrub: URL paths, relative paths and site routes untouched", all(x in out for x in ("https://example.com/home/page", "src/lib/a.ts", "@/lib/utils", "/pricing")), out)
    for name, enc in encodings(SECRET).items():
        check(f"scrub: credential in {name} form redacted", "[redacted-credential]" in bd.scrub(f"x {enc} y"), enc)
        f = share / "outputs" / f"enc_{name.replace('[', '_').replace(']', '_').replace('=', '')}.md"
        f.write_text(f"value: {enc}\n")
        check(f"quarantine: output carrying credential in {name} form withheld", bd.leak_reason(f, f.name) == "stored_credential")
    f = share / "outputs" / "clean.md"
    f.write_text("quarterly numbers, nothing secret; see /pricing\n")
    check("quarantine: clean output kept", bd.leak_reason(f, f.name) is None)
    f = share / "outputs" / "db.sqlite"
    f.write_bytes(b"SQLite format 3\0\0\0" + SECRET.encode() + b"\0\0")
    check("quarantine: binary (NUL) file carrying a credential withheld", bd.leak_reason(f, f.name) is not None, bd.leak_reason(f, f.name))
    f = share / "outputs" / "big.txt"
    f.write_bytes(b"x" * (6 * 1024 * 1024) + b"\ntoken=" + SECRET.encode() + b"\n")
    check("quarantine: credential after the first 5 MB withheld", bd.leak_reason(f, f.name) is not None, bd.leak_reason(f, f.name))
    f = share / "outputs" / "locked.txt"
    f.write_text("token=" + SECRET + "\n")
    f.chmod(0)
    check("quarantine: unreadable output is not passed unchecked", bd.leak_reason(f, f.name) is not None, bd.leak_reason(f, f.name))
    f.chmod(0o644)
    (share / "state").mkdir(exist_ok=True)
    bd.quarantine_scan(full=True)
    time.sleep(0.2)
    bd.quarantine_scan()
    f = share / "outputs" / "old-report.md"
    f.write_text("token=" + SECRET + "\n")
    os.utime(f, (time.time() - 86400, time.time() - 86400))
    bd.quarantine_scan()
    check("quarantine: backdated output with a credential is still caught by the incremental scan", not f.exists())
    for enc in ("utf-16-le", "utf-16", "utf-32-be"):
        f = share / "outputs" / f"wide-{enc}.txt"
        f.write_bytes(f"config token={SECRET}\n".encode(enc))
        check(f"quarantine: credential written as {enc} withheld", bd.leak_reason(f, f.name) is not None, bd.leak_reason(f, f.name))


def store_tests():
    share = T / "srv"
    js = """
import * as s from './src/store.js';
const encs = JSON.parse(process.argv[1]);
const out = {};
out.paths = await s.leakRedact(process.argv[2]);
for (const [k, v] of Object.entries(encs)) {
  out['redact:' + k] = (await s.leakRedact('x ' + v + ' y')).includes('[redacted-credential]');
  out['block:' + k] = (await s.outputBlockReason('a.md', { content: 'v=' + v })) !== null;
}
out.clean = await s.outputBlockReason('a.md', { content: 'quarterly numbers' });
console.log(JSON.stringify(out));
"""
    txt = f"see /etc/box/x, /var/lib/box-credit/status.json, (/proc/self/environ), /srv/box/outputs/a/b.html, {share}/uploads/brief.txt, https://example.com/home/x, @/lib/u"
    r = subprocess.run(["node", "--input-type=module", "-e", js, json.dumps(encodings(SECRET)), txt], cwd=P / "box-mcp",
                       env=dict(os.environ, BOX_SHARE=str(share)), capture_output=True, text=True)
    try:
        o = json.loads(r.stdout)
    except Exception:
        check("box-mcp store tests ran", False, r.stderr[-500:])
        return
    p = o["paths"]
    check("leakRedact: internal host paths redacted", all(x not in p for x in ("/etc/box", "/var/lib/box-credit", "/proc/self")), p)
    check("leakRedact: client paths, URLs and aliases kept", all(x in p for x in ("outputs/a/b.html", f"{share}/uploads/brief.txt", "https://example.com/home/x", "@/lib/u")), p)
    for k in encodings(SECRET):
        check(f"leakRedact: credential in {k} form redacted", o.get("redact:" + k), k)
        check(f"outputBlockReason: credential in {k} form blocks the file", o.get("block:" + k), k)
    check("outputBlockReason: clean text allowed", o.get("clean") is None, o.get("clean"))


def sync_tests():
    share = T / "srv"
    bare = T / "remote.git"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(bare)], check=True)
    (share / "state").mkdir(exist_ok=True)
    (share / "state" / "github_config.json").write_text(json.dumps({"repo": "acme/out", "branch": "main"}))
    out = share / "outputs" / "sync"
    out.mkdir(parents=True, exist_ok=True)
    (out / "ok.md").write_text("fine\n")
    (out / "b64.md").write_text("cfg=" + base64.b64encode(("x" + SECRET).encode()).decode() + "\n")
    (out / "hex.md").write_text("cfg=" + SECRET.encode().hex() + "\n")
    env = dict(os.environ, BOX_SHARE=str(share), BOXSYNC_GITDIR=str(T / "sync.git"), BOXSYNC_REMOTE_URL=str(bare),
               BOXSYNC_KEY="/dev/null", BOXSYNC_KNOWN_HOSTS="/dev/null", BOX_INFRA_DIR=str(T / "infra"), BOXSYNC_LOCK=str(T / "sync.lock"))
    r = subprocess.run(["bash", str(P / "sync" / "sync_outputs.sh")], env=env, capture_output=True, text=True)
    files = subprocess.run(["git", "--git-dir", str(bare), "ls-tree", "-r", "--name-only", "main"], capture_output=True, text=True).stdout.split()
    st = json.loads((share / "state" / "github_status.json").read_text())
    check("sync: clean file pushed", "sync/ok.md" in files, (files, st, r.stderr[-300:]))
    check("sync: base64- and hex-encoded credential files blocked", "sync/b64.md" not in files and "sync/hex.md" not in files, files)


def git_shim(T, name, action):
    """A `git` wrapper on PATH: the first `git hash-object` (after the file listing) runs `action`, then real git."""
    shim = T / f"shim-{name}"
    shim.mkdir()
    real = shutil.which("git")
    (shim / "git").write_text(f"""#!/bin/sh
if [ "$1" = "hash-object" ] && [ ! -e "{shim}/done" ]; then touch "{shim}/done"; {action}
fi
exec {real} "$@"
""")
    (shim / "git").chmod(0o755)
    return shim


def sync_swap_tests():
    """Round 2: a file swapped for a link, or a folder swapped for a link, after the listing must not pull in the
    target's content; a UTF-16 credential file is blocked."""
    share = T / "srv_sync3"
    for d in ("outputs/d", "credentials", "state"):
        (share / d).mkdir(parents=True, exist_ok=True)
    (share / "credentials" / "VERCEL_TOKEN").write_text(SECRET)
    (share / "state" / "github_config.json").write_text(json.dumps({"repo": "acme/out", "branch": "main"}))
    outside = T / "outside"
    outside.mkdir()
    (outside / "private.txt").write_text("OUTSIDE-FILE-MARKER\n")
    (outside / "f.txt").write_text("OUTSIDE-DIR-MARKER\n")
    wt = share / "outputs"
    (wt / "a.md").write_text("fine\n")
    (wt / "swap.txt").write_text("clean before the swap\n")
    (wt / "d" / "f.txt").write_text("inside\n")
    (wt / "wide.txt").write_bytes(f"token={SECRET}\n".encode("utf-16"))
    (outside / "linked.txt").write_text("OUTSIDE-HARDLINK-MARKER\n")
    os.link(outside / "linked.txt", wt / "hl.txt")
    action = (f'rm -f "{wt}/swap.txt"; ln -s "{outside}/private.txt" "{wt}/swap.txt"; '
              f'mv "{wt}/d" "{wt}/d.real"; ln -s "{outside}" "{wt}/d";')
    shim = git_shim(T, "swap", action)
    bare = T / "remote3.git"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(bare)], check=True)
    env = dict(os.environ, BOX_SHARE=str(share), BOXSYNC_GITDIR=str(T / "sync3.git"), BOXSYNC_REMOTE_URL=str(bare),
               BOXSYNC_KEY="/dev/null", BOXSYNC_KNOWN_HOSTS="/dev/null", BOX_INFRA_DIR=str(T / "infra"),
               BOXSYNC_LOCK=str(T / "sync3.lock"), PATH=f"{shim}:{os.environ['PATH']}")
    r = subprocess.run(["bash", str(P / "sync" / "sync_outputs.sh")], env=env, capture_output=True, text=True)
    check("sync swap: the shim fired", (shim / "done").exists() and (wt / "swap.txt").is_symlink())
    files = subprocess.run(["git", "--git-dir", str(bare), "ls-tree", "-r", "--name-only", "main"], capture_output=True, text=True).stdout.split()
    blob = lambda n: subprocess.run(["git", "--git-dir", str(bare), "show", f"main:{n}"], capture_output=True, text=True).stdout if n in files else ""
    check("sync swap: clean file pushed", "a.md" in files, (files, r.stderr[-300:]))
    check("sync: a file swapped for a link after the listing does not push the link target's content", "OUTSIDE-FILE-MARKER" not in blob("swap.txt"), files)
    check("sync: a folder swapped for a link after the listing does not push files from outside outputs", "OUTSIDE-DIR-MARKER" not in blob("d/f.txt"), files)
    check("sync: credential written as UTF-16 is blocked", "wide.txt" not in files, files)
    check("sync: a hard-linked file is not published", "hl.txt" not in files, files)
    (wt / "d").unlink()
    (wt / "d.real").rename(wt / "d")


def sync_race_tests():
    """B2: a NUL-byte file is scanned (not skipped), and a file created while the sync runs is not pushed unchecked."""
    share = T / "srv_sync2"
    for d in ("outputs/w", "credentials", "state"):
        (share / d).mkdir(parents=True, exist_ok=True)
    (share / "credentials" / "VERCEL_TOKEN").write_text(SECRET)
    (share / "state" / "github_config.json").write_text(json.dumps({"repo": "acme/out", "branch": "main"}))
    bare = T / "remote2.git"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(bare)], check=True)
    wt = share / "outputs"
    (wt / "w" / "ok.md").write_text("fine\n")
    (wt / "w" / "nul.bin").write_bytes(b"\0" + SECRET.encode() + b"\n")
    # a `git` shim: after the listing, when the first file is stored, another process drops a new file with the secret
    shim = git_shim(T, "late", f"printf 'late %s' '{SECRET}' > \"{wt}/w/late.txt\";")
    env = dict(os.environ, BOX_SHARE=str(share), BOXSYNC_GITDIR=str(T / "sync2.git"), BOXSYNC_REMOTE_URL=str(bare),
               BOXSYNC_KEY="/dev/null", BOXSYNC_KNOWN_HOSTS="/dev/null", BOX_INFRA_DIR=str(T / "infra"),
               BOXSYNC_LOCK=str(T / "sync2.lock"), PATH=f"{shim}:{os.environ['PATH']}")
    ls = lambda: subprocess.run(["git", "--git-dir", str(bare), "ls-tree", "-r", "--name-only", "main"], capture_output=True, text=True).stdout.split()
    r = subprocess.run(["bash", str(P / "sync" / "sync_outputs.sh")], env=env, capture_output=True, text=True)
    files = ls()
    check("sync race: the shim fired (a file appeared mid-sync)", (wt / "w" / "late.txt").exists())
    check("sync: clean file pushed (race run)", "w/ok.md" in files, (files, r.stderr[-300:]))
    check("sync: binary (NUL) file carrying a credential is scanned and blocked", "w/nul.bin" not in files, files)
    check("sync: file created while the sync ran is not pushed unchecked", "w/late.txt" not in files, files)
    subprocess.run(["bash", str(P / "sync" / "sync_outputs.sh")], env=env, capture_output=True, text=True)
    files = ls()
    st = json.loads((share / "state" / "github_status.json").read_text())
    check("sync: on the next run the late file is scanned and blocked", "w/late.txt" not in files and any("late.txt" in b for b in st.get("blocked", [])), st.get("blocked"))
    check("sync: lock path is configurable (tests do not touch the system lock)", (T / "sync2.lock").exists())


def gate(cmd, ev, env):
    r = subprocess.run([str(P / "dispatcher" / cmd[0]), *cmd[1:]], input=json.dumps(ev) if not isinstance(ev, str) else ev,
                       env=env, capture_output=True, text=True)
    try:
        return json.loads(r.stdout)["hookSpecificOutput"]["permissionDecision"]
    except Exception:
        return "allow" if r.returncode == 0 and not r.stdout.strip() else f"error:{r.returncode}:{r.stderr[-200:]}"


def standing_tests():
    org, share = T / "sg_org", T / "sg_srv"
    for d in (org / "roles" / "analyst", org / "handbook", share / "outputs" / "proj", share / "uploads"):
        d.mkdir(parents=True)
    (org / "CLAUDE.md").write_text("rules\n")
    (org / "roles" / "analyst" / "CLAUDE.md").write_text("role\n")
    (org / "roles" / "analyst" / "NOTES.md").write_text("# Notes\nfact one\n")
    (share / "outputs" / "proj" / "link.md").symlink_to(org / "CLAUDE.md")
    env = dict(os.environ, BOX_ORG=str(org), BOX_SHARE=str(share))
    W = lambda path, content="x", **k: {"tool_name": "Write", "tool_input": {"file_path": str(path), "content": content}, **k}
    notes = org / "roles" / "analyst" / "NOTES.md"
    cases = [
        ("deny: edit shared rules", W(org / "CLAUDE.md"), "deny"),
        ("deny: write handbook", W(org / "handbook" / "x.md"), "deny"),
        ("deny: new CLAUDE.local.md in a role folder (would load into every run)", W(org / "roles" / "analyst" / "CLAUDE.local.md"), "deny"),
        ("deny: .claude/settings.json in a role folder", W(org / "roles" / "analyst" / ".claude" / "settings.json"), "deny"),
        ("deny: scratch file in the swarm folder (allow-list)", W(org / "roles" / "analyst" / "plan.json"), "deny"),
        ("deny: walls / state / plans by file tool", W(org / "walls" / "a-to-b" / "x.json"), "deny"),
        ("deny: relative path resolved from cwd into the swarm folder", {"tool_name": "Write", "cwd": str(org / "roles" / "analyst"), "tool_input": {"file_path": "CLAUDE.local.md", "content": "x"}}, "deny"),
        ("deny: symlink in outputs that points at the shared rules", W(share / "outputs" / "proj" / "link.md"), "deny"),
        ("deny: instruction file outside outputs (e.g. home .claude)", W(T / "home" / ".claude" / "CLAUDE.md"), "deny"),
        ("deny: CLAUDE.md in an arbitrary folder outside outputs", W(T / "elsewhere" / "CLAUDE.md"), "deny"),
        ("allow: NOTES.md append", W(notes, "# Notes\nfact one\nfact two\n"), "allow"),
        ("deny: NOTES.md rewrite", W(notes, "# Notes\nreplaced\n"), "deny"),
        ("deny: NOTES.md written by a helper", W(notes, "# Notes\nfact one\nmore\n", agent_id="a1"), "deny"),
        ("allow: deliverable in outputs (even named CLAUDE.md; quarantine handles it)", W(share / "outputs" / "proj" / "CLAUDE.md"), "allow"),
        ("allow: scratch in /tmp", W(T / "tmp_plan.json"), "allow"),
        ("allow: non-file tool ignored", {"tool_name": "Bash", "tool_input": {"command": "ls"}}, "allow"),
        ("deny (fail closed): malformed path on a file tool", {"tool_name": "Write", "tool_input": {"file_path": {"x": 1}, "content": "x"}}, "deny"),
    ]
    for name, ev, want in cases:
        got = gate(["standing-gate"], ev, env)
        check(f"standing-gate {name}", got == want, got)


def subagent_tests():
    org = T / "sa_org"
    (org / "plans" / "p_20261119T000000Z_abcdef").mkdir(parents=True)
    (org / "plans" / "p_20261119T000000Z_abcdef" / "plan.json").write_text(json.dumps({"status": "OPEN", "units": 5}))
    hcfg = T / "harness.json"
    hcfg.write_text(json.dumps({"arm": "reference", "width_cap": 8}))
    env = dict(os.environ, BOX_ORG=str(org), BOX_HARNESS_CONFIG=str(hcfg), BOX_WALL_ID="w1", BOX_ROLE="analyst")
    ev = {"session_id": "s", "tool_use_id": "t1", "tool_name": "Agent",
          "tool_input": {"prompt": "Plan: p_20261119T000000Z_abcdef unit u1\nwork"}}
    check("subagent-gate denies when the plan file makes the check crash (fail closed)", gate(["subagent-gate", "pre"], ev, env) == "deny")
    check("subagent-gate still denies an unplanned launch", gate(["subagent-gate", "pre"], {**ev, "tool_input": {"prompt": "x"}}, env) == "deny")
    check("subagent-gate post (return) is never denied", gate(["subagent-gate", "post"], ev, env) == "allow")
    # S4: a lock held from the shell must not hang the hook into the Claude Code timeout
    (org / "state" / "subagent_active").mkdir(parents=True, exist_ok=True)
    with open(org / "state" / "subagent_active" / ".lock", "a") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        t0 = time.time()
        try:
            r = subprocess.run([str(P / "dispatcher" / "subagent-gate"), "pre"], input=json.dumps(ev), env=env, capture_output=True, text=True, timeout=15)
            out = json.loads(r.stdout)["hookSpecificOutput"]["permissionDecision"] if r.stdout.strip() else "no-decision"
        except subprocess.TimeoutExpired:
            out = "timeout"
        except Exception as e:
            out = f"error:{e}"
        dt = time.time() - t0
    check("subagent-gate denies fast when its lock is held (no hang into the hook timeout)", out == "deny" and dt < 10, (out, round(dt, 1)))
    # round 2: a FIFO in place of the lock file or the session state file must not hang the hook either
    act = org / "state" / "subagent_active"
    for label, fifo in (("lock file", act / ".lock"), ("session state file", act / "s.json")):
        try:
            fifo.unlink()
        except FileNotFoundError:
            pass
        os.mkfifo(fifo)
        t0 = time.time()
        try:
            r = subprocess.run([str(P / "dispatcher" / "subagent-gate"), "pre"], input=json.dumps(ev), env=env, capture_output=True, text=True, timeout=15)
            out = json.loads(r.stdout)["hookSpecificOutput"]["permissionDecision"] if r.stdout.strip() else "no-decision"
            reason = r.stdout
        except subprocess.TimeoutExpired:
            out, reason = "timeout", ""
        dt = time.time() - t0
        fifo.unlink()
        check(f"subagent-gate denies fast with a clear reason when its {label} is a FIFO", out == "deny" and dt < 10 and "regular file" in reason, (out, round(dt, 1)))


def http(method, url, data=None, form=False):
    body, h = None, {}
    if data is not None:
        body = (urllib.parse.urlencode(data) if form else json.dumps(data)).encode()
        h["content-type"] = "application/x-www-form-urlencoded" if form else "application/json"
    req = urllib.request.Request(url, data=body, method=method, headers=h)
    try:
        r = urllib.request.urlopen(req, timeout=10)
        return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def oauth_tests():
    port = 3189
    base = f"http://127.0.0.1:{port}"
    st, share = T / "mcpst", T / "srv"
    st.mkdir()
    env = dict(os.environ, BOX_MCP_STATE=str(st), BOX_SHARE=str(share), BOX_MCP_PORT=str(port), BOX_INTERNAL_HEALTH_PORT="3188",
               BOX_PUBLIC_URL=base, BOX_NAME="Test Box", BOX_OAUTH_MAX_CLIENTS="5", BOX_OAUTH_MAX_PENDING="3", BOX_CREDIT_DIR=str(T / "credit"))
    srv = subprocess.Popen(["node", "src/server.js"], cwd=P / "box-mcp", env=env, stdout=open(T / "mcp.log", "w"), stderr=subprocess.STDOUT)
    try:
        for _ in range(50):
            try:
                if http("GET", base + "/healthz")[0] == 200:
                    break
            except Exception:
                pass
            time.sleep(0.2)
        meta = json.loads(http("GET", base + "/.well-known/oauth-authorization-server")[1])
        reg = lambda uri: http("POST", meta["registration_endpoint"], {"client_name": "x", "redirect_uris": [uri], "grant_types": ["authorization_code"],
                                                                      "response_types": ["code"], "token_endpoint_auth_method": "none"})
        s, b = reg("https://evil.example/cb")
        check("oauth: registration with a redirect host outside the allow-list refused", s == 400 and b"invalid_client_metadata" in b, (s, b[:200]))
        s, _ = reg("http://claude.ai/api/mcp/auth_callback")
        check("oauth: non-https redirect to a remote host refused", s == 400)
        ids = []
        for _ in range(8):
            s, b = reg("https://claude.ai/api/mcp/auth_callback")
            ids.append(json.loads(b).get("client_id") if s == 201 else None)
        check("oauth: allow-listed redirect registers", all(ids), ids)
        n = len(json.loads((st / "oauth.json").read_text())["clients"])
        check("oauth: client store bounded (oldest unused evicted)", n <= 5, n)
        cid = ids[-1]
        q = lambda: urllib.parse.urlencode({"response_type": "code", "client_id": cid, "redirect_uri": "https://claude.ai/api/mcp/auth_callback",
                                            "code_challenge": "x" * 43, "code_challenge_method": "S256", "state": "s"})
        pages = [http("GET", meta["authorization_endpoint"] + "?" + q()) for _ in range(6)]
        check("oauth: consent page names the redirect host", pages[0][0] == 200 and b"claude.ai" in pages[0][1], pages[0][1][:300])
        n = len(json.loads((st / "oauth.json").read_text())["pending"])
        check("oauth: pending sign-ins bounded", n <= 3, n)
        mcp_boundary_tests(base, env, share)
    finally:
        srv.terminate()
        try:
            srv.wait(5)
        except Exception:
            srv.kill()


def mcp_tool(base, token, name, args=None):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args or {}}}).encode()
    req = urllib.request.Request(base + "/mcp", data=body, method="POST", headers={"authorization": f"Bearer {token}",
                                 "content-type": "application/json", "accept": "application/json, text/event-stream"})
    txt = urllib.request.urlopen(req, timeout=30).read().decode()
    msg = next((json.loads(l[6:]) for l in txt.splitlines() if l.startswith("data: ")), None) or json.loads(txt)
    res = msg["result"]
    t = res["content"][0]["text"]
    try:
        return res.get("isError", False), json.loads(t)
    except ValueError:
        return res.get("isError", False), t


def mcp_boundary_tests(base, env, share):
    """S1/S2: read_output and the data export check binary files, .github/, big files, unreadable files."""
    tok = subprocess.run(["node", "src/admin.js", "create-token", "t"], cwd=P / "box-mcp", env=env, capture_output=True, text=True).stdout.strip()
    out = share / "outputs" / "mcp"
    (out / ".github").mkdir(parents=True, exist_ok=True)
    (out / "clean.md").write_text("fine\n")
    (out / "nul.bin").write_bytes(b"\0\x01" + SECRET.encode() + b"\0")
    (out / ".github" / "leak.yml").write_text(f"token: {SECRET}\n")
    (out / "big.log").write_bytes(b"y" * (6 * 1024 * 1024) + f"\ntoken={SECRET}\n".encode())
    err, _ = mcp_tool(base, tok, "read_output", {"path": "mcp/nul.bin"})
    check("read_output: binary (NUL) file carrying a credential refused", err)
    err, _ = mcp_tool(base, tok, "read_output", {"path": "mcp/big.log"})
    check("read_output: credential beyond the first 5 MB refused", err)
    err, ex = mcp_tool(base, tok, "request_data_export", {})
    names = []
    if not err and isinstance(ex, dict):
        data = urllib.request.urlopen(ex["download_url"], timeout=30).read()
        with tarfile.open(fileobj=io.BytesIO(data)) as tf:
            names = tf.getnames()
    check("export: created", not err and names, ex)
    check("export: clean file included", "outputs/mcp/clean.md" in names, names[:20])
    check("export: .github/ file carrying a credential left out", "outputs/mcp/.github/leak.yml" not in names, [n for n in names if "github" in n])
    check("export: binary (NUL) file carrying a credential left out", "outputs/mcp/nul.bin" not in names)
    check("export: credential beyond the first 5 MB left out", "outputs/mcp/big.log" not in names)
    (out / "locked.txt").write_text(f"token={SECRET}\n")
    (out / "locked.txt").chmod(0)
    err, ex = mcp_tool(base, tok, "request_data_export", {})
    names = []
    if not err and isinstance(ex, dict):
        with tarfile.open(fileobj=io.BytesIO(urllib.request.urlopen(ex["download_url"], timeout=30).read())) as tf:
            names = tf.getnames()
    check("export: still works with an unreadable file present, and leaves it out", not err and "outputs/mcp/clean.md" in names and "outputs/mcp/locked.txt" not in names, (err, ex if err else names[:10]))
    (out / "locked.txt").chmod(0o644)
    # round 2: UTF-16 credential in outputs and a credential in uploads/ (the swarm can write there too)
    (out / "wide.txt").write_bytes(f"token={SECRET}\n".encode("utf-16"))
    (share / "uploads").mkdir(exist_ok=True)
    (share / "uploads" / "client-brief.txt").write_text("brief\n")
    (share / "uploads" / "copied.json").write_text(json.dumps({"token": SECRET}))
    err, _ = mcp_tool(base, tok, "read_output", {"path": "mcp/wide.txt"})
    check("read_output: credential written as UTF-16 refused", err)
    err, ex = mcp_tool(base, tok, "request_data_export", {})
    names = []
    if not err and isinstance(ex, dict):
        with tarfile.open(fileobj=io.BytesIO(urllib.request.urlopen(ex["download_url"], timeout=30).read())) as tf:
            names = tf.getnames()
    check("export: UTF-16 credential file left out", names and "outputs/mcp/wide.txt" not in names, names[:10])
    check("export: uploads are checked too (credential copied into uploads/ left out, other uploads kept)",
          "uploads/copied.json" not in names and "uploads/client-brief.txt" in names, [n for n in names if n.startswith("uploads/")])
    # round 3: read_output against a writer flipping the file between clean text and a stored credential
    race = out / "race.txt"
    clean, dirty = ("c" * (len(SECRET) + 8)).encode(), f"token={SECRET}\n".encode()
    clean = clean[:len(dirty)]
    race.write_bytes(clean)
    stop = threading.Event()
    def flipper():
        fd = os.open(race, os.O_WRONLY)
        try:
            while not stop.is_set():
                os.pwrite(fd, dirty, 0)
                os.pwrite(fd, clean, 0)
        finally:
            os.close(fd)
    th = threading.Thread(target=flipper, daemon=True)
    th.start()
    leaked = served = blocked = 0
    for _ in range(1500):
        err, r = mcp_tool(base, tok, "read_output", {"path": "mcp/race.txt"})
        if err:
            blocked += 1
        else:
            served += 1
            if SECRET in json.dumps(r):
                leaked += 1
    stop.set()
    th.join()
    check("read_output against a racing writer: 0 replies carry the credential", leaked == 0, {"leaked": leaked, "served": served, "blocked": blocked})
    check("read_output against a racing writer: the race was real (both clean and blocked replies seen)", served > 0 and blocked > 0, {"served": served, "blocked": blocked})
    race.unlink()
    # round 3: hard-linked file (a link can point at a file outside the folder)
    (T / "hl_outside.txt").write_text("OUTSIDE-HARDLINK-MARKER\n")
    os.link(T / "hl_outside.txt", out / "hl.txt")
    err, _ = mcp_tool(base, tok, "read_output", {"path": "mcp/hl.txt"})
    check("read_output: hard-linked file refused", err)
    # round 3: export while a shared mapping flips the file (a write to an already-dirty page leaves mtime/ctime alone)
    mm = out / "mm.txt"
    mm.write_bytes(clean)
    stop = threading.Event()
    def mapper():
        fd = os.open(mm, os.O_RDWR)
        m = mmap.mmap(fd, len(clean), mmap.MAP_SHARED, mmap.PROT_READ | mmap.PROT_WRITE)
        try:
            while not stop.is_set():
                m[:] = dirty
                m[:] = clean
        finally:
            m.close()
            os.close(fd)
    th = threading.Thread(target=mapper, daemon=True)
    th.start()
    leaks = exports = 0
    names_hl = []
    for _ in range(25):
        err, ex = mcp_tool(base, tok, "request_data_export", {})
        if err or not isinstance(ex, dict):
            continue
        exports += 1
        with tarfile.open(fileobj=io.BytesIO(urllib.request.urlopen(ex["download_url"], timeout=30).read())) as tf:
            names_hl = tf.getnames()
            if "outputs/mcp/mm.txt" in names_hl and SECRET.encode() in tf.extractfile("outputs/mcp/mm.txt").read():
                leaks += 1
    stop.set()
    th.join()
    check("export against a shared-mmap writer: 0 archives carry the credential", exports > 0 and leaks == 0, {"exports": exports, "leaks": leaks})
    check("export: hard-linked file left out", names_hl and "outputs/mcp/hl.txt" not in names_hl)
    mm.unlink()
    (out / "hl.txt").unlink()
    # round 2: the export's checked open refuses a folder that was swapped for a link after the listing
    js = """
import * as s from './src/store.js';
import fs from 'node:fs';
const [outs] = [await s.listAllFiles('outputs')];
const f = outs.find((x) => x.path === 'swapdir/f.txt');
let c = 'refused'; try { const o = await s.openChecked('outputs', 'swapdir/f.txt', f.sig); await o.fh.close(); c = 'opened'; } catch (e) { c = 'refused: ' + e.message; }
fs.renameSync(process.env.SHARE + '/outputs/swapdir', process.env.SHARE + '/outputs/swapdir.real');
fs.symlinkSync(process.env.OUTSIDE, process.env.SHARE + '/outputs/swapdir');
let a = 'opened'; try { const o = await s.openChecked('outputs', 'swapdir/f.txt', f.sig); await o.fh.close(); } catch (e) { a = 'refused'; }
fs.unlinkSync(process.env.SHARE + '/outputs/swapdir');
fs.renameSync(process.env.SHARE + '/outputs/swapdir.real', process.env.SHARE + '/outputs/swapdir');
fs.writeFileSync(process.env.SHARE + '/outputs/swapdir/f.txt.new', 'other'); fs.renameSync(process.env.SHARE + '/outputs/swapdir/f.txt.new', process.env.SHARE + '/outputs/swapdir/f.txt');
let b = 'opened'; try { const o = await s.openChecked('outputs', 'swapdir/f.txt', f.sig); await o.fh.close(); } catch (e) { b = 'refused'; }
console.log(JSON.stringify({ unchanged: c, swapped_folder: a, replaced_file: b }));
"""
    (share / "outputs" / "swapdir").mkdir(exist_ok=True)
    (share / "outputs" / "swapdir" / "f.txt").write_text("inside\n")
    outside = T / "outside_mcp"
    outside.mkdir(exist_ok=True)
    (outside / "f.txt").write_text("OUTSIDE\n")
    r = subprocess.run(["node", "--input-type=module", "-e", js], cwd=P / "box-mcp", capture_output=True, text=True,
                       env=dict(env, SHARE=str(share), OUTSIDE=str(outside)))
    try:
        o = json.loads(r.stdout.strip().splitlines()[-1])
    except Exception:
        o = {"error": r.stderr[-300:]}
    check("export check: an unchanged file opens (control)", o.get("unchanged") == "opened", o)
    check("export check: a folder swapped for a link after the listing is refused", o.get("unchanged") == "opened" and o.get("swapped_folder") == "refused", o)
    check("export check: a file replaced after the listing is refused (inode changed)", o.get("unchanged") == "opened" and o.get("replaced_file") == "refused", o)


def main():
    try:
        dispatcher_tests()
        store_tests()
        sync_tests()
        sync_race_tests()
        sync_swap_tests()
        standing_tests()
        subagent_tests()
        oauth_tests()
    finally:
        shutil.rmtree(T, ignore_errors=True)
    print("\nRESULT:", "ALL PASSED" if not FAILS else f"{len(FAILS)} FAILED: {FAILS}")
    return 1 if FAILS else 0


if __name__ == "__main__":
    sys.exit(main())
