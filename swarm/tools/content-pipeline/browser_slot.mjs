// Browser slot pool: caps how many headless Chromium instances the content scripts run at once on one machine
// (ONE_BROWSER_SLOTS, default 2), so parallel helpers do not exhaust memory. Shared by every process that uses the
// same ONE_BROWSER_SLOT_DIR (default: <os tmpdir>/one-browser-slots).
// Slot = file created with O_EXCL holding the owner pid; a slot whose pid is dead is reclaimed.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
const DIR = process.env.ONE_BROWSER_SLOT_DIR || path.join(os.tmpdir(), "one-browser-slots");
const N = +(process.env.ONE_BROWSER_SLOTS || 2);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };
let held = null;
export async function acquireSlot(maxWaitMs = 30 * 60 * 1000) {
  fs.mkdirSync(DIR, { recursive: true });
  const t0 = Date.now();
  for (;;) {
    for (let i = 0; i < N; i++) {
      const f = path.join(DIR, `slot${i}`);
      try { fs.writeFileSync(f, String(process.pid), { flag: "wx" }); held = f; process.on("exit", releaseSlot); return f; }
      catch { try { const pid = +fs.readFileSync(f, "utf8"); if (!pid || !alive(pid)) fs.rmSync(f, { force: true }); } catch {} }
    }
    if (Date.now() - t0 > maxWaitMs) throw new Error(`no browser slot free after ${maxWaitMs / 1000}s (${DIR}, N=${N})`);
    await new Promise((r) => setTimeout(r, 1000 + Math.random() * 1500));
  }
}
export function releaseSlot() { if (held) { try { if (fs.readFileSync(held, "utf8") === String(process.pid)) fs.rmSync(held, { force: true }); } catch {} held = null; } }
