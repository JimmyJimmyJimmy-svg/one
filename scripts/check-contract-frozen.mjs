#!/usr/bin/env node
// Fails when a frozen contract file changed without a version bump recorded in packages/contract/FROZEN.json.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const frozen = JSON.parse(readFileSync(join(root, "packages/contract/FROZEN.json"), "utf8"));
const src = readFileSync(join(root, "packages/contract/src/index.ts"), "utf8");
const version = src.match(/CONTRACT_VERSION = "([^"]+)"/)?.[1];
const bad = Object.entries(frozen.sha256).filter(([f, h]) => createHash("sha256").update(readFileSync(join(root, f))).digest("hex") !== h);
if (bad.length && version === frozen.version) {
  console.error(`CONTRACT FROZEN (v${frozen.version}): ${bad.map(([f]) => f).join(", ")} changed. Bump CONTRACT_VERSION and update packages/contract/FROZEN.json.`);
  process.exit(1);
}
console.log(`contract freeze OK (v${version}${bad.length ? `, changed since v${frozen.version}: pending re-freeze` : ""})`);
