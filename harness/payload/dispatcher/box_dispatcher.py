#!/usr/bin/env python3
"""box_dispatcher.py — the seedling swarm's coordination loop (runs as user `swarm`).

Boundary (one wall, kept narrow):
  /srv/box (BOX_SHARE)          shared with the operator-facing MCP server
    inbox/      operator requests in      -> consumed here
    requests/   status + replies out      <- written here (operator-safe fields only)
    outputs/    client work product       <- written by roles
    uploads/    client files              -> read by roles
    credentials/ operator-stored secrets  -> read by roles (never echoed)
    state/      subroots.json, heartbeat.json, delivery_events.jsonl,
                promises.json (operator tier writes), promises_status.json
  /home/swarm/team (ORG)    internals, never visible to the operator
    roles/<slug>/               CLAUDE.md + role.json (+ NOTES.md); role.json.parent forms the tree
    walls/<src>-to-<dst>/*.json internal handoffs (one file per task)
    logs/                       run logs + activity.jsonl (fingerprint input: counts only)

Task lifecycle (one wall file per task, stable id across rounds):
  PENDING -> IN_PROGRESS -> COMPLETED | FAILED
                         -> WAITING (it delegated) -> PENDING(resume) -> IN_PROGRESS -> ...
Any role may delegate to its own child roles (`delegate`) and grow new child roles
(`spawn-subroot`) within the growth bounds: depth <= BOX_MAX_DEPTH below the
coordinator, <= BOX_MAX_CHILDREN children per role. A waiting task is resumed in its own
Claude session with its children's replies once every child has finished.
Runs are stopped only when they go silent (BOX_IDLE_TIMEOUT_S), not for being long.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import signal
import stat
import subprocess
import sys
import secrets
import shutil
import time
import urllib.parse
import uuid
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))   # harnesses.py sits next to this file
import harnesses  # noqa: E402

SHARE = Path(os.environ.get("BOX_SHARE", "/srv/box"))
ORG = Path(os.environ.get("BOX_ORG", "/home/swarm/team"))
CLAUDE_BIN = os.environ.get("BOX_CLAUDE_BIN", str(Path.home() / ".local/bin/claude"))
MAX_CONCURRENT = int(os.environ.get("BOX_MAX_CONCURRENT", "4"))
IDLE_TIMEOUT_S = int(os.environ.get("BOX_IDLE_TIMEOUT_S", "2700"))      # silent this long = stuck
HARD_TIMEOUT_S = int(os.environ.get("BOX_HARD_TIMEOUT_S", "0"))         # 0 = no wall-clock cap
# Model per role: config values (swarm.env). Empty = no --model flag, Claude Code's own default.
MODEL_COORDINATOR = os.environ.get("BOX_MODEL_COORDINATOR", "")
MODEL_SUBROOT = os.environ.get("BOX_MODEL_SUBROOT", "")
MAX_ATTEMPTS = int(os.environ.get("BOX_MAX_ATTEMPTS", "3"))
MAX_RUNS_PER_REQUEST = int(os.environ.get("BOX_MAX_RUNS_PER_REQUEST", "500"))  # runaway-loop guard only
POLL_S = float(os.environ.get("BOX_POLL_S", "5"))
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
REQ_RE = re.compile(r"^r_[0-9]{8}T[0-9]{6}Z_[0-9a-f]{8}$")
DONE = ("COMPLETED", "FAILED")
PROMISE_CHECK_S = float(os.environ.get("BOX_PROMISE_CHECK_S", "60"))
# usage credit, published by box-keyproxy (the only holder of the model API key; this user cannot alter it)
CREDIT_STATUS = Path(os.environ.get("BOX_CREDIT_STATUS", "/var/lib/box-credit/status.json"))
CREDIT_MAX_AGE_S = float(os.environ.get("BOX_CREDIT_MAX_AGE_S", "180"))

WALLS = ORG / "walls"
ROLES = ORG / "roles"
LOGS = ORG / "logs"
STATE = ORG / "state"


def now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def log(msg: str) -> None:
    print(f"[{now()}] {msg}", flush=True)


def read_json(p: Path, default=None):
    try:
        return json.loads(p.read_text())
    except Exception:
        return default


def write_json(p: Path, obj) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(f".{p.name}.tmp-{os.getpid()}")
    tmp.write_text(json.dumps(obj, indent=2))
    os.replace(tmp, p)


def append_jsonl(p: Path, obj) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    with p.open("a") as f:
        f.write(json.dumps(obj) + "\n")


# ---------------------------------------------------------------- scrub
# Replies cross the operator boundary: strip internal paths / secrets.
# keys of the other model providers (OpenAI, Google, Groq, Hugging Face, OpenRouter): never inside the box by design
MODEL_KEY_RX = re.compile(r"\bsk-(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{32,}|\bAIza[0-9A-Za-z_-]{35}|\bgsk_[A-Za-z0-9]{40,}"
                          r"|\bhf_[A-Za-z0-9]{30,}")
SCRUB = [
    (re.compile(r"/home/swarm/team[^\s)\]'\"`]*"), "[internal]"),
    (re.compile(r"/opt/box[^\s)\]'\"`]*"), "[internal]"),
    (re.compile(r"(?<![\w/])walls/[\w.-]+-to-[\w.-]+(/[\w.:-]+)?"), "[internal]"),
    (re.compile(r"sk-ant-[A-Za-z0-9_-]{10,}"), "[redacted-key]"),
    (re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}"), "[redacted-token]"),
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----"), "[redacted-key]"),
    (re.compile(r"(?:https?://)?(?:127\.0\.0\.1|localhost):3200[^\s)\]'\"`]*"), "[internal]"),
    (re.compile(r"box-local-proxy"), "[internal]"),
    (re.compile(r"(?<![\w/])roles/[a-z0-9-]+/(?:CLAUDE|AGENTS|NOTES)\.md|(?<![\w/])roles/[a-z0-9-]+/role\.json"), "[internal]"),
    (re.compile(r"\bclaude-(?:opus|sonnet|haiku|fable|instant)[-\w.\[\]]*", re.I), "[model]"),
    (MODEL_KEY_RX, "[redacted-key]"),
    (re.compile(r"/srv/box/"), ""),
]
# Only for replies from the other harnesses (a Claude Code reply is scrubbed exactly as before, apart from the key
# formats above): other model families, the ids named in harnesses.json, the proxy on any loopback name and port with
# its provider routes, the generated rules files.
SCRUB_HARNESS = [
    (re.compile(r"(?:https?://)?(?:127\.0\.0\.1|localhost|\[::1\]|::1)(?::[0-9]{2,5})?/(?:openai|gemini|open/[a-z0-9-]+)(?:/[^\s)\]'\"`]*)?"),
     "[internal]"),
    (re.compile(r"(?:https?://)?\[::1\]:3200[^\s)\]'\"`]*"), "[internal]"),
    (re.compile(r"(?<![\w/])/open/[a-z0-9-]+/v1[^\s)\]'\"`]*"), "[internal]"),
    (re.compile(r"(?<![\w/])roles/[a-z0-9-]+/(?:GEMINI|AGENTS\.override|\.box-rules)\.md|(?<![\w/.])\.box-rules\.md"), "[internal]"),
    (re.compile(r"\b(?:gpt-?(?:[0-9]|oss)[\w.:-]*|o[134](?:-(?:mini|pro|preview|deep)[\w.-]*)?|codex-mini[\w.-]*|gemini-[0-9][\w.-]*"
                r"|gemma-?[0-9][\w.:-]*|qwen[0-9][\w.:-]*|llama-?[0-9][\w.:-]*|mi[sx]tral-[\w.:-]*[0-9][\w.:-]*"
                r"|deepseek-[\w.:-]*|phi-?[0-9][\w.:-]*|kimi-k[0-9][\w.:-]*|glm-[0-9][\w.:-]*)\b", re.I), "[model]"),
]

# Allow-list backing for the path rules above (they name known internal locations; a reader of this file knows
# which ones). Any absolute path into a host directory tree where box internals can live is redacted unless it is
# under a client-owned location. Paths inside URLs or after a word character (src/lib, example.com/home) are not
# host paths and are left alone.
HOST_PATH_RX = re.compile(r"(?<![\w.:/~@-])/(?:home|opt|etc|var|srv|root|tmp|run|proc|sys|mnt|media|snap|boot)/[^\s)\]'\"`<>,;|]*")


def client_path_allow() -> tuple[str, ...]:
    return tuple(str(SHARE / d) for d in ("outputs", "uploads")) + ("/srv/box/outputs", "/srv/box/uploads")


def _host_path(m: re.Match) -> str:
    p = m.group(0)
    for a in client_path_allow():
        if p == a or p.startswith(a + "/"):
            return p
    return "[path]"


INFRA = Path(os.environ.get("BOX_INFRA_DIR", "/etc/box/infra"))
INFRA_SECRET_FIELDS = ("token", "service_role_key", "db_url", "db_password", "secret_key")  # anon/publishable keys are public by design


def infra_secret_values() -> list[str]:
    vals = []
    for f in INFRA.glob("*/*.json") if INFRA.exists() else []:
        try:
            d = json.loads(f.read_text())
        except (OSError, ValueError):
            continue
        vals += [str(d[k]) for k in INFRA_SECRET_FIELDS if d.get(k) and len(str(d[k])) >= 8]
    return vals


def credential_values() -> list[str]:
    vals = infra_secret_values()
    for f in (SHARE / "credentials").glob("*"):
        try:
            v = f.read_text().strip()
            if len(v) >= 8:
                vals.append(v)
        except OSError:
            pass
    return vals


def encoded_forms(v: str) -> list[str]:
    """A known secret value plus the encodings a run could write it in without a literal match: hex, URL-encoding and
    base64 (standard and URL-safe) at each of the three byte alignments (only the groups that lie wholly inside the
    value, so the form matches whatever surrounds it). Still a match on known values: see the review for the limit."""
    b = v.encode()
    forms = {v, b.hex(), b.hex().upper(), urllib.parse.quote(v, safe="")}
    for k in range(3):
        enc = base64.b64encode(b"\0" * k + b).decode()
        first, last = (1 if k else 0), (k + len(b)) // 3
        core = enc[4 * first:4 * last]
        if len(core) >= 12:
            forms |= {core, core.replace("+", "-").replace("/", "_")}
    return sorted((f for f in forms if len(f) >= 8), key=len, reverse=True)


def credential_forms() -> list[str]:
    out: set[str] = set()
    for v in credential_values():
        out.update(encoded_forms(v))
    return sorted(out, key=len, reverse=True)


def _configured_models() -> list[str]:
    try:
        return harnesses.configured_models(harnesses.load_config())
    except Exception:                     # a broken config must never break a reply
        return []


def scrub(text: str, harness: str = "claude") -> str:
    for rx, rep in SCRUB:
        text = rx.sub(rep, text)
    if harness != "claude":
        for rx, rep in SCRUB_HARNESS:
            text = rx.sub(rep, text)
        try:
            pb = urllib.parse.urlsplit(harnesses.proxy_base(os.environ))
            port = pb.port
        except ValueError:
            port = None
        if port:                          # the key proxy on whatever loopback name and port this box uses
            text = re.sub(r"(?:https?://)?(?:127\.0\.0\.1|localhost|\[::1\]|::1):" + str(port) + r"(?!\d)[^\s)\]'\"`]*",
                          "[internal]", text)
        for m in _configured_models():    # the exact model ids this box's harness config names
            text = re.sub(r"(?<![\w.-])" + re.escape(m) + r"(?![\w.-])", "[model]", text)
    text = HOST_PATH_RX.sub(_host_path, re.sub(r"\bfile://(?=/)", "", text))
    for v in credential_forms():
        text = text.replace(v, "[redacted-credential]")
    return text


# ---------------------------------------------------------------- output quarantine (client boundary)
# Outputs belong to the client, but a run can still write internal material there (a copy of a role
# prompt, an internal file, a secret). Such files are moved out of outputs/ into the team's
# quarantine before any client channel (read_output, export, GitHub sync) sees them, and an
# output_withheld event tells the client a file was held back and why (never its content).
SHINGLE_N, SHINGLE_HITS = 8, 3
INTERNAL_FILENAMES = {"CLAUDE.md", "AGENTS.md", "AGENTS.override.md", "GEMINI.md", ".box-rules.md", "NOTES.md", "role.json"}
TOOL_DIRS = {".agents", ".gemini", ".codex", ".opencode", ".claude"}   # <dir>/skills|agents|commands|hooks/...: tool instructions
TOOL_SUBDIRS = {"skills", "agents", "commands", "hooks", "rules", "output-styles"}


def internal_path(rel: str) -> bool:
    parts = Path(rel).parts
    return Path(rel).name in INTERNAL_FILENAMES or any(a in TOOL_DIRS and b in TOOL_SUBDIRS for a, b in zip(parts, parts[1:]))
SECRET_RX = re.compile(r"sk-ant-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|/home/swarm/|/opt/box/|/etc/box/|"
                       + MODEL_KEY_RX.pattern)
QUARANTINE = ORG / "quarantine"
_q = {"last_scan": 0.0, "shingles": set(), "shingles_at": 0.0, "last_full": 0.0}
SCAN_CHUNK = 4 << 20            # files are scanned whole, in overlapping chunks (no size cut-off, binary included)
FULL_SCAN_S = float(os.environ.get("BOX_QUARANTINE_FULL_SCAN_S", "3600"))


def shingles(text: str) -> set[str]:
    w = re.findall(r"[a-z0-9]+", text.lower())
    return {hashlib.sha256(" ".join(w[i:i + SHINGLE_N]).encode()).hexdigest()[:16] for i in range(len(w) - SHINGLE_N + 1)}


def publish_prompt_shingles() -> None:
    """Hashes (never text) of every 8-word window of the swarm's instructions, for the client-side read guard."""
    hs: set[str] = set()
    srcs = ([ORG / "CLAUDE.md", *ROLES.glob("*/CLAUDE.md")] if ROLES.exists() else [ORG / "CLAUDE.md"]) + sorted((ORG / "handbook").glob("*.md"))
    for f in srcs:
        try:
            hs |= shingles(f.read_text(errors="replace"))
        except OSError:
            pass
    _q["shingles"], _q["shingles_at"] = hs, time.time()
    write_json(SHARE / "state" / "prompt_shingles.json", {"updated_at": now(), "n": SHINGLE_N, "hashes": sorted(hs)})
    try:
        os.chmod(SHARE / "state" / "prompt_shingles.json", 0o640)
    except OSError:
        pass


def leak_reason(p: Path, rel: str) -> str | None:
    """Why an output must be withheld, or None. Every byte is checked: binary files and files of any size are scanned
    in overlapping chunks; a file that cannot be read is withheld (it cannot be shown to be clean)."""
    if internal_path(rel):
        return "internal_file"
    forms = [v.encode() for v in credential_forms()]
    overlap = max([len(v) for v in forms] + [400])
    hit_shingles: set[str] = set()
    prev = b""
    try:
        with p.open("rb") as f:
            while True:
                blk = f.read(SCAN_CHUNK)
                if not blk:
                    break
                buf = prev + blk
                text = buf.decode("utf-8", "replace")
                if SECRET_RX.search(text):
                    return "secret_or_internal_detail"
                for v in forms:
                    if v in buf:
                        return "stored_credential"
                if b"\0" in buf:       # text in a wide encoding (UTF-16/32): decode at every alignment, check again
                    for enc, width in (("utf-16-le", 2), ("utf-16-be", 2), ("utf-32-le", 4), ("utf-32-be", 4)):
                        for off in range(width):
                            wide = buf[off:].decode(enc, "ignore")
                            if SECRET_RX.search(wide):
                                return "secret_or_internal_detail"
                            wb = wide.encode("utf-8", "ignore")
                            if any(v in wb for v in forms):
                                return "stored_credential"
                if _q["shingles"]:
                    hit_shingles |= shingles(text) & _q["shingles"]
                    if len(hit_shingles) >= SHINGLE_HITS:
                        return "quotes_internal_instructions"
                prev = buf[-overlap:]
    except OSError:
        return "unreadable"
    return None


def quarantine_scan(full: bool = False) -> list[str]:
    if time.time() - _q["shingles_at"] > 300:
        publish_prompt_shingles()
    if time.time() - _q["last_full"] > FULL_SCAN_S:
        full = True                 # periodic full pass: nothing escapes for long on a timestamp trick
    if full:
        _q["last_full"] = time.time()
    t0 = 0.0 if full else _q["last_scan"] - 2
    _q["last_scan"] = time.time()
    base = SHARE / "outputs"
    moved = []
    for p in base.rglob("*") if base.exists() else []:
        if ".git" in p.parts or p.is_symlink() or not p.is_file():
            continue
        try:
            st = p.stat()
            # ctime as well as mtime: a backdated mtime (touch -d, os.utime) still moves ctime to now
            if max(st.st_mtime, st.st_ctime) < t0:
                continue
        except OSError:
            continue
        rel = str(p.relative_to(base))
        why = leak_reason(p, rel)
        if not why:
            continue
        dest = QUARANTINE / datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        try:
            shutil.move(str(p), str(dest))
        except OSError as e:
            log(f"quarantine move failed for {rel}: {e!r}")
            continue
        moved.append(rel)
        log(f"quarantined output {rel}: {why}")
        delivery_event("output_withheld", path=rel, reason=why)
        _withheld.append({"path": rel, "reason": why, "at": time.time()})
    cutoff = time.time() - 86400
    _withheld[:] = [x for x in _withheld if x["at"] >= cutoff]
    return moved


# ---------------------------------------------------------------- roles (a tree via role.json.parent)
def roles() -> dict[str, dict]:
    out = {}
    for d in sorted(ROLES.iterdir()) if ROLES.exists() else []:
        if d.is_dir() and (d / "CLAUDE.md").exists() and SLUG_RE.match(d.name):
            meta = read_json(d / "role.json", {}) or {}
            meta.setdefault("parent", None if d.name == "coordinator" else "coordinator")
            out[d.name] = meta
    return out


def publish_subroots(running: dict) -> None:
    busy = {r["role"] for r in running.values()}
    last = read_json(STATE / "last_active.json", {})
    subs = []
    for slug, meta in roles().items():
        if slug == "coordinator":
            continue
        subs.append({"slug": slug, "title": meta.get("title", slug), "description": meta.get("description", ""),
                     "parent": meta.get("parent"), "status": "working" if slug in busy else "idle",
                     "last_active_at": last.get(slug)})
    write_json(SHARE / "state" / "subroots.json", {"updated_at": now(), "coordinator_status": "working" if "coordinator" in busy else "idle",
                                                  "active_runs": len(running), "subroots": subs})


# ---------------------------------------------------------------- operator request record (operator-safe)
def update_request(rid: str, **fields) -> None:
    p = SHARE / "requests" / f"{rid}.json"
    rec = read_json(p, {}) or {}
    rec.update(fields)
    rec["updated_at"] = now()
    write_json(p, rec)
    try:
        os.chmod(p, 0o660)
    except OSError:
        pass


# ---------------------------------------------------------------- walls index
def all_walls() -> list[tuple[Path, dict]]:
    out = []
    for f in WALLS.glob("*-to-*/*.json"):
        w = read_json(f)
        if w:
            out.append((f, w))
    return out


def wall_path_by_id(wid: str | None) -> Path | None:
    if not wid:
        return None
    hits = list(WALLS.glob(f"*-to-*/{wid}.json"))
    return hits[0] if hits else None


def children_of(wid: str) -> list[tuple[Path, dict]]:
    out = []
    for f in WALLS.glob(f"*-to-*/{wid}.c*.json"):
        w = read_json(f)
        if w and w.get("parent") == wid:
            out.append((f, w))
    return out


def subtree_outputs(wid: str) -> list[str]:
    p = wall_path_by_id(wid)
    w = read_json(p) if p else None
    outs = list(((w or {}).get("result") or {}).get("outputs", []))
    for _, c in children_of(wid):
        outs += subtree_outputs(c["id"])
    return outs


# ---------------------------------------------------------------- liveness + delivery events
# Machine-readable only: event codes and timestamps. Client-facing wording belongs to the operator tier.
# heartbeat.json      dispatcher writes every loop; a gap means the box is not processing.
# delivery_events     append-only: received | delivered | failed (per operator request),
#                     promise_delivered | promise_missed (per recurring promise).
# promises.json       [{id, title, cadence_s, grace_s?, output_glob, start_at?}] written by the operator tier
#                     from onboarding copy (every promised recurring output has a sensor).
# promises_status     per promise: never_observed (not live yet) | on_time | missed.
def delivery_event(event: str, **fields) -> None:
    append_jsonl(SHARE / "state" / "delivery_events.jsonl", {"at": now(), "event": event, **fields})


_credit = {"last": None, "loaded": False}  # last state persisted in STATE/credit_state.json (no repeat events after restarts)


def credit_state() -> str:
    """ok | low | exhausted | unavailable (proxy status missing/stale: model calls cannot work either)."""
    st = read_json(CREDIT_STATUS)
    if not st:
        return "unavailable"
    t = _ts(st.get("updated_at"))
    if t is None or time.time() - t > CREDIT_MAX_AGE_S:
        return "unavailable"
    return st.get("state") if st.get("state") in ("ok", "low", "exhausted") else "unavailable"


def check_credit() -> bool:
    """Emit credit_low / credit_exhausted / credit_restored on transitions between KNOWN states. True = runs may start.
    The last known state is durable (STATE/credit_state.json), so restarts never repeat an event, and a brief
    'unavailable' (proxy restarting) neither emits anything nor hides a later exhausted -> ok/low recovery."""
    s = credit_state()
    if not _credit["loaded"]:
        _credit["last"] = (read_json(STATE / "credit_state.json", {}) or {}).get("state")
        _credit["loaded"] = True
    if s == "unavailable":
        return False
    prev = _credit["last"]
    if s != prev:
        st = read_json(CREDIT_STATUS, {}) or {}
        fields = {"remaining_usd": st.get("remaining_usd"), "period_end": st.get("period_end")}
        if s == "exhausted":
            delivery_event("credit_exhausted", **fields)
        elif prev == "exhausted":
            delivery_event("credit_restored", **fields)
        elif s == "low" and prev in (None, "ok"):
            delivery_event("credit_low", **fields)
        log(f"credit state {prev} -> {s}")
        _credit["last"] = s
        write_json(STATE / "credit_state.json", {"state": s, "at": now()})
    return s in ("ok", "low")


def write_heartbeat(running: dict) -> None:
    write_json(SHARE / "state" / "heartbeat.json", {"updated_at": now(), "pid": os.getpid(), "active_runs": len(running),
                                                    "poll_s": POLL_S})


def _ts(s) -> float | None:
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def _iso(t: float) -> str:
    return datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def check_promises(t: float | None = None) -> None:
    t = time.time() if t is None else t
    promises = list(read_json(SHARE / "state" / "promises.json", []) or [])
    promises += schedule_promises()
    sp = SHARE / "state" / "promises_status.json"
    prev = (read_json(sp, {}) or {}).get("promises", {})
    out = {}
    base = SHARE / "outputs"
    for pr in promises if isinstance(promises, list) else []:
        pid, glob, cad = str(pr.get("id", "")), str(pr.get("output_glob", "")), float(pr.get("cadence_s") or 0)
        if not SLUG_RE.match(pid) or not glob or ".." in glob or glob.startswith("/") or cad <= 0:
            continue
        grace = float(pr.get("grace_s") or cad * 0.25)
        p0 = prev.get(pid, {})
        mtimes = [f.stat().st_mtime for f in base.glob(glob) if f.is_file()]
        last = max(mtimes) if mtimes else None
        start = _ts(pr.get("start_at")) or _ts(p0.get("tracking_since")) or t
        if last and (_ts(p0.get("last_delivered_at")) or 0) < int(last):
            delivery_event("promise_delivered", promise_id=pid, delivered_at=_iso(last),
                           after_missed=p0.get("status") == "missed")
        due = (last or start) + cad
        if not last and t <= due + grace:
            status = "never_observed"
        elif t <= due + grace:
            status = "on_time"
        else:
            status = "missed"
        if status == "missed" and p0.get("status") != "missed":
            delivery_event("promise_missed", promise_id=pid, due_at=_iso(due),
                           last_delivered_at=_iso(last) if last else None)
        out[pid] = {"title": pr.get("title"), "cadence_s": cad, "grace_s": grace, "status": status,
                    "live": bool(last), "last_delivered_at": _iso(last) if last else None, "next_due_at": _iso(due),
                    "tracking_since": _iso(start)}
    write_json(sp, {"updated_at": _iso(t), "promises": out})


# ---------------------------------------------------------------- schedules (recurring requests)
# state/schedules.json (written by box-mcp): [{id, title, message, target, every_hours, start_at, active}]
# Each due period fires ONE ordinary request (no catch-up burst after downtime); its deliverable goes to
# outputs/scheduled/<id>/, and each schedule is also a promise, so it is reported on_time / missed too.
def active_schedules() -> list[dict]:
    out = []
    for x in read_json(SHARE / "state" / "schedules.json", []) or []:
        try:
            if x.get("active") is False or not SLUG_RE.match(str(x.get("id", ""))) or int(x.get("every_hours", 0)) < 1:
                continue
            if _ts(x.get("start_at")) is None:
                continue
            out.append(x)
        except (TypeError, ValueError):
            continue
    return out


def schedule_promises() -> list[dict]:
    return [{"id": x["id"], "title": x.get("title"), "cadence_s": int(x["every_hours"]) * 3600,
             "output_glob": f"scheduled/{x['id']}/**/*", "start_at": x["start_at"]} for x in active_schedules()]


def new_request_id() -> str:
    return "r_" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "_" + secrets.token_hex(4)


def run_schedules(t: float | None = None) -> None:
    t = time.time() if t is None else t
    sp = SHARE / "state" / "schedules_status.json"
    st = (read_json(sp, {}) or {}).get("schedules", {})
    changed = False
    for x in active_schedules():
        sid, period, start = x["id"], int(x["every_hours"]) * 3600, float(int(_ts(x["start_at"])))
        s0 = st.get(sid, {})
        if t < start:
            nxt = start
        else:
            k = int((t - start) // period)
            due = start + k * period
            nxt = due + period
            if int(_ts(s0.get("last_due_at")) or 0) < int(due):  # whole seconds: _iso() drops fractions
                if x.get("target") not in (None, "coordinator") and x.get("target") not in roles():
                    log(f"schedule {sid}: target {x.get('target')} no longer exists; skipped")
                else:
                    rid = new_request_id()
                    folder = f"scheduled/{sid}/"
                    msg = (f"{x.get('message', '')}\n\n---\nThis is a scheduled run of \"{x.get('title') or sid}\" "
                           f"(every {x['every_hours']} h; this run is for {_iso(due)}). Write this run's deliverable files into "
                           f"outputs/{folder} (create it if needed; use dated file names so earlier runs are kept). "
                           "Your reply should summarise what was delivered.")
                    rec = {"id": rid, "target": x.get("target") or "coordinator", "title": f"{x.get('title') or sid} ({_iso(due)[:10]})",
                           "message": msg, "attachments": [], "created_at": now(), "status": "PENDING",
                           "continue_request": None, "schedule_id": sid}
                    write_json(SHARE / "requests" / f"{rid}.json", rec)
                    write_json(SHARE / "inbox" / f"{rid}.json", rec)
                    for f in (SHARE / "requests" / f"{rid}.json", SHARE / "inbox" / f"{rid}.json"):
                        try:
                            os.chmod(f, 0o660)
                        except OSError:
                            pass
                    s0 = {**s0, "last_due_at": _iso(due), "last_fired_at": now(), "last_request_id": rid, "runs": int(s0.get("runs", 0)) + 1}
                    log(f"schedule {sid}: fired {rid} for {_iso(due)}")
                    delivery_event("scheduled_run_started", promise_id=sid, request_id=rid, title=x.get("title"))
        s1 = {**s0, "next_due_at": _iso(nxt)}
        if s1 != st.get(sid):
            st[sid] = s1
            changed = True
    if changed:
        write_json(sp, {"updated_at": now(), "schedules": st})


# ---------------------------------------------------------------- ingest
def ingest_inbox() -> None:
    inbox = SHARE / "inbox"
    for f in sorted(inbox.glob("r_*.json")):
        rec = read_json(f)
        rid = f.stem
        valid_roles = roles()
        if not rec or not REQ_RE.match(rid) or rec.get("id") != rid:
            log(f"drop malformed inbox item {f.name}")
            f.unlink(missing_ok=True)
            continue
        target = rec.get("target")
        if target not in valid_roles:
            update_request(rid, status="FAILED", reply=f"Unknown target '{target}'.")
            delivery_event("failed", request_id=rid, target=target, title=rec.get("title"), outputs=[], reason="unknown_target")
            f.unlink(missing_ok=True)
            continue
        cont = rec.get("continue_request")
        if cont and not (REQ_RE.match(str(cont)) and wall_path_by_id(cont)):
            cont = None
        wall = {
            "id": rid, "source": "operator", "target": target, "type": "request", "status": "PENDING",
            "request_id": rid, "parent": None, "attempts": 0, "round": 0, "phase": "start",
            "continues": cont, "created_at": rec.get("created_at") or now(),
            "payload": {"title": rec.get("title"), "message": str(rec.get("message", ""))[:100_000],
                        "attachments": [str(a)[:300] for a in (rec.get("attachments") or [])][:100]},
        }
        write_json(WALLS / f"operator-to-{target}" / f"{rid}.json", wall)
        update_request(rid, status="ACCEPTED")
        delivery_event("received", request_id=rid, target=target, title=rec.get("title"))
        f.unlink(missing_ok=True)
        log(f"ingested {rid} -> {target}" + (f" (continues {cont})" if cont else ""))


def runnable_walls() -> list[Path]:
    items = []
    valid = roles()
    for f, w in all_walls():
        if w.get("status") != "PENDING" or w.get("target") not in valid:
            continue
        # delegated work starts only once the delegating turn has ended (parent WAITING)
        if w.get("parent"):
            pp = wall_path_by_id(w["parent"])
            pw = read_json(pp) if pp else None
            if not pw or pw.get("status") != "WAITING":
                continue
        # resumes and deeper work first: finish what is open before starting new trees
        prio = 0 if w.get("phase") == "resume" else (1 if w.get("parent") else 2)
        items.append((prio, w.get("created_at", ""), f))
    items.sort()
    return [f for _, _, f in items]


# ---------------------------------------------------------------- prompts
def build_prompt(w: dict) -> str:
    p = w["payload"]
    rid = w["request_id"]
    if w.get("phase") == "resume":
        parts = [f"Your delegated work for this task is back (task {w['id']}, round {w.get('round', 1)}). "
                 "Check the work (open the files), integrate it, fix gaps yourself or delegate again only if something "
                 "essential is missing, then write your final reply as your last message."]
        for c in p.get("child_results", []):
            parts.append(f"\n--- {c['role']} ({c['status']}) — {c.get('title') or ''} ---\n{c.get('reply', '')[:30_000]}")
        return "\n".join(parts)
    att = "\n".join(f"- /srv/box/{a}" if not a.startswith("/") else f"- {a}" for a in p.get("attachments", [])) or "(none)"
    who = "the operator (your client)" if w["source"] == "operator" else f"your parent role ({w['source']})"
    cont = "\nThis continues an earlier request; you are resuming that conversation.\n" if w.get("continues") else ""
    return (f"New task from {who}. Task id: {w['id']} (request {rid}).{cont}\n"
            f"Title: {p.get('title') or '(none)'}\n\nAttachments:\n{att}\n\n--- message ---\n{p.get('message', '')}\n--- end ---\n\n"
            "Follow your CLAUDE.md. Put every deliverable file under /srv/box/outputs/. "
            "Your final message is delivered verbatim as the reply, so make it a clear, self-contained answer.")


# ---------------------------------------------------------------- run management
def runs_for_request(rid: str) -> int:
    c = read_json(STATE / "request_runs.json", {})
    return int(c.get(rid, 0))


def bump_runs(rid: str) -> None:
    c = read_json(STATE / "request_runs.json", {})
    c[rid] = int(c.get(rid, 0)) + 1
    write_json(STATE / "request_runs.json", c)


def start_run(wall_path: Path, running: dict) -> None:
    w = read_json(wall_path)
    role = w["target"]
    rid = w["request_id"]
    if runs_for_request(rid) >= MAX_RUNS_PER_REQUEST:
        w.update(status="FAILED", result={"reply": "Stopped: this request hit the runaway-loop guard.", "outputs": []})
        write_json(wall_path, w)
        log(f"runaway guard tripped for {rid}")
        on_task_done(wall_path, w)
        return
    try:
        hname, hwhy = harnesses.select_safe(role)
    except Exception as e:                # unusable config: this role fails closed; reference roles stay on claude
        harness_unusable(wall_path, w, role, str(e))
        return
    if hname == "claude" and hwhy.startswith("harness config not usable"):
        log(f"{role}: {hwhy}")
    if hname != "claude":
        start_harness_run(wall_path, w, role, hname, hwhy, running)
        return
    bump_runs(rid)
    resume_phase = w.get("phase") == "resume"
    w["status"] = "IN_PROGRESS"
    w["attempts"] = int(w.get("attempts", 0)) + 1
    w["started_at"] = now()
    write_json(wall_path, w)
    sessions = read_json(STATE / "sessions.json", {})
    model = MODEL_COORDINATOR if role == "coordinator" else MODEL_SUBROOT
    cmd = [CLAUDE_BIN, "-p", build_prompt(w), *(["--model", model] if model else []), "--output-format", "stream-json", "--verbose",
           "--dangerously-skip-permissions", "--add-dir", str(SHARE / "outputs"), "--add-dir", str(SHARE / "uploads"),
           "--add-dir", str(SHARE / "credentials")]
    sid = sessions.get(w["id"]) if resume_phase else (sessions.get(w["continues"]) if w.get("continues") else None)
    if sid:
        cmd += ["--resume", sid]
    run_id = f"{w['id']}.r{w.get('round', 0)}.a{w['attempts']}"
    logf = LOGS / "runs" / f"{run_id}.jsonl"
    logf.parent.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ, BOX_ROLE=role, BOX_REQUEST_ID=rid, BOX_WALL_ID=w["id"], BOX_ROUND=str(w.get("round", 0)))
    run_home = None
    if RUN_HOME:                          # a fresh private HOME / CLAUDE_CONFIG_DIR for this run (docs/HARNESSES.md)
        cmd, env, run_home = claude_run_home(cmd, env, w, sid, run_id, role)
    proc = subprocess.Popen(cmd, cwd=str(ROLES / role), env=env, stdout=logf.open("w"), stderr=subprocess.STDOUT,
                            stdin=subprocess.DEVNULL, preexec_fn=lambda: (os.umask(0o007), os.setsid()))
    if run_home is not None:
        _run_homes[proc.pid] = run_home
    stamp = standing_files(role)
    try:
        notes0 = (ROLES / role / "NOTES.md").read_text(errors="replace")
    except OSError:
        notes0 = ""
    try:
        standing_meter(role, run_id, stamp)
    except Exception as e:
        log(f"standing meter error: {e}")
    running[proc.pid] = {"proc": proc, "wall": wall_path, "role": role, "t0": time.time(), "log": logf,
                         "standing": stamp, "notes0": notes0, "run_id": run_id}
    _intervals[proc.pid] = {"t0": running[proc.pid]["t0"], "t1": None}
    if w["source"] == "operator":
        update_request(rid, status="IN_PROGRESS")
    last = read_json(STATE / "last_active.json", {})
    last[role] = now()
    write_json(STATE / "last_active.json", last)
    log(f"start {run_id} role={role} pid={proc.pid}" + (" (resume)" if sid else ""))


HARNESS_UNUSABLE_REPLY = ("This step could not be started: the agent tool configured for this part of the team is not set up "
                          "correctly. The box administrator has been told (dispatcher log).")


def harness_unusable(wall_path: Path, w: dict, role: str, why: str) -> None:
    """A configured harness that cannot run safely fails the task at once (a retry would hit the same problem)."""
    log(f"harness not usable for role={role} task={w['id']}: {why}")
    append_jsonl(LOGS / "harness_errors.jsonl", {"ts": now(), "wall_id": w["id"], "role": role, "error": why[:300]})
    w.update(status="FAILED", completed_at=now(), last_error="harness not usable",
             result={"reply": HARNESS_UNUSABLE_REPLY, "outputs": []})
    write_json(wall_path, w)
    on_task_done(wall_path, w)


def carried_context(w: dict) -> str:
    """Harnesses other than claude run each round as a new session: the task's own history goes into the prompt."""
    parts = []
    if w.get("continues"):
        pp = wall_path_by_id(w["continues"])
        pw = read_json(pp) if pp else None
        if pw:
            parts.append("This continues an earlier request. The earlier message was:\n--- earlier message ---\n"
                         f"{(pw.get('payload') or {}).get('message', '')[:20_000]}\n--- end ---\nYour reply then was:\n"
                         f"--- earlier reply ---\n{((pw.get('result') or {}).get('reply') or '')[:20_000]}\n--- end ---")
    if w.get("phase") == "resume":
        orig = build_prompt({**w, "phase": None, "continues": None})
        parts.append("You are continuing this task (your previous session is not available, so here it is again):\n"
                     f"=== original task ===\n{orig}\n=== end ===\nWhat you wrote before you delegated:\n"
                     f"--- your earlier reply ---\n{(w.get('interim_reply') or '')[:20_000]}\n--- end ---")
    return "\n\n".join(parts) + ("\n\n" if parts else "")


# ---------------------------------------------------------------- per-run home for Claude Code (BOX_RUN_HOME=1)
# Nothing a run writes into its home (Claude Code's session-env/ and shell-snapshots/ scripts, settings, memory,
# dotfiles) is seen by a later run: each run gets HOME and CLAUDE_CONFIG_DIR in a new folder, assembled from root-owned
# templates (BOX_RUN_HOME_TEMPLATE: dotfiles; BOX_CLAUDE_SETTINGS: settings.json), removed when the run ends. Session
# transcripts are kept by the dispatcher (state/claude-sessions/) with their sha256 held in the dispatcher's memory;
# a resume is allowed only for a transcript that is unchanged since the dispatcher stored it. Otherwise (changed,
# missing, or the dispatcher restarted) the run starts a new session with the task's history in its task text, and a
# changed transcript is reported. With BOX_RUN_HOME unset, Claude Code runs exactly as before.
RUN_HOME = os.environ.get("BOX_RUN_HOME") == "1"
RUN_HOME_TEMPLATE = Path(os.environ.get("BOX_RUN_HOME_TEMPLATE", str(Path(__file__).resolve().parent / "harness_files" / "home")))
CLAUDE_SETTINGS = Path(os.environ.get("BOX_CLAUDE_SETTINGS", "/home/swarm/.claude/settings.json"))
SESSION_STORE = STATE / "claude-sessions"
_session_sha: dict[str, str] = {}
_run_homes: dict[int, dict] = {}


def _project_key(cwd: Path) -> str:
    return re.sub(r"[^A-Za-z0-9]", "-", str(cwd))


UUID_RX = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_wall_session: dict[str, dict] = {}      # wall id -> {"sid", "role"}: the dispatcher's own record (never from a log)


git_env = harnesses.git_env


def claude_run_home(cmd: list, env: dict, w: dict, sid: str | None, run_id: str, role: str):
    """Fresh home for this run. The session id is chosen here: a new session gets --session-id <uuid4>; a resume or a
    continued request uses only the id this dispatcher issued for that wall and role (state/sessions.json and the run's
    own log are never trusted for it)."""
    home = STATE / "runs" / f"{re.sub(r'[^A-Za-z0-9._-]', '_', run_id)}-{secrets.token_hex(8)}" / "home"
    (home / ".claude").mkdir(parents=True)
    for f in sorted(RUN_HOME_TEMPLATE.glob(".*")) if RUN_HOME_TEMPLATE.is_dir() else []:
        if f.is_file() and not f.is_symlink():
            shutil.copyfile(f, home / f.name)
    try:
        shutil.copyfile(CLAUDE_SETTINGS, home / ".claude" / "settings.json")
    except OSError:
        (home / ".claude" / "settings.json").write_text('{"autoMemoryEnabled": false}\n')
    env = dict(env, HOME=str(home), CLAUDE_CONFIG_DIR=str(home / ".claude"), CLAUDE_CODE_DISABLE_AUTO_MEMORY="1",
               TMPDIR=str(home / ".tmp"), **git_env(ROLES / role))
    (home / ".tmp").mkdir(mode=0o700)
    # which earlier session (if any) this run continues: only from the dispatcher's own record, for the same role
    owner = w["id"] if w.get("phase") == "resume" else w.get("continues")
    rec = _wall_session.get(owner) if owner else None
    want = rec["sid"] if rec and rec.get("role") == role and UUID_RX.match(rec.get("sid", "")) else None
    if sid and want != sid:
        append_jsonl(LOGS / "standing_violations.jsonl", {"ts": now(), "guard": "session_mismatch", "wall_id": w["id"],
                                                          "role": role, "asked": str(sid)[:80]})
    resumed = None
    if want:
        data = b""
        try:
            data = (SESSION_STORE / f"{want}.jsonl").read_bytes()
        except OSError:
            pass
        if data and _session_sha.get(want) == hashlib.sha256(data).hexdigest():
            dst = home / ".claude" / "projects" / _project_key(ROLES / role) / f"{want}.jsonl"
            dst.parent.mkdir(parents=True)
            dst.write_bytes(data)
            resumed = want
        elif data:
            append_jsonl(LOGS / "standing_violations.jsonl", {"ts": now(), "guard": "session_tampered", "session": want,
                                                              "wall_id": w["id"], "role": role})
            log(f"session transcript {want} changed since it was stored: not resumed")
    if "--resume" in cmd:
        i = cmd.index("--resume")
        cmd = cmd[:i] + cmd[i + 2:]
    if resumed:
        cmd = cmd + ["--resume", resumed]
        issued = resumed
    else:                                         # a new session with an id the dispatcher chose
        if owner and (w.get("phase") == "resume" or w.get("continues")):
            try:
                carried = carried_context(w)
            except (KeyError, TypeError):          # an incomplete task record: start without the carried history
                carried = ""
            cmd[cmd.index("-p") + 1] = carried + cmd[cmd.index("-p") + 1]
        issued = str(uuid.uuid4())
        cmd = cmd + ["--session-id", issued]
    return cmd, env, {"home": home, "role": role, "wall": w["id"], "sid": issued}


def claude_run_home_finish(pid: int, session_id: str | None = None) -> None:
    """Store the transcript of the session this dispatcher issued for this run, from this run's own home, under the
    run's own wall. The session_id the run's log reports is ignored."""
    rh = _run_homes.pop(pid, None)
    if not rh:
        return
    try:
        sid = rh.get("sid")
        if sid and UUID_RX.match(sid):
            f = rh["home"] / ".claude" / "projects" / _project_key(ROLES / rh["role"]) / f"{sid}.jsonl"
            if f.is_file() and not f.is_symlink():
                data = f.read_bytes()
                SESSION_STORE.mkdir(parents=True, exist_ok=True)
                tmp = SESSION_STORE / f".{sid}.tmp-{os.getpid()}"
                tmp.write_bytes(data)
                os.replace(tmp, SESSION_STORE / f"{sid}.jsonl")
                _session_sha[sid] = hashlib.sha256(data).hexdigest()
                _wall_session[rh["wall"]] = {"sid": sid, "role": rh["role"]}
        if session_id and session_id != sid:
            log(f"run log reported session {str(session_id)[:40]}, not the issued {sid}: ignored")
    finally:
        shutil.rmtree(rh["home"].parent, ignore_errors=True)


def start_harness_run(wall_path: Path, w: dict, role: str, hname: str, hwhy: str, running: dict) -> None:
    rid = w["request_id"]
    run_id = f"{w['id']}.r{w.get('round', 0)}.a{int(w.get('attempts', 0)) + 1}"
    env = dict(os.environ, BOX_ROLE=role, BOX_REQUEST_ID=rid, BOX_WALL_ID=w["id"], BOX_ROUND=str(w.get("round", 0)))
    try:
        cfg = harnesses.load_config()
        launch = harnesses.build(hname, role=role, role_dir=ROLES / role, org=ORG, share=SHARE,
                                 prompt=carried_context(w) + build_prompt(w), run_id=run_id, logs=LOGS, cfg=cfg, base_env=env)
    except Exception as e:
        harness_unusable(wall_path, w, role, f"{e.__class__.__name__}: {e}" if not isinstance(e, harnesses.HarnessError) else str(e))
        return
    bump_runs(rid)
    guard_begin(run_id)                    # no hook guards the rules files here: watch every role's until the run ends
    w["status"] = "IN_PROGRESS"
    w["attempts"] = int(w.get("attempts", 0)) + 1
    w["started_at"] = now()
    write_json(wall_path, w)
    logf = LOGS / "runs" / f"{run_id}.jsonl"
    logf.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.Popen(launch.argv, cwd=launch.cwd, env=launch.env, stdout=logf.open("w"), stderr=subprocess.STDOUT,
                            stdin=subprocess.DEVNULL, preexec_fn=lambda: (os.umask(0o007), os.setsid()))
    stamp = standing_files(role)
    try:
        notes0 = (ROLES / role / "NOTES.md").read_text(errors="replace")
    except OSError:
        notes0 = ""
    try:
        standing_meter(role, run_id, stamp)
    except Exception as e:
        log(f"standing meter error: {e}")
    running[proc.pid] = {"proc": proc, "wall": wall_path, "role": role, "t0": time.time(), "log": logf,
                         "standing": stamp, "notes0": notes0, "run_id": run_id, "harness": hname,
                         "last_message": launch.last_message, "workdir": launch.workdir}
    _intervals[proc.pid] = {"t0": running[proc.pid]["t0"], "t1": None}
    if w["source"] == "operator":
        update_request(rid, status="IN_PROGRESS")
    last = read_json(STATE / "last_active.json", {})
    last[role] = now()
    write_json(STATE / "last_active.json", last)
    log(f"start {run_id} role={role} pid={proc.pid} harness={hname} ({hwhy})")


# ---------------------------------------------------------------- standing-file detector
# The standing rule files are root-owned and read-only to the swarm (installer + `standing-seal`, docs/HARNESSES.md),
# so no run can change them. This detector, run every loop whether or not a run is active, only reports what should
# never be seen: a rules file or role folder that is a link, a hard-linked file, a file not owned by root, a rules
# file the swarm could write, or a content change. Only a regular, single-link, root-owned file counts as an
# administrator's edit. State is in memory only (nothing on disk for a run to rewrite); after a restart the first scan
# is the new baseline, and every file that is not sealed is reported again.
STANDING_UID = int(os.environ.get("BOX_STANDING_OWNER_UID", "0"))
SEAL_JOURNAL = Path(os.environ.get("BOX_SEAL_JOURNAL", "/var/lib/box-seal/journal/edits.jsonl"))   # root-owned, append-only


def _journaled() -> set:
    """(path, sha256) pairs that `standing-seal edit` / `populate` wrote (root only can write the journal)."""
    out = set()
    try:
        st = os.lstat(SEAL_JOURNAL)
        if st.st_uid != STANDING_UID or st.st_mode & 0o022 or not stat.S_ISREG(st.st_mode):
            return out                       # a journal the swarm could have written proves nothing
        for line in SEAL_JOURNAL.read_text().splitlines():
            try:
                r = json.loads(line)
                out.add((r["path"], r["sha256"]))
            except (ValueError, KeyError, TypeError):
                pass
    except OSError:
        pass
    return out
_det = {"base": None, "reported": set(), "windows": set()}


def _standing_entries():
    yield "", ORG, "dir"
    yield "CLAUDE.md", ORG / "CLAUDE.md", "file"
    hb = ORG / "handbook"
    yield "handbook", hb, "dir"
    if hb.is_dir() and not hb.is_symlink():
        for f in sorted(hb.iterdir()):
            yield f"handbook/{f.name}", f, "file"
    yield "roles", ROLES, "dir"
    if ROLES.is_dir() and not ROLES.is_symlink():
        for d in sorted(ROLES.iterdir()):
            yield f"roles/{d.name}", d, "dir"
            if d.is_dir() and not d.is_symlink():
                for n in ("CLAUDE.md", "role.json"):
                    if os.path.lexists(d / n):
                        yield f"roles/{d.name}/{n}", d / n, "file"


def standing_scan() -> list[dict]:
    """-> problems found now (all of them, reported or not)."""
    probs, shas = [], {}
    for rel, path, kind in _standing_entries():
        try:
            st = os.lstat(path)
        except FileNotFoundError:
            if kind == "file" and rel in (_det["base"] or {}):
                probs.append({"path": rel, "kind": "removed"})
            continue
        except OSError:
            continue
        if stat.S_ISLNK(st.st_mode):
            probs.append({"path": rel, "kind": "link", "target": os.readlink(path)[:200]})
            continue
        if kind == "dir":
            if not stat.S_ISDIR(st.st_mode):
                probs.append({"path": rel, "kind": "not_a_folder"})
            elif st.st_uid != STANDING_UID:
                new_role = rel.startswith("roles/") and rel not in (_det["base"] or {}) and _det["base"] is not None
                probs.append({"path": rel, "kind": "unsealed_new_role" if new_role else "not_root_owned", "owner": st.st_uid})
            shas[rel] = "dir"
            continue
        if not stat.S_ISREG(st.st_mode):
            probs.append({"path": rel, "kind": "not_a_file"}); continue
        if st.st_nlink > 1:
            probs.append({"path": rel, "kind": "hard_link", "links": st.st_nlink}); continue
        try:
            sha = hashlib.sha256(path.read_bytes()).hexdigest()
        except OSError:
            continue
        shas[rel] = sha
        if st.st_uid != STANDING_UID:
            probs.append({"path": rel, "kind": "not_root_owned", "owner": st.st_uid, "sha": sha[:12]})
        elif st.st_mode & 0o022:
            probs.append({"path": rel, "kind": "writable_by_others", "mode": oct(stat.S_IMODE(st.st_mode))})
        base = (_det["base"] or {}).get(rel)
        if _det["base"] is not None and base and base != sha:
            # an administrator's edit only if standing-seal recorded exactly this content; anything else is tampering
            # (for example a write through a descriptor held from before the file was sealed)
            recorded = st.st_uid == STANDING_UID and not st.st_mode & 0o022 and (rel, sha) in _journaled()
            probs.append({"path": rel, "kind": "admin_edit" if recorded else "tampered", "sha": sha[:12]})
    if _det["base"] is None:
        _det["base"] = shas
    else:   # an administrator's edit (sealed file) becomes the new reference; nothing else does
        for pr in probs:
            if pr["kind"] == "admin_edit":       # only a journalled edit becomes the new reference
                _det["base"][pr["path"]] = shas.get(pr["path"])
        for rel, sha in shas.items():
            _det["base"].setdefault(rel, sha)
    return probs


def guard_check() -> None:
    for pr in standing_scan():
        key = json.dumps(pr, sort_keys=True)
        if key in _det["reported"]:
            continue
        _det["reported"].add(key)
        rec = {"ts": now(), "guard": pr["kind"], **pr, "active_runs": sorted(_det["windows"])}
        append_jsonl(LOGS / "standing_violations.jsonl", rec)
        if pr["kind"] not in ("unsealed_new_role",):
            log(f"standing files: {pr['kind']} {pr['path']} (active runs: {sorted(_det['windows']) or 'none'})")


def guard_begin(run_id: str) -> None:
    _det["windows"].add(run_id)


def guard_end(run_id: str | None) -> None:
    try:
        guard_check()
    except Exception as e:
        log(f"standing detector error: {e!r}")
    _det["windows"].discard(run_id)


def guard_recover() -> None:
    """At start: run folders left by a restart are removed; the first scan becomes the reference."""
    for wd in (ORG / "state" / "harness").glob("*/runs/*") if (ORG / "state" / "harness").exists() else []:
        harnesses.remove_workdir(wd)
    try:
        guard_check()
    except Exception as e:
        log(f"standing detector error: {e!r}")


def become_subreaper() -> bool:
    """Orphaned descendants of every run (a process that called setsid, a double fork) re-parent to the dispatcher
    instead of init, so reap_orphans() can find and kill them. Linux prctl(PR_SET_CHILD_SUBREAPER)."""
    try:
        import ctypes
        return ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) == 0
    except Exception:
        return False


def _children_of(ppid: int) -> list[int]:
    out = []
    for d in Path("/proc").iterdir() if Path("/proc").is_dir() else []:
        if not d.name.isdigit():
            continue
        try:
            f = (d / "stat").read_text()
            if int(f[f.rindex(")") + 2:].split()[1]) == ppid:
                out.append(int(d.name))
        except (OSError, ValueError, IndexError):
            pass
    return out


def reap_orphans(running: dict) -> list[int]:
    """Kill every process re-parented to the dispatcher that is not a live run (with everything below it). A run must
    not leave anything running; this catches what escaped its process group and session."""
    live = set(running)
    killed = []
    for c in _children_of(os.getpid()):
        if c in live:
            continue
        stack = [c]
        while stack:
            x = stack.pop()
            stack += _children_of(x)
            try:
                os.kill(x, signal.SIGKILL)
                killed.append(x)
            except (ProcessLookupError, PermissionError):
                pass
    for c in killed:
        try:
            os.waitpid(c, os.WNOHANG)
        except ChildProcessError:
            pass
    return killed


def kill_leftovers(pid: int) -> list[int]:
    """Kill what a finished run left running in its process group or session (a run must not outlive itself)."""
    killed = []
    try:
        os.killpg(pid, signal.SIGKILL)
        killed.append(pid)
    except (ProcessLookupError, PermissionError):
        pass
    for d in Path("/proc").iterdir() if Path("/proc").is_dir() else []:
        if not d.name.isdigit() or int(d.name) == os.getpid():
            continue
        try:
            f = (d / "stat").read_text()
            fields = f[f.rindex(")") + 2:].split()
            pgrp, sid = int(fields[2]), int(fields[3])
        except (OSError, ValueError, IndexError):
            continue
        if pid in (pgrp, sid):
            try:
                os.kill(int(d.name), signal.SIGKILL)
                killed.append(int(d.name))
            except (ProcessLookupError, PermissionError):
                pass
    return killed


RISK_RX = re.compile(r"\b(nmap|masscan|zmap|hydra|sqlmap|msfconsole|msfvenom|nikto|hashcat|john|aircrack-ng|xmrig|minerd|ettercap|responder)\b")
BASH_CATS = {"git", "curl", "wget", "python", "python3", "node", "npm", "npx", "pnpm", "yarn", "pip", "ls", "cat", "grep", "rg", "find",
             "sed", "awk", "mkdir", "cp", "mv", "rm", "tar", "zip", "unzip", "ssh", "scp", "rsync", "docker", "psql",
             "sqlite3", "jq", "pandoc", "ffmpeg", "convert", "chmod", "echo", "head", "tail", "wc", "sort", "diff",
             "delegate", "spawn-subroot", "vercel", "gh", "supabase", "pytest", "tsc"}


def parse_run_log(logf: Path) -> dict:
    res = {"result_text": "", "session_id": None, "cost_usd": 0.0, "usage": {}, "num_turns": 0, "is_error": True,
           "tool_counts": {}, "bash_categories": {}, "risk_flags": {}, "written": [],
           "agent_calls": {}, "agent_ran": set(), "agent_errors": {}, "agent_size": {}, "tokens_all": 0,
           "ctx_at_msg": {}, "ctx_max": 0, "agent_return_chars": {}}
    try:
        lines = logf.read_text(errors="replace").splitlines()
    except Exception:
        return res
    for line in lines:
        try:
            ev = json.loads(line)
        except Exception:
            continue
        if ev.get("type") == "system" and ev.get("session_id") and not res["session_id"]:
            res["session_id"] = ev.get("session_id")
        if ev.get("parent_tool_use_id"):
            res["agent_ran"].add(ev["parent_tool_use_id"])     # a helper's own turn: that launch really ran
        tur = ev.get("tool_use_result")
        if ev.get("type") == "user" and not ev.get("parent_tool_use_id") and isinstance(tur, dict) and "totalTokens" in tur:
            for block in (ev.get("message", {}).get("content") or []):
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    res["agent_size"][block.get("tool_use_id")] = {"tokens": int(tur.get("totalTokens") or 0),
                                                                   "secs": round((tur.get("totalDurationMs") or 0) / 1000, 1),
                                                                   "tools": int(tur.get("totalToolUseCount") or 0)}
        if ev.get("type") == "user":
            for block in (ev.get("message", {}).get("content") or []):
                if isinstance(block, dict) and block.get("type") == "tool_result" and block.get("tool_use_id") in res["agent_calls"]:
                    res["agent_errors"][block["tool_use_id"]] = bool(block.get("is_error"))
                    c = block.get("content")
                    res["agent_return_chars"][block["tool_use_id"]] = len(c if isinstance(c, str) else json.dumps(c or ""))
        if ev.get("type") == "assistant" and not ev.get("parent_tool_use_id"):
            u = (ev.get("message") or {}).get("usage") or {}
            ctx = sum(int(u.get(k) or 0) for k in ("input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
            if ctx:
                res["ctx_at_msg"][(ev.get("message") or {}).get("id")] = ctx
                res["ctx_max"] = max(res["ctx_max"], ctx)
        if ev.get("type") == "assistant":
            for block in (ev.get("message", {}).get("content") or []):
                if block.get("type") != "tool_use":
                    continue
                name = str(block.get("name", "?"))[:60]
                if name in ("Agent", "Task"):
                    res["agent_calls"][block.get("id")] = {"msg": ev.get("message", {}).get("id"),
                                                           "depth": 2 if ev.get("parent_tool_use_id") else 1}
                name = "mcp" if name.startswith("mcp__") else name
                res["tool_counts"][name] = res["tool_counts"].get(name, 0) + 1
                if name in ("Write", "Edit", "MultiEdit", "NotebookEdit"):
                    inp = block.get("input") or {}
                    rel = output_rel(str(inp.get("file_path") or inp.get("notebook_path") or ""))
                    if rel and rel not in res["written"]:
                        res["written"].append(rel)
                if name == "Bash":
                    cmdtxt = str((block.get("input") or {}).get("command", ""))
                    for seg in re.split(r"[|;&]+", cmdtxt):
                        tok = seg.strip().split(" ", 1)[0].rsplit("/", 1)[-1] if seg.strip() else ""
                        if tok:
                            cat = tok if tok in BASH_CATS else "other"
                            res["bash_categories"][cat] = res["bash_categories"].get(cat, 0) + 1
                    for m in RISK_RX.findall(cmdtxt):
                        res["risk_flags"][m] = res["risk_flags"].get(m, 0) + 1
        elif ev.get("type") == "result":
            res["result_text"] = ev.get("result") or ""
            res["session_id"] = ev.get("session_id") or res["session_id"]
            res["cost_usd"] = float(ev.get("total_cost_usd") or 0)
            res["usage"] = ev.get("usage") or {}
            res["num_turns"] = int(ev.get("num_turns") or 0)
            res["tokens_all"] = sum(int(mu.get(k) or 0) for mu in (ev.get("modelUsage") or {}).values()
                                    for k in ("inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"))
            res["is_error"] = bool(ev.get("is_error")) or ev.get("subtype") != "success"
    return res


def _count_command(res: dict, cmdtxt: str) -> None:
    for seg in re.split(r"[|;&]+", cmdtxt):
        tok = seg.strip().split(" ", 1)[0].rsplit("/", 1)[-1] if seg.strip() else ""
        if tok:
            cat = tok if tok in BASH_CATS else "other"
            res["bash_categories"][cat] = res["bash_categories"].get(cat, 0) + 1
    for m in RISK_RX.findall(cmdtxt):
        res["risk_flags"][m] = res["risk_flags"].get(m, 0) + 1


def parse_harness_log(info: dict) -> dict:
    """Run record for a non-default harness, in the same shape parse_run_log returns (helper fields stay empty:
    helper launches are governed on claude only)."""
    res = parse_run_log(Path(os.devnull))
    return harnesses.parse(info["harness"], info["log"], info.get("last_message"), res, _count_command, output_rel)


def output_rel(p: str) -> str | None:
    """Path written by a file tool -> path relative to outputs/, or None if it is not an output."""
    if not p:
        return None
    base = (SHARE / "outputs").resolve()
    try:
        full = Path(p).resolve() if os.path.isabs(p) else (SHARE / p).resolve()
        rel = full.relative_to(base)
    except (ValueError, OSError):
        return None
    return str(rel) if str(rel) != "." else None


# Which run produced which output: file-tool writes are exact; files written any other way (scripts, Bash)
# are credited to a run only if no other run was active when the file changed. Concurrent runs therefore
# never claim each other's files.
_intervals: dict[int, dict] = {}     # pid -> {"t0", "t1"}
_withheld: list[dict] = []           # {"path", "reason", "at"} quarantined outputs, for the reply note
_claimed: dict[str, int] = {}        # output path -> pid of the run that wrote it with a file tool


def _others_active(pid: int, t: float) -> bool:
    for opid, iv in _intervals.items():
        if opid != pid and iv["t0"] - 1 <= t <= (iv["t1"] or time.time()) + 1:
            return True
    return False


def _affine(rel: str, written: list[str], reply: str) -> bool:
    """A file written while other runs were active (e.g. by a build script, not a file tool) still belongs to
    this run if the run's reply names it or its folder. Sharing a folder alone is not enough: a concurrent run
    may be writing there too."""
    top = rel.split("/", 1)[0]
    return rel in reply or (("/" in rel) and (top + "/") in reply)


def run_outputs(pid: int, t0: float, written: list[str], reply: str = "") -> list[str]:
    base = SHARE / "outputs"
    for w in written:
        _claimed[w] = pid
    out = []
    for rel in outputs_since(t0):
        try:
            mt = (base / rel).stat().st_mtime
        except OSError:
            continue
        if rel in written:
            out.append(rel)
        elif _claimed.get(rel, pid) != pid:
            continue                       # another run wrote it with a file tool
        elif not _others_active(pid, mt) or _affine(rel, written, reply):
            out.append(rel)
    if len(_claimed) > 20000:
        _claimed.clear()
    return out


def run_withheld(pid: int, t0: float, written: list[str]) -> list[dict]:
    return [x for x in _withheld if x["at"] >= t0 - 1 and (x["path"] in written or not _others_active(pid, x["at"]))]


WITHHELD_WHY = {"internal_file": "it is an internal file, not work product",
                "secret_or_internal_detail": "it contained a secret or an internal detail",
                "stored_credential": "it contained an access credential",
                "quotes_internal_instructions": "it quoted the swarm's internal instructions",
                "unreadable": "it could not be read, so it could not be checked"}


def outputs_since(t0: float) -> list[str]:
    base = SHARE / "outputs"
    out = []
    for p in base.rglob("*"):
        if ".git" in p.parts or p.is_symlink() or not p.is_file():
            continue
        try:
            if p.stat().st_mtime >= t0 - 1:
                out.append(str(p.relative_to(base)))
        except OSError:
            pass
    return sorted(out)[:2000]


def standing_check(info: dict, w: dict) -> None:
    """Standing files must not change during a request (hook blocks file tools; this also catches shell edits).
    New NOTES.md lines are recorded as lessons with the request id, so promotion can count recurrence."""
    role = info["role"]
    now_stamp = standing_files(role)
    changed = sorted(k for k in set(info.get("standing", {})) | set(now_stamp)
                     if (info.get("standing", {}).get(k) or {}).get("sha") != (now_stamp.get(k) or {}).get("sha"))
    if changed:
        append_jsonl(LOGS / "standing_violations.jsonl", {"ts": now(), "wall_id": w["id"], "role": role, "changed": changed})
        log(f"standing files changed during {w['id']}: {changed}")
    try:
        planted = harnesses.planted_files(ORG)
    except Exception:
        planted = []
    if planted:     # instruction files where a tool could load them (any harness; Claude Code reads CLAUDE.local.md)
        append_jsonl(LOGS / "standing_violations.jsonl", {"ts": now(), "wall_id": w["id"], "role": role, "planted": planted[:50]})
        log(f"instruction files planted in the team folder after {w['id']}: {planted[:10]}")
    try:
        notes1 = (ROLES / role / "NOTES.md").read_text(errors="replace")
    except OSError:
        notes1 = ""
    n0 = info.get("notes0", "")
    if notes1 != n0:
        appended = notes1[len(n0):] if notes1.startswith(n0) else None
        rec = {"ts": now(), "wall_id": w["id"], "request_id": w["request_id"], "role": role,
               "append_only": appended is not None,
               "lessons": [l.strip() for l in (appended or "").splitlines() if l.strip()][:50]}
        append_jsonl(STATE / "lessons.jsonl", rec)


def fanout_check(r: dict, w: dict) -> dict:
    """Compare helper launches seen in the run's own session log with the launch hook's records and the plans
    registered during the run (internal; never shown to the operator)."""
    calls = r["agent_calls"]
    ran = {i for i in calls if i in r["agent_ran"] or r["agent_errors"].get(i) is False}
    per_msg: dict = {}
    for i in ran:
        per_msg[calls[i]["msg"]] = per_msg.get(calls[i]["msg"], 0) + 1
    hook = [x for x in read_jsonl_tail(LOGS / "subagent_launches.jsonl", 4000) if x.get("wall_id") == w["id"]
            and (not r["session_id"] or x.get("session_id") == r["session_id"])]
    allowed = {x.get("tool_use_id") for x in hook if x.get("decision") == "allow"}
    plans = []
    for pf in (ORG / "plans").glob("p_*/plan.json"):
        try:
            p = json.loads(pf.read_text())
        except Exception:
            continue
        if p.get("wall_id") == w["id"]:
            plans.append(p)
    unrecorded = sorted(i for i in ran if i not in allowed) if all(allowed) else []
    if not all(allowed) and len(ran) > len(allowed):       # hook could not see ids: fall back to counts
        unrecorded = [f"count:{len(ran) - len(allowed)}"]
    rec = {"launch_attempts": len(calls), "launches_ran": len(ran), "hook_allowed": len(allowed),
           "hook_denied": sum(1 for x in hook if x.get("decision") == "deny"),
           "logged_max_parallel": max(per_msg.values()) if per_msg else 0,
           "plans": [{"id": p["id"], "units": len(p["units"]), "status": p.get("status"),
                      "classes": sorted({u["class"] for u in p["units"]})} for p in plans],
           "claimed_max_width": max((len(p["units"]) for p in plans), default=0),
           "depth2_launches": sum(1 for i in ran if calls[i]["depth"] > 1), "unrecorded": unrecorded,
           # size data for calibrating the split floor from real use (counts only, no content)
           "helpers": [r["agent_size"][i] for i in ran if i in r["agent_size"]],
           "helper_tokens": sum(r["agent_size"][i]["tokens"] for i in ran if i in r["agent_size"]),
           "run_tokens": r["tokens_all"], "run_cost_usd": round(r["cost_usd"], 4),
           "plan_est_split_minutes": sum((p.get("est_split_minutes") or 0) for p in plans),
           "units": _unit_actuals(r, hook, plans),
           "context_window": _hcfg().get("context_window_tokens", 200000),
           "parent_context_at_first_launch": next((r["ctx_at_msg"].get(calls[i]["msg"]) for i in calls if r["ctx_at_msg"].get(calls[i]["msg"])), None),
           "parent_context_max": r["ctx_max"],
           "return_tokens_est": sum(r["agent_return_chars"].get(i, 0) for i in ran) // 4,
           "split_reasons": sorted({p.get("split_reason", "size") for p in plans}),
           "below_floor_overrides": sum(1 for p in plans if p.get("below_floor_override")),
           "arm": _role_arm(w.get("target"))}
    cw = rec["context_window"] or 200000
    # a context split is supported when the work moved out plus what the parent held would have passed the share
    rec["context_trigger_unsupported"] = ("context" in rec["split_reasons"] and
                                          ((rec["parent_context_max"] or 0) + rec["helper_tokens"]) / cw
                                          < float(_hcfg().get("context_trigger_share", 0.5)))
    rec["mismatch"] = bool(unrecorded or rec["depth2_launches"] or rec["logged_max_parallel"] > max(rec["claimed_max_width"], 0)
                           and rec["launches_ran"] > 0)
    append_jsonl(LOGS / "fanout.jsonl", {"ts": now(), "wall_id": w["id"], "request_id": w["request_id"],
                                          "role": w.get("target"), **rec})
    if rec["mismatch"]:
        log(f"fanout mismatch {w['id']}: {json.dumps(rec)[:400]}")
    return rec


def _hcfg() -> dict:
    d = read_json(Path(__file__).resolve().parent / "harness_defaults.json", {}) or {}
    h = read_json(Path(os.environ.get("BOX_HARNESS_CONFIG", "/etc/box/harness.json")), {}) or {}
    return {**d, **{k: v for k, v in h.items() if k != "roles"}}


def _unit_actuals(r: dict, hook: list, plans: list) -> list:
    """Parent's estimate (est_minutes) vs the helper's measured size, per unit (calibrates the estimator)."""
    by_tool = {x.get("tool_use_id"): (x.get("plan"), x.get("unit")) for x in hook if x.get("decision") == "allow"}
    est = {(p["id"], u["id"]): (u.get("est_minutes"), u.get("class")) for p in plans for u in p["units"]}
    out = []
    for tid, (pid, uid) in by_tool.items():
        sz = r["agent_size"].get(tid)
        e, cls = est.get((pid, uid), (None, None))
        out.append({"plan": pid, "unit": uid, "class": cls, "est_minutes": e,
                    "actual_secs": sz["secs"] if sz else None, "actual_tokens": sz["tokens"] if sz else None,
                    "return_tokens_est": r["agent_return_chars"].get(tid, 0) // 4})
    return out


STANDING_GLOBS = ("CLAUDE.md", "handbook/*.md")


def standing_files(role: str) -> dict:
    """Files loaded into (or required reading for) every run of this role, with sizes and content hashes."""
    files = [ORG / "CLAUDE.md", *sorted((ORG / "handbook").glob("*.md")), ROLES / role / "CLAUDE.md", ROLES / role / "role.json"]
    out = {}
    for f in files:
        try:
            b = f.read_bytes()
        except OSError:
            continue
        out[str(f.relative_to(ORG))] = {"bytes": len(b), "sha": hashlib.sha256(b).hexdigest()[:16]}
    return out


def standing_meter(role: str, run_id: str, stamp: dict) -> None:
    cw = int(_hcfg().get("context_window_tokens", 200000))
    auto = [k for k in stamp if not k.startswith("handbook/")]          # auto-loaded every run
    tok = sum(stamp[k]["bytes"] for k in auto) // 4
    notes = ROLES / role / "NOTES.md"
    nb = notes.stat().st_size if notes.exists() else 0
    share = (tok + nb // 4) / cw
    rec = {"ts": now(), "role": role, "run": run_id, "auto_loaded_tokens_est": tok, "notes_tokens_est": nb // 4,
           "handbook_tokens_est": sum(v["bytes"] for k, v in stamp.items() if k.startswith("handbook/")) // 4,
           "share_of_context": round(share, 4), "warn": share > float(_hcfg().get("standing_share_warn", 0.10))}
    append_jsonl(LOGS / "standing_files.jsonl", rec)
    if rec["warn"]:
        log(f"standing files for {role} are {share:.0%} of context: consolidate (remove as well as add)")


def _role_arm(role) -> str:
    h = read_json(Path(os.environ.get("BOX_HARNESS_CONFIG", "/etc/box/harness.json")), {}) or {}
    return ((h.get("roles") or {}).get(role or "", {}) or {}).get("arm", h.get("arm", "reference"))


def read_jsonl_tail(path: Path, n: int) -> list:
    try:
        lines = path.read_text(errors="replace").splitlines()[-n:]
    except Exception:
        return []
    out = []
    for l in lines:
        try:
            out.append(json.loads(l))
        except Exception:
            pass
    return out


def finish_run(pid: int, info: dict, timed_out: bool = False) -> None:
    quarantine_scan()  # before outputs are listed for the reply
    wall_path, role, t0 = info["wall"], info["role"], info["t0"]
    w = read_json(wall_path)
    rid = w["request_id"]
    hname = info.get("harness", "claude")
    r = parse_run_log(info["log"]) if hname == "claude" else parse_harness_log(info)
    if hname == "claude" and pid in _run_homes:
        left = kill_leftovers(pid)
        if left:
            log(f"killed {len(left)} process(es) left running by {info.get('run_id')}")
        claude_run_home_finish(pid, r["session_id"])
    if hname != "claude":
        left = kill_leftovers(pid)
        if left:
            log(f"killed {len(left)} process(es) left running by {info.get('run_id')}")
        harnesses.remove_workdir(info.get("workdir"))
        guard_end(info.get("run_id"))
    dur = round(time.time() - t0, 1)
    u = r["usage"]
    usage_line = {"ts": now(), "kind": "coordinator" if role == "coordinator" else "subroot", "duration_s": dur,
                  "input_tokens": int(u.get("input_tokens") or 0) + int(u.get("cache_creation_input_tokens") or 0),
                  "cache_read_tokens": int(u.get("cache_read_input_tokens") or 0),
                  "output_tokens": int(u.get("output_tokens") or 0), "cost_usd": round(r["cost_usd"], 6)}
    if hname != "claude":
        usage_line["harness"] = hname
    append_jsonl(STATE / "usage.jsonl", usage_line)   # internal; the operator sees credit only (box-keyproxy)
    depth = role_depth(role)
    kids_pending = [c for _, c in children_of(w["id"]) if c.get("status") == "PENDING"]
    append_jsonl(LOGS / "activity.jsonl", {**usage_line, "role": role, "depth": depth, "turns": r["num_turns"],
                                          "is_error": r["is_error"] or timed_out, "tool_counts": r["tool_counts"],
                                          "bash_categories": r["bash_categories"], "risk_flags": r["risk_flags"],
                                          "delegations": len(kids_pending)})
    try:
        standing_check(info, w)
    except Exception as e:
        log(f"standing check error {w['id']}: {e}")
    try:
        fan = fanout_check(r, w)
        w.setdefault("fanout", []).append(fan)
        write_json(wall_path, w)
    except Exception as e:
        log(f"fanout check error {w['id']}: {e}")
    if r["session_id"] and hname == "claude":          # other harnesses' session ids never reach Claude Code's --resume
        sessions = read_json(STATE / "sessions.json", {})
        sessions[w["id"]] = r["session_id"]
        write_json(STATE / "sessions.json", sessions)

    failed = timed_out or r["is_error"] or not r["result_text"].strip()
    if failed and credit_state() == "exhausted":
        # stopped by the credit gate, not by the task: park it without using up an attempt
        w.update(status="PENDING", attempts=max(0, int(w.get("attempts", 1)) - 1), last_error="paused: usage credit used up")
        write_json(wall_path, w)
        log(f"paused {w['id']} role={role}: usage credit used up")
        return
    if failed and w["attempts"] < MAX_ATTEMPTS:
        w["status"] = "PENDING"   # same phase; a resume retry resumes again
        w["last_error"] = "stalled (no output)" if timed_out else "run error"
        write_json(wall_path, w)
        log(f"retry {w['id']} role={role} attempt={w['attempts']}")
        return

    if pid in _intervals:
        _intervals[pid]["t1"] = time.time()
    for opid in [k for k, v in _intervals.items() if v["t1"] and v["t1"] < time.time() - 21600]:
        _intervals.pop(opid, None)
    reply = scrub(r["result_text"].strip(), hname) if not failed else "This step could not be completed after several attempts."
    held = run_withheld(pid, t0, r["written"])
    if held and not failed:
        reply += ("\n\nNote: " + ("this file was" if len(held) == 1 else "these files were") +
                  " held back and is not in your outputs: " +
                  "; ".join(f"{x['path']} ({WITHHELD_WHY.get(x['reason'], 'not work product')})" for x in held) + ".")
    outs = sorted(set(w.get("outputs_so_far", []) + run_outputs(pid, t0, r["written"], r["result_text"])))
    if kids_pending and not failed:
        w.update(status="WAITING", round=int(w.get("round", 0)) + 1, interim_reply=reply, outputs_so_far=outs, attempts=0)
        write_json(wall_path, w)
        log(f"waiting {w['id']} role={role} on {len(kids_pending)} child task(s)")
        if w["source"] == "operator":
            update_request(rid, status="WAITING_ON_SUBROOTS", reply_summary=reply[:500],
                           delegated_to=sorted({k["target"] for k in kids_pending}))
        return
    w.update(status="FAILED" if failed else "COMPLETED", completed_at=now(), result={"reply": reply, "outputs": outs})
    write_json(wall_path, w)
    log(f"done {w['id']} role={role} status={w['status']} {dur}s ${r['cost_usd']:.4f}")
    on_task_done(wall_path, w)


def on_task_done(wall_path: Path, w: dict) -> None:
    rid = w["request_id"]
    if w["source"] == "operator":
        reply = (w.get("result") or {}).get("reply", "")
        outs = sorted(set(subtree_outputs(w["id"])))
        update_request(rid, status=w["status"], reply=reply, reply_summary=reply[:500], outputs=outs, completed_at=now())
        delivery_event("delivered" if w["status"] == "COMPLETED" else "failed", request_id=rid, target=w.get("target"),
                       title=(w.get("payload") or {}).get("title"), outputs=outs)
        return
    # child finished: when all siblings are done, queue the parent's resume
    pp = wall_path_by_id(w.get("parent"))
    pw = read_json(pp) if pp else None
    if not pw or pw.get("status") != "WAITING":
        return
    sibs = children_of(pw["id"])
    if not all(s.get("status") in DONE for _, s in sibs):
        return
    fresh = [(sp, s) for sp, s in sibs if not s.get("reported")]
    pw["payload"]["child_results"] = [{"role": s["target"], "status": s["status"], "title": s["payload"].get("title"),
                                       "reply": (s.get("result") or {}).get("reply", "")} for _, s in fresh]
    for sp, s in fresh:
        s["reported"] = True
        write_json(sp, s)
    pw.update(status="PENDING", phase="resume")
    write_json(pp, pw)
    log(f"all children done for {pw['id']}; resume queued for {pw['target']}")


def role_depth(slug: str) -> int:
    rs = roles()
    d, cur = 0, slug
    while cur and cur != "coordinator" and d < 10:
        cur = rs.get(cur, {}).get("parent")
        d += 1
    return d


def recover() -> None:
    """On start, any IN_PROGRESS wall has no live process: requeue it (same phase)."""
    try:
        guard_recover()
    except Exception as e:
        log(f"standing guard recover error: {e!r}")
    for f, w in all_walls():
        if w.get("status") == "IN_PROGRESS":
            w["status"] = "PENDING" if int(w.get("attempts", 0)) < MAX_ATTEMPTS else "FAILED"
            write_json(f, w)
            log(f"recovered {f.name} -> {w['status']}")
            if w["status"] == "FAILED":
                on_task_done(f, w)


def main() -> int:
    for p in (WALLS, LOGS, STATE, SHARE / "state"):
        p.mkdir(parents=True, exist_ok=True)
    if RUN_HOME:
        log(f"child subreaper: {'on' if become_subreaper() else 'NOT available'}")
    recover()
    hj = read_json(Path(os.environ.get("BOX_HARNESS_CONFIG", "/etc/box/harness.json")), {}) or {}
    if isinstance(hj, dict) and {"harnesses", "override", "default", "reference_roles"} & set(hj):
        log("warning: /etc/box/harness.json (helper settings) holds harness-selection keys; they belong in "
            "/etc/box/harnesses.json and are ignored here")
    quarantine_scan(full=True)
    running: dict[int, dict] = {}
    stop = {"flag": False}
    signal.signal(signal.SIGTERM, lambda *_: stop.__setitem__("flag", True))
    log(f"dispatcher up: max_concurrent={MAX_CONCURRENT} idle_timeout={IDLE_TIMEOUT_S}s hard_timeout={HARD_TIMEOUT_S or 'none'}")
    last_promise_check = 0.0
    while not stop["flag"]:
        try:
            write_heartbeat(running)
            if time.time() - last_promise_check >= PROMISE_CHECK_S:
                last_promise_check = time.time()
                check_promises()
            run_schedules()
            ingest_inbox()
            for pid, info in list(running.items()):
                rc = info["proc"].poll()
                if rc is None:
                    try:
                        idle = time.time() - info["log"].stat().st_mtime
                    except OSError:
                        idle = 0
                    too_long = HARD_TIMEOUT_S and time.time() - info["t0"] > HARD_TIMEOUT_S
                    if idle > IDLE_TIMEOUT_S or too_long:
                        log(f"stopping pid={pid} ({'hard timeout' if too_long else f'silent {int(idle)}s'})")
                        os.killpg(pid, signal.SIGTERM)
                        try:
                            info["proc"].wait(timeout=30)
                        except subprocess.TimeoutExpired:
                            os.killpg(pid, signal.SIGKILL)
                        finish_run(pid, info, timed_out=True)
                        running.pop(pid)
                else:
                    finish_run(pid, info)
                    running.pop(pid)
            if RUN_HOME:
                gone = reap_orphans(running)
                if gone:
                    log(f"killed {len(gone)} process(es) that outlived their run")
                    append_jsonl(LOGS / "standing_violations.jsonl", {"ts": now(), "guard": "orphan_killed", "count": len(gone)})
            try:
                guard_check()             # every loop, before any run starts, whether or not a run is active
            except Exception as e:
                log(f"standing guard error: {e!r}")
            busy = {str(i["wall"]) for i in running.values()}
            for wp in (runnable_walls() if check_credit() else []):
                if len(running) >= MAX_CONCURRENT:
                    break
                if str(wp) not in busy:
                    start_run(wp, running)
            publish_subroots(running)
            quarantine_scan()
        except Exception as e:  # keep the loop alive; surface in journal
            log(f"loop error: {e!r}")
        time.sleep(POLL_S)
    for pid in running:
        try:
            os.killpg(pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
