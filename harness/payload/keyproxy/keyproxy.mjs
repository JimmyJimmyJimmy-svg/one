// keyproxy.mjs — the ONLY holder of the box's model keys (runs as user `boxkey`). Self-hosting edition.
//
// Every agent harness on the box talks to this proxy with a non-secret placeholder key; the proxy strips whatever
// credential arrives, adds the real one for the provider the request is for, and forwards only an allow-list of
// model routes. Keys live only in /etc/box/keyproxy.env (root:boxkey 0640); the swarm, the operator MCP server and
// the sync user cannot read it, so no prompt can make the swarm print a key.
//
//   /v1/...                    Anthropic (Claude Code; unchanged).        key: ANTHROPIC_API_KEY
//   /openai/v1/...             OpenAI (Codex CLI).                        key: OPENAI_API_KEY
//   /gemini/v1beta/...         Google Gemini API (Gemini CLI, agy).       key: GEMINI_API_KEY
//   /open/<endpoint>/v1/...    an OpenAI-compatible endpoint (OpenCode): a local llama.cpp / vLLM / SGLang / Ollama
//                              server or a hosted one, defined in KEYPROXY_PROVIDERS (default
//                              /etc/box/keyproxy-providers.json, root:boxkey 0640). Keyless endpoints are allowed.
// A provider without a key (or an endpoint not in the file) answers 403. Upstreams are fixed by root-owned config;
// a loopback upstream must be served by the configured local user (checked in /proc/net/tcp before every request),
// any other upstream must be https unless the file says allow_plain_http (keyless only).
//
// This edition does no usage metering. It publishes a credit status that always reads "ok" so the dispatcher and
// the operator's usage_summary tool keep working. The interface a metering proxy must keep is described in
// docs/INTERFACES.md. Never logs or stores request bodies, prompts or replies.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns';
import net from 'node:net';

const env = (k) => (process.env[k] || '').trim();
const KEY = env('ANTHROPIC_API_KEY');
const PORT = Number(process.env.KEYPROXY_PORT || 3200);
const HOST = process.env.KEYPROXY_HOST || '127.0.0.1';
const UPSTREAM = new URL(process.env.KEYPROXY_UPSTREAM || 'https://api.anthropic.com');
const PUBLISH = process.env.KEYPROXY_PUBLISH || '/var/lib/box-credit';
const PROVIDERS_FILE = process.env.KEYPROXY_PROVIDERS || '/etc/box/keyproxy-providers.json';
const MAX_BODY = 32 * 1024 * 1024;   // a request whose model is checked is read whole first (JSON, bounded)

// Allow-list: model calls, token counting, model list. Everything else (batches, files, admin, ...) is refused.
const ROUTES = [
  { method: 'POST', rx: /^\/v1\/messages$/ },
  { method: 'POST', rx: /^\/v1\/messages\/count_tokens$/ },
  { method: 'GET', rx: /^\/v1\/models(\/[A-Za-z0-9._-]+)?$/ },
];
const DROP_HEADERS = new Set(['host', 'x-api-key', 'authorization', 'connection', 'keep-alive', 'proxy-authorization',
  'proxy-connection', 'transfer-encoding', 'te', 'upgrade']);
// other providers: also drop their credential and account headers and cookies (the placeholder or anything else)
const DROP_EXTRA = new Set(['x-goog-api-key', 'api-key', 'openai-organization', 'openai-project', 'chatgpt-account-id',
  'cookie', 'x-goog-user-project', 'x-stainless-helper']);

// ---------------------------------------------------------------- provider table
const bearer = (h, k) => { h.authorization = `Bearer ${k}`; };
const PROVIDERS = new Map();   // prefix -> provider
async function addProviderAsync(p) {
  p.local = await isLocal(new URL(p.upstream).hostname);
  addProvider(p);
}

function addProvider(p) {
  p.upstreamUrl = new URL(p.upstream);
  if (p.upstreamUrl.username || p.upstreamUrl.password) throw new Error(`${p.label}: credentials in the upstream URL`);
  const loop = p.local;              // the host is, or resolves to, this machine (see isLocal)
  if (p.upstreamUrl.protocol === 'http:' && !loop) {
    if (!p.allowPlainHttp) throw new Error(`${p.label}: a non-local upstream must use https (or set allow_plain_http)`);
    if (p.key) throw new Error(`${p.label}: allow_plain_http is for keyless endpoints only (a key would cross the network in clear)`);
  }
  if (loop) {
    if (p.listenerUid == null) throw new Error(`${p.label}: a local upstream needs listener_user (the user that runs the model server)`);
    p.loopback = true;
  }
  PROVIDERS.set(p.prefix, p);
}

// Loopback or this machine: 127.0.0.0/8, ::1, 0.0.0.0 / ::, and any name that resolves to one of those. Such an
// upstream gets the listener-owner check (squatting guard) whatever the scheme.
const LOCAL_RX = /^(?:127\.\d+\.\d+\.\d+|0\.0\.0\.0|::1?|0:0:0:0:0:0:0:[01]|::ffff:127\.\d+\.\d+\.\d+)$/i;
async function isLocal(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '');
  if (LOCAL_RX.test(h)) return true;
  if (net.isIP(h)) return false;
  try { return (await dns.promises.lookup(h, { all: true })).some((a) => LOCAL_RX.test(a.address)); } catch { return false; }
}

function uidOf(user) {
  if (/^[0-9]+$/.test(String(user))) return Number(user);
  for (const line of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
    const f = line.split(':');
    if (f[0] === String(user)) return Number(f[2]);
  }
  throw new Error(`unknown user ${user}`);
}

// an upstream override to a local server (a test double, or a local gateway) names the user that must run it
const listenerEnv = (p) => (env(`KEYPROXY_${p}_LISTENER_USER`) ? uidOf(env(`KEYPROXY_${p}_LISTENER_USER`)) : null);

async function loadProviders() {
  const k = env('OPENAI_API_KEY');
  if (k) await addProviderAsync({ label: 'openai', prefix: '/openai', upstream: env('KEYPROXY_OPENAI_UPSTREAM') || 'https://api.openai.com',
    key: k, auth: bearer, models: null, modelFrom: 'body', listenerUid: listenerEnv('OPENAI'),
    routes: [{ method: 'POST', rx: /^\/v1\/responses$/ }, { method: 'POST', rx: /^\/v1\/chat\/completions$/ },
      { method: 'GET', rx: /^\/v1\/models(\/[A-Za-z0-9._-]+)?$/ }] });
  const g = env('GEMINI_API_KEY');
  if (g) await addProviderAsync({ label: 'gemini', prefix: '/gemini', upstream: env('KEYPROXY_GEMINI_UPSTREAM') || 'https://generativelanguage.googleapis.com',
    key: g, auth: (h, key) => { h['x-goog-api-key'] = key; }, models: null, modelFrom: 'path', listenerUid: listenerEnv('GEMINI'),
    routes: [{ method: 'POST', rx: /^\/v1(?:beta)?\/models\/([A-Za-z0-9._-]+):(?:generateContent|streamGenerateContent|countTokens)$/ },
      { method: 'GET', rx: /^\/v1(?:beta)?\/models(\/[A-Za-z0-9._-]+)?$/ }] });
  let file = null;
  try { file = JSON.parse(fs.readFileSync(PROVIDERS_FILE, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`providers file unreadable or not JSON (${e.code || 'parse error'})`);
  }
  for (const label of ['openai', 'gemini']) {          // optional model allow-lists for the built-in providers
    const p = PROVIDERS.get(`/${label}`);
    if (p && file?.[label]?.models) p.models = new Set(file[label].models.map(String));
  }
  for (const [name, ep] of Object.entries(file?.open || {})) {
    if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) throw new Error(`open endpoint name '${name}' must be lower-case letters, digits, dashes`);
    const key = ep.key_env ? env(ep.key_env) : '';
    if (ep.key_env && !key) throw new Error(`open endpoint '${name}': ${ep.key_env} is not set in keyproxy.env`);
    await addProviderAsync({ label: `open:${name}`, prefix: `/open/${name}`, upstream: String(ep.base_url || '').replace(/\/+$/, ''),
      key, auth: key ? bearer : null, models: ep.models ? new Set(ep.models.map(String)) : null, modelFrom: 'body',
      listenerUid: ep.listener_user != null ? uidOf(ep.listener_user) : null, allowPlainHttp: ep.allow_plain_http === true,
      stripV1: true,
      routes: [{ method: 'POST', rx: /^\/v1\/chat\/completions$/ }, { method: 'GET', rx: /^\/v1\/models(\/[A-Za-z0-9._:-]+)?$/ }] });
  }
}

/** uids of every process listening on a local TCP port (from /proc/net/tcp and tcp6). */
function listenerUids(port) {
  const uids = new Set();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let txt = '';
    try { txt = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const line of txt.split('\n').slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c.length < 8 || c[3] !== '0A') continue;           // 0A = LISTEN
      if (parseInt(c[1].split(':').pop(), 16) === port) uids.add(Number(c[7]));
    }
  }
  return uids;
}

if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') { console.error('keyproxy: NODE_TLS_REJECT_UNAUTHORIZED=0 would send keys to any server'); process.exit(2); }
try { await loadProviders(); } catch (e) { console.error(`keyproxy: ${e.message}`); process.exit(2); }
if (KEY && !/^sk-ant-/.test(KEY)) { console.error('keyproxy: ANTHROPIC_API_KEY malformed'); process.exit(2); }
if (!KEY && PROVIDERS.size === 0) { console.error('keyproxy: no model provider configured (ANTHROPIC_API_KEY or another provider)'); process.exit(2); }

function publish() {
  const s = { state: 'ok', metered: false, updated_at: new Date().toISOString() };
  try {
    fs.mkdirSync(PUBLISH, { recursive: true });
    const f = path.join(PUBLISH, 'status.json');
    const tmp = `${f}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o644 });
    fs.chmodSync(tmp, 0o644); // the unit's UMask=0077 would otherwise leave it unreadable by box-mcp and the dispatcher
    fs.renameSync(tmp, f);
  } catch (e) { console.error(`keyproxy: publish failed: ${e.code || e.message}`); }
  return s;
}

const apiError = (res, status, type, message) => {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type, message } }));
};

// An error body (401/403/429/5xx) is small; some providers quote the credential they received. Read it whole and
// remove the key (plain and URL-encoded) so it can never reach the harness. Success bodies stream untouched.
function redactKey(buf, key) {
  if (!key) return buf;
  let s = buf.toString('utf8');
  for (const v of new Set([key, encodeURIComponent(key)])) s = s.split(v).join('[redacted]');
  return Buffer.from(s, 'utf8');
}

function forward(req, res, { upstream, pathname, search, headers, body, key }) {
  const lib = upstream.protocol === 'http:' ? http : https;
  const up = lib.request({ protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port || undefined,
    method: req.method, path: pathname + search, headers }, (ur) => {
    const h = { ...ur.headers }; delete h.connection; delete h['transfer-encoding']; delete h['set-cookie'];
    if (ur.statusCode < 400) { res.writeHead(ur.statusCode, h); return ur.pipe(res); }
    const parts = []; let n = 0;
    ur.on('data', (c) => { n += c.length; if (n <= 1024 * 1024) parts.push(c); });
    ur.on('end', () => {
      const b = redactKey(Buffer.concat(parts), key);
      delete h['content-length']; delete h['content-encoding'];
      res.writeHead(ur.statusCode, { ...h, 'content-length': String(b.length) });
      res.end(b);
    });
    ur.on('error', () => res.end());
  });
  up.on('error', (e) => apiError(res, 502, 'api_error', `upstream unreachable (${e.code || 'error'})`));
  req.on('aborted', () => up.destroy());
  if (body !== undefined) up.end(body); else req.pipe(up);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > MAX_BODY) { reject(new Error('too large')); req.destroy(); } else parts.push(c); });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

async function other(req, res, url, p) {
  const sub = url.pathname.slice(p.prefix.length);
  const route = p.routes.find((r) => r.method === req.method && r.rx.test(sub));
  if (!route) { req.resume(); return apiError(res, 403, 'permission_error', 'This endpoint is not available on this box.'); }
  if (p.loopback) {        // a local model server: only the configured user may be the one listening
    const port = Number(p.upstreamUrl.port || (p.upstreamUrl.protocol === 'https:' ? 443 : 80));
    const uids = listenerUids(port);
    if (uids.size === 0 || [...uids].some((u) => u !== p.listenerUid)) {
      req.resume();
      return apiError(res, 502, 'api_error', uids.size ? 'local model server is not run by the expected user' : 'local model server is not running');
    }
  }
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (!DROP_HEADERS.has(k) && !DROP_EXTRA.has(k)) headers[k] = v;
  headers.host = p.upstreamUrl.host;
  if (p.key) p.auth(headers, p.key);
  const search = new URLSearchParams(url.search); search.delete('key');   // Gemini clients may put a key in the query
  const qs = search.toString() ? `?${search}` : '';
  const base = p.upstreamUrl.pathname.replace(/\/+$/, '');
  const pathname = base + (p.stripV1 ? sub.replace(/^\/v1/, '') : sub);
  let body;
  if (p.models && req.method === 'POST') {
    let model = null;
    if (p.modelFrom === 'path') model = sub.match(route.rx)?.[1] || null;
    else {
      try { body = await readBody(req); model = JSON.parse(body.toString('utf8')).model; } catch {
        return apiError(res, 400, 'invalid_request_error', 'request body must be JSON with a model');
      }
      headers['content-length'] = String(body.length);
    }
    if (!p.models.has(String(model))) { if (body === undefined) req.resume(); return apiError(res, 403, 'permission_error', 'This model is not available on this box.'); }
  }
  headers['accept-encoding'] = 'identity';   // so an error body can be checked for the key
  forward(req, res, { upstream: p.upstreamUrl, pathname, search: qs, headers, body, key: p.key });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://local');
  if (req.method === 'GET' && url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, state: 'ok' }));
  }
  if (/\/\.\.?(\/|$)|%2e|%2f/i.test(req.url)) { req.resume(); return apiError(res, 400, 'invalid_request_error', 'bad path'); }
  const m = url.pathname.match(/^(\/openai|\/gemini|\/open\/[a-z0-9-]+)(?=\/)/);
  if (m) {
    const p = PROVIDERS.get(m[1]);
    if (!p) { req.resume(); return apiError(res, 403, 'permission_error', 'This model provider is not configured on this box.'); }
    return other(req, res, url, p).catch(() => apiError(res, 502, 'api_error', 'proxy error'));
  }
  if (!ROUTES.some((r) => r.method === req.method && r.rx.test(url.pathname))) {
    req.resume();
    return apiError(res, 403, 'permission_error', 'This endpoint is not available on this box.');
  }
  if (!KEY) { req.resume(); return apiError(res, 403, 'permission_error', 'This model provider is not configured on this box.'); }
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (!DROP_HEADERS.has(k)) headers[k] = v;
  headers['x-api-key'] = KEY;
  headers.host = UPSTREAM.host;
  const lib = UPSTREAM.protocol === 'http:' ? http : https;
  const up = lib.request({ protocol: UPSTREAM.protocol, hostname: UPSTREAM.hostname, port: UPSTREAM.port || undefined,
    method: req.method, path: url.pathname + url.search, headers }, (ur) => {
    const h = { ...ur.headers }; delete h.connection; delete h['transfer-encoding'];
    res.writeHead(ur.statusCode, h);
    ur.pipe(res);
  });
  up.on('error', (e) => apiError(res, 502, 'api_error', `upstream unreachable (${e.code || 'error'})`));
  req.on('aborted', () => up.destroy());
  req.pipe(up);
});
server.requestTimeout = 0; server.headersTimeout = 60_000; server.keepAliveTimeout = 65_000;

publish();
setInterval(publish, 60_000).unref(); // fresh updated_at = proxy alive (the dispatcher pauses work on a stale status)
server.listen(PORT, HOST, () => console.log(`keyproxy listening on ${HOST}:${PORT} upstream=${UPSTREAM.origin}` +
  (PROVIDERS.size ? ` providers=${[...PROVIDERS.values()].map((p) => p.label).join(',')}` : '')));
