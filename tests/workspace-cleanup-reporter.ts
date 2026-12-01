/**
 * Suite teardown: at the end of a run, delete the workspaces this run created
 * (recorded by recordWorkspace() in tests/helpers.ts) whose recording test passed. Best effort: never fails the run;
 * the 6 h staging prune is the backstop. Uses scripts/prune-e2e-workspaces.mjs --slugs-file, so every safeguard holds
 * (test slug pattern, @example.com-only members, not demo, export 0600 kept 7 d, re-check under lock).
 * Opt out: ONE_E2E_KEEP_WORKSPACES=1. Needs DB env (scripts/env.mjs); without it the prune logs an error and exits.
 */
import type { Reporter, TestCase, TestResult } from "@playwright/test/reporter";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";

export default class WorkspaceCleanupReporter implements Reporter {
  private failed = new Set<string>();

  onTestEnd(test: TestCase, result: TestResult) {
    if (result.status !== "passed" && result.status !== "skipped") this.failed.add(test.id);
  }

  async onEnd() {
    const dir = process.env.ONE_PW_OUT;
    if (!dir || process.env.ONE_E2E_KEEP_WORKSPACES === "1") return;
    const file = join(dir, "created-workspaces.tsv");
    if (!existsSync(file)) return;
    const rows = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => { const [s = "", id = ""] = l.split("\t"); return [s, id] as const; });
    const keep = rows.filter(([, id]) => this.failed.has(id)).map(([s]) => s);
    const drop = [...new Set(rows.filter(([, id]) => !this.failed.has(id)).map(([s]) => s))].filter((s) => !keep.includes(s));
    if (!drop.length) return;
    const list = join(dir, "cleanup-slugs.txt");
    writeFileSync(list, drop.join("\n") + "\n");
    const root = join(__dirname, "..");
    const code = await new Promise<number>((res) => {
      const p = spawn(process.execPath, [join(root, "scripts", "prune-e2e-workspaces.mjs"), "--apply", "--quiet",
        `--slugs-file=${list}`, `--evidence=${join(dir, "cleanup")}`], { cwd: root, stdio: ["ignore", "ignore", "pipe"] });
      let err = ""; p.stderr.on("data", (d) => { err += d; });
      const t = setTimeout(() => p.kill(), 180_000);
      p.on("close", (c) => { clearTimeout(t); if (c) console.log(`workspace cleanup failed (exit ${c}): ${err.trim().split("\n").pop()}`); res(c ?? 1); });
    });
    if (!code) console.log(`workspace cleanup: ${drop.length} passed-test workspaces sent to prune, ${keep.length} kept (failed tests)`);
  }
}
