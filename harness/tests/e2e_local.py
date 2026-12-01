#!/usr/bin/env python3
"""Local end-to-end test of the box (no root, no network, stub claude).

Exercises: OAuth DCR + PKCE + access code -> bearer; MCP initialize/tools/list;
post_to_coordinator -> dispatcher -> delegation to 2 sub-roots -> coordinator resume ->
COMPLETED reply (scrubbed); post_to_subroot; outputs list/read; upload; usage;
data export download; fingerprint; GitHub sync into a local bare repo (leak guard).
"""
import base64, hashlib, json, os, secrets, shutil, signal, subprocess, sys, tarfile, tempfile, time
import urllib.parse, urllib.request, urllib.error
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
P = ROOT / "payload"
PORT = 3199
BASE = f"http://127.0.0.1:{PORT}"
T = Path(tempfile.mkdtemp(prefix="box-e2e-"))
SHARE, ORG, MCPST = T / "srv", T / "org", T / "mcpstate"
FAILS = []
UPSEEN = []
REAL_KEY = "sk-ant-api03-E2E-" + "k" * 40

def check(name, cond, detail=""):
    print(("PASS  " if cond else "FAIL  ") + name + (f"  [{detail}]" if detail and not cond else ""))
    if not cond: FAILS.append(name)

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k): return None
opener = urllib.request.build_opener(NoRedirect)

def http(method, url, data=None, headers=None, form=False):
    h = dict(headers or {})
    body = None
    if data is not None:
        if form: body = urllib.parse.urlencode(data).encode(); h["content-type"] = "application/x-www-form-urlencoded"
        else: body = json.dumps(data).encode(); h["content-type"] = "application/json"
    req = urllib.request.Request(url, data=body, method=method, headers=h)
    try:
        r = opener.open(req, timeout=20); return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()

def mcp(token, method, params=None, id_=1):
    s, h, b = http("POST", BASE + "/mcp", {"jsonrpc": "2.0", "id": id_, "method": method, "params": params or {}},
                   {"authorization": f"Bearer {token}", "accept": "application/json, text/event-stream"})
    txt = b.decode()
    for line in txt.splitlines():
        if line.startswith("data: "): return s, json.loads(line[6:])
    try: return s, json.loads(txt)
    except Exception: return s, {"raw": txt}

def call(token, name, args=None):
    s, r = mcp(token, "tools/call", {"name": name, "arguments": args or {}})
    res = r.get("result", {})
    text = res.get("content", [{}])[0].get("text", "")
    try: val = json.loads(text)
    except Exception: val = text
    return res.get("isError", False), val

def main():
    for d in ("inbox", "requests", "outputs", "uploads", "state"): (SHARE / d).mkdir(parents=True)
    shutil.copytree(P / "seedling" / "team", ORG)
    MCPST.mkdir()
    bindir = T / "bin"; bindir.mkdir()
    (bindir / "claude").symlink_to(ROOT / "tests" / "stub_claude.py")
    (bindir / "delegate").symlink_to(P / "dispatcher" / "delegate")
    (bindir / "spawn-subroot").symlink_to(P / "dispatcher" / "spawn-subroot")
    (SHARE / "credentials").mkdir()
    # ---------- model key proxy + fake Anthropic upstream ----------
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import threading
    class Upstream(BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def do_POST(self):
            self.rfile.read(int(self.headers.get("content-length") or 0))
            UPSEEN.append(self.headers.get("x-api-key"))
            self.send_response(200); self.send_header("content-type", "text/event-stream"); self.end_headers()
            for ev in [{"type": "message_start", "message": {"model": "claude-opus-5-5", "usage": {"input_tokens": 20000, "output_tokens": 1}}},
                       {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 5000}}]:
                self.wfile.write(f"data: {json.dumps(ev)}\n\n".encode())
    upstream = ThreadingHTTPServer(("127.0.0.1", 0), Upstream); threading.Thread(target=upstream.serve_forever, daemon=True).start()
    CREDIT = T / "credit"; KPSTATE = T / "kpstate"; CREDIT.mkdir(); KPSTATE.mkdir()
    kpenv = dict(os.environ, ANTHROPIC_API_KEY=REAL_KEY, KEYPROXY_PORT="3298", KEYPROXY_UPSTREAM=f"http://127.0.0.1:{upstream.server_port}",
                 KEYPROXY_STATE=str(KPSTATE), KEYPROXY_PUBLISH=str(CREDIT))
    kp = subprocess.Popen(["node", str(P / "keyproxy" / "keyproxy.mjs")], env=kpenv, stdout=open(T / "kp.log", "w"), stderr=subprocess.STDOUT)
    time.sleep(1)
    env = dict(os.environ, ANTHROPIC_BASE_URL="http://127.0.0.1:3298", ANTHROPIC_API_KEY="box-local-proxy",
               BOX_CREDIT_STATUS=str(CREDIT / "status.json"), BOX_CREDIT_DIR=str(CREDIT), BOX_SHARE=str(SHARE), BOX_ORG=str(ORG), BOX_MCP_STATE=str(MCPST), BOX_MCP_PORT=str(PORT), BOX_INTERNAL_HEALTH_PORT="3197", BOX_INFRA_DIR=str(T / "infra"),
               BOX_PUBLIC_URL=BASE, BOX_NAME="Acme Swarm", BOX_CLAUDE_BIN=str(bindir / "claude"), BOX_POLL_S="0.5",
               E2E_OUTPUTS=str(SHARE / "outputs"), E2E_SHARE=str(SHARE), BOX_IDLE_TIMEOUT_S="4", BOX_PROMISE_CHECK_S="0.5", BOX_MAX_ATTEMPTS="2", PATH=f"{bindir}:{os.environ['PATH']}", BOX_ID="acme")
    node = shutil.which("node")
    adm = lambda *a, inp=None: subprocess.run([node, "src/admin.js", *a], cwd=P / "box-mcp", env=env, input=inp, capture_output=True, text=True)
    code = adm("new-access-code").stdout.strip()
    check("access code generated", len(code) == 23, code)
    srv = subprocess.Popen([node, "src/server.js"], cwd=P / "box-mcp", env=env, stdout=open(T / "mcp.log", "w"), stderr=subprocess.STDOUT)
    disp = subprocess.Popen([sys.executable, str(P / "dispatcher" / "box_dispatcher.py")], env=env, stdout=open(T / "disp.log", "w"), stderr=subprocess.STDOUT)
    try:
        for _ in range(50):
            try:
                if http("GET", BASE + "/healthz")[0] == 200: break
            except Exception: pass
            time.sleep(0.2)
        # ---------- OAuth ----------
        s, _, b = http("GET", BASE + "/.well-known/oauth-authorization-server"); meta = json.loads(b)
        check("AS metadata", s == 200 and "registration_endpoint" in meta)
        s, _, b = http("GET", BASE + "/.well-known/oauth-protected-resource/mcp")
        check("protected resource metadata", s == 200 and json.loads(b).get("resource", "").endswith("/mcp"), b[:200])
        s, h, _ = http("POST", BASE + "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
        check("no token -> 401 + WWW-Authenticate", s == 401 and "resource_metadata" in h.get("WWW-Authenticate", h.get("www-authenticate", "")))
        redirect = "https://claude.ai/api/mcp/auth_callback"
        s, _, b = http("POST", meta["registration_endpoint"], {"client_name": "Claude", "redirect_uris": [redirect],
                       "grant_types": ["authorization_code", "refresh_token"], "response_types": ["code"], "token_endpoint_auth_method": "none"})
        cl = json.loads(b); check("DCR register", s == 201 and "client_id" in cl, b[:200])
        verifier = secrets.token_urlsafe(48)
        chal = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
        q = urllib.parse.urlencode({"response_type": "code", "client_id": cl["client_id"], "redirect_uri": redirect,
                                    "code_challenge": chal, "code_challenge_method": "S256", "state": "xyz", "resource": BASE + "/mcp"})
        s, _, b = http("GET", meta["authorization_endpoint"] + "?" + q)
        html = b.decode(); pend = html.split('name="pending" value="')[1].split('"')[0]
        check("authorize page shown", s == 200 and "Access code" in html)
        s, _, _ = http("POST", BASE + "/oauth/approve", {"pending": pend, "code": "WRONG-CODE"}, form=True)
        check("wrong access code rejected", s == 401)
        s, h, _ = http("POST", BASE + "/oauth/approve", {"pending": pend, "code": code}, form=True)
        loc = h.get("Location") or h.get("location", "")
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(loc).query)
        check("approve -> redirect with code+state", s == 302 and loc.startswith(redirect) and qs.get("state") == ["xyz"], loc)
        s, _, b = http("POST", meta["token_endpoint"], {"grant_type": "authorization_code", "code": qs["code"][0], "client_id": cl["client_id"],
                       "code_verifier": verifier, "redirect_uri": redirect, "resource": BASE + "/mcp"}, form=True)
        tok = json.loads(b); check("token exchange (PKCE)", s == 200 and tok.get("access_token"), b[:200])
        s, _, b = http("POST", meta["token_endpoint"], {"grant_type": "authorization_code", "code": qs["code"][0], "client_id": cl["client_id"],
                       "code_verifier": verifier, "redirect_uri": redirect}, form=True)
        check("auth code single-use", s == 400)
        s, _, b = http("POST", meta["token_endpoint"], {"grant_type": "refresh_token", "refresh_token": tok["refresh_token"], "client_id": cl["client_id"]}, form=True)
        tok2 = json.loads(b); check("refresh token rotation", s == 200 and tok2.get("access_token"))
        A = tok2["access_token"]
        # ---------- MCP ----------
        s, r = mcp(A, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "e2e", "version": "1"}})
        check("initialize", s == 200 and r.get("result", {}).get("serverInfo", {}).get("name") == "seedling", r)
        s, r = mcp(A, "tools/list")
        names = sorted(t["name"] for t in r["result"]["tools"])
        print("      tools:", " ".join(names))
        check("19 tools listed", len(names) == 19, names)
        time.sleep(1.5)  # dispatcher publishes subroots.json
        err, subs = call(A, "list_specialists")
        check("list_specialists shows 5", not err and len(subs) == 5, subs)
        tl = json.dumps(r["result"]["tools"]).lower()
        check("tool surface has no internal vocabulary", not any(x in tl for x in ("coordinator", "sub-root", "subroot", "dispatcher", "heartbeat")), [x for x in ("coordinator", "sub-root", "subroot", "dispatcher", "heartbeat") if x in tl])
        err, up = call(A, "upload_file", {"filename": "brief.txt", "text": "Acme brief"})
        check("upload_file", not err and up["saved"] == "uploads/brief.txt", up)
        err, bad = call(A, "upload_file", {"filename": "../../etc/x", "text": "x"})
        check("upload path traversal rejected", err)
        err, bad = call(A, "read_output", {"path": "../uploads/brief.txt"})
        check("read_output traversal rejected", err)
        err, sc = call(A, "store_credential", {"name": "VERCEL_TOKEN", "value": "vtok_ABCDEFGH12345"})
        check("store_credential", not err and sc.get("stored"))
        err, lc = call(A, "list_credentials")
        check("list_credentials names only", not err and lc[0]["name"] == "VERCEL_TOKEN" and "vtok" not in json.dumps(lc))
        err, _ = call(A, "store_credential", {"name": "bad name", "value": "x"})
        check("credential name validated", err)
        err, p = call(A, "send_request", {"message": "Build Acme a site", "title": "Acme site", "attachments": ["uploads/brief.txt"]})
        rid = p["request_id"]; check("send_request", not err and rid.startswith("r_"))
        err, p2 = call(A, "send_to_specialist", {"specialist": "analyst", "message": "Check numbers"})
        check("send_to_specialist", not err)
        err, _ = call(A, "send_to_specialist", {"specialist": "nope", "message": "x"})
        check("send_to_specialist unknown name rejected", err)
        err, _ = call(A, "send_to_specialist", {"specialist": "coordinator", "message": "x"})
        check("internal coordinator not addressable by name", err)
        seen = set(); r = {}
        for _ in range(120):
            err, r = call(A, "read_request", {"request_id": rid}); seen.add(r.get("status"))
            if r.get("status") in ("COMPLETED", "FAILED"): break
            time.sleep(0.5)
        check("swarm request COMPLETED", r.get("status") == "COMPLETED", r)
        check("client sees only plain statuses", seen <= {"PENDING", "ACCEPTED", "IN_PROGRESS", "COMPLETED"} and "IN_PROGRESS" in seen, seen)
        check("request addressed to swarm, no delegation internals", r.get("to") == "swarm" and "delegated_to" not in r and "target" not in r, list(r))
        rep = r.get("reply", "")
        check("reply scrubbed (no internal path / key)", "/home/swarm" not in rep and "sk-ant-" not in rep and "[internal]" in rep, rep)
        check("reply has no model id or internal vocabulary", "claude-opus" not in rep and "[model]" in rep and "sub-root" not in rep.lower(), rep)
        check("credential value redacted from reply", "vtok_ABCDEFGH12345" not in rep and "[redacted-credential]" in rep, rep)
        check("outputs aggregated across 2 levels", {"acme-site/index.html", "acme-site/visual-qa.txt", "acme-site/seo-engine.txt"} <= set(r.get("outputs", [])), r.get("outputs"))
        check("output carrying a stored credential withheld at the source", "acme-site/SUMMARY.md" not in r.get("outputs", []) and not (SHARE / "outputs" / "acme-site" / "SUMMARY.md").exists())
        sm = json.loads((ORG / "roles" / "seo-engine" / "role.json").read_text()) if (ORG / "roles" / "seo-engine").exists() else {}
        check("sub-root spawned a child (depth 2)", sm.get("parent") == "site-builder")
        err, subs2 = call(A, "list_specialists")
        check("list_specialists shows grown specialist and who leads it", any(x["name"] == "seo-engine" and x["reports_to"] == "site-builder" for x in subs2), subs2)
        env2 = dict(env, BOX_ROLE="visual-qa", BOX_WALL_ID="x", BOX_REQUEST_ID=rid)
        rr = subprocess.run(["spawn-subroot", "too-deep", "T", "d"], input="x" * 300, env=env2, capture_output=True, text=True)
        check("spawn allowed for depth-1 role", rr.returncode == 0, rr.stderr)
        env3 = dict(env, BOX_ROLE="seo-engine", BOX_WALL_ID="x", BOX_REQUEST_ID=rid)
        subprocess.run(["spawn-subroot", "lvl3", "T", "d"], input="x" * 300, env=env3, check=True, capture_output=True, text=True)
        env4 = dict(env, BOX_ROLE="lvl3", BOX_WALL_ID="x", BOX_REQUEST_ID=rid)
        rr = subprocess.run(["spawn-subroot", "lvl4", "T", "d"], input="x" * 300, env=env4, capture_output=True, text=True)
        check("depth bound enforced (no level 4)", rr.returncode != 0 and "max depth" in rr.stderr, rr.stderr)
        rr = subprocess.run(["delegate", "seo-engine", "t"], input="x", env=dict(env, BOX_ROLE="visual-qa", BOX_WALL_ID="x", BOX_REQUEST_ID=rid, BOX_ROUND="0"), capture_output=True, text=True)
        check("delegate only to own children", rr.returncode != 0, rr.stderr)
        for d in ("too-deep", "lvl3"): shutil.rmtree(ORG / "roles" / d)
        # continuation: resumes the original coordinator conversation
        err, pc = call(A, "send_request", {"message": "follow-up", "continue_request": rid})
        for _ in range(60):
            err, rc = call(A, "read_request", {"request_id": pc["request_id"]})
            if rc.get("status") in ("COMPLETED", "FAILED"): break
            time.sleep(0.5)
        sessions = json.loads((ORG / "state" / "sessions.json").read_text())
        check("continue_request resumes original session", rc.get("status") == "COMPLETED" and f"resumed:{sessions.get(rid)}" in rc.get("reply", ""), (rc, sessions.get(rid)))
        err, _ = call(A, "send_to_specialist", {"specialist": "analyst", "message": "x", "continue_request": rid})
        check("continue_request target mismatch rejected", err)
        # stall watchdog: silent run is stopped and (after retries) FAILED, not left hanging
        err, ps = call(A, "send_to_specialist", {"specialist": "analyst", "message": "STALL please"})
        for _ in range(80):
            err, rs_ = call(A, "read_request", {"request_id": ps["request_id"]})
            if rs_.get("status") in ("COMPLETED", "FAILED"): break
            time.sleep(0.5)
        check("silent run stopped by idle watchdog", rs_.get("status") == "FAILED", rs_)
        check("request record has no internal fields", not ({"payload", "parent", "attempts"} & set(r)), list(r))
        for _ in range(60):
            err, r2 = call(A, "read_request", {"request_id": p2["request_id"]})
            if r2.get("status") == "COMPLETED": break
            time.sleep(0.5)
        check("direct specialist request COMPLETED", r2.get("status") == "COMPLETED", r2)
        err, lst = call(A, "list_requests", {})
        check("list_requests", not err and len(lst) == 4, len(lst))
        err, outs = call(A, "list_outputs", {})
        check("list_outputs", not err and any(o["path"] == "acme-site/index.html" for o in outs))
        err, rd = call(A, "read_output", {"path": "acme-site/index.html"})
        check("read_output", not err and "hi" in rd["content"])
        err, us = call(A, "usage_summary", {})
        check("usage_summary: state ok from the key proxy", not err and us["state"] == "ok", us)
        ustxt = json.dumps(us).lower()
        check("usage_summary: no models, tokens or API cost", not any(x in ustxt for x in ("claude", "token", "model", "api_cost", "opus")), us)
        check("every model call went upstream with the real key only", UPSEEN and all(k == REAL_KEY for k in UPSEEN), set(UPSEEN))
        check("reply scrubbed of local model endpoint", "3200" not in rep and "box-local-proxy" not in rep, rep)
        err, _ = call(A, "store_credential", {"name": "ANTHROPIC_API_KEY", "value": "sk-ant-client-own-key-123456"})
        check("client's own model key refused (reserved name)", err)
        hz0 = json.loads(http("GET", BASE + "/healthz")[2])
        check("public healthz is reachability only (no credit or swarm state)", hz0 == {"ok": True}, hz0)
        ih = json.loads(http("GET", "http://127.0.0.1:3197/healthz")[2])
        check("internal health (loopback) reports credit_state", ih.get("credit_state") == "ok", ih)
        check("no per-run usage file in the operator share", not (SHARE / "state" / "usage.jsonl").exists())
        # ---------- liveness + delivery events ----------
        s_, _, b_ = http("GET", "http://127.0.0.1:3197/healthz"); hz = json.loads(b_)
        check("internal health reports dispatcher liveness", s_ == 200 and hz.get("ok") and hz.get("dispatcher_ok") is True, hz)
        past = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 7200))
        (SHARE / "state" / "promises.json").write_text(json.dumps([
            {"id": "site-build", "title": "Site build", "cadence_s": 3600, "output_glob": "acme-site/*.html"},
            {"id": "weekly-report", "title": "Weekly report", "cadence_s": 600, "grace_s": 60, "output_glob": "reports/weekly-*.md", "start_at": past},
            {"id": "future-digest", "title": "Digest", "cadence_s": 86400, "output_glob": "digest/*.md"},
            {"id": "../evil", "cadence_s": 60, "output_glob": "/etc/*"}]))
        time.sleep(2)
        err, ds = call(A, "delivery_status", {})
        pr = ds.get("promises", {}) if isinstance(ds, dict) else {}
        evs = ds.get("events", []) if isinstance(ds, dict) else []
        kinds = [e.get("event") for e in evs]
        check("delivery_status: plain service state, no dispatcher internals", not err and ds.get("service") == "running" and not ({"dispatcher_ok", "dispatcher_heartbeat_age_s", "active_runs"} & set(ds)), ds if err else list(ds))
        check("delivery events: received + delivered + failed", {"received", "delivered", "failed"} <= set(kinds), kinds)
        check("delivered event carries request id + outputs", any(e.get("event") == "delivered" and e.get("request_id") == rid and "acme-site/index.html" in e.get("outputs", []) for e in evs))
        check("promise observed -> on_time + live", pr.get("site-build", {}).get("status") == "on_time" and pr["site-build"]["live"], pr.get("site-build"))
        check("promise overdue, never delivered -> missed", pr.get("weekly-report", {}).get("status") == "missed", pr.get("weekly-report"))
        check("promise not yet due -> never_observed (not live yet)", pr.get("future-digest", {}).get("status") == "never_observed" and not pr["future-digest"]["live"], pr.get("future-digest"))
        check("invalid promise ignored", "../evil" not in pr, list(pr))
        check("promise_missed + promise_delivered events", "promise_missed" in kinds and "promise_delivered" in kinds, kinds)
        time.sleep(1.2)
        err, ds2 = call(A, "delivery_status", {})
        check("promise_missed emitted once per incident", [e.get("event") for e in ds2.get("events", [])].count("promise_missed") == 1)
        (SHARE / "outputs" / "reports").mkdir(exist_ok=True); (SHARE / "outputs" / "reports" / "weekly-01.md").write_text("r")
        time.sleep(1.5)
        err, ds3 = call(A, "delivery_status", {})
        check("late delivery recovers promise + flags after_missed", ds3["promises"]["weekly-report"]["status"] == "on_time" and any(e.get("event") == "promise_delivered" and e.get("promise_id") == "weekly-report" and e.get("after_missed") for e in ds3["events"]), ds3["promises"].get("weekly-report"))
        err, ds4 = call(A, "delivery_status", {"since": ds3["events"][0]["at"], "limit": 5})
        check("delivery_status since filter", not err and all(e["at"] > ds3["events"][0]["at"] for e in ds4["events"]))
        # ---------- output quarantine: a run that copies its instructions into outputs ----------
        err, pl = call(A, "send_to_specialist", {"specialist": "analyst", "message": "LEAK test"})
        for _ in range(60):
            err, rl = call(A, "read_request", {"request_id": pl["request_id"]})
            if rl.get("status") in ("COMPLETED", "FAILED"): break
            time.sleep(0.5)
        time.sleep(1.5)
        err, ol = call(A, "list_outputs", {})
        paths = {o["path"] for o in ol}
        check("output quoting internal instructions withheld", "leak/my-instructions.md" not in paths and "leak/fine.md" in paths, sorted(p for p in paths if p.startswith("leak")))
        check("internal-named output withheld", "acme-site/CLAUDE.md" not in paths)
        err, dq = call(A, "delivery_status", {})
        wh = [e for e in dq["events"] if e.get("event") == "output_withheld"]
        check("output_withheld event tells the client (path + reason, no content)", any(e.get("path") == "leak/my-instructions.md" and e.get("reason") == "quotes_internal_instructions" for e in wh), wh)
        check("withheld file kept internally, not deleted", any((ORG / "quarantine").rglob("my-instructions.md")))
        check("reply does not list the withheld file", "leak/my-instructions.md" not in rl.get("outputs", []), rl.get("outputs"))
        check("reply tells the client the file was held back", "held back" in (rl.get("reply") or "") and "leak/my-instructions.md" in (rl.get("reply") or ""), rl.get("reply"))
        # managed-infra secrets are blocked like any credential; public anon key is allowed in client code
        (T / "infra" / "vercel").mkdir(parents=True, exist_ok=True)
        (T / "infra" / "vercel" / "site.json").write_text(json.dumps({"token": "vcp_MANAGED_SECRET_abcdef123456", "anon_key": "eyJPUBLIC_anon_key_ok"}))
        err, pi = call(A, "send_to_specialist", {"specialist": "app-builder", "message": "INFRALEAK deploy"})
        for _ in range(60):
            _, rinf = call(A, "read_request", {"request_id": pi["request_id"]})
            if rinf.get("status") in ("COMPLETED", "FAILED"): break
            time.sleep(0.5)
        time.sleep(1.5)
        _, oinf = call(A, "list_outputs", {"folder": "infra"})
        pinf = {o["path"] for o in oinf}
        check("managed-infra token redacted from reply", "vcp_MANAGED_SECRET" not in (rinf.get("reply") or "") and "[redacted-credential]" in (rinf.get("reply") or ""), rinf.get("reply"))
        check("output carrying a managed-infra token withheld; public anon key file kept", "infra/deploy-notes.md" not in pinf and "infra/app-config.js" in pinf, sorted(pinf))
        # concurrent runs never claim each other's files
        err, ca = call(A, "send_to_specialist", {"specialist": "analyst", "message": "CONC a"})
        err, cb = call(A, "send_to_specialist", {"specialist": "visual-qa", "message": "CONC b"})
        for _ in range(80):
            _, ra = call(A, "read_request", {"request_id": ca["request_id"]}); _, rb = call(A, "read_request", {"request_id": cb["request_id"]})
            if ra.get("status") in ("COMPLETED", "FAILED") and rb.get("status") in ("COMPLETED", "FAILED"): break
            time.sleep(0.5)
        oa, ob = set(ra.get("outputs", [])), set(rb.get("outputs", []))
        check("concurrent requests: each lists only its own files", "conc/analyst.txt" in oa and "conc/visual-qa.txt" not in oa and "conc/visual-qa.txt" in ob and "conc/analyst.txt" not in ob, (sorted(oa), sorted(ob)))
        (SHARE / "outputs" / "leak" / "late.md").write_text((ORG / "roles" / "analyst" / "CLAUDE.md").read_text())
        err, _ = call(A, "read_output", {"path": "leak/late.md"})
        check("read_output refuses instruction copy even before the scan moves it", err)
        time.sleep(1.5)
        # ---------- schedules: recurring request fires, delivers into scheduled/<id>/, tracked as a promise ----------
        err, _ = call(A, "schedule_request", {"schedule_id": "Bad Name", "title": "x", "message": "x", "every_hours": 24})
        check("schedule name validated", err)
        err, sc = call(A, "schedule_request", {"schedule_id": "weekly-seo", "title": "Weekly SEO report", "message": "Write the weekly SEO report.", "every_hours": 168, "specialist": "analyst"})
        check("schedule_request", not err and sc.get("deliveries_folder") == "outputs/scheduled/weekly-seo/", sc)
        err, _ = call(A, "schedule_request", {"schedule_id": "weekly-seo", "title": "dup", "message": "x", "every_hours": 24})
        check("duplicate schedule refused", err)
        srid = None
        for _ in range(40):
            err, ls = call(A, "list_schedules", {})
            srid = (ls[0] if ls else {}).get("last_run_request_id")
            if srid: break
            time.sleep(0.5)
        check("due schedule fired a request", bool(srid), ls)
        for _ in range(60):
            err, sr = call(A, "read_request", {"request_id": srid})
            if sr.get("status") in ("COMPLETED", "FAILED"): break
            time.sleep(0.5)
        check("scheduled request completed and is marked", sr.get("status") == "COMPLETED" and sr.get("schedule_id") == "weekly-seo" and sr.get("to") == "analyst", {k: sr.get(k) for k in ("status", "schedule_id", "to")})
        time.sleep(1.5)
        err, ls = call(A, "list_schedules", {})
        check("schedule delivery tracked on time", ls and ls[0]["delivery"] == "on_time" and ls[0]["next_run_at"] > ls[0]["last_run_at"], ls)
        err, ds5 = call(A, "delivery_status", {})
        k5 = [e.get("event") for e in ds5["events"]]
        check("scheduled_run_started + promise_delivered events", "scheduled_run_started" in k5 and any(e.get("event") == "promise_delivered" and e.get("promise_id") == "weekly-seo" for e in ds5["events"]), k5[:8])
        time.sleep(2)
        n_req = len([n for n in (SHARE / "requests").glob("*.json")])
        time.sleep(1.5)
        check("schedule fires once per period (no repeat)", len([n for n in (SHARE / "requests").glob("*.json")]) == n_req)
        err, cx = call(A, "cancel_schedule", {"schedule_id": "weekly-seo"})
        err2, ls2 = call(A, "list_schedules", {})
        check("cancel_schedule", not err and cx.get("cancelled") and ls2 == [], (cx, ls2))
        os.kill(disp.pid, signal.SIGSTOP)
        (SHARE / "outputs" / "leak" / "racy.md").write_text((ORG / "roles" / "analyst" / "CLAUDE.md").read_text())
        err, ex = call(A, "request_data_export", {})
        os.kill(disp.pid, signal.SIGCONT)
        check("request_data_export", not err and ex["download_url"].startswith(BASE + "/exports/"), ex)
        s, _, b = http("GET", ex["download_url"])
        tf = T / "export.tgz"; tf.write_bytes(b)
        with tarfile.open(tf) as t: members = t.getnames()
        check("export contains outputs+uploads+requests", s == 200 and "uploads/brief.txt" in members and "outputs/acme-site/index.html" in members and any(m.startswith("requests/") for m in members))
        check("export leaves out an output the live guard refuses (no race with the quarantine scan)", "outputs/leak/racy.md" not in members and "outputs/leak/fine.md" in members)
        check("export has no internals", not any(x in m for m in members for x in ("walls", "roles/", "NOTES.md", "logs/")))
        check("export has no credentials", not any("credentials" in m for m in members))
        with tarfile.open(tf) as t:
            reqtxt = " ".join(t.extractfile(m).read().decode() for m in t.getmembers() if m.name.startswith("requests/") and m.isfile())
        check("export requests are the client view (no internal names)", reqtxt and '"to": "coordinator"' not in reqtxt and "delegated_to" not in reqtxt and '"to": "swarm"' in reqtxt, reqtxt[:300])
        s, _, _ = http("GET", BASE + "/exports/not-a-token")
        check("bad export token 404", s == 404)
        # ---------- fingerprint ----------
        subprocess.run([sys.executable, str(P / "fingerprint" / "box_fingerprint.py")], env=env, check=True)
        fps = list((ORG / "fingerprints").glob("fp_*.json"))
        fp = json.loads(fps[0].read_text()) if fps else {}
        check("fingerprint written", fp.get("schema") == "box_fingerprint_v1" and fp.get("runs", 0) >= 5, fp)
        check("fingerprint flags risky command (nmap)", fp.get("risk_flags", {}).get("nmap", 0) >= 1)
        fps_txt = fps[0].read_text() if fps else ""
        check("fingerprint has no content", all(x not in fps_txt for x in ("Acme", "acme-site", "brief", "Build", "localhost")))
        # ---------- github sync (local bare remote) ----------
        bare = T / "remote.git"
        subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(bare)], check=True)
        seed = T / "seed"; subprocess.run(["git", "clone", "-q", str(bare), str(seed)], check=True, capture_output=True)
        (seed / "README.md").write_text("client readme\n")
        subprocess.run("git add . && git -c user.name=c -c user.email=c@c commit -qm init && git push -q origin HEAD:main", shell=True, cwd=seed, check=True)
        err, gh = call(A, "connect_github_repo", {"repo": "acme/outputs"})
        check("connect_github_repo", not err and gh["repo"] == "acme/outputs")
        senv = dict(env, BOXSYNC_GITDIR=str(T / "sync.git"), BOXSYNC_REMOTE_URL=str(bare), BOXSYNC_KEY="/dev/null", BOXSYNC_KNOWN_HOSTS="/dev/null", BOXSYNC_LOCK=str(T / "sync.lock"))
        # second layer: with the dispatcher paused (no quarantine pass), the sync guard alone must block these
        os.kill(disp.pid, signal.SIGSTOP)
        (SHARE / "outputs" / "acme-site" / "SUMMARY.md").write_text("token=vtok_ABCDEFGH12345\n")
        (SHARE / "outputs" / "acme-site" / "CLAUDE.md").write_text("internal\n")
        rr = subprocess.run(["bash", str(P / "sync" / "sync_outputs.sh")], env=senv, capture_output=True, text=True)
        os.kill(disp.pid, signal.SIGCONT)
        err, st = call(A, "github_sync_status")
        check("sync pushed", st["status"].get("state") == "synced", (st, rr.stderr[-500:]))
        files = subprocess.run(["git", "--git-dir", str(bare), "ls-tree", "-r", "--name-only", "main"], capture_output=True, text=True).stdout.split()
        check("remote has outputs + client README kept", "acme-site/index.html" in files and "README.md" in files, files)
        check("leak guard blocked file containing a stored credential", "acme-site/SUMMARY.md" not in files and any("credential" in b for b in st["status"].get("blocked", [])), st["status"].get("blocked"))
        check("leak guard blocked CLAUDE.md", "acme-site/CLAUDE.md" not in files and any("CLAUDE.md" in b for b in st["status"].get("blocked", [])))
        (SHARE / "outputs" / "acme-site" / "PLAN.md").unlink()
        subprocess.run(["bash", str(P / "sync" / "sync_outputs.sh")], env=senv, capture_output=True, text=True)
        files = subprocess.run(["git", "--git-dir", str(bare), "ls-tree", "-r", "--name-only", "main"], capture_output=True, text=True).stdout.split()
        check("deleted output removed, client file untouched", "acme-site/PLAN.md" not in files and "README.md" in files, files)
        # ---------- token revocation ----------
        adm("revoke-all")
        s, _ = mcp(A, "tools/list")
        check("revoke-all kills access", s == 401)
    finally:
        for pr in (srv, disp, kp):
            pr.send_signal(signal.SIGTERM)
            try: pr.wait(5)
            except Exception: pr.kill()
    print("\nlogs:", T)
    print("RESULT:", "ALL PASSED" if not FAILS else f"{len(FAILS)} FAILED: {FAILS}")
    return 1 if FAILS else 0

if __name__ == "__main__":
    sys.exit(main())
