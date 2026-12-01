// admin.js — run on the box as the boxmcp user (via sudo -u boxmcp).
//   node src/admin.js set-access-code            (reads code from stdin; rotates all OAuth sessions)
//   node src/admin.js new-access-code            (generates + prints a code; rotates sessions)
//   node src/admin.js create-token <label>       (prints a static bearer token for Claude Code / scripts)
//   node src/admin.js revoke-token <label>       (e.g. admin-smoke after onboarding)
//   node src/admin.js revoke-all                 (kills every OAuth + static token)
import crypto from 'node:crypto';
import fs from 'node:fs';
import { setAccessCode, createStaticToken, revokeStaticToken, revokeAllTokens } from './oauth.js';

const [cmd, arg] = process.argv.slice(2);
if (cmd === 'set-access-code') {
  const code = fs.readFileSync(0, 'utf8').trim();
  if (code.length < 12) { console.error('access code must be >= 12 chars'); process.exit(2); }
  setAccessCode(code); console.log('access code set');
} else if (cmd === 'new-access-code') {
  // 4 groups of 5 from an unambiguous alphabet (~100 bits)
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const g = () => Array.from(crypto.randomBytes(5), (b) => A[b % A.length]).join('');
  const code = [g(), g(), g(), g()].join('-');
  setAccessCode(code); console.log(code);
} else if (cmd === 'create-token') {
  if (!arg || !/^[a-z0-9-]{1,40}$/.test(arg)) { console.error('label: [a-z0-9-]{1,40}'); process.exit(2); }
  console.log(createStaticToken(arg));
} else if (cmd === 'revoke-token') {
  console.log(`revoked ${revokeStaticToken(arg)} token(s) labelled ${arg}`);
} else if (cmd === 'revoke-all') {
  revokeAllTokens(); console.log('all tokens revoked');
} else {
  console.error('usage: admin.js set-access-code|new-access-code|create-token <label>|revoke-token <label>|revoke-all'); process.exit(2);
}
