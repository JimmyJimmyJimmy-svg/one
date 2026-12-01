#!/usr/bin/env python3
"""scan_outputs.py — the GitHub sync guard's per-file check (called by sync_outputs.sh, runs as boxsync).

  scan_outputs.py <outputs-dir> <credential-patterns-file> <max-bytes> <out-index> <out-blocked> <out-publish>
  (file list on stdin, NUL-separated, relative to <outputs-dir>)

For each listed file: open it without following a symlink and without blocking (a FIFO or device fails), check that
the open file is a regular file inside the outputs folder, not hard-linked, and is the same file the path names right now (so neither a
symlink nor a folder swapped in after the listing can pull in another file), read it once, check those bytes
(stored-credential forms, known secret formats, internal paths; files holding NUL bytes are also decoded as
UTF-16/UTF-32 at every alignment and checked again), and store exactly those bytes as a git blob. Output for
`git update-index -z --index-info`, plus the published and blocked lists (NUL-separated). Anything that cannot be
checked this way is blocked, never published.
"""
import os, re, stat, subprocess, sys

SECRET = re.compile(rb"sk-ant-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|/home/swarm/team|"
                    rb"\bsk-(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{32,}|\bAIza[0-9A-Za-z_-]{35}|\bgsk_[A-Za-z0-9]{40,}|\bhf_[A-Za-z0-9]{30,}")   # the last four: other model providers' keys
INTERNAL = {"CLAUDE.md", "AGENTS.md", "AGENTS.override.md", "GEMINI.md", ".box-rules.md", "NOTES.md", "role.json"}
TOOL_DIRS = {".agents", ".gemini", ".codex", ".opencode", ".claude"}   # <dir>/skills|agents|...: agent tool instructions
TOOL_SUBDIRS = {"skills", "agents", "commands", "hooks", "rules", "output-styles"}
WIDE = (("utf-16-le", 2), ("utf-16-be", 2), ("utf-32-le", 4), ("utf-32-be", 4))


def views(data: bytes):
    yield data
    if b"\0" in data:                       # text in a wide encoding: decode and check again
        for enc, width in WIDE:
            for off in range(width):
                yield data[off:].decode(enc, "ignore").encode("utf-8", "ignore")


def check(data: bytes, forms: list[bytes]):
    for v in views(data):
        if any(f in v for f in forms):
            return "contains a stored credential"
        if SECRET.search(v):
            return "contains a secret or internal path"
    return None


def read_checked(wt_real: str, path: str, max_bytes: int):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None, "is a link or could not be read, so it was not checked or published"
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            return None, "is not a regular file, so it was not published"
        if st.st_nlink > 1:
            return None, "is hard-linked (it may be a link to a file outside outputs), so it was not published"
        real = os.readlink(f"/proc/self/fd/{fd}")
        if not real.startswith(wt_real + "/"):
            return None, "resolved outside the outputs folder while being checked, so it was not published"
        try:
            lst = os.lstat(path)
        except OSError:
            return None, "changed while being checked, so it was not published"
        if (lst.st_dev, lst.st_ino) != (st.st_dev, st.st_ino):
            return None, "changed while being checked, so it was not published"
        if st.st_size > max_bytes:
            return None, "larger than 95 MB (GitHub limit) — available via data export"
        chunks = []
        while True:
            b = os.read(fd, 1 << 20)
            if not b:
                break
            chunks.append(b)
            if sum(map(len, chunks)) > max_bytes:
                return None, "larger than 95 MB (GitHub limit) — available via data export"
        return (b"".join(chunks), st.st_mode), None
    except OSError:
        return None, "could not be read, so it was not checked or published"
    finally:
        os.close(fd)


def main():
    wt, credpat, max_bytes, out_index, out_blocked, out_publish = sys.argv[1:7]
    max_bytes = int(max_bytes)
    wt_real = os.path.realpath(wt)
    try:
        forms = [l for l in open(credpat, "rb").read().split(b"\n") if len(l) >= 8]
    except OSError:
        forms = []
    names = [n for n in sys.stdin.buffer.read().split(b"\0") if n]
    idx, blocked, publish = [], [], []
    for raw in names:
        rel = raw.decode("utf-8", "surrogateescape")
        base = os.path.basename(rel)
        reason = None
        parts = rel.split("/")
        tool_skill = any(x in TOOL_DIRS and y in TOOL_SUBDIRS for x, y in zip(parts, parts[1:]))
        if base in INTERNAL or tool_skill or ((base == ".env" or base.startswith(".env.")) and base != ".env.example"):
            reason = "internal-or-secret filename"
        got = None
        if not reason:
            got, reason = read_checked(wt_real, os.path.join(wt, rel), max_bytes)
        if not reason:
            reason = check(got[0], forms)
        if not reason:
            r = subprocess.run(["git", "hash-object", "-w", "--no-filters", "--stdin"], input=got[0], capture_output=True)
            blob = r.stdout.decode().strip()
            if r.returncode != 0 or not re.fullmatch(r"[0-9a-f]{40,64}", blob):
                reason = "could not be stored, so it was not published"
        if reason:
            blocked.append(f"{rel}: {reason}")
        else:
            mode = "100755" if got[1] & stat.S_IXUSR else "100644"
            idx.append(f"{mode} {blob}\t{rel}")
            publish.append(rel)
    for path, items in ((out_index, idx), (out_blocked, blocked), (out_publish, publish)):
        with open(path, "wb") as f:
            f.write(b"".join(x.encode("utf-8", "surrogateescape") + b"\0" for x in items))
    return 0


if __name__ == "__main__":
    sys.exit(main())
