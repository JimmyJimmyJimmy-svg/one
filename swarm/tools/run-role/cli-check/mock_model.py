#!/usr/bin/env python3
"""A fake model server for checking an agent CLI without spending tokens.

It answers the four wire formats the supported CLIs use (Anthropic messages, OpenAI responses, OpenAI chat
completions, Gemini generateContent), records every request body it receives, and plays a fixed script: for each
command in MOCK_COMMANDS (a JSON list) it asks the CLI to run that command with its shell tool, then it ends the
turn with the text MOCK-DONE. What the CLI sent back (the instructions it loaded, the tool results: output or
refusal) is then on disk in MOCK_LOG_DIR. Listens on 127.0.0.1 only.

Usage: MOCK_LOG_DIR=/tmp/x MOCK_COMMANDS='["git status"]' python3 -I mock_model.py <port>
"""
import json, os, sys, itertools
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOG = os.environ.get("MOCK_LOG_DIR", "/tmp/mock_model_log")
CMDS = json.loads(os.environ.get("MOCK_COMMANDS", "[]"))
os.makedirs(LOG, exist_ok=True)
SEQ = itertools.count(1)


def done_count(api, body):
    """How many tool results the CLI has already sent back (= index of the next command)."""
    n = 0
    if api == "anthropic":
        for m in body.get("messages", []):
            c = m.get("content")
            if isinstance(c, list):
                n += sum(1 for b in c if isinstance(b, dict) and b.get("type") == "tool_result")
    elif api == "responses":
        inp = body.get("input", [])
        if isinstance(inp, list):
            n = sum(1 for i in inp if isinstance(i, dict) and i.get("type", "").endswith("call_output"))
    elif api == "chat":
        n = sum(1 for m in body.get("messages", []) if m.get("role") == "tool")
    elif api == "gemini":
        for c in body.get("contents", []):
            n += sum(1 for p in c.get("parts", []) if "functionResponse" in p)
    return n


def tool_names(api, body):
    names = []
    for t in body.get("tools", []) or []:
        if api == "gemini":
            names += [f.get("name") for f in t.get("functionDeclarations", []) or []]
        elif api == "chat":
            names.append((t.get("function") or {}).get("name"))
        else:
            names.append(t.get("name") or (t.get("function") or {}).get("name"))
    return [n for n in names if n]


def shell_call(api, names, cmd):
    """(tool name, arguments) for the CLI's own shell tool, or None if it offered none."""
    table = [("Bash", {"command": cmd, "description": "check"}),            # Claude Code
             ("exec_command", {"cmd": cmd}),                                  # Codex (unified exec)
             ("shell_command", {"command": cmd}),                             # Codex
             ("shell", {"command": ["bash", "-lc", cmd]}),                    # Codex (older)
             ("run_shell_command", {"command": cmd, "description": "check"}), # Gemini CLI
             ("bash", {"command": cmd, "description": "check"})]              # OpenCode
    for name, args in table:
        if name in names:
            return name, args
    return None


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def _send(self, code, ctype, payload):
        data = payload.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self._send(200, "application/json", json.dumps({"data": [], "models": [], "object": "list"}))

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        try:
            body = json.loads(raw or b"{}")
        except ValueError:
            body = {}
        p = self.path
        api = ("anthropic" if "/messages" in p else "responses" if "/responses" in p else
               "chat" if "/chat/completions" in p else "gemini" if ":" in p.rsplit("/", 1)[-1] else "other")
        n = next(SEQ)
        with open(os.path.join(LOG, f"{n:03d}_{api}.json"), "w") as f:  # body only, never headers
            json.dump({"path": p, "body": body}, f, indent=1)
        if api == "gemini" and p.split("?")[0].endswith(":countTokens"):
            return self._send(200, "application/json", json.dumps({"totalTokens": 10}))
        names = tool_names(api, body)
        k = done_count(api, body)
        call = shell_call(api, names, CMDS[k]) if k < len(CMDS) else None
        text = "MOCK-DONE"
        if api == "gemini" and not names:
            text = json.dumps({"reasoning": "check", "model_choice": "flash", "next_speaker": "user"})
        stream = body.get("stream") or "stream" in p.lower() or api == "responses"
        getattr(self, "_" + (api if api != "other" else "chat"))(stream, call, text, n)

    # --- Anthropic messages
    def _anthropic(self, stream, call, text, n):
        if call:
            block, stop = {"type": "tool_use", "id": f"toolu_{n}", "name": call[0], "input": call[1]}, "tool_use"
        else:
            block, stop = {"type": "text", "text": text}, "end_turn"
        usage = {"input_tokens": 1, "output_tokens": 1}
        msg = {"id": f"msg_{n}", "type": "message", "role": "assistant", "model": "mock", "content": [block],
               "stop_reason": stop, "stop_sequence": None, "usage": usage}
        if not stream:
            return self._send(200, "application/json", json.dumps(msg))
        start = dict(block, input={}) if call else dict(block, text="")
        delta = ({"type": "input_json_delta", "partial_json": json.dumps(call[1])} if call
                 else {"type": "text_delta", "text": text})
        ev = [("message_start", {"type": "message_start", "message": dict(msg, content=[], stop_reason=None)}),
              ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": start}),
              ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": delta}),
              ("content_block_stop", {"type": "content_block_stop", "index": 0}),
              ("message_delta", {"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": None},
                                 "usage": {"output_tokens": 1}}),
              ("message_stop", {"type": "message_stop"})]
        self._send(200, "text/event-stream", "".join(f"event: {e}\ndata: {json.dumps(d)}\n\n" for e, d in ev))

    # --- OpenAI responses (Codex)
    def _responses(self, stream, call, text, n):
        if call:
            item = {"type": "function_call", "id": f"fc_{n}", "call_id": f"call_{n}", "name": call[0],
                    "arguments": json.dumps(call[1]), "status": "completed"}
        else:
            item = {"type": "message", "id": f"msg_{n}", "role": "assistant", "status": "completed",
                    "content": [{"type": "output_text", "text": text, "annotations": []}]}
        usage = {"input_tokens": 1, "input_tokens_details": {"cached_tokens": 0}, "output_tokens": 1,
                 "output_tokens_details": {"reasoning_tokens": 0}, "total_tokens": 2}
        resp = {"id": f"resp_{n}", "object": "response", "status": "completed", "model": "mock", "output": [item],
                "usage": usage}
        ev = [("response.created", {"type": "response.created", "response": dict(resp, status="in_progress", output=[])}),
              ("response.output_item.added", {"type": "response.output_item.added", "output_index": 0, "item": item}),
              ("response.output_item.done", {"type": "response.output_item.done", "output_index": 0, "item": item}),
              ("response.completed", {"type": "response.completed", "response": resp})]
        self._send(200, "text/event-stream", "".join(f"event: {e}\ndata: {json.dumps(d)}\n\n" for e, d in ev))

    # --- OpenAI chat completions (OpenCode with an OpenAI-compatible provider)
    def _chat(self, stream, call, text, n):
        if call:
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": f"call_{n}", "type": "function",
                     "function": {"name": call[0], "arguments": json.dumps(call[1])}}]}
            fin = "tool_calls"
        else:
            delta, fin = {"role": "assistant", "content": text}, "stop"
        base = {"id": f"chatcmpl-{n}", "object": "chat.completion.chunk", "created": 0, "model": "mock"}
        if not stream:
            msg = {k: v for k, v in delta.items()}
            return self._send(200, "application/json", json.dumps(dict(base, object="chat.completion", choices=[
                {"index": 0, "message": msg, "finish_reason": fin}], usage={"prompt_tokens": 1,
                "completion_tokens": 1, "total_tokens": 2})))
        chunks = [dict(base, choices=[{"index": 0, "delta": delta, "finish_reason": None}]),
                  dict(base, choices=[{"index": 0, "delta": {}, "finish_reason": fin}],
                       usage={"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2})]
        self._send(200, "text/event-stream", "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n")

    # --- Gemini generateContent / streamGenerateContent
    def _gemini(self, stream, call, text, n):
        part = {"functionCall": {"name": call[0], "args": call[1]}} if call else {"text": text}
        chunk = {"candidates": [{"content": {"role": "model", "parts": [part]}, "finishReason": "STOP", "index": 0}],
                 "usageMetadata": {"promptTokenCount": 1, "candidatesTokenCount": 1, "totalTokenCount": 2},
                 "modelVersion": "mock"}
        if "alt=sse" in self.path:
            return self._send(200, "text/event-stream", f"data: {json.dumps(chunk)}\n\n")
        self._send(200, "application/json", json.dumps(chunk))


if __name__ == "__main__":
    ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
