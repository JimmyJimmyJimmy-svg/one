// oauth.js — single-tenant OAuth 2.1 authorization server for one client box.
//
// claude.ai Connectors (and Claude Code / other MCP clients) register via DCR,
// send the operator to /authorize, the operator types the box ACCESS CODE
// (handed over at onboarding), and we issue short-lived bearer tokens.
// Tokens are stored only as SHA-256 hashes. PKCE is verified by the SDK.
//
// State file: BOX_MCP_STATE/oauth.json (mode 600, owner boxmcp).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { InvalidGrantError, InvalidTokenError, InvalidClientMetadataError } from '@modelcontextprotocol/sdk/server/auth/errors.js';

const STATE_DIR = process.env.BOX_MCP_STATE || '/var/lib/box-mcp';
const FILE = path.join(STATE_DIR, 'oauth.json');
const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 30 * 24 * 3600;
const CODE_TTL_S = 300;
const PENDING_TTL_S = 900;
// Unauthenticated endpoints (client registration, /authorize) write state; bound it so a flood cannot grow it.
const MAX_CLIENTS = Number(process.env.BOX_OAUTH_MAX_CLIENTS || 200);
const MAX_PENDING = Number(process.env.BOX_OAUTH_MAX_PENDING || 100);
// Allow-list of redirect hosts a client may register (comma list; "*" turns the check off). Loopback hosts may use
// http and any port (desktop / CLI clients); every other host must use https.
const REDIRECT_HOSTS = String(process.env.BOX_OAUTH_REDIRECT_HOSTS || 'claude.ai,claude.com,localhost,127.0.0.1')
  .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

export function redirectAllowed(uri, hosts = REDIRECT_HOSTS) {
  let u;
  try { u = new URL(uri); } catch { return false; }
  if (hosts.includes('*')) return true;
  const host = u.hostname.toLowerCase();
  if (!hosts.includes(host)) return false;
  if (LOOPBACK.has(host)) return u.protocol === 'http:' || u.protocol === 'https:';
  return u.protocol === 'https:' && !u.username && !u.password;
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');
const nowS = () => Math.floor(Date.now() / 1000);

function load() {
  try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); }
  catch { return { clients: {}, tokens: {}, refresh: {}, codes: {}, pending: {}, static_tokens: {}, access_code: null }; }
}
let db = load();
function save() {
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}
function gc() {
  const t = nowS();
  for (const k of ['tokens', 'refresh', 'codes', 'pending']) {
    for (const [h, v] of Object.entries(db[k])) if (v.expiresAt && v.expiresAt < t) delete db[k][h];
  }
}
/** Keep at most `max` entries in db[k], dropping the oldest (by `field`) among those `evictable` allows. */
function cap(k, max, field, evictable = () => true) {
  const entries = Object.entries(db[k]);
  if (entries.length < max) return;
  const victims = entries.filter(([id, v]) => evictable(id, v)).sort((a, b) => (a[1][field] || 0) - (b[1][field] || 0));
  for (const [id] of victims.slice(0, entries.length - max + 1)) delete db[k][id];
}
const clientInUse = (id) => ['tokens', 'refresh', 'codes', 'pending'].some((k) => Object.values(db[k]).some((v) => v.clientId === id));

// ---------- access code (operator login secret) ----------
export function setAccessCode(code) {
  const salt = rand(16);
  const hash = crypto.scryptSync(code, salt, 32).toString('hex');
  db = load();
  db.access_code = { salt, hash, set_at: new Date().toISOString() };
  // rotating the access code revokes every OAuth session
  db.tokens = {}; db.refresh = {}; db.codes = {}; db.pending = {};
  save();
}
function checkAccessCode(code) {
  if (!db.access_code || typeof code !== 'string' || code.length > 200) return false;
  const h = crypto.scryptSync(code, db.access_code.salt, 32);
  return crypto.timingSafeEqual(h, Buffer.from(db.access_code.hash, 'hex'));
}

// ---------- static tokens (Claude Code / scripts) ----------
export function createStaticToken(label) {
  db = load();
  const tok = `boxk_${rand(32)}`;
  db.static_tokens[sha(tok)] = { label, created_at: new Date().toISOString() };
  save();
  return tok;
}
export function revokeStaticToken(label) {
  db = load();
  let n = 0;
  for (const [h, v] of Object.entries(db.static_tokens)) if (v.label === label) { delete db.static_tokens[h]; n++; }
  save();
  return n;
}
export function revokeAllTokens() {
  db = load(); db.tokens = {}; db.refresh = {}; db.static_tokens = {}; save();
}

// ---------- brute-force guard on the access-code form ----------
const failures = new Map(); // ip -> [timestamps]
function tooManyFailures(ip) {
  const t = Date.now();
  const arr = (failures.get(ip) || []).filter((x) => t - x < 15 * 60_000);
  failures.set(ip, arr);
  return arr.length >= 8;
}
function noteFailure(ip) {
  if (failures.size > 10_000) for (const [k, arr] of failures) if (!arr.some((x) => Date.now() - x < 15 * 60_000)) failures.delete(k);
  (failures.get(ip) || failures.set(ip, []).get(ip)).push(Date.now());
}

const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function page(boxName, pendingId, clientName, error = '', redirectHost = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect to ${esc(boxName)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:420px;margin:12vh auto;padding:0 16px;color:#1a1a1a;background:#fafaf8}
input,button{font:inherit;width:100%;box-sizing:border-box;padding:10px;margin-top:8px;border-radius:8px;border:1px solid #bbb}
button{background:#1a1a1a;color:#fff;border:0;cursor:pointer}.err{color:#b00020}.muted{color:#666;font-size:14px}</style></head>
<body><h1>Connect to ${esc(boxName)}</h1>
<p><strong>${esc(clientName || 'An application')}</strong> is asking to use your swarm.${redirectHost ? ` After you allow it, you return to <strong>${esc(redirectHost)}</strong>.` : ''}</p>
<form method="post" action="/oauth/approve"><input type="hidden" name="pending" value="${esc(pendingId)}">
<label for="code">Access code</label><input id="code" name="code" type="password" autocomplete="current-password" required autofocus>
${error ? `<p class="err">${esc(error)}</p>` : ''}<button type="submit">Allow access</button></form>
<p class="muted">You received the access code when your box was set up. Never share it.</p></body></html>`;
}

export class BoxOAuthProvider {
  constructor({ boxName }) { this.boxName = boxName; }

  get clientsStore() {
    return {
      getClient: (id) => { db = load(); return db.clients[id]; },
      registerClient: (client) => {
        const bad = (client.redirect_uris || []).filter((u) => !redirectAllowed(String(u)));
        if (!(client.redirect_uris || []).length || bad.length) {
          throw new InvalidClientMetadataError(`redirect_uri not allowed on this box: ${bad.map(String).join(', ').slice(0, 200) || '(none given)'}`);
        }
        db = load(); gc();
        cap('clients', MAX_CLIENTS, 'client_id_issued_at', (id) => !clientInUse(id));
        const id = `c_${rand(12)}`;
        const full = { ...client, client_id: id, client_id_issued_at: nowS() };
        db.clients[id] = full; save();
        return full;
      },
    };
  }

  async authorize(client, params, res) {
    db = load(); gc();
    cap('pending', MAX_PENDING, 'expiresAt');
    const pendingId = rand(18);
    db.pending[pendingId] = {
      clientId: client.client_id, redirectUri: params.redirectUri, codeChallenge: params.codeChallenge,
      state: params.state ?? null, scopes: params.scopes || [], resource: params.resource ? String(params.resource) : null,
      expiresAt: nowS() + PENDING_TTL_S,
    };
    save();
    // no form-action directive: Chrome applies it to the post-submit redirect to the client's callback
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
    res.setHeader('X-Frame-Options', 'DENY');
    res.status(200).type('html').send(page(this.boxName, pendingId, client.client_name, '', hostOf(params.redirectUri)));
  }

  /** express handler for POST /oauth/approve (urlencoded form). */
  approveHandler() {
    return (req, res) => {
      db = load(); gc();
      const ip = req.ip || 'unknown';
      const p = db.pending[req.body?.pending];
      if (!p) return res.status(400).type('html').send(page(this.boxName, '', '', 'This sign-in link expired. Start the connection again.'));
      const client = db.clients[p.clientId];
      if (!client || !(client.redirect_uris || []).includes(p.redirectUri)) return res.status(400).send('invalid client');
      if (tooManyFailures(ip)) return res.status(429).type('html').send(page(this.boxName, req.body.pending, client.client_name, 'Too many attempts. Try again later.', hostOf(p.redirectUri)));
      if (!checkAccessCode(req.body?.code)) {
        noteFailure(ip);
        return res.status(401).type('html').send(page(this.boxName, req.body.pending, client.client_name, 'That access code is not right.', hostOf(p.redirectUri)));
      }
      delete db.pending[req.body.pending];
      const code = rand(24);
      db.codes[sha(code)] = { ...p, expiresAt: nowS() + CODE_TTL_S };
      save();
      const u = new URL(p.redirectUri);
      u.searchParams.set('code', code);
      if (p.state !== null) u.searchParams.set('state', p.state);
      res.redirect(302, u.toString());
    };
  }

  async challengeForAuthorizationCode(client, code) {
    db = load();
    const c = db.codes[sha(code)];
    if (!c || c.clientId !== client.client_id || c.expiresAt < nowS()) throw new InvalidGrantError('invalid authorization code');
    return c.codeChallenge;
  }

  #issue(clientId, scopes, resource) {
    const access = rand(32), refresh = rand(32);
    db.tokens[sha(access)] = { clientId, scopes, resource, expiresAt: nowS() + ACCESS_TTL_S };
    db.refresh[sha(refresh)] = { clientId, scopes, resource, expiresAt: nowS() + REFRESH_TTL_S };
    save();
    return { access_token: access, token_type: 'bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: scopes.join(' ') };
  }

  async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
    db = load(); gc();
    const h = sha(code);
    const c = db.codes[h];
    if (!c || c.clientId !== client.client_id) throw new InvalidGrantError('invalid authorization code');
    if (redirectUri && redirectUri !== c.redirectUri) throw new InvalidGrantError('redirect_uri mismatch');
    delete db.codes[h]; // single use
    return this.#issue(client.client_id, c.scopes, c.resource);
  }

  async exchangeRefreshToken(client, refreshToken) {
    db = load(); gc();
    const h = sha(refreshToken);
    const r = db.refresh[h];
    if (!r || r.clientId !== client.client_id) throw new InvalidGrantError('invalid refresh token');
    delete db.refresh[h]; // rotate
    return this.#issue(client.client_id, r.scopes, r.resource);
  }

  async verifyAccessToken(token) {
    db = load();
    const h = sha(token);
    const st = db.static_tokens[h];
    if (st) return { token, clientId: `static:${st.label}`, scopes: [], expiresAt: nowS() + 3600 };
    const t = db.tokens[h];
    if (!t || t.expiresAt < nowS()) throw new InvalidTokenError('invalid or expired token');
    return { token, clientId: t.clientId, scopes: t.scopes, expiresAt: t.expiresAt, resource: t.resource ? new URL(t.resource) : undefined };
  }

  async revokeToken(_client, { token }) {
    db = load();
    const h = sha(token);
    delete db.tokens[h]; delete db.refresh[h]; save();
  }
}
