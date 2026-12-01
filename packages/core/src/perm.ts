/** Does a granted permission list satisfy the key? Supports "*" and "<module>.*" and "<module>.<resource>.*". */
export function hasPermission(granted: readonly string[], key: string): boolean {
  if (granted.includes("*") || granted.includes(key)) return true;
  const parts = key.split(".");
  for (let i = parts.length - 1; i > 0; i--) {
    if (granted.includes(`${parts.slice(0, i).join(".")}.*`)) return true;
  }
  return false;
}

/** A read key: its last segment is "view" or "view_all" (crm.records.view_all, erp.invoice.view, core.audit.view). */
export const isReadKey = (key: string) => /\.(view|view_all)$/.test(key);

/**
 * The Automations (system) agent's permissions: its role's grants PLUS every read key that exists:
 * background jobs read every record of their own workspace whatever an admin removes from the admin
 * role, so a role edit can't make a send-time consent check go blind (skip or fail open). Writes still follow the
 * role. Tenant isolation is unchanged: the actor stays bound to one workspace.
 */
export function systemPermissions(rolePermissions: readonly string[], allKeys: readonly string[]): string[] {
  const reads = allKeys.filter((k) => isReadKey(k) && !hasPermission(rolePermissions, k));
  return [...rolePermissions, ...reads];
}

/**
 * v1.2.1 AI team "allowed apps": an agent's effective permissions keep its role's core.* keys and only the keys of
 * the allowed modules. Wildcards in the role ("*", "crm.*") are expanded against the installed keys first, so a
 * wildcard can't reach a disallowed app. allowed = null -> the role unchanged.
 */
export function narrowToModules(rolePermissions: readonly string[], allKeys: readonly string[], allowed: readonly string[] | null): string[] {
  if (!allowed) return [...rolePermissions];
  const ok = (k: string) => k.startsWith("core.") || allowed.includes(k.slice(0, k.indexOf(".")));
  return [...new Set(allKeys.filter((k) => ok(k) && hasPermission(rolePermissions, k)))];
}
