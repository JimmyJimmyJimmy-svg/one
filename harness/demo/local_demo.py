#!/usr/bin/env python3
"""Local demo: one client request through the whole stack, on this machine, with no server, no API key and no
network. A stand-in for Claude Code (tests/stub_claude.py) plays the agents; a fake model API answers the key proxy.

  (cd payload/box-mcp && npm ci)    # once
  python3 demo/local_demo.py

What runs: the key proxy (holding a dummy key), the client MCP server, and the coordination loop, all in a temporary
folder. The demo signs in with a token, sends one request, waits, then prints the reply, the specialists and the
files produced. Everything is removed afterwards unless you pass --keep.
"""
import json, os, shutil, signal, subprocess, sys, tempfile, threading, time, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
P = ROOT / "payload"
MCP_PORT, PROXY_PORT, HEALTH_PORT = 3179, 3278, 3177
BASE = f"http://127.0.0.1:{MCP_PORT}"


class FakeModelAPI(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length") or 0))
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        for ev in ({"type": "message_start", "message": {"model": "demo", "usage": {"input_tokens": 10, "output_tokens": 1}}},
                   {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 5}}):
            self.wfile.write(f"data: {json.dumps(ev)}\n\n".encode())


def mcp(token, method, params=None):
    req = urllib.request.Request(BASE + "/mcp", method="POST",
                                 data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}}).encode(),
                                 headers={"authorization": f"Bearer {token}", "content-type": "application/json",
                                          "accept": "application/json, text/event-stream"})
    txt = urllib.request.urlopen(req, timeout=20).read().decode()
    for line in txt.splitlines():
        if line.startswith("data: "):
            return json.loads(line[6:])
    return json.loads(txt)


def tool(token, name, args=None):
    r = mcp(token, "tools/call", {"name": name, "arguments": args or {}})
    text = r["result"]["content"][0]["text"]
    try:
        return json.loads(text)
    except ValueError:
        return text


def main():
    if not (P / "box-mcp" / "node_modules").exists():
        sys.exit("run `(cd payload/box-mcp && npm ci)` first")
    keep = "--keep" in sys.argv
    T = Path(tempfile.mkdtemp(prefix="seedling-demo-"))
    share, org, mcpst, credit = T / "srv", T / "team", T / "mcpstate", T / "credit"
    for d in ("inbox", "requests", "outputs", "uploads", "state", "credentials"):
        (share / d).mkdir(parents=True)
    shutil.copytree(P / "seedling" / "team", org)
    mcpst.mkdir()
    credit.mkdir()
    bindir = T / "bin"
    bindir.mkdir()
    (bindir / "claude").symlink_to(ROOT / "tests" / "stub_claude.py")
    for c in ("delegate", "spawn-subroot"):
        (bindir / c).symlink_to(P / "dispatcher" / c)

    api = ThreadingHTTPServer(("127.0.0.1", 0), FakeModelAPI)
    threading.Thread(target=api.serve_forever, daemon=True).start()
    env = dict(os.environ, BOX_SHARE=str(share), BOX_ORG=str(org), BOX_MCP_STATE=str(mcpst), BOX_MCP_PORT=str(MCP_PORT),
               BOX_INTERNAL_HEALTH_PORT=str(HEALTH_PORT), BOX_PUBLIC_URL=BASE, BOX_NAME="Demo Swarm", BOX_CREDIT_DIR=str(credit),
               BOX_CREDIT_STATUS=str(credit / "status.json"), BOX_INFRA_DIR=str(T / "infra"), BOX_CLAUDE_BIN=str(bindir / "claude"),
               BOX_HARNESS_CONFIG=str(T / "harness.json"), BOX_POLL_S="0.5", BOX_IDLE_TIMEOUT_S="30",
               ANTHROPIC_BASE_URL=f"http://127.0.0.1:{PROXY_PORT}", ANTHROPIC_API_KEY="box-local-proxy",
               E2E_OUTPUTS=str(share / "outputs"), E2E_SHARE=str(share), PATH=f"{bindir}:{os.environ['PATH']}")
    proxy_env = dict(os.environ, ANTHROPIC_API_KEY="sk-ant-demo-not-a-real-key", KEYPROXY_PORT=str(PROXY_PORT),
                     KEYPROXY_UPSTREAM=f"http://127.0.0.1:{api.server_port}", KEYPROXY_PUBLISH=str(credit))
    log = lambda n: open(T / f"{n}.log", "w")
    procs = [subprocess.Popen(["node", str(P / "keyproxy" / "keyproxy.mjs")], env=proxy_env, stdout=log("keyproxy"), stderr=subprocess.STDOUT)]
    time.sleep(1)
    token = subprocess.run(["node", "src/admin.js", "create-token", "demo"], cwd=P / "box-mcp", env=env,
                           capture_output=True, text=True, check=True).stdout.strip()
    procs.append(subprocess.Popen(["node", "src/server.js"], cwd=P / "box-mcp", env=env, stdout=log("mcp"), stderr=subprocess.STDOUT))
    procs.append(subprocess.Popen([sys.executable, str(P / "dispatcher" / "box_dispatcher.py")], env=env, stdout=log("dispatcher"), stderr=subprocess.STDOUT))
    try:
        for _ in range(50):
            try:
                urllib.request.urlopen(BASE + "/healthz", timeout=2)
                break
            except Exception:
                time.sleep(0.2)
        mcp(token, "initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "demo", "version": "1"}})
        print("tools:", ", ".join(sorted(t["name"] for t in mcp(token, "tools/list")["result"]["tools"])))
        sent = tool(token, "send_request", {"message": "Build Acme a one-page site.", "title": "Acme site"})
        print("sent request", sent["request_id"])
        r = {}
        for _ in range(120):
            r = tool(token, "read_request", {"request_id": sent["request_id"]})
            if r.get("status") in ("COMPLETED", "FAILED"):
                break
            time.sleep(0.5)
        print("\nstatus:", r.get("status"))
        print("reply (as the client sees it, after redaction):\n  " + (r.get("reply") or "").replace("\n", "\n  "))
        print("outputs:", ", ".join(r.get("outputs", [])))
        print("specialists:", ", ".join(f"{s['name']}" + (f" (reports to {s['reports_to']})" if s.get("reports_to") else "")
                                         for s in tool(token, "list_specialists")))
        print("delivery events:", ", ".join(e["event"] for e in tool(token, "delivery_status")["events"]))
        return 0 if r.get("status") == "COMPLETED" else 1
    finally:
        for p in procs:
            p.send_signal(signal.SIGTERM)
            try:
                p.wait(5)
            except Exception:
                p.kill()
        api.shutdown()
        if keep:
            print("\nkept:", T)
        else:
            shutil.rmtree(T, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
