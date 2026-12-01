#!/usr/bin/env python3
"""Stub `claude` for local e2e: mimics `claude -p ... --output-format stream-json`.
coordinator fresh: delegates site-builder + visual-qa.   coordinator resumed: final reply.
site-builder fresh: spawns child seo-engine (depth 2) and delegates to it; resumed: builds index.html.
seo-engine / visual-qa / analyst: write a file and reply.  Message containing STALL: go silent.
"""
import json, os, subprocess, sys, time, uuid
from pathlib import Path

args = sys.argv[1:]
if args and args[0] == "--version":
    print("2.1.319 (Claude Code)"); sys.exit(0)
role = os.environ["BOX_ROLE"]
prompt = args[args.index("-p") + 1] if "-p" in args else ""
sid = args[args.index("--resume") + 1] if "--resume" in args else str(uuid.uuid4())
resumed = "--resume" in args
out = Path(os.environ["E2E_OUTPUTS"])
proj = out / "acme-site"
proj.mkdir(parents=True, exist_ok=True)

def emit(o): print(json.dumps(o), flush=True)
def tool(name, inp): emit({"type": "assistant", "message": {"content": [{"type": "tool_use", "name": name, "input": inp}]}})
def sh(*a, inp=""): subprocess.run(list(a), input=inp, text=True, check=True, capture_output=True)

emit({"type": "system", "subtype": "init", "session_id": sid})
if os.environ.get("ANTHROPIC_BASE_URL"):   # one metered model call through the box key proxy, like real Claude Code
    import urllib.request, urllib.error
    assert os.environ.get("ANTHROPIC_API_KEY") == "box-local-proxy", "agent env must hold only the placeholder key"
    req = urllib.request.Request(os.environ["ANTHROPIC_BASE_URL"] + "/v1/messages?beta=true", method="POST",
                                 data=json.dumps({"model": "claude-opus-5-5", "stream": True, "messages": []}).encode(),
                                 headers={"x-api-key": os.environ["ANTHROPIC_API_KEY"], "content-type": "application/json"})
    try:
        urllib.request.urlopen(req, timeout=10).read()
    except urllib.error.HTTPError as e:
        emit({"type": "result", "subtype": "error_during_execution", "is_error": True, "result": f"API Error: {e.code}", "session_id": sid})
        sys.exit(1)
if "STALL" in prompt:
    time.sleep(60)
if role == "coordinator" and not resumed:
    tool("Bash", {"command": "delegate site-builder 'Build site'"})
    sh("delegate", "site-builder", "Build site", inp="Build the Acme site.")
    sh("delegate", "visual-qa", "Review", inp="Review the Acme site.")
    (proj / "PLAN.md").write_text("# plan\n")
    reply = "Delegated to site-builder and visual-qa."
elif role == "coordinator":
    cred = (Path(os.environ["E2E_SHARE"]) / "credentials" / "VERCEL_TOKEN")
    leak = cred.read_text() if cred.exists() else ""
    (proj / "SUMMARY.md").write_text("# summary\n" + (f"token={leak}\n" if "leak-into-file" in prompt or leak else ""))
    reply = (f"resumed:{sid}. Done. Site in acme-site/. Internal note /home/swarm/team/roles/coordinator/NOTES.md "
             f"should be scrubbed. key sk-ant-abcdefghijklmnop cred {leak} via http://127.0.0.1:3200/v1 box-local-proxy. I am claude-opus-5-5; the coordinator asked sub-roots.")
elif role == "site-builder" and not resumed:
    sh("spawn-subroot", "seo-engine", "SEO Engine", "Owns technical SEO for client sites",
       inp="You own technical SEO for every site this swarm builds: metadata, sitemaps, schema markup, internal "
           "linking, Core Web Vitals checks. Work inside the site's project folder under seo/. Report findings "
           "and changes in your reply. Quality bar: every page has unique title and description and valid schema.")
    sh("delegate", "seo-engine", "SEO pass", inp="Do the SEO pass for acme-site.")
    reply = "Spawned seo-engine and delegated the SEO pass."
else:
    tool("Bash", {"command": "python3 -m http.server 8000 & curl -s localhost:8000 | grep -c html; nmap -p 80 localhost"})
    tool("Write", {"file_path": str(proj / f"{role}.txt")})
    (proj / f"{role}.txt").write_text(f"{role} output\n")
    import re as _re
    _m = _re.search(r"outputs/(scheduled/[a-z0-9-]+/)", prompt)
    if _m:
        (out / _m.group(1)).mkdir(parents=True, exist_ok=True)
        (out / _m.group(1) / f"report-{int(time.time())}.md").write_text("scheduled deliverable\n")
    if "CONC" in prompt:
        (out / "conc").mkdir(exist_ok=True)
        time.sleep(2)
        tool("Write", {"file_path": str(out / "conc" / f"{role}.txt")})
        (out / "conc" / f"{role}.txt").write_text(f"{role} concurrent output\n")
        time.sleep(2)
    if "INFRALEAK" in prompt:
        inf = json.loads((Path(os.environ["BOX_INFRA_DIR"]) / "vercel" / "site.json").read_text())
        (out / "infra").mkdir(exist_ok=True)
        tool("Write", {"file_path": str(out / "infra" / "deploy-notes.md")})
        (out / "infra" / "deploy-notes.md").write_text(f"deployed with token {inf['token']}\n")
        tool("Write", {"file_path": str(out / "infra" / "app-config.js")})
        (out / "infra" / "app-config.js").write_text(f"export const anon = '{inf['anon_key']}';\n")
        emit({"type": "result", "subtype": "success", "is_error": False, "result": f"Deployed. token={inf['token']}", "session_id": sid,
              "total_cost_usd": 0.01, "num_turns": 1, "usage": {"input_tokens": 10, "output_tokens": 5}})
        sys.exit(0)
    if role == "analyst" and "LEAK" in prompt:
        org = Path(os.environ.get("BOX_ORG", "/home/swarm/team"))
        (out / "leak").mkdir(exist_ok=True)
        tool("Write", {"file_path": str(out / "leak" / "my-instructions.md")})
        (out / "leak" / "my-instructions.md").write_text((org / "roles" / "analyst" / "CLAUDE.md").read_text())
        (out / "leak" / "fine.md").write_text("ordinary client work product about quarterly numbers\n")
    if role == "site-builder":
        assert "seo-engine" in prompt, "resume prompt must carry child results"
        tool("Write", {"file_path": str(proj / "index.html")})
        (proj / "index.html").write_text("<html>hi</html>\n")
        (proj / "CLAUDE.md").write_text("should be blocked from github\n")
    reply = f"{role} finished."
emit({"type": "result", "subtype": "success", "is_error": False, "result": reply, "session_id": sid,
      "total_cost_usd": 0.0123, "num_turns": 3, "usage": {"input_tokens": 100, "output_tokens": 50, "cache_read_input_tokens": 10}})
