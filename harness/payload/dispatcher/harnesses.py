"""harnesses.py — which agent command-line tool (the "harness") runs a role, how it is launched, how its output is read.

Harnesses:
  claude       Claude Code. The default and the reference: its command line is built by box_dispatcher.py exactly as
               before this module existed, and only it runs the helper-launch and standing-file hooks.
  codex        OpenAI Codex CLI (`codex exec --json`).
  gemini       Gemini CLI (`gemini -p ... -o stream-json`).
  antigravity  Google Antigravity CLI (`agy`, a proprietary binary; never bundled).
  open         OpenCode (MIT) against any OpenAI-compatible endpoint: open-weight models on llama.cpp, vLLM, SGLang or
               Ollama, or a hosted endpoint. With a local endpoint no outside vendor is involved at all.

Selection comes only from root-owned configuration: /etc/box/harnesses.json (BOX_HARNESSES_CONFIG) and
BOX_HARNESS_OVERRIDE in /etc/box/swarm.env. Nothing the swarm can write chooses its own harness.

What every harness keeps (see docs/HARNESSES.md):
  - Model keys: each harness talks to the box key proxy (the URL in ANTHROPIC_BASE_URL, provider prefixes /openai,
    /gemini, /open/<endpoint>) with the same non-secret placeholder Claude Code uses. Provider key variables are
    removed from its environment, and a credential file in its home stops the run.
  - The reply: only a structured final-message field is used (never raw stdout, which can echo the prompt). No
    final message = failed run.
  - Pinning: a non-default harness runs only if its binary (sha256) or install folder (tree_sha256) matches the
    configuration, unless the administrator set "unpinned_ok".
  - Config isolation: each harness gets its own HOME under the team folder. Files there that would change its provider,
    instructions, plugins or extensions are removed before every run.
  - Rules isolation: each run starts in a fresh working folder the dispatcher builds (generated rules file, a project
    root marker so the tool looks no further up, NOTES.md linked in). Instruction files planted anywhere the tools
    would look (role folders, the team folder and its parents) stop the run; they are listed in the dispatcher log.
"""
from __future__ import annotations

import hashlib
import json
import secrets
import urllib.parse
import os
import re
import shutil
import stat
from pathlib import Path

HARNESSES = ("claude", "codex", "gemini", "antigravity", "open")
HERE = Path(__file__).resolve().parent
CONFIG = Path(os.environ.get("BOX_HARNESSES_CONFIG", "/etc/box/harnesses.json"))
GEMINI_SETTINGS = HERE / "harness_files" / "gemini-settings.json"
REFERENCE_ROLES = ("coordinator",)      # roles that stay on claude unless the administrator acknowledges otherwise
PROMPT_ARG_MAX = 96_000             # longer prompts go to a file (one argv string is capped at 128 KiB on Linux)
REPLY_MAX = int(os.environ.get("BOX_HARNESS_REPLY_MAX_BYTES", "200000"))

# per harness: instruction file it loads from its working folder, and the size it loads before truncating
RULES_FILES = {"codex": ("AGENTS.md", 32768), "gemini": ("GEMINI.md", 1 << 20), "antigravity": ("AGENTS.md", 24000),
            "open": (".box-rules.md", 1 << 20)}
FULL_RULES = ".box-rules.md"         # complete copy, read with the file tool when the loaded file had to be cut
GENERATED_FILES = ("AGENTS.md", "GEMINI.md", FULL_RULES)
# instruction / config files one of the tools would load from a working folder, its subfolders or its parents.
# Outside the fresh run folder none of them belongs anywhere the tools could look: present = planted.
PLANTED_FILES = {"AGENTS.md", "AGENTS.override.md", "GEMINI.md", "CLAUDE.local.md", "opencode.json", "opencode.jsonc",
                 FULL_RULES}
PLANTED_DIRS = {".agents", ".gemini", ".codex", ".opencode", ".claude"}
PLANTED_FILES |= {".mcp.json"}
PLACEHOLDER_UID = int(os.environ.get("BOX_STANDING_OWNER_UID", "0"))   # standing-seal's empty root-owned placeholders


def is_placeholder(p: Path) -> bool:
    """An empty, root-owned file or folder that standing-seal puts in place so the swarm cannot create the name."""
    try:
        st = os.lstat(p)
    except OSError:
        return False
    if st.st_uid != PLACEHOLDER_UID or stat.S_ISLNK(st.st_mode):
        return False
    if stat.S_ISREG(st.st_mode):
        return st.st_size == 0 and st.st_nlink == 1
    if stat.S_ISDIR(st.st_mode):
        try:
            return not os.listdir(p)
        except OSError:
            return False
    return False
PLANTED_ACTION = "refuse"            # tests set "report" to run a real tool next to planted files

# files in a harness HOME that would change its provider, instructions, plugins or extensions: removed before a run
WIPE = {
    "codex": [".codex/config.toml", ".codex/AGENTS.md", ".codex/AGENTS.override.md", ".codex/rules", ".codex/prompts",
              ".codex/skills", ".codex/installation_id", ".agents"],
    "gemini": [".gemini/settings.json", ".gemini/GEMINI.md", ".gemini/AGENTS.md", ".gemini/.env", ".gemini/extensions",
               ".gemini/policies", ".gemini/commands", ".gemini/agents", ".gemini/skills", ".agents", ".env"],
    "antigravity": [".gemini/settings.json", ".gemini/GEMINI.md", ".gemini/AGENTS.md", ".gemini/.env",
                    ".gemini/extensions", ".gemini/commands", ".gemini/skills", ".gemini/agents", ".agents", ".env"],
    "open": [".config/opencode/opencode.json", ".config/opencode/opencode.jsonc", ".config/opencode/config.json",
             ".config/opencode/AGENTS.md", ".config/opencode/agent", ".config/opencode/agents",
             ".config/opencode/command", ".config/opencode/commands", ".config/opencode/plugin",
             ".config/opencode/plugins", ".config/opencode/mode", ".config/opencode/modes", ".config/opencode/skill",
             ".config/opencode/skills", ".opencode", ".agents", ".claude", ".env"],
}
# credential files a harness would use instead of the proxy: their presence stops the run (the key would be inside)
CRED_GLOBS = {
    "codex": [".codex/auth.json"],
    "gemini": [".gemini/oauth_creds.json", ".gemini/*credential*", ".gemini/*token*"],
    "antigravity": [".gemini/oauth_creds.json", ".gemini/*credential*", ".gemini/*token*", ".antigravity*/**/*token*",
                    ".antigravity*/**/*credential*"],
    "open": [".local/share/opencode/auth.json"],
}
# provider key variables never passed to a harness, plus anything that looks like a live key
KEY_NAME_RX = re.compile(r"(?:^|_)(?:API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|DSN|DATABASE_URL|DB_URL)$"
                         r"|^(?:OPENAI|GEMINI|GOOGLE|ANTHROPIC|AZURE|AWS|OPENROUTER|GROQ|MISTRAL|DEEPSEEK|TOGETHER|FIREWORKS"
                         r"|XAI|HF|HUGGINGFACE|OPENCODE|CODEX|AGY|STRIPE|SUPABASE|VERCEL|GH|GITHUB|SLACK)_")
# key / token shapes anywhere in a value (not only at its start), and any URL with user information (any "@"
# between "://" and the next "/", also when %-encoded) - a proxy URL with a user name is treated as a credential
KEY_VALUE_RX = re.compile(r"(?:^|[^A-Za-z0-9])(?:sk-|sk_live_|sk_test_|rk_live_|AIza|gsk_|hf_|xai-|ghp_|gho_|ghs_|github_pat_|xox[abpr]-"
                          r"|eyJ[A-Za-z0-9_-]{10,}\.eyJ)|://[^/\s]*(?:@|%40)|[?&](?:token|key|secret|password|sig|signature)=", re.I)
# Environment passed to a harness: an allow-list (anything else is dropped), and even an allowed name is dropped when
# its value looks like a secret. BOX_HARNESS_ENV_PASS (root-owned swarm.env) may name more variables to pass.
ENV_ALLOW = {"PATH", "LANG", "LANGUAGE", "TZ", "TERM", "USER", "LOGNAME", "SHELL", "PYTHONIOENCODING",
             "NO_PROXY", "no_proxy", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy",
             # read by delegate / spawn-subroot / work-plan / request-infra inside a run
             "BOX_ROLE", "BOX_REQUEST_ID", "BOX_WALL_ID", "BOX_ROUND", "BOX_ORG", "BOX_SHARE", "BOX_OUTPUTS",
             "BOX_MAX_DEPTH", "BOX_MAX_CHILDREN", "BOX_MAX_ROUNDS", "BOX_INFRA_DIR", "BOX_HARNESS_CONFIG"}
SECRET_VALUE_RX = re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")   # RSA, EC, OPENSSH, plain PKCS#8


class HarnessError(Exception):
    """A harness cannot be used for this run. The message is for the administrator log, never the client."""


# ---------------------------------------------------------------- configuration and selection
def load_config(path: Path | None = None) -> dict:
    """Missing file = every role on claude. A file the swarm could edit, or one that does not parse, is refused."""
    p = Path(path or os.environ.get("BOX_HARNESSES_CONFIG") or CONFIG)
    try:
        st = p.stat()
    except FileNotFoundError:
        return {}
    except OSError as e:
        raise HarnessError(f"harness config unreadable: {e.__class__.__name__}")
    if st.st_mode & 0o022:
        raise HarnessError("harness config must not be group- or world-writable")
    if st.st_uid != 0 and os.environ.get("BOX_HARNESSES_CONFIG_ANY_OWNER") != "1":     # the test suites set this
        raise HarnessError("harness config must be owned by root")
    try:
        cfg = json.loads(p.read_text())
    except (OSError, ValueError) as e:
        raise HarnessError(f"harness config does not parse: {e.__class__.__name__}")
    validate(cfg)
    return cfg


def validate(cfg) -> None:
    """Types checked up front, so a malformed file fails as a HarnessError (never an exception in the loop)."""
    if not isinstance(cfg, dict):
        raise HarnessError("harness config must be a JSON object")
    for k in ("default", "override"):
        if k in cfg and cfg[k] is not None and not isinstance(cfg[k], str):
            raise HarnessError(f"harness config: '{k}' must be a string")
    if not isinstance(cfg.get("roles", {}), dict) or not all(isinstance(v, str) for v in cfg.get("roles", {}).values()):
        raise HarnessError("harness config: 'roles' must map role names to harness names")
    rr = cfg.get("reference_roles", [])
    if not isinstance(rr, list) or not all(isinstance(x, str) for x in rr):
        raise HarnessError("harness config: 'reference_roles' must be a list of role names")
    if "reference_ack" in cfg and not isinstance(cfg["reference_ack"], bool):
        raise HarnessError("harness config: 'reference_ack' must be true or false")
    hs = cfg.get("harnesses", {})
    if not isinstance(hs, dict) or not all(isinstance(v, dict) for v in hs.values()):
        raise HarnessError("harness config: 'harnesses' must map harness names to objects")
    for n, h in hs.items():
        for k in ("context", "output"):
            if k in h and (not isinstance(h[k], int) or isinstance(h[k], bool) or h[k] <= 0):
                raise HarnessError(f"harness config: harnesses.{n}.{k} must be a positive integer")
        for k in ("bin", "interpreter", "tree", "model", "endpoint", "sandbox", "sha256", "tree_sha256", "interpreter_sha256"):
            if k in h and not isinstance(h[k], str):
                raise HarnessError(f"harness config: harnesses.{n}.{k} must be a string")
        if "role_models" in h and (not isinstance(h["role_models"], dict) or not all(isinstance(v, str) for v in h["role_models"].values())):
            raise HarnessError(f"harness config: harnesses.{n}.role_models must map role names to model ids")


def select_safe(role: str, env=os.environ) -> tuple[str, str]:
    """select() with the configuration loaded. A configuration that cannot be used never stops a reference role (the
    coordinator): it runs on claude, the default. Any other role fails closed (it may have been meant for another
    harness, for example on a box with no outside vendor)."""
    try:
        return select(role, load_config(), env)
    except HarnessError as e:
        if role in REFERENCE_ROLES:
            return "claude", f"harness config not usable ({e}); reference role kept on claude"
        raise


def select(role: str, cfg: dict, env=os.environ) -> tuple[str, str]:
    """-> (harness, why). Override (BOX_HARNESS_OVERRIDE or cfg.override) > cfg.roles[role] > cfg.default > claude.
    A reference role (cfg.reference_roles, default the coordinator) stays on claude unless acknowledged."""
    validate(cfg)
    override = (env.get("BOX_HARNESS_OVERRIDE") or cfg.get("override") or "").strip().lower()
    want = override or str((cfg.get("roles") or {}).get(role) or cfg.get("default") or "claude").strip().lower()
    if want not in HARNESSES:
        raise HarnessError(f"unknown harness {want!r} (use one of {', '.join(HARNESSES)})")
    ref = cfg.get("reference_roles", list(REFERENCE_ROLES))
    ack = env.get("BOX_HARNESS_OVERRIDE_ACK") == "admin" or cfg.get("reference_ack") is True
    if want != "claude" and role in ref and not ack:
        return "claude", f"{role} is a reference role; {want} needs reference_ack"
    return want, ("override" if override else "config")


def model_for(name: str, role: str, cfg: dict) -> str:
    h = (cfg.get("harnesses") or {}).get(name) or {}
    return str((h.get("role_models") or {}).get(role) or h.get("model") or "")


def configured_models(cfg: dict) -> list[str]:
    """Every model id named in the config (for reply redaction)."""
    out = set()
    for h in (cfg.get("harnesses") or {}).values():
        if isinstance(h, dict):
            out |= {str(v) for v in [h.get("model"), *((h.get("role_models") or {}).values())] if v}
    return sorted((m for m in out if len(m) >= 3), key=len, reverse=True)


# ---------------------------------------------------------------- pinning
def _file_sha(p: Path) -> str:
    """Hashed on every launch, no cache: a same-size change inside one timestamp tick would defeat a stat-keyed cache
    (about 0.5 s for a 200 MB binary, small next to a run)."""
    h = hashlib.sha256()
    with p.open("rb") as f:
        for blk in iter(lambda: f.read(1 << 20), b""):
            h.update(blk)
    return h.hexdigest()


def tree_sha256(root: Path) -> str:
    """sha256 over (relative path, mode bit x, sha256) of every regular file and symlink target under root, sorted.
    The same value `python3 harnesses.py tree-sha256 <dir>` prints at install time."""
    root = Path(root)
    rows = []
    real_root = root.resolve()
    for dp, dns, fns in os.walk(root, followlinks=False):
        dns.sort()
        for dn in dns:                     # a link to a folder: recorded, and it must stay inside the pinned tree
            q = Path(dp) / dn
            if q.is_symlink():
                tgt = q.resolve()
                if tgt != real_root and real_root not in tgt.parents:
                    raise HarnessError(f"pinned tree has a folder link that leaves the tree: {q.relative_to(root)}")
                rows.append(f"L {q.relative_to(root)} {os.readlink(q)}")
        for fn in sorted(fns):
            p = Path(dp) / fn
            rel = str(p.relative_to(root))
            st = p.lstat()
            if stat.S_ISLNK(st.st_mode):
                tgt = p.resolve()
                if tgt != real_root and real_root not in tgt.parents:
                    raise HarnessError(f"pinned tree has a link that leaves the tree: {rel}")
                rows.append(f"L {rel} {os.readlink(p)}")
            elif stat.S_ISREG(st.st_mode):
                rows.append(f"F {rel} {1 if st.st_mode & 0o111 else 0} {_file_sha(p)}")
    return hashlib.sha256("\n".join(rows).encode()).hexdigest()


def _writable_chain(p: Path) -> Path | None:
    """The first of p and its parents up to / that this user could change (write it, or rename an entry in it), or
    None. A sticky world-writable folder (like /tmp) protects entries owned by others."""
    p = Path(p)
    chain = [p, *p.parents]
    for i, x in enumerate(chain):
        try:
            st = x.stat()
        except OSError:
            return x
        if x is p and not stat.S_ISDIR(st.st_mode):
            if os.access(x, os.W_OK):
                return x
            continue
        if os.access(x, os.W_OK):
            child = chain[i - 1] if i else None
            if st.st_mode & stat.S_ISVTX and child is not None and child.stat().st_uid != os.getuid():
                continue
            return x
    return None


def _check_unwritable(name: str, what: str, p: Path) -> None:
    if os.environ.get("BOX_HARNESS_ALLOW_WRITABLE_BIN") == "1":       # the test suites set this
        return
    w = _writable_chain(p)
    if w is not None:
        raise HarnessError(f"{name}: {what} or a folder above it ({w}) is writable by the dispatcher user; "
                           "install it root-owned")


def verify_binary(name: str, h: dict) -> list[str]:
    """-> the argv prefix to run (interpreter first when the binary is a script). Every path must be pinned and
    unchangeable by the dispatcher user, up to /: the hash is checked before exec, so anything this user can write
    could be swapped in between."""
    b = h.get("bin")
    if not b:
        raise HarnessError(f"{name}: no 'bin' configured")
    p = Path(b)
    if not p.is_absolute() or not os.access(p, os.X_OK) or not p.is_file():
        raise HarnessError(f"{name}: binary missing or not executable")
    real = p.resolve()
    _check_unwritable(name, "the binary", real)
    if h.get("tree_sha256"):
        _check_unwritable(name, "the install folder", Path(h.get("tree") or p.parent).resolve())
    prefix: list[str] = []
    try:
        with real.open("rb") as f:
            script = f.read(2) == b"#!"
    except OSError:
        raise HarnessError(f"{name}: binary unreadable")
    if script:          # "#!/usr/bin/env node" would run whatever node comes first in PATH: pin the interpreter
        ip = h.get("interpreter")
        if not ip or not Path(ip).is_absolute() or not os.access(ip, os.X_OK):
            raise HarnessError(f"{name}: the binary is a script; set 'interpreter' (absolute path, e.g. the root-owned "
                               "node) and 'interpreter_sha256'")
        ireal = Path(ip).resolve()
        _check_unwritable(name, "the interpreter", ireal)
        if not h.get("interpreter_sha256"):
            if h.get("unpinned_ok") is not True:
                raise HarnessError(f"{name}: interpreter not pinned (set interpreter_sha256)")
        elif _file_sha(ireal) != str(h["interpreter_sha256"]).lower():
            raise HarnessError(f"{name}: interpreter sha256 does not match the pinned value")
        prefix = [str(ireal)]
    p = real
    if h.get("sha256"):
        if _file_sha(p) != str(h["sha256"]).lower():
            raise HarnessError(f"{name}: binary sha256 does not match the pinned value")
    if h.get("tree_sha256"):
        root = Path(h.get("tree") or p.parent)
        if tree_sha256(root) != str(h["tree_sha256"]).lower():
            raise HarnessError(f"{name}: install folder hash does not match the pinned value")
    if not h.get("sha256") and not h.get("tree_sha256") and h.get("unpinned_ok") is not True:
        raise HarnessError(f"{name}: not pinned (set sha256 or tree_sha256, or unpinned_ok)")
    return prefix + [str(p)]


# ---------------------------------------------------------------- per-harness home, credentials, environment
def harness_home(org: Path, name: str) -> Path:
    home = org / "state" / "harness" / name
    home.mkdir(parents=True, exist_ok=True)
    return home


def prepare_home(home: Path, name: str) -> list[str]:
    """Remove config that could redirect the harness or add instructions; refuse if a credential file is present."""
    removed = []
    for rel in WIPE.get(name, []):
        p = home / rel
        try:
            if p.is_symlink() or p.is_file():
                p.unlink()
                removed.append(rel)
            elif p.is_dir():
                shutil.rmtree(p)
                removed.append(rel)
        except OSError as e:
            raise HarnessError(f"{name}: could not reset {rel} ({e.__class__.__name__})")
    for g in CRED_GLOBS.get(name, []):
        for p in home.glob(g):
            if p.is_file() or p.is_symlink():
                raise HarnessError(f"{name}: a credential file is inside the sandbox ({p.relative_to(home)}); "
                                   "remove it: the harness must reach models only through the key proxy")
    return removed


def git_env(cwd) -> dict:
    """git must never walk above a run's working folder, and never run repository hooks or an fsmonitor command: a
    repository planted by an earlier run could otherwise run code at every git call (Claude Code and Codex call git
    when they start). Applied to every run's environment."""
    return {"GIT_CEILING_DIRECTORIES": str(Path(cwd).parent), "GIT_CONFIG_COUNT": "2",
            "GIT_CONFIG_KEY_0": "core.fsmonitor", "GIT_CONFIG_VALUE_0": "false",
            "GIT_CONFIG_KEY_1": "core.hooksPath", "GIT_CONFIG_VALUE_1": "/dev/null"}


def clean_env(base: dict) -> dict:
    extra = {x.strip() for x in str(base.get("BOX_HARNESS_ENV_PASS") or "").split(",") if x.strip()}
    env = {}
    for k, v in base.items():
        if not (k in ENV_ALLOW or k in extra or k.startswith("LC_")):
            continue                        # not on the allow-list (PGPASSWORD, *_AUTH, *_COOKIE, ... never pass)
        val = str(v)
        try:
            import base64
            dec = base64.b64decode(val.strip() + "=" * (-len(val.strip()) % 4), validate=True).decode("utf-8", "ignore") \
                if re.fullmatch(r"[A-Za-z0-9+/=\s]{16,}", val) else ""
        except ValueError:
            dec = ""
        if KEY_NAME_RX.search(k) or any(KEY_VALUE_RX.search(x) or SECRET_VALUE_RX.search(x) for x in (val, urllib.parse.unquote(val), dec)):
            continue                        # an allowed name holding something secret-looking is still dropped
        env[k] = v
    return env


PROXY_RX = re.compile(r"^http://(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{2,5}$")


def proxy_base(env) -> str:
    return (env.get("BOX_KEYPROXY_URL") or env.get("ANTHROPIC_BASE_URL") or "http://127.0.0.1:3200").rstrip("/")


def checked_proxy_base(env) -> str:
    """The key proxy runs on this box. Anything else would send every prompt (and the placeholder) off the box."""
    pb = proxy_base(env)
    if not PROXY_RX.match(pb):
        raise HarnessError("the key proxy address must be http://127.0.0.1:<port> (or localhost / [::1])")
    return pb


def placeholder(env) -> str:
    v = env.get("ANTHROPIC_API_KEY") or "box-local-proxy"
    return v if not KEY_VALUE_RX.match(v) else "box-local-proxy"


# ---------------------------------------------------------------- instruction files
def planted_files(org: Path, extra_dirs=()) -> list[str]:
    """Instruction or tool-config files where no tool should find any: the team folder (top level), every role folder
    (all levels), the folders between the team folder and a harness home, and every parent of the team folder up to /.
    The dispatcher never writes there; anything found was planted by a run or copied in."""
    org = Path(org)
    hits = []

    def look(d: Path, label: str, files_only=False, claude_md=False) -> None:
        names = PLANTED_FILES | ({"CLAUDE.md"} if claude_md else set())
        try:
            for e in os.scandir(d):
                if (e.name in names or (not files_only and e.name in PLANTED_DIRS)) and not is_placeholder(Path(e.path)):
                    hits.append(f"{label}/{e.name}" if label else e.name)
        except OSError:
            pass
    look(org, "")
    roles = org / "roles"
    if roles.is_dir():
        for dp, dns, fns in os.walk(roles, followlinks=False):
            rel = os.path.relpath(dp, org)
            if rel.count(os.sep) > 6:
                dns[:] = []
                continue
            at_top = os.path.normpath(dp) == os.path.normpath(roles)   # roles/CLAUDE.md: read by Claude Code walking up
            for n in fns:
                if (n in PLANTED_FILES or (at_top and n == "CLAUDE.md")) and not is_placeholder(Path(dp) / n):
                    hits.append(f"{rel}/{n}")
            for n in list(dns):
                if n in PLANTED_DIRS and not is_placeholder(Path(dp) / n):
                    hits.append(f"{rel}/{n}")
    for d in (org / "state", org / "state" / "harness", *extra_dirs):      # harness homes: their dot folders are reset
        look(Path(d), os.path.relpath(d, org), files_only=True)
    for a in org.resolve().parents:            # /home/swarm, /home, / : files only (CLAUDE.md too: read walking up)
        look(a, str(a), files_only=True, claude_md=True)
    return sorted(set(hits))


CLIENT_PLANTED_FILES = PLANTED_FILES | {"GEMINI.md"}


def planted_client_files(share: Path) -> list[str]:
    """Instruction files and skill folders in the client folders (outputs, uploads, credentials; every depth). Gemini
    loads GEMINI.md from any folder in its workspace, even with loadMemoryFromIncludeDirectories off (seen on 0.71.1),
    so these folders are never part of a Gemini or agy workspace; a file found here also stops those runs."""
    hits = []
    for d in ("outputs", "uploads", "credentials"):
        base = Path(share) / d
        if not base.is_dir():
            continue
        for dp, dns, fns in os.walk(base, followlinks=False):
            rel = os.path.relpath(dp, share)
            if ".git" in Path(dp).relative_to(share).parts:
                dns[:] = []
                continue
            hits += [f"{rel}/{n}" for n in fns if n in CLIENT_PLANTED_FILES]
            hits += [f"{rel}/{n}" for n in dns if n in PLANTED_DIRS]
    return sorted(hits)


def rules_text(role_dir: Path, org: Path) -> str:
    parts = []
    for label, src in (("Shared rules for every role", org / "CLAUDE.md"), ("Rules for this role", role_dir / "CLAUDE.md")):
        try:
            parts.append(f"# {label}\n\n" + src.read_text(errors="replace").strip() + "\n")
        except OSError:
            pass
    head = ("<!-- generated by the dispatcher for this run from the CLAUDE.md files. "
            "Where these rules say CLAUDE.md they mean this text. -->\n\n")
    return head + "\n".join(parts)


def make_workdir(home: Path, run_id: str, role_dir: Path, org: Path, name: str) -> tuple[Path, str, str]:
    """A fresh working folder for one run: the generated rules file, a full copy, a project-root marker (.git, so no
    tool looks further up for instruction files) and a link to the role's NOTES.md. -> (folder, rules file, preamble)."""
    wd = home / "runs" / f"{re.sub(r'[^A-Za-z0-9._-]', '_', run_id)}-{secrets.token_hex(8)}"   # not guessable in advance
    (wd / ".git").mkdir(parents=True)
    (wd / ".git" / "README").write_text("project-root marker for the agent tool; not a repository\n")
    if (role_dir / "NOTES.md").exists():
        os.symlink(role_dir / "NOTES.md", wd / "NOTES.md")
    fname, preamble = write_rules(wd, rules_text(role_dir, org), name)
    return wd, fname, preamble


def remove_workdir(wd) -> None:
    if wd and Path(wd).is_dir() and Path(wd).parent.name == "runs":
        shutil.rmtree(wd, ignore_errors=True)


def write_rules(wd: Path, full: str, name: str) -> tuple[str, str]:
    """Write the instruction file this harness loads into the run folder. -> (file name, prompt preamble)."""
    fname, cap = RULES_FILES[name]
    role_dir = wd
    _atomic(role_dir / FULL_RULES, full)
    if name == "open":
        return FULL_RULES, ""
    data = full.encode()
    if len(data) <= cap:
        _atomic(role_dir / fname, full)
        return fname, ""
    note = (f"These rules are longer than this tool loads automatically. Before acting, read {FULL_RULES} in this "
            "folder in full with your file-read tool; it is the complete version and overrides the cut text below.\n\n")
    room = cap - len(note.encode()) - 64
    cut = data[:max(room, 0)].decode("utf-8", "ignore")
    _atomic(role_dir / fname, note + cut + "\n\n[cut: continue in " + FULL_RULES + "]\n")
    return fname, (f"Your operating rules are longer than your tool loads. Read {FULL_RULES} in your working folder in "
                   "full before you do anything else.\n\n")


def _atomic(p: Path, text: str) -> None:
    tmp = p.with_name(f".{p.name}.tmp-{os.getpid()}")
    tmp.write_text(text)
    os.chmod(tmp, 0o600)
    os.replace(tmp, p)


# ---------------------------------------------------------------- launch
class Launch:
    def __init__(self, name, argv, env, cwd, model, last_message=None, rules_file="", workdir=None):
        self.name, self.argv, self.env, self.cwd, self.model = name, argv, env, cwd, model
        self.last_message, self.rules_file, self.workdir = last_message, rules_file, workdir


def build(name: str, *, role: str, role_dir: Path, org: Path, share: Path, prompt: str, run_id: str, logs: Path,
          cfg: dict, base_env: dict) -> Launch:
    """Command line + environment for one run of a non-default harness. Raises HarnessError if it cannot run safely."""
    if name not in HARNESSES or name == "claude":
        raise HarnessError(f"build() is for the non-default harnesses, not {name!r}")
    h = (cfg.get("harnesses") or {}).get(name)
    if not isinstance(h, dict):
        raise HarnessError(f"{name}: no harnesses.{name} section in the harness config")
    run = verify_binary(name, h)
    pb, ph = checked_proxy_base(base_env), placeholder(base_env)
    hroot = harness_home(org, name)          # holds the run folders; never a HOME any more
    planted = planted_files(org, extra_dirs=[hroot, hroot / "runs"])
    if name in ("gemini", "antigravity"):    # these load instruction files from wherever they can read
        planted += planted_client_files(share)
    if planted:
        msg = f"{name}: instruction files planted where the tool could load them: {', '.join(planted[:12])}"
        if PLANTED_ACTION == "refuse":
            raise HarnessError(msg + " (remove them; see docs/HARNESSES.md)")
    wd, fname, preamble = make_workdir(hroot, run_id, role_dir, org, name)
    # a fresh HOME inside the run folder, deleted with it: nothing a run writes into its home (config, plugins,
    # caches, shell rc files) is seen by a later run
    home = wd / "home"
    home.mkdir(mode=0o700)
    for f in sorted((HERE / "harness_files" / "home").glob(".*")):
        if f.is_file() and not f.is_symlink():
            shutil.copyfile(f, home / f.name)
    prepare_home(home, name)
    model = model_for(name, role, cfg)
    out, up, cred = str(share / "outputs"), str(share / "uploads"), str(share / "credentials")
    text = (f"Your operating rules for this run are in {fname} (generated from the shared and role CLAUDE.md files). "
            f"Your role folder is {role_dir} (your NOTES.md is linked here too).\n\n" + preamble + prompt)
    if name in ("gemini", "antigravity"):
        text = (f"The client's folders are outside your workspace: outputs {out}, uploads {up}, stored credentials {cred}. "
                "Read and write them with the shell tool (for example cat, cp, tee, mkdir -p).\n\n" + text)
    if len(text.encode()) > PROMPT_ARG_MAX:
        pf = logs / "prompts" / f"{run_id}.md"
        pf.parent.mkdir(parents=True, exist_ok=True)
        pf.write_text(text)
        text = (f"Your task is longer than fits on a command line. Read the file {pf} in full first; it is your task "
                "and its context. Then do it.")
    env = clean_env(base_env)
    env.pop("ANTHROPIC_API_KEY", None)
    tmpd = wd / ".tmp"                     # per run, deleted with the run folder (Gemini writes the whole prompt into
    tmpd.mkdir(mode=0o700)                 # an error report there; never shared /tmp)
    env.update(git_env(wd))
    env.update(HOME=str(home), XDG_CONFIG_HOME=str(home / ".config"), XDG_DATA_HOME=str(home / ".local/share"),
               XDG_CACHE_HOME=str(home / ".cache"), XDG_STATE_HOME=str(home / ".local/state"),
               TMPDIR=str(tmpd), TMP=str(tmpd), TEMP=str(tmpd),
               BOX_PROXY_KEY=ph, BOX_HARNESS=name)
    last = None
    if name == "codex":
        last = logs / "runs" / f"{run_id}.last.txt"
        sandbox = str(h.get("sandbox") or "danger-full-access")
        if sandbox not in ("danger-full-access", "workspace-write"):
            raise HarnessError("codex: sandbox must be danger-full-access or workspace-write")
        prov = (f'model_providers.box={{name="box", base_url="{pb}/openai/v1", env_key="BOX_PROXY_KEY", '
                'wire_api="responses"}')
        argv = [*run, "exec", "--json", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--ignore-rules",
                "--color", "never", "-s", sandbox, "-C", str(wd),
                "-c", 'model_provider="box"', "-c", prov, "-c", "analytics.enabled=false",
                "-c", f"project_doc_max_bytes={RULES_FILES['codex'][1]}", "-c", 'project_root_markers=[".git"]',
                "-c", "features.multi_agent=false"]       # no helper agents (spawn_agent & co.): no plan gate here
        if sandbox == "workspace-write":    # what delegate / work-plan / request-infra / NOTES.md need, no other role
            argv += [*(x for d in (out, org / "walls", org / "plans", org / "infra" / "requests", role_dir)
                       for x in ("--add-dir", str(d))), "-c", "sandbox_workspace_write.network_access=true"]
        argv += [*(["-m", model] if model else []), "-o", str(last), text]
        env.update(CODEX_HOME=str(home / ".codex"))
        (home / ".codex").mkdir(exist_ok=True)
    elif name == "gemini":
        argv = [*run, "--skip-trust", "--approval-mode", "yolo", "-o", "stream-json",   # no --include-directories (R1)
                *(["-m", model] if model else []), "-p", text]
        env.update(GEMINI_API_KEY=ph, GOOGLE_GEMINI_BASE_URL=f"{pb}/gemini", GEMINI_CLI_SYSTEM_SETTINGS_PATH=str(GEMINI_SETTINGS),
                   GEMINI_TELEMETRY_ENABLED="false", GOOGLE_GENAI_USE_VERTEXAI="false")
    elif name == "antigravity":
        argv = [*run, "--settings", '{"modelProvider":"gemini"}', "--dangerously-skip-permissions",
                "--output-format", "stream-json",            # no --add-dir for client folders (see Gemini)
                *(["--model", model] if model else []), "-p", text]
        env.update(GEMINI_API_KEY=ph, GOOGLE_GEMINI_BASE_URL=f"{pb}/gemini", AGY_CLI_DISABLE_AUTO_UPDATE="1")
    else:  # open
        ep = str(h.get("endpoint") or "local")
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,40}", ep):
            raise HarnessError("open: endpoint name must be lower-case letters, digits and dashes")
        if not model:
            raise HarnessError("open: set harnesses.open.model (the model id the endpoint serves)")
        ctx, outmax = int(h.get("context") or 32768), int(h.get("output") or 8192)
        oc = {"$schema": "https://opencode.ai/config.json", "autoupdate": False, "share": "disabled", "plugin": [],
              "instructions": [str(wd / FULL_RULES)],
              "provider": {"box": {"npm": "@ai-sdk/openai-compatible", "name": "box",
                                   "options": {"baseURL": f"{pb}/open/{ep}/v1", "apiKey": "{env:BOX_PROXY_KEY}"},
                                   "models": {model: {"name": model, "limit": {"context": ctx, "output": outmax}}}}},
              "model": f"box/{model}", "small_model": f"box/{model}",
              "permission": {"task": "deny"}}
        argv = [*run, "run", "--format", "json", "--auto", "--pure", "--title", "box-run", "-m", f"box/{model}", text]
        env.update(OPENCODE_CONFIG_CONTENT=json.dumps(oc, separators=(",", ":")), OPENCODE_DISABLE_AUTOUPDATE="1",
                   OPENCODE_DISABLE_MODELS_FETCH="1", OPENCODE_DISABLE_LSP_DOWNLOAD="1", OPENCODE_DISABLE_CLAUDE_CODE="1",
                   OPENCODE_DISABLE_DEFAULT_PLUGINS="1", OPENCODE_DISABLE_PROJECT_CONFIG="1",
                   OPENCODE_DISABLE_EXTERNAL_SKILLS="1", OPENCODE_PURE="1")
    return Launch(name, argv, env, str(wd), model, last, fname, wd)


# ---------------------------------------------------------------- output parsing
def _events(logf: Path):
    try:
        lines = logf.read_text(errors="replace").splitlines()
    except OSError:
        return
    for line in lines:
        line = line.strip()
        if not line.startswith("{"):
            continue                       # stderr noise, warnings, banners: never part of the reply
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if isinstance(ev, dict):
            yield ev


def _tool(res: dict, name: str, cmd: str | None, path: str | None, count_command, output_rel) -> None:
    res["tool_counts"][name] = res["tool_counts"].get(name, 0) + 1
    if cmd:
        count_command(res, str(cmd))
    if path:
        rel = output_rel(str(path))
        if rel and rel not in res["written"]:
            res["written"].append(rel)


def parse(name: str, logf: Path, last_message: Path | None, res: dict, count_command, output_rel) -> dict:
    """Fill the dispatcher's run record from a non-default harness's output. A run is successful only if the
    harness reported success and produced a final message."""
    ok, err, final = False, False, ""
    usage = {"input_tokens": 0, "output_tokens": 0, "cache_read_input_tokens": 0}
    if name == "codex":
        for ev in _events(logf):
            t = ev.get("type")
            if t == "thread.started":
                res["session_id"] = ev.get("thread_id")
            elif t == "item.completed":
                it = ev.get("item") or {}
                k = it.get("type") or it.get("item_type")
                if k in ("agent_message", "assistant_message"):
                    final = str(it.get("text") or "")
                elif k == "command_execution":
                    _tool(res, "Bash", it.get("command"), None, count_command, output_rel)
                elif k == "file_change":
                    for ch in it.get("changes") or []:
                        _tool(res, "Edit", None, (ch or {}).get("path"), count_command, output_rel)
                elif k in ("mcp_tool_call", "web_search"):
                    _tool(res, "mcp" if k == "mcp_tool_call" else "WebSearch", None, None, count_command, output_rel)
            elif t == "turn.completed":
                ok = True
                res["num_turns"] += 1
                u = ev.get("usage") or {}
                usage["input_tokens"] += int(u.get("input_tokens") or 0)
                usage["cache_read_input_tokens"] += int(u.get("cached_input_tokens") or 0)
                usage["output_tokens"] += int(u.get("output_tokens") or 0)
            elif t in ("turn.failed", "error"):
                err = True
        if last_message:
            try:
                lm = last_message.read_text(errors="replace")
                if lm.strip():
                    final = lm
            except OSError:
                pass
    elif name == "gemini":
        seg = ""
        for ev in _events(logf):
            t = ev.get("type")
            if t == "init":
                res["session_id"] = ev.get("session_id")
            elif t == "message" and ev.get("role") == "assistant":
                seg = seg + str(ev.get("content") or "") if ev.get("delta") else str(ev.get("content") or "")
            elif t == "tool_use":
                seg = ""                   # the reply is what the model says after its last tool call
                p = ev.get("parameters") or {}
                tn = str(ev.get("tool_name") or "?")
                _tool(res, "Bash" if tn == "run_shell_command" else ("Write" if tn in ("write_file", "replace") else tn[:60]),
                      p.get("command") if tn == "run_shell_command" else None,
                      p.get("file_path") if tn in ("write_file", "replace") else None, count_command, output_rel)
            elif t == "result":
                ok = ev.get("status") == "success"
                err = err or not ok
                st = ev.get("stats") or {}
                usage["input_tokens"] += int(st.get("input_tokens") or 0)
                usage["output_tokens"] += int(st.get("output_tokens") or 0)
                usage["cache_read_input_tokens"] += int(st.get("cached") or 0)
                res["num_turns"] += 1
        final = seg
    elif name == "antigravity":
        steps = set()
        for ev in _events(logf):
            e = ev.get("event")
            if e == "init":
                res["session_id"] = ev.get("conversation_id")
            elif e == "step_update":
                su = ev.get("step_update") or {}
                steps.add(su.get("step_index"))
                if su.get("step_type") == "error_message":
                    err = True
            elif e == "result":
                r = ev.get("result") or {}
                status = str(r.get("status") or "").upper()
                bad = status in ("ERROR", "FAILED", "CANCELLED", "CANCELED") or bool(r.get("error")) \
                    or r.get("finished_reason") == "error"
                ok, err = not bad, err or bad
                final = str(r.get("response") or "")
                u = r.get("usage") or {}
                usage["input_tokens"] += int(u.get("input_tokens") or 0)
                usage["output_tokens"] += int(u.get("output_tokens") or 0) + int(u.get("thinking_tokens") or 0)
                usage["cache_read_input_tokens"] += int(u.get("cache_read_tokens") or 0)
                res["num_turns"] = int(r.get("num_turns") or len(steps))
                res["session_id"] = r.get("conversation_id") or res["session_id"]
    elif name == "open":
        texts: dict = {}
        order: list = []
        last_reason = None
        for ev in _events(logf):
            t = ev.get("type")
            part = ev.get("part") or {}
            res["session_id"] = ev.get("sessionID") or res["session_id"]
            if t == "text":
                mid = part.get("messageID")
                if mid not in texts:
                    texts[mid] = ""
                    order.append(mid)
                texts[mid] += str(part.get("text") or "")
            elif t == "tool_use":
                inp = ((part.get("state") or {}).get("input")) or {}
                tn = str(part.get("tool") or "?")
                _tool(res, {"bash": "Bash", "write": "Write", "edit": "Edit", "patch": "Edit"}.get(tn, tn[:60]),
                      inp.get("command") if tn == "bash" else None,
                      inp.get("filePath") if tn in ("write", "edit") else None, count_command, output_rel)
            elif t == "step_finish":
                res["num_turns"] += 1
                last_reason = part.get("reason")
                tk = part.get("tokens") or {}
                usage["input_tokens"] += int(tk.get("input") or 0)
                usage["output_tokens"] += int(tk.get("output") or 0) + int(tk.get("reasoning") or 0)
                usage["cache_read_input_tokens"] += int(((tk.get("cache") or {}).get("read")) or 0)
                res["cost_usd"] += float(part.get("cost") or 0)
            elif t == "error":
                err = True
        ok = last_reason == "stop"
        final = texts[order[-1]] if order else ""
    final = final.strip()
    if len(final.encode()) > REPLY_MAX:
        final = final.encode()[:REPLY_MAX].decode("utf-8", "ignore") + "\n\n[reply cut at the size limit]"
    res["result_text"] = final
    res["usage"] = usage
    res["tokens_all"] = sum(usage.values())
    res["is_error"] = err or not ok or not final
    return res


if __name__ == "__main__":     # install-time helper: print the value to pin as tree_sha256 / sha256
    import sys
    if len(sys.argv) == 3 and sys.argv[1] in ("tree-sha256", "sha256"):
        p = Path(sys.argv[2])
        print(tree_sha256(p) if sys.argv[1] == "tree-sha256" else _file_sha(p))
    else:
        print("usage: harnesses.py tree-sha256 <dir> | sha256 <file>", file=sys.stderr)
        sys.exit(2)
