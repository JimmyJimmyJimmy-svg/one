#!/usr/bin/env node
// Module boundary gate. Fails (exit 1) when module code crosses the trust model in packages/contract:
//  - SQL that changes role/session settings (set role, reset role, set_config, set local)
//  - module source touching core tables (one.<table>) other than the current_* functions
//  - migrations referencing core objects other than one.workspaces(id) FKs, one.current_*(), one.harden*()
//  - any reference to another module's schema (one_<other>.)
//  - imports of @one/core other than getModuleContext, or of another module's package, or of privilegedSql
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CORE_PKGS = new Set(["core", "contract", "ui"]);
const pkgs = readdirSync(join(root, "packages")).filter((d) => !CORE_PKGS.has(d) && existsSync(join(root, "packages", d, "package.json")));
const walk = (d) => (existsSync(d) ? readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)])) : []);
// Core object names, read from core migrations (tables + functions), so prose like "one.app" is not flagged.
const coreSql = walk(join(root, "packages", "core", "migrations")).map((f) => readFileSync(f, "utf8")).join("\n");
const CORE_OBJECTS = new Set([...coreSql.matchAll(/\b(?:table|function)\s+(?:if\s+not\s+exists\s+)?one\.([a-z_]+)/gi)].map((m) => m[1]));
const errs = [];
const flag = (file, line, msg) => errs.push(`${relative(root, file)}:${line}: ${msg}`);

for (const mod of pkgs) {
  const own = `one_${mod.replace(/-/g, "_")}`;
  const files = [...walk(join(root, "packages", mod, "src")), ...walk(join(root, "packages", mod, "migrations"))].filter((f) => /\.(tsx?|sql|mjs|js)$/.test(f));
  for (const file of files) {
    const isSql = file.endsWith(".sql");
    readFileSync(file, "utf8").split("\n").forEach((text, i) => {
      const ln = i + 1;
      const code = isSql ? text.replace(/--.*$/, "") : text.replace(/\/\/.*$/, "");
      if (/\b(set\s+(local\s+)?role|reset\s+role|set_config\s*\(|set\s+local\s+)/i.test(code)) flag(file, ln, "role/session changes are forbidden in module code");
      for (const m of code.matchAll(/\b(one_[a-z0-9_]+)\./g)) if (m[1] !== own) flag(file, ln, `references another module's schema ${m[1]}`);
      const coreRefs = [...code.matchAll(/\bone\.([a-z_]+)/g)].map((m) => m[1]).filter((r) => CORE_OBJECTS.has(r));
      for (const r of coreRefs) {
        const allowed = ["current_workspace_id", "current_principal_id"].includes(r) || (isSql && ["harden", "harden_schema", "workspaces"].includes(r));
        if (!allowed) flag(file, ln, `touches core object one.${r}`);
        if (isSql && r === "workspaces" && !/references\s+one\.workspaces\s*\(\s*id\s*\)/i.test(code)) flag(file, ln, "one.workspaces may only be used as a foreign key target");
      }
      if (!isSql) {
        const imp = code.match(/from\s+["'](@one\/[a-z0-9-]+)(\/[a-z]+)?["']/);
        if (imp) {
          const [, pkg, sub] = imp;
          const name = pkg.slice(5);
          if (!CORE_PKGS.has(name) && name !== mod) flag(file, ln, `imports another module (${pkg}); use events or ctx.modules.call`);
          if (name === "core" && !sub) {
            const names = (code.match(/import\s*\{([^}]*)\}/)?.[1] ?? "").split(",").map((s) => s.trim().replace(/^type\s+/, "")).filter(Boolean);
            const bad = names.filter((n) => n !== "getModuleContext");
            if (bad.length || /import\s+\*/.test(code)) flag(file, ln, `@one/core: only getModuleContext may be imported (got ${bad.join(", ") || "*"})`);
          }
        }
        if (/privilegedSql/.test(code)) flag(file, ln, "privilegedSql is core-only");
      }
    });
  }
}

if (errs.length) {
  console.error(`MODULE BOUNDARY CHECK FAILED (${errs.length}):\n  ` + errs.join("\n  "));
  process.exit(1);
}
console.log(`module boundary check OK (${pkgs.length} modules)`);
