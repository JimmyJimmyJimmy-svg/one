// tarball.js — minimal .tar.gz writer (POSIX ustar + pax for long names / large sizes).
//
// The data export writes every file from an already-open, already-verified file handle, so nothing is looked up by
// path while the archive is being written: a folder or link swapped in after the check cannot change what goes in.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { once } from 'node:events';

const BLOCK = 512;
const MAX_OCTAL_SIZE = 8 ** 11 - 1;

function octal(buf, value, off, len) {
  buf.write(Math.floor(value).toString(8).padStart(len - 1, '0') + '\0', off, len, 'ascii');
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const len = Buffer.byteLength(body);
  let digits = String(len).length;
  while (String(len + digits).length !== digits) digits += 1;
  return `${len + digits}${body}`;
}

function header({ name, size, mode = 0o644, mtime = Date.now() / 1000, type = '0' }) {
  const b = Buffer.alloc(BLOCK);
  b.write(name, 0, 100, 'utf8');
  octal(b, mode & 0o7777, 100, 8);
  octal(b, 0, 108, 8);
  octal(b, 0, 116, 8);
  octal(b, Math.min(size, MAX_OCTAL_SIZE), 124, 12);
  octal(b, mtime, 136, 12);
  b.fill(' ', 148, 156);
  b.write(type, 156, 1, 'ascii');
  b.write('ustar\0', 257, 6, 'binary');
  b.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const x of b) sum += x;
  b.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return b;
}

/** Write a .tar.gz to `file`. entries: async iterable of {name, size, mode, mtime, read: async (push) => void}. */
export async function writeTarGz(file, entries) {
  const out = fs.createWriteStream(file, { mode: 0o600 });
  const gz = zlib.createGzip();
  gz.pipe(out);
  const push = async (chunk) => { if (!gz.write(chunk)) await once(gz, 'drain'); };
  try {
  for await (const e of entries) {
    const asciiName = /^[\x20-\x7e]*$/.test(e.name) && Buffer.byteLength(e.name) <= 100;
    if (!asciiName || e.size > MAX_OCTAL_SIZE) {
      const pax = Buffer.from(paxRecord('path', e.name) + (e.size > MAX_OCTAL_SIZE ? paxRecord('size', e.size) : ''), 'utf8');
      await push(header({ name: 'PaxHeader', size: pax.length, type: 'x', mtime: e.mtime }));
      await push(pax);
      if (pax.length % BLOCK) await push(Buffer.alloc(BLOCK - (pax.length % BLOCK)));
    }
    await push(header({ name: asciiName ? e.name : e.name.replace(/[^\x20-\x7e]/g, '_').slice(-100), size: e.size, mode: e.mode, mtime: e.mtime }));
    let written = 0;
    await e.read(async (chunk) => { written += chunk.length; if (written > e.size) throw new Error('export failed: a file grew while being archived'); await push(chunk); });
    if (written !== e.size) throw new Error('export failed: a file changed size while being archived');
    if (e.size % BLOCK) await push(Buffer.alloc(BLOCK - (e.size % BLOCK)));
  }
  await push(Buffer.alloc(BLOCK * 2));
  } catch (err) { gz.destroy(); out.destroy(); throw err; }
  gz.end();
  await once(out, 'close');
}
