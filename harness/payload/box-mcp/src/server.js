// server.js — seedling operator MCP server (one per client box).
//
// Operator surface only: post requests to the coordinator or a sub-root, read
// replies, browse/read outputs, upload files, export all client data, see
// usage credit left, connect a GitHub repo. No tool exposes swarm internals (role
// prompts, internal walls, scripts, logs) — the server cannot read them.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import * as store from './store.js';
import { writeTarGz } from './tarball.js';
import { BoxOAuthProvider } from './oauth.js';

const PORT = Number(process.env.BOX_MCP_PORT || 3100);
const HOST = process.env.BOX_MCP_HOST || '127.0.0.1';
const PUBLIC_URL = new URL(process.env.BOX_PUBLIC_URL || `http://localhost:${PORT}`);
const BOX_NAME = process.env.BOX_NAME || 'your swarm';
const STATE_DIR = process.env.BOX_MCP_STATE || '/var/lib/box-mcp';
const EXPORT_DIR = path.join(STATE_DIR, 'exports');
const MCP_URL = new URL('/mcp', PUBLIC_URL);
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;

const ok = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });
const fail = (msg) => ({ isError: true, content: [{ type: 'text', text: msg }] });
const guard = (fn) => async (args) => { try { return await fn(args || {}); } catch (e) { return fail(store.clientError(e)); } };

function buildMcp() {
  const mcp = new McpServer({ name: 'seedling', version: '0.1.0' }, {
    instructions: `This is ${BOX_NAME}: a managed AI swarm. Send work with send_request (the swarm plans it, brings in its specialists, and replies), or straight to one specialist with send_to_specialist. Requests run asynchronously: send, then check with read_request. Everything the swarm produces lands in outputs/ and belongs to you.`,
  });

  mcp.registerTool('send_request', {
    title: 'Send a request to the swarm',
    description: 'Send a task, question or brief to the swarm. It plans the work, brings in its specialists as needed, and writes a reply plus any files into outputs/. Returns a request id; check it with read_request.',
    inputSchema: {
      message: z.string().min(1).max(100_000).describe('What you want done. Include goals, constraints, audience, deadlines-in-terms-of-priority, and where to find inputs.'),
      title: z.string().max(140).optional().describe('Short label for the request'),
      attachments: z.array(z.string().max(300)).max(100).optional().describe('Paths under uploads/ or outputs/ the swarm should use'),
      continue_request: z.string().max(40).optional().describe('Request id to continue: the swarm resumes that conversation with full context (use for follow-ups on the same project)'),
    },
  }, guard(async ({ message, title, attachments, continue_request }) => {
    const r = await store.postRequest({ target: 'coordinator', message, title: title || null, attachments: attachments || [], continue_request: continue_request || null });
    return ok({ request_id: r.id, status: store.toClientStatus(r.status), next: 'Call read_request with this id to see progress and the reply.' });
  }));

  mcp.registerTool('send_to_specialist', {
    title: 'Send a request straight to one specialist',
    description: 'Send a task directly to one of the swarm\'s specialists (see list_specialists). Use send_request instead when the work spans several specialties.',
    inputSchema: {
      specialist: z.string().max(63).describe('Specialist name from list_specialists'),
      message: z.string().min(1).max(100_000),
      title: z.string().max(140).optional(),
      attachments: z.array(z.string().max(300)).max(100).optional(),
      continue_request: z.string().max(40).optional().describe('Request id to continue: the swarm resumes that conversation with full context (use for follow-ups on the same project)'),
    },
  }, guard(async ({ specialist, message, title, attachments, continue_request }) => {
    if (specialist === 'coordinator' || specialist === 'swarm' || !(await store.validTarget(specialist))) return fail(`Unknown specialist "${specialist}". Call list_specialists.`);
    const r = await store.postRequest({ target: specialist, message, title: title || null, attachments: attachments || [], continue_request: continue_request || null });
    return ok({ request_id: r.id, status: store.toClientStatus(r.status) });
  }));

  mcp.registerTool('list_requests', {
    title: 'List requests',
    description: 'List your recent requests and their status (PENDING, ACCEPTED, IN_PROGRESS, COMPLETED, FAILED).',
    inputSchema: {
      status: z.enum(['PENDING', 'ACCEPTED', 'IN_PROGRESS', 'COMPLETED', 'FAILED']).optional(),
      to: z.string().max(63).optional().describe('"swarm" or a specialist name'),
      limit: z.number().int().min(1).max(100).optional(),
    },
    annotations: { readOnlyHint: true },
  }, guard(async (a) => ok(await store.listRequests({ status: a.status, target: a.to, limit: a.limit || 20 }))));

  mcp.registerTool('read_request', {
    title: 'Read a request',
    description: 'Get status, the swarm\'s reply, and the output files produced for one request.',
    inputSchema: { request_id: z.string().max(40) },
    annotations: { readOnlyHint: true },
  }, guard(async ({ request_id }) => {
    const r = await store.readRequest(request_id);
    return r ? ok(await store.clientRequest(r)) : fail('No such request.');
  }));

  mcp.registerTool('list_specialists', {
    title: 'List specialists',
    description: 'List the swarm\'s specialists (including ones it has added for your projects; reports_to shows which specialist leads each one), what each does, and whether it is idle or working.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, guard(async () => ok(await store.listSpecialists())));

  mcp.registerTool('list_outputs', {
    title: 'List output files',
    description: 'List files the swarm has produced for you (newest first). Optional folder.',
    inputSchema: { folder: z.string().max(300).optional() },
    annotations: { readOnlyHint: true },
  }, guard(async ({ folder }) => ok((await store.listFiles('outputs', folder || '')).slice(0, 500))));

  mcp.registerTool('read_output', {
    title: 'Read an output file',
    description: 'Read one output file (text returned as-is; binary returned base64). Large files are truncated at 200 KB — use request_data_export or your GitHub repo for full copies.',
    inputSchema: { path: z.string().min(1).max(300) },
    annotations: { readOnlyHint: true },
  }, guard(async ({ path: p }) => {
    const r = await store.readOutputChecked(p);
    if (r.notFound) return fail('Not found.');
    if (r.why) return fail(`This file can't be shown: ${r.why}. Ask the swarm to produce a clean version.`);
    return ok(r.file);
  }));

  mcp.registerTool('upload_file', {
    title: 'Upload a file for the swarm',
    description: 'Upload a file (text or base64) into uploads/ so the swarm can use it. Reference it in a request\'s attachments as "uploads/<path>". Max 15 MB.',
    inputSchema: {
      filename: z.string().min(1).max(121),
      folder: z.string().max(121).optional(),
      text: z.string().max(MAX_UPLOAD_BYTES).optional(),
      base64: z.string().max(Math.ceil(MAX_UPLOAD_BYTES * 4 / 3) + 8).optional(),
    },
  }, guard(async ({ filename, folder, text, base64 }) => {
    if ((text == null) === (base64 == null)) return fail('Provide exactly one of text or base64.');
    const data = text != null ? Buffer.from(text, 'utf8') : Buffer.from(base64, 'base64');
    if (data.length > MAX_UPLOAD_BYTES) return fail('File too large (15 MB max).');
    const rel = await store.saveUpload(filename, data, folder || '');
    return ok({ saved: `uploads/${rel}`, bytes: data.length });
  }));

  mcp.registerTool('list_uploads', {
    title: 'List uploaded files',
    description: 'List files you have uploaded.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, guard(async () => ok(await store.listFiles('uploads'))));

  mcp.registerTool('request_data_export', {
    title: 'Export all of your data',
    description: 'Package everything that belongs to you — all outputs, all uploads, and your request/reply history — into one .tar.gz and return a private download link valid for 24 hours. Swarm internals are not part of your data and are not included.',
    inputSchema: {},
  }, guard(async () => {
    const link = await createExport();
    return ok(link);
  }));

  mcp.registerTool('usage_summary', {
    title: 'Usage credit remaining',
    description: 'Shows your swarm\'s usage credit as published by the box\'s model-key proxy: state (ok, low, exhausted or unavailable) and, when the proxy meters usage, the dollars left. When credit runs out, work pauses until credit is added.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, guard(async () => ok(await store.usageSummary())));

  mcp.registerTool('delivery_status', {
    title: 'Delivery status',
    description: 'Is the swarm running, and what has been delivered? Returns service (running or delayed), each recurring output promised to you (never_observed until the first one arrives, then on_time or missed), and recent delivery events (received, delivered, failed, promise_delivered, promise_missed, credit_low, credit_exhausted, credit_restored), newest first.',
    inputSchema: { since: z.string().max(40).optional().describe('ISO time; only events after it'), limit: z.number().int().min(1).max(500).optional() },
    annotations: { readOnlyHint: true },
  }, guard(async ({ since, limit }) => ok(await store.deliveryStatus({ since: since || null, limit: limit || 50 }))));

  mcp.registerTool('schedule_request', {
    title: 'Schedule a recurring request',
    description: 'Have the swarm do the same piece of work on a schedule (e.g. a weekly SEO report, monthly content). Each run is an ordinary request you can read; its deliverable lands in outputs/scheduled/<schedule_id>/, and delivery_status tracks whether each run arrived on time. Times are UTC: for "every Monday 9:00 New York time", use every_hours 168 and start_at set to the next Monday 14:00Z.',
    inputSchema: {
      schedule_id: z.string().max(41).describe('Short name, lowercase-with-dashes, e.g. weekly-seo-report'),
      title: z.string().min(1).max(140),
      message: z.string().min(1).max(100_000).describe('What to do each time, written as a standing brief'),
      every_hours: z.number().int().min(1).max(2208).describe('Repeat interval in hours: 24 = daily, 168 = weekly'),
      start_at: z.string().max(40).optional().describe('First run, ISO UTC (default: now)'),
      specialist: z.string().max(63).optional().describe('Send to one specialist instead of the whole swarm'),
    },
  }, guard(async ({ schedule_id, title, message, every_hours, start_at, specialist }) => {
    const target = specialist ? store.toInternalTarget(specialist) : 'coordinator';
    if (target !== 'coordinator' && (specialist === 'coordinator' || !(await store.validTarget(target)))) return fail(`Unknown specialist "${specialist}". Call list_specialists.`);
    const r = await store.createSchedule({ id: schedule_id, title, message, target, every_hours, start_at: start_at || null });
    return ok({ schedule_id: r.id, first_run_at: r.start_at, every_hours: r.every_hours, deliveries_folder: `outputs/scheduled/${r.id}/` });
  }));

  mcp.registerTool('list_schedules', {
    title: 'List recurring requests',
    description: 'Your active schedules: what runs, how often, when it last ran and runs next, and whether the latest delivery arrived on time.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, guard(async () => ok(await store.listSchedules())));

  mcp.registerTool('cancel_schedule', {
    title: 'Cancel a recurring request',
    description: 'Stop a schedule. Work already delivered stays in outputs.',
    inputSchema: { schedule_id: z.string().max(41) },
  }, guard(async ({ schedule_id }) => ok(await store.cancelSchedule(schedule_id))));

  mcp.registerTool('connect_github_repo', {
    title: 'Sync outputs to your GitHub repo',
    description: 'Connect a GitHub repository you own. Every output file is pushed there automatically (outputs only — never swarm internals). Returns a public deploy key: add it in GitHub → repo Settings → Deploy keys, with "Allow write access" ticked.',
    inputSchema: {
      repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).describe('owner/name'),
      branch: z.string().regex(/^[A-Za-z0-9._/-]{1,100}$/).optional().describe('default: main'),
    },
  }, guard(async ({ repo, branch }) => {
    await store.writeGithubConfig({ repo, branch: branch || 'main', configured_at: new Date().toISOString() });
    let key = '';
    try { key = (await fsp.readFile(path.join(store.SHARE, 'state', 'github_deploy_key.pub'), 'utf8')).trim(); } catch { /* */ }
    return ok({ repo, branch: branch || 'main', deploy_key: key || 'not generated yet — contact support',
      steps: ['Open https://github.com/' + repo + '/settings/keys/new', 'Title: seedling', 'Paste the deploy_key', 'Tick "Allow write access"', 'Save, then check github_sync_status.'] });
  }));

  mcp.registerTool('github_sync_status', {
    title: 'GitHub sync status',
    description: 'Show whether outputs are syncing to your GitHub repo, and the last result.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, guard(async () => ok({ config: await store.readState('github_config', null), status: await store.readState('github_status', { state: 'not_configured' }) })));

  mcp.registerTool('store_credential', {
    title: 'Give the swarm a credential',
    description: 'Store a secret the swarm may use on your behalf (e.g. VERCEL_TOKEN, GITHUB_TOKEN, a staging database URL). The swarm uses it only for actions you explicitly authorize in a request and never displays it. Send an empty value to delete. Values are never returned by any tool.',
    inputSchema: {
      name: z.string().max(64).describe('UPPER_SNAKE_CASE name'),
      value: z.string().max(20000).describe('the secret; empty string deletes it'),
    },
  }, guard(async ({ name, value }) => ok(await store.storeCredential(name, value))));

  mcp.registerTool('list_credentials', {
    title: 'List stored credentials',
    description: 'Names (never values) of the credentials you have given the swarm.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, guard(async () => ok(await store.listCredentials())));

  return mcp;
}

// ---------- data export ----------
const exportsIndex = new Map(); // token -> {file, expiresAt}
async function createExport() {
  await fsp.mkdir(EXPORT_DIR, { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(32).toString('base64url');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const file = path.join(EXPORT_DIR, `export_${stamp}.tar.gz`);
  // Client-owned trees only; tar never follows symlinks (no -h). requests/ is the CLIENT view of each request
  // (same as read_request), and outputs the live guard would refuse are left out, exactly as read_output does.
  const stage = await fsp.mkdtemp(path.join(EXPORT_DIR, 'stage-'));
  try {
    await fsp.mkdir(path.join(stage, 'requests'));
    let names = [];
    try { names = (await fsp.readdir(path.join(store.SHARE, 'requests'))).filter((n) => n.endsWith('.json')); } catch { /* none */ }
    for (const n of names) {
      const r = await store.readRequest(n.slice(0, -5));
      if (r) await fsp.writeFile(path.join(stage, 'requests', n), JSON.stringify(await store.clientRequest(r), null, 2));
    }
    // Each output and upload is read ONCE from a checked open (no link, no swapped folder, regular file inside the
    // folder, not hard-linked); every byte of that read is checked and copied into a private spool, and the archive is
    // written from the spool: what ships is exactly what was checked. Refused or unreadable files are left out.
    const spool = path.join(stage, '.spool');
    await fsp.mkdir(spool, { mode: 0o700 });
    const reqNames = (await fsp.readdir(path.join(stage, 'requests'))).sort();
    const lists = [];
    for (const kind of ['outputs', 'uploads']) for (const f of await store.listAllFiles(kind)) lists.push({ kind, ...f });
    async function* entries() {
      for (const n of reqNames) {
        const data = await fsp.readFile(path.join(stage, 'requests', n));
        yield { name: `requests/${n}`, size: data.length, mode: 0o644, mtime: Date.now() / 1000, read: async (push) => push(data) };
      }
      let i = 0;
      for (const f of lists) {
        const sp = path.join(spool, String(i++));
        const r = await store.spoolChecked(f.kind, f.path, f.sig, sp);
        if (r.why) { await fsp.rm(sp, { force: true }); continue; }
        yield { name: `${f.kind}/${f.path}`, size: r.size, mode: r.mode, mtime: r.mtime, read: async (push) => {
          const fh = await fsp.open(sp, 'r');
          try {
            let pos = 0;
            for (;;) {
              const buf = Buffer.alloc(1 << 20);
              const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
              if (!bytesRead) break;
              pos += bytesRead;
              await push(buf.subarray(0, bytesRead));
            }
          } finally { await fh.close(); await fsp.rm(sp, { force: true }); }
        } };
      }
    }
    try { await writeTarGz(file, entries()); } catch (e) {
      await fsp.rm(file, { force: true });
      throw /export failed/.test(String(e && e.message)) ? e : new Error('export failed: archive error');
    }
  } finally { await fsp.rm(stage, { recursive: true, force: true }); }
  const st = await fsp.stat(file);
  const expiresAt = Date.now() + 24 * 3600_000;
  exportsIndex.set(token, { file, expiresAt });
  // prune old exports (>48h)
  for (const n of await fsp.readdir(EXPORT_DIR)) {
    const f = path.join(EXPORT_DIR, n);
    if (Date.now() - (await fsp.stat(f)).mtimeMs > 48 * 3600_000) await fsp.rm(f, { force: true });
  }
  return { download_url: new URL(`/exports/${token}`, PUBLIC_URL).toString(), bytes: st.size,
    expires_at: new Date(expiresAt).toISOString(), contains: ['outputs/', 'uploads/', 'requests/ (your messages and the swarm\'s replies)'] };
}

// ---------- http ----------
const app = express();
app.set('trust proxy', 1); // behind nginx on loopback
app.disable('x-powered-by');

const provider = new BoxOAuthProvider({ boxName: BOX_NAME });
// Plain OAuth error instead of the validation library's internals when /authorize lacks its parameters.
app.get('/authorize', (req, res, next) => {  // GET only: POST bodies are parsed later by the SDK router
  const q = req.query || {};
  if (!q.client_id || !q.redirect_uri || !q.response_type) return res.status(400).json({ error: 'invalid_request', error_description: 'missing client_id, redirect_uri or response_type' });
  next();
});
app.use(mcpAuthRouter({ provider, issuerUrl: PUBLIC_URL, resourceServerUrl: MCP_URL, resourceName: BOX_NAME, scopesSupported: ['swarm'] }));
app.post('/oauth/approve', express.urlencoded({ extended: false, limit: '4kb' }), provider.approveHandler());

// Public health: reachability only. Credit and swarm state are client data and are never public.
app.get('/healthz', (_req, res) => res.json({ ok: true }));

app.get('/exports/:token', (req, res) => {
  const e = exportsIndex.get(req.params.token);
  if (!e || e.expiresAt < Date.now() || !fs.existsSync(e.file)) return res.status(404).send('Link expired. Ask for a new export.');
  res.download(e.file, path.basename(e.file));
});

const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(MCP_URL) });

app.post('/mcp', bearer, express.json({ limit: '25mb' }), async (req, res) => {
  // stateless: a fresh server+transport per request
  const mcp = buildMcp();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transport.close(); mcp.close(); });
  try {
    await mcp.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'internal error' }, id: null });
  }
});
const notAllowed = (_req, res) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
app.get('/mcp', bearer, notAllowed);
app.delete('/mcp', bearer, notAllowed);

// Generic responses: no framework banners or validation internals on unknown paths or bad requests.
app.use((_req, res) => res.status(404).json({ error: 'not_found' }));
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => { if (!res.headersSent) res.status(err.status && err.status < 500 ? err.status : 500).json({ error: err.status && err.status < 500 ? 'bad_request' : 'server_error' }); });

app.listen(PORT, HOST, () => console.log(`box-mcp listening on ${HOST}:${PORT} public=${PUBLIC_URL}`));

// ---------- internal health (administrator liveness pull, e.g. over SSH; loopback-only port, never proxied) ----------
const INTERNAL_HEALTH_PORT = Number(process.env.BOX_INTERNAL_HEALTH_PORT || 3101);
const internal = express();
internal.disable('x-powered-by');
internal.get('/healthz', async (_req, res) => {
  const l = await store.dispatcherLiveness().catch(() => ({ dispatcher_ok: false }));
  const credit_state = await store.creditState().catch(() => 'unavailable');
  res.json({ ok: true, dispatcher_ok: !!l.dispatcher_ok, dispatcher_heartbeat_age_s: l.dispatcher_heartbeat_age_s ?? null,
    active_runs: l.active_runs ?? null, credit_state, checked_at: new Date().toISOString() });
});
internal.listen(INTERNAL_HEALTH_PORT, '127.0.0.1')
  .on('error', (e) => console.error(`internal health listener failed on 127.0.0.1:${INTERNAL_HEALTH_PORT}: ${e.code || e}`)); // never takes the client endpoint down
