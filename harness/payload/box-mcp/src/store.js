// store.js — filesystem boundary between the operator (MCP) and the swarm.
//
// The MCP server ONLY touches BOX_SHARE (/srv/box). It never reads the
// swarm's internals (/home/swarm/team). The dispatcher (swarm user)
// moves inbox items inward and writes request status/replies outward.
//
//   BOX_SHARE/inbox/<id>.json       operator -> swarm   (written here)
//   BOX_SHARE/requests/<id>.json    swarm -> operator   (status + reply, read here)
//   BOX_SHARE/outputs/              client work product (read here)
//   BOX_SHARE/uploads/              client uploads      (written here)
//   BOX_SHARE/state/*.json          subroots, github status, delivery events (read here)
//   BOX_CREDIT_DIR/*.json           usage credit status (read-only; written by box-keyproxy)

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const SHARE = process.env.BOX_SHARE || '/srv/box';
const dir = (...p) => path.join(SHARE, ...p);

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const REQ_ID_RE = /^r_[0-9]{8}T[0-9]{6}Z_[0-9a-f]{8}$/;

export function newRequestId(now = new Date()) {
  const ts = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `r_${ts}_${crypto.randomBytes(4).toString('hex')}`;
}

async function writeAtomic(file, data, mode = 0o660) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  await fsp.writeFile(tmp, data, { mode });
  await fsp.rename(tmp, file);
}

async function readJson(file, fallback = null) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return fallback; }
}

/** Resolve a user-supplied relative path inside base; throws on escape. */
export function safeJoin(base, rel) {
  const cleaned = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const full = path.resolve(base, cleaned);
  const baseR = path.resolve(base);
  if (full !== baseR && !full.startsWith(baseR + path.sep)) throw new Error('path escapes allowed directory');
  // refuse symlinks anywhere in the chain (a symlink could point at internals)
  let cur = baseR;
  for (const part of path.relative(baseR, full).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    try { if (fs.lstatSync(cur).isSymbolicLink()) throw new Error('symlinks are not allowed'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return full;
}

// ---------- client boundary: plain vocabulary + leak guard ----------
// The client never sees the swarm's internal structure or inference details. Internally the
// coordinating agent is "coordinator" and specialists are "sub-roots"; at this boundary they become
// "swarm" and "specialist", internal statuses collapse to plain ones, and replies / output text
// pass through leakRedact().
export const CLIENT_TARGET_SWARM = 'swarm';
export const toInternalTarget = (t) => (t === CLIENT_TARGET_SWARM ? 'coordinator' : t);
export const toClientTarget = (t) => (t === 'coordinator' || t == null ? CLIENT_TARGET_SWARM : t);
const CLIENT_STATUS = { WAITING_ON_SUBROOTS: 'IN_PROGRESS', WAITING: 'IN_PROGRESS' };
export const toClientStatus = (s) => CLIENT_STATUS[s] || s;
export const CLIENT_STATUSES = ['PENDING', 'ACCEPTED', 'IN_PROGRESS', 'COMPLETED', 'FAILED'];

const LEAK_RULES = [
  [/sk-ant-[A-Za-z0-9_-]{10,}/g, '[redacted-key]'],
  [/\bsk-(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{32,}|\bAIza[0-9A-Za-z_-]{35}|\bgsk_[A-Za-z0-9]{40,}|\bhf_[A-Za-z0-9]{30,}/g, '[redacted-key]'],   // other model providers' keys
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted-token]'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted-key]'],
  [/\/home\/swarm\/[^\s)\]'"`]*/g, '[internal]'],
  [/\/opt\/box[^\s)\]'"`]*/g, '[internal]'],
  [/\/var\/lib\/box-[a-z-]+[^\s)\]'"`]*/g, '[internal]'],
  [/\/etc\/box[^\s)\]'"`]*/g, '[internal]'],
  [/(?<![\w/])walls\/[\w.-]+-to-[\w.-]+(\/[\w.:-]+)?/g, '[internal]'],
  [/(?<![\w/])roles\/[a-z0-9-]+\/(?:CLAUDE|AGENTS|NOTES)\.md/g, '[internal]'],
  [/(?<![\w/])roles\/[a-z0-9-]+\/role\.json/g, '[internal]'],
  [/(?:https?:\/\/)?(?:127\.0\.0\.1|localhost):3[12]0\d[^\s)\]'"`]*/g, '[internal]'],
  [/\b(?:claude-(?:opus|sonnet|haiku|fable|instant)[-\w.\[\]]*)/gi, '[model]'],
  [/\/srv\/box\//g, ''],
  [/\bsub-roots\b/gi, 'specialists'],
  [/\bsub-root\b/gi, 'specialist'],
];

// Allow-list backing for the path rules above (a reader of this file knows which locations they name): any absolute
// path into a host directory tree where box internals can live is redacted unless it is under a client-owned location.
// Paths inside URLs or after a word character (src/lib, example.com/home) are not host paths and are left alone.
const HOST_PATH_RX = /(?<![\w.:/~@-])\/(?:home|opt|etc|var|srv|root|tmp|run|proc|sys|mnt|media|snap|boot)\/[^\s)\]'"`<>,;|]*/g;
const clientPathAllow = () => [path.join(SHARE, 'outputs'), path.join(SHARE, 'uploads'), '/srv/box/outputs', '/srv/box/uploads'];
export function redactHostPaths(text) {
  const allow = clientPathAllow();
  return text.replace(/\bfile:\/\/(?=\/)/g, '').replace(HOST_PATH_RX, (p) => (allow.some((a) => p === a || p.startsWith(a + '/')) ? p : '[path]'));
}

/** A known secret plus the encodings a run could write it in without a literal match: hex, URL-encoding and base64
 *  (standard + URL-safe) at each of the three byte alignments (only groups wholly inside the value). Same as the
 *  dispatcher's encoded_forms(). Still a match on known values: see the security review for the limit. */
export function encodedForms(v) {
  const b = Buffer.from(v, 'utf8');
  const forms = new Set([v, b.toString('hex'), b.toString('hex').toUpperCase(), encodeURIComponent(v)]);
  for (let k = 0; k < 3; k++) {
    const enc = Buffer.concat([Buffer.alloc(k), b]).toString('base64');
    const first = k ? 1 : 0, last = Math.floor((k + b.length) / 3);
    const core = enc.slice(4 * first, 4 * last);
    if (core.length >= 12) { forms.add(core); forms.add(core.replace(/\+/g, '-').replace(/\//g, '_')); }
  }
  return [...forms].filter((f) => f.length >= 8).sort((a, c) => c.length - a.length);
}

async function credentialForms() {
  const out = new Set();
  for (const v of await credentialValues()) for (const f of encodedForms(v)) out.add(f);
  return [...out].sort((a, c) => c.length - a.length);
}

async function credentialValues() {
  const out = [];
  let names = [];
  try { names = await fsp.readdir(path.join(SHARE, 'credentials')); } catch { return out; }
  for (const n of names) {
    try { const v = (await fsp.readFile(path.join(SHARE, 'credentials', n), 'utf8')).trim(); if (v.length >= 8) out.push(v); } catch { /* */ }
  }
  return out;
}

/** Redact internals, secrets, model ids and stored credential values from client-bound text. */
export async function leakRedact(text) {
  if (typeof text !== 'string' || !text) return text;
  let t = text;
  for (const [rx, rep] of LEAK_RULES) t = t.replace(rx, rep);
  t = redactHostPaths(t);
  for (const v of await credentialForms()) t = t.split(v).join('[redacted-credential]');
  return t;
}

// Internal-instruction fingerprint: the dispatcher publishes sha256 prefixes of every 8-word window of
// the swarm's role prompts (state/prompt_shingles.json; hashes only, never the text). An output that
// reproduces 3+ windows quotes internal instructions.
const SHINGLE_N = 8, SHINGLE_HITS = 3;
export function shingles(text) {
  const w = String(text).toLowerCase().match(/[a-z0-9]+/g) || [];
  const out = new Set();
  for (let i = 0; i + SHINGLE_N <= w.length; i++) out.add(crypto.createHash('sha256').update(w.slice(i, i + SHINGLE_N).join(' ')).digest('hex').slice(0, 16));
  return out;
}
let _shCache = { at: 0, set: new Set() };
async function promptShingles() {
  if (Date.now() - _shCache.at < 30_000) return _shCache.set;
  const j = await readJson(dir('state', 'prompt_shingles.json'), { hashes: [] });
  _shCache = { at: Date.now(), set: new Set((j && j.hashes) || []) };
  return _shCache.set;
}
export const INTERNAL_FILENAMES = new Set(['CLAUDE.md', 'AGENTS.md', 'AGENTS.override.md', 'GEMINI.md', '.box-rules.md', 'NOTES.md', 'role.json']);
const TOOL_DIRS = new Set(['.agents', '.gemini', '.codex', '.opencode', '.claude']);   // <dir>/skills|agents|... are tool instructions
const TOOL_SUBDIRS = new Set(['skills', 'agents', 'commands', 'hooks', 'rules', 'output-styles']);
export const isInternalPath = (rel) => {
  const parts = String(rel).split(/[\\/]+/);
  return INTERNAL_FILENAMES.has(parts[parts.length - 1]) || parts.some((x, i) => TOOL_DIRS.has(x) && TOOL_SUBDIRS.has(parts[i + 1]));
};
const SECRET_RX = /sk-ant-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\/home\/swarm\/|\/opt\/box\/|\/etc\/box\/|\bsk-(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{32,}|\bAIza[0-9A-Za-z_-]{35}|\bgsk_[A-Za-z0-9]{40,}|\bhf_[A-Za-z0-9]{30,}/;

/** Why an output must not be shown to the client, or null. Same rules the dispatcher quarantine and GitHub sync use. */
export async function outputBlockReason(rel, file) {
  if (isInternalPath(rel)) return 'it is an internal file, not part of your work product';
  if (!file) return null;
  const text = file.binary ? Buffer.from(file.content || '', 'base64').toString('latin1') : (file.content || '');
  if (SECRET_RX.test(text)) return 'it contains a secret or an internal detail';
  for (const v of await credentialForms()) if (text.includes(v)) return 'it contains one of your stored credentials';
  const ps = await promptShingles();
  if (ps.size) { let hits = 0; for (const h of shingles(text)) if (ps.has(h) && ++hits >= SHINGLE_HITS) return 'it quotes the swarm\'s internal instructions'; }
  return null;
}

/** Why a file must not leave the box, checked over EVERY byte of the file on disk (binary files and files of any size,
 *  in overlapping chunks). A file that cannot be read is refused: it cannot be shown to be clean. */
const SCAN_CHUNK = 4 << 20;
/** Open kind/rel for reading only if it is a regular file that really lies inside kind/: no symlink at the end (O_NOFOLLOW),
 *  no blocking on a FIFO (O_NONBLOCK), the open file resolves inside the folder (no folder swapped for a link), and it is
 *  the file the path names now (same device + inode). With `sig`, also the same size / mtime / ctime as when listed. */
export async function openChecked(kind, rel, sig = null) {
  const root = await fsp.realpath(dir(kind));
  const full = safeJoin(dir(kind), rel);
  const fh = await fsp.open(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error('not a regular file');
    if (st.nlink > 1) throw new Error('hard-linked file (it may be a link to a file outside the folder)');
    const real = await fsp.readlink(`/proc/self/fd/${fh.fd}`);
    if (!real.startsWith(root + path.sep)) throw new Error('outside the allowed folder');
    const lst = await fsp.lstat(full);
    if (lst.dev !== st.dev || lst.ino !== st.ino) throw new Error('changed while being checked');
    if (sig && sigOf(st) !== sig) throw new Error('changed since it was checked');
    return { fh, st };
  } catch (e) { await fh.close(); throw e; }
}
const sigOf = (st) => `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;

function utf32(buf, le) {
  let s = '';
  for (let i = 0; i + 4 <= buf.length; i += 4) {
    const cp = le ? buf.readUInt32LE(i) : buf.readUInt32BE(i);
    if (cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) s += String.fromCodePoint(cp);
  }
  return s;
}
/** The text views a chunk is checked in: as is, and, when it holds NUL bytes, decoded as UTF-16/32 at every alignment. */
function wideViews(buf) {
  if (!buf.includes(0)) return [];
  const out = [];
  for (let off = 0; off < 2; off++) {
    out.push(new TextDecoder('utf-16le').decode(buf.subarray(off)));
    const sw = Buffer.from(buf.subarray(off, off + ((buf.length - off) & ~1))); sw.swap16();
    out.push(new TextDecoder('utf-16le').decode(sw));
  }
  for (let off = 0; off < 4; off++) { out.push(utf32(buf.subarray(off), true)); out.push(utf32(buf.subarray(off), false)); }
  return out;
}

/** Why the open file must not leave the box, checked over EVERY byte (binary files, any size, UTF-16/32 text). */
/** A scanner fed the bytes of one file in order; feed() returns a block reason as soon as one is found. */
function makeScanner(forms, ps) {
  const overlap = Math.max(400, ...forms.map((b) => b.length));
  const hit = new Set();
  let prev = Buffer.alloc(0);
  return (chunk) => {
    const buf = Buffer.concat([prev, chunk]);
    const text = buf.toString('utf8');
    if (SECRET_RX.test(text)) return 'it contains a secret or an internal detail';
    if (forms.some((f) => buf.includes(f))) return 'it contains one of your stored credentials';
    for (const w of wideViews(buf)) {
      if (SECRET_RX.test(w)) return 'it contains a secret or an internal detail';
      const wb = Buffer.from(w, 'utf8');
      if (forms.some((f) => wb.includes(f))) return 'it contains one of your stored credentials';
    }
    if (ps.size) { for (const h of shingles(text)) if (ps.has(h)) hit.add(h); if (hit.size >= SHINGLE_HITS) return 'it quotes the swarm\'s internal instructions'; }
    prev = buf.subarray(Math.max(0, buf.length - overlap));
    return null;
  };
}

/** Read the open file ONCE from the start, checking every chunk; `sink(chunk)` receives exactly the checked bytes. */
async function readOnceChecked(fh, forms, ps, sink = null) {
  const feed = makeScanner(forms, ps);
  let pos = 0;
  for (;;) {
    const blk = Buffer.alloc(SCAN_CHUNK);
    const { bytesRead } = await fh.read(blk, 0, SCAN_CHUNK, pos);
    if (!bytesRead) break;
    pos += bytesRead;
    const chunk = blk.subarray(0, bytesRead);
    const why = feed(chunk);
    if (why) return why;
    if (sink) await sink(chunk);
  }
  return null;
}
const scanHandle = (fh, forms, ps) => readOnceChecked(fh, forms, ps);
const UNREADABLE = 'it could not be read as a regular file inside your folder, so it could not be checked';
const scanContext = async () => ({ forms: (await credentialForms()).map((v) => Buffer.from(v, 'utf8')), ps: await promptShingles() });

/** Export helper: read kind/rel ONCE (checked open), check every byte, and copy exactly those bytes into `spoolPath`
 *  (a file in the MCP server's private export folder). Returns {why} or {size, mode, mtime}; the archive is then
 *  written from the spool, so what ships is byte-for-byte what was checked (a later write to the original, even
 *  through a shared mapping that leaves mtime alone, cannot change it). */
export async function spoolChecked(kind, rel, sig, spoolPath) {
  if (isInternalPath(rel)) return { why: 'it is an internal file, not part of your work product' };
  const { forms, ps } = await scanContext();
  let o;
  try { o = await openChecked(kind, rel, sig); } catch { return { why: UNREADABLE }; }
  const out = await fsp.open(spoolPath, 'wx', 0o600);
  let size = 0;
  try {
    const why = await readOnceChecked(o.fh, forms, ps, async (chunk) => { await out.write(chunk); size += chunk.length; });
    if (why) return { why };
    return { size, mode: o.st.mode, mtime: o.st.mtimeMs / 1000 };
  } catch { return { why: UNREADABLE }; } finally { await o.fh.close(); await out.close(); }
}

/** Why kind/rel must not leave the box, or null. */
export async function fileBlockReason(kind, rel, sig = null) {
  if (isInternalPath(rel)) return 'it is an internal file, not part of your work product';
  const { forms, ps } = await scanContext();
  let o;
  try { o = await openChecked(kind, rel, sig); } catch { return UNREADABLE; }
  try { return await scanHandle(o.fh, forms, ps); } catch { return UNREADABLE; } finally { await o.fh.close(); }
}

/** read_output: open once, check every byte of that open file, then return the first maxBytes of the SAME file. */
export async function readOutputChecked(rel, maxBytes = 200_000) {
  if (isInternalPath(rel)) return { why: 'it is an internal file, not part of your work product' };
  const { forms, ps } = await scanContext();
  let o;
  try { o = await openChecked('outputs', rel); } catch (e) { return /ENOENT/.test(String(e && e.code)) ? { notFound: true } : { why: UNREADABLE }; }
  try {
    // one pass: every byte read is checked, and the reply is cut from those same bytes (never read again)
    const kept = [];
    let keptLen = 0, total = 0;
    const why = await readOnceChecked(o.fh, forms, ps, (chunk) => {
      total += chunk.length;
      if (keptLen < maxBytes) { const part = chunk.subarray(0, maxBytes - keptLen); kept.push(Buffer.from(part)); keptLen += part.length; }
    });
    if (why) return { why };
    const buf = Buffer.concat(kept);
    const binary = buf.includes(0);
    return { file: { path: rel, bytes: total, truncated: total > maxBytes, binary, content: binary ? buf.toString('base64') : buf.toString('utf8') } };
  } catch { return { why: UNREADABLE }; } finally { await o.fh.close(); }
}

/** Every file under kind/ (for the data export): no count limit short of `cap` (beyond it: refuse), skips only the
 *  .git folder and temp files, never follows symlinks (a linked folder or file is left out). Each entry carries a
 *  signature (device, inode, size, mtime, ctime) so a later swap or change is detected. */
export async function listAllFiles(kind, cap = 200_000) {
  const base = dir(kind);
  const out = [];
  async function rec(rel) {
    let ents = [];
    try { ents = await fsp.readdir(path.join(base, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name === '.git' || /\.tmp-/.test(e.name) || e.isSymbolicLink()) continue;
      const r = path.join(rel, e.name);
      if (e.isDirectory()) await rec(r);
      else if (e.isFile()) {
        if (out.length >= cap) throw new Error(`export failed: more than ${cap} files`);
        const st = await fsp.lstat(path.join(base, r));
        if (st.isFile()) out.push({ path: r, sig: sigOf(st), size: st.size, mode: st.mode, mtime: st.mtimeMs / 1000 });
      }
    }
  }
  await rec('');
  return out;
}

const WITHHELD_REPLY = 'Part of this reply was withheld because it reproduced the swarm\'s internal instructions. Ask again for the result itself.';
/** Leak-guarded reply text; a reply that reproduces internal instructions (3+ hashed 8-word windows) is withheld. */
export async function clientReply(text) {
  if (typeof text !== 'string' || !text) return text ?? null;
  const ps = await promptShingles();
  if (ps.size) { let hits = 0; for (const h of shingles(text)) if (ps.has(h) && ++hits >= SHINGLE_HITS) return WITHHELD_REPLY; }
  return leakRedact(text);
}

/** Client view of a request record: whitelisted fields, plain vocabulary, leak-guarded text. */
export async function clientRequest(r) {
  if (!r) return null;
  return {
    id: r.id, title: r.title ?? null, to: toClientTarget(r.target), status: toClientStatus(r.status),
    created_at: r.created_at, updated_at: r.updated_at || null, completed_at: r.completed_at || null,
    continues: r.continue_request || null, message: r.message, attachments: r.attachments || [],
    reply: await clientReply(r.reply ?? null), reply_summary: await clientReply(r.reply_summary ?? null),
    outputs: r.outputs || [], schedule_id: r.schedule_id || null,
  };
}

/** Errors shown to the client: no filesystem paths or tool output. */
export function clientError(e) {
  const m = String((e && e.message) || e || 'error');
  if (/ENOENT|no such file/i.test(m)) return 'Not found.';
  if (/EACCES|EPERM|permission/i.test(m)) return 'Not allowed.';
  if (/export failed/i.test(m)) return 'The export could not be created. Please try again; if it keeps failing, contact support.';
  return m.replace(/\/[\w./-]+/g, '[path]').slice(0, 300);
}

// ---------- targets ----------
export async function listSubroots() {
  const s = await readJson(dir('state', 'subroots.json'), { subroots: [] });
  return s.subroots || [];
}

export async function listSpecialists() {
  return Promise.all((await listSubroots()).map(async (x) => ({ name: x.slug, title: await leakRedact(x.title), description: await leakRedact(x.description),
    reports_to: x.parent && x.parent !== 'coordinator' ? x.parent : null, status: x.status, last_active_at: x.last_active_at || null })));
}

export async function validTarget(target) {
  if (target === 'coordinator') return true;
  if (!SLUG_RE.test(target)) return false;
  return (await listSubroots()).some((s) => s.slug === target);
}

// ---------- requests ----------
export async function postRequest({ target, message, attachments = [], title = null, continue_request = null }) {
  if (continue_request) {
    const prev = await readRequest(continue_request);
    if (!prev) throw new Error(`continue_request: no such request ${continue_request}`);
    if (prev.target !== target) throw new Error(`continue_request: ${continue_request} went to ${prev.target}, not ${target}`);
  }
  const id = newRequestId();
  const created_at = new Date().toISOString();
  const rec = { id, target, title, message, attachments, created_at, status: 'PENDING', continue_request };
  // status file first (so list/read see it immediately), then the inbox item the dispatcher consumes
  await writeAtomic(dir('requests', `${id}.json`), JSON.stringify(rec, null, 2));
  await writeAtomic(dir('inbox', `${id}.json`), JSON.stringify(rec, null, 2));
  return rec;
}

export async function readRequest(id) {
  if (!REQ_ID_RE.test(id)) return null;
  return readJson(dir('requests', `${id}.json`));
}

export async function listRequests({ status = null, target = null, limit = 20 } = {}) {
  let names = [];
  try { names = (await fsp.readdir(dir('requests'))).filter((n) => n.endsWith('.json')); } catch { /* empty */ }
  names.sort().reverse(); // ids are time-ordered
  const out = [];
  for (const n of names) {
    const r = await readJson(dir('requests', n));
    if (!r) continue;
    if (status && toClientStatus(r.status) !== status) continue;
    if (target && toClientTarget(r.target) !== target) continue;
    out.push({ id: r.id, to: toClientTarget(r.target), title: r.title, status: toClientStatus(r.status), created_at: r.created_at,
      updated_at: r.updated_at || null, summary: (await clientReply((r.reply_summary || '').slice(0, 300))) || null });
    if (out.length >= limit) break;
  }
  return out;
}

// ---------- outputs / uploads ----------
async function walk(base, rel = '', acc = [], max = 2000) {
  let ents = [];
  try { ents = await fsp.readdir(path.join(base, rel), { withFileTypes: true }); } catch { return acc; }
  for (const e of ents) {
    if (acc.length >= max) break;
    if (e.name === '.git') continue;
    const r = path.join(rel, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) await walk(base, r, acc, max);
    else if (e.isFile()) {
      const st = await fsp.stat(path.join(base, r));
      acc.push({ path: r, bytes: st.size, modified_at: st.mtime.toISOString() });
    }
  }
  return acc;
}

export async function listFiles(kind, sub = '') {
  const base = dir(kind);
  const start = safeJoin(base, sub);
  const rel = path.relative(base, start);
  const files = await walk(base, rel);
  files.sort((a, b) => (a.modified_at < b.modified_at ? 1 : -1));
  return files;
}

export async function readFileText(kind, rel, maxBytes = 200_000) {
  const full = safeJoin(dir(kind), rel);
  const st = await fsp.stat(full);
  if (!st.isFile()) throw new Error('not a file');
  const fh = await fsp.open(full, 'r');
  try {
    const buf = Buffer.alloc(Math.min(st.size, maxBytes));
    await fh.read(buf, 0, buf.length, 0);
    const binary = buf.includes(0);
    return { path: rel, bytes: st.size, truncated: st.size > maxBytes, binary,
      content: binary ? buf.toString('base64') : buf.toString('utf8') };
  } finally { await fh.close(); }
}

export const UPLOAD_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,120}$/;

export async function saveUpload(name, data, folder = '') {
  if (!UPLOAD_NAME_RE.test(name)) throw new Error('invalid file name (letters, digits, . _ - and spaces only)');
  if (folder && !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/.test(folder)) throw new Error('invalid folder name');
  const targetDir = safeJoin(dir('uploads'), folder);
  await fsp.mkdir(targetDir, { recursive: true, mode: 0o2770 });
  const full = safeJoin(dir('uploads'), path.join(folder, name));
  await writeAtomic(full, data, 0o660);
  return path.relative(dir('uploads'), full);
}

// ---------- state ----------
export const readState = (name, fallback = {}) => readJson(dir('state', `${name}.json`), fallback);

export async function writeGithubConfig(cfg) {
  await writeAtomic(dir('state', 'github_config.json'), JSON.stringify(cfg, null, 2));
}

// ---------- usage credit (published by box-keyproxy; dollars only — no models, tokens or prompts) ----------
export const CREDIT_DIR = process.env.BOX_CREDIT_DIR || '/var/lib/box-credit';
const CREDIT_MAX_AGE_S = Number(process.env.BOX_CREDIT_MAX_AGE_S || 180);

export async function usageSummary(nowMs = Date.now()) {
  const st = await readJson(path.join(CREDIT_DIR, 'status.json'), null);
  const t = st && Date.parse(st.updated_at);
  const fresh = Number.isFinite(t) && (nowMs - t) / 1000 <= CREDIT_MAX_AGE_S;
  const c = (v) => (typeof v === 'number' ? Math.max(0, v) : v); // display never shows negative dollars
  if (!st) return { state: 'unavailable' };
  return { state: fresh ? st.state : 'unavailable', remaining_usd: c(st.remaining_usd), updated_at: st.updated_at };
}

export async function creditState() {
  return (await usageSummary()).state;
}

// ---------- liveness + delivery events (written by the dispatcher; machine-readable codes only) ----------
export const DISPATCHER_MAX_AGE_S = Number(process.env.BOX_DISPATCHER_MAX_AGE_S || 60);

export async function dispatcherLiveness(nowMs = Date.now()) {
  const hb = await readJson(dir('state', 'heartbeat.json'), null);
  const t = hb && Date.parse(hb.updated_at);
  const age = Number.isFinite(t) ? Math.max(0, Math.round((nowMs - t) / 1000)) : null;
  return { dispatcher_ok: age !== null && age <= DISPATCHER_MAX_AGE_S, dispatcher_heartbeat_at: hb ? hb.updated_at : null,
    dispatcher_heartbeat_age_s: age, active_runs: hb ? hb.active_runs : null };
}

export async function deliveryStatus({ since = null, limit = 50 } = {}) {
  let text = '';
  try { text = await fsp.readFile(dir('state', 'delivery_events.jsonl'), 'utf8'); } catch { /* none yet */ }
  const events = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (since && !(String(e.at) > since)) continue;
    events.push(e);
  }
  const ps = await readJson(dir('state', 'promises_status.json'), { promises: {} });
  const live = await dispatcherLiveness();
  const pick = (e) => {
    const o = { at: e.at, event: e.event };
    for (const k of ['request_id', 'title', 'promise_id', 'due_at', 'delivered_at', 'after_missed', 'outputs', 'remaining_usd', 'period_end', 'path', 'reason']) if (e[k] !== undefined) o[k] = e[k];
    if (e.target !== undefined) o.to = toClientTarget(e.target);
    if (typeof o.remaining_usd === 'number') o.remaining_usd = Math.max(0, o.remaining_usd);
    return o;
  };
  return { service: live.dispatcher_ok ? 'running' : 'delayed', promises: (ps && ps.promises) || {},
    events: events.slice(-Math.max(1, Math.min(500, limit))).reverse().map(pick) };
}

// ---------- schedules (recurring requests; each one is also a tracked delivery promise) ----------
// state/schedules.json  [{id, title, message, target, every_hours, start_at, created_at, active}]
// The dispatcher fires due schedules as ordinary requests and tracks delivery into outputs/scheduled/<id>/.
export const SCHED_ID_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
const MAX_SCHEDULES = 50;
async function readSchedules() { const s = await readJson(dir('state', 'schedules.json'), []); return Array.isArray(s) ? s : []; }
async function writeSchedules(list) { await writeAtomic(dir('state', 'schedules.json'), JSON.stringify(list, null, 2)); }

export async function createSchedule({ id, title, message, target = 'coordinator', every_hours, start_at = null }) {
  if (!SCHED_ID_RE.test(id)) throw new Error('schedule_id: 2-41 chars, lowercase letters, digits and dashes');
  if (!(Number.isInteger(every_hours) && every_hours >= 1 && every_hours <= 24 * 92)) throw new Error('every_hours must be a whole number from 1 to 2208');
  const start = start_at ? new Date(start_at) : new Date();
  if (Number.isNaN(start.getTime())) throw new Error('start_at must be an ISO date-time, e.g. 2026-11-16T14:00:00Z');
  if (target !== 'coordinator' && !(await validTarget(target))) throw new Error(`Unknown specialist "${target}". Call list_specialists.`);
  const list = await readSchedules();
  if (list.some((x) => x.id === id && x.active !== false)) throw new Error(`A schedule named ${id} already exists. Cancel it first or pick another name.`);
  if (list.filter((x) => x.active !== false).length >= MAX_SCHEDULES) throw new Error(`At most ${MAX_SCHEDULES} active schedules.`);
  const rec = { id, title, message, target, every_hours, start_at: start.toISOString(), created_at: new Date().toISOString(), active: true };
  await writeSchedules([...list.filter((x) => x.id !== id), rec]);
  return rec;
}

export async function listSchedules() {
  const list = await readSchedules();
  const st = await readJson(dir('state', 'schedules_status.json'), { schedules: {} });
  const ps = await readJson(dir('state', 'promises_status.json'), { promises: {} });
  return list.filter((x) => x.active !== false).map((x) => {
    const s = (st && st.schedules && st.schedules[x.id]) || {};
    const p = (ps && ps.promises && ps.promises[x.id]) || {};
    return { schedule_id: x.id, title: x.title, to: toClientTarget(x.target), every_hours: x.every_hours, start_at: x.start_at,
      deliveries_folder: `outputs/scheduled/${x.id}/`, last_run_request_id: s.last_request_id || null, last_run_at: s.last_fired_at || null,
      next_run_at: s.next_due_at || x.start_at, delivery: p.status || 'never_observed' };
  });
}

export async function cancelSchedule(id) {
  const list = await readSchedules();
  const x = list.find((y) => y.id === id && y.active !== false);
  if (!x) throw new Error(`No active schedule named ${id}.`);
  x.active = false; x.cancelled_at = new Date().toISOString();
  await writeSchedules(list);
  return { schedule_id: id, cancelled: true };
}

// ---------- credentials (operator-supplied secrets the swarm may use, never displays) ----------
export const CRED_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const RESERVED_CRED_NAMES = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN']);
export async function storeCredential(name, value) {
  if (!CRED_NAME_RE.test(name)) throw new Error('name must be UPPER_SNAKE_CASE, e.g. VERCEL_TOKEN');
  if (RESERVED_CRED_NAMES.has(name)) throw new Error(`${name} is reserved: the swarm's own model access is set up by whoever runs this box and never uses your key. If an app you are building needs one, store it under another name, e.g. APP_${name}.`);
  const f = path.join(SHARE, 'credentials', name);
  if (!value) { await fsp.rm(f, { force: true }); return { name, deleted: true }; }
  if (value.length > 20000) throw new Error('value too long');
  await writeAtomic(f, value, 0o660);
  return { name, stored: true };
}
export async function listCredentials() {
  let names = [];
  try { names = await fsp.readdir(path.join(SHARE, 'credentials')); } catch { /* none */ }
  const out = [];
  for (const n of names.filter((x) => CRED_NAME_RE.test(x)).sort()) {
    const st = await fsp.stat(path.join(SHARE, 'credentials', n));
    out.push({ name: n, updated_at: st.mtime.toISOString() });
  }
  return out;
}
