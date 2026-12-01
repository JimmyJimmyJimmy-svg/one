import type { ModuleDefinition, PermissionDefinition, BuiltInRole } from "@one/contract";
import { CORE_PERMISSIONS } from "@one/contract";

const g = globalThis as unknown as { __oneModules?: Map<string, ModuleDefinition> };

/** Called once by the app (apps/web/one.config.ts) with every installed module. */
export function registerModules(defs: ModuleDefinition[]): void {
  const m = new Map<string, ModuleDefinition>();
  for (const d of defs) {
    if (m.has(d.id)) throw new Error(`Duplicate module id ${d.id}`);
    m.set(d.id, d);
  }
  g.__oneModules = m;
}

export function installedModules(): ModuleDefinition[] {
  if (!g.__oneModules) throw new Error("Modules not registered: import the app's one.config first");
  return [...g.__oneModules.values()];
}

export function getModule(id: string): ModuleDefinition | undefined {
  return g.__oneModules?.get(id);
}

/** All permission definitions: core + every installed module. */
export function allPermissions(): PermissionDefinition[] {
  return [...CORE_PERMISSIONS, ...installedModules().flatMap((m) => m.permissions)];
}

/** Default permission set for a built-in role given the active modules. */
export function defaultPermissionsFor(role: BuiltInRole, activeModules: string[]): string[] {
  if (role === "owner") return ["*"];
  const defs = [...CORE_PERMISSIONS, ...installedModules().filter((m) => activeModules.includes(m.id)).flatMap((m) => m.permissions)];
  return defs.filter((d) => d.defaultRoles.includes(role)).map((d) => d.key);
}

export { hasPermission } from "./perm";
