import "server-only";
import type { AgentContext, Workspace } from "@one/contract";
import { sql } from "./db";
import { allPermissions, installedModules } from "./registry";
import { hasPermission, narrowToModules } from "./perm";

type ProfileRow = {
  id: string; name: string; description: string | null; role_id: string; role_name: string; permissions: string[];
  instructions: string | null; notes: { id: string; title: string; body: string; updatedAt: string }[] | null;
  file_ids: string[] | null; allowed_modules: string[] | null; paused: boolean | null;
};

/** Plain sentences of what an agent can do: role, apps, and up to 8 permission labels (no CT/internal words). */
export function capabilitySummary(roleName: string, effective: string[], ws: Workspace, allowed: string[] | null): string {
  const names = installedModules().filter((m) => ws.activeModules.includes(m.id) && (!allowed || allowed.includes(m.id))).map((m) => m.name);
  const labels = allPermissions().filter((d) => !d.key.startsWith("core.") && hasPermission(effective, d.key)).map((d) => d.label);
  const apps = names.length ? `Can use ${names.join(", ")}.` : "Can't use any app yet.";
  const can = labels.length ? ` Allowed to: ${labels.slice(0, 8).join("; ").toLowerCase()}${labels.length > 8 ? `; and ${labels.length - 8} more` : ""}.` : "";
  return `Works with the ${roleName} role. ${apps}${can}`;
}

/** ctx.agents.context(): null for unknown ids, users and the built-in Automations agent. */
export async function agentContext(ws: Workspace, agentId: string): Promise<AgentContext | null> {
  if (!/^[0-9a-f-]{36}$/i.test(agentId)) return null;
  const [r] = await sql()<ProfileRow[]>`
    select p.id, p.name, p.description, m.role_id, r.name as role_name, r.permissions,
      ap.instructions, ap.notes, ap.file_ids, ap.allowed_modules, (ap.paused_at is not null) as paused
    from one.principals p
    join one.memberships m on m.principal_id = p.id and m.workspace_id = ${ws.id}
    join one.roles r on r.workspace_id = m.workspace_id and r.id = m.role_id
    left join one.agent_profiles ap on ap.agent_id = p.id and ap.workspace_id = ${ws.id}
    where p.id = ${agentId} and p.kind = 'agent' and p.workspace_id = ${ws.id}
      and not exists (select 1 from one.settings s where s.workspace_id = ${ws.id} and s.module_id = 'core' and s.key = 'system_agent_id' and (s.value #>> '{}') = p.id::text)`;
  if (!r) return null;
  const effective = narrowToModules(r.permissions, allPermissions().map((d) => d.key), r.allowed_modules);
  return {
    agentId: r.id,
    name: r.name,
    description: r.description ?? "",
    instructions: r.instructions ?? "",
    knowledge: { notes: r.notes ?? [], fileIds: r.file_ids ?? [] },
    allowedModules: r.allowed_modules,
    paused: !!r.paused,
    capabilitySummary: capabilitySummary(r.role_name, effective, ws, r.allowed_modules),
  };
}

/**
 * What an agent may do, grouped by app, in the module's own permission labels written about the agent ("records it
 * owns", not "you own"). For the AI team page (checker 9: the one-line summary read like generated permission
 * strings). capabilitySummary above stays the compact text the AI itself reads.
 */
export function capabilityGroups(effective: string[], ws: Workspace, allowed: string[] | null): { app: string; items: string[] }[] {
  const about = (l: string) => l.replace(/\byou own\b/g, "it owns").replace(/\byour own\b/g, "its own").replace(/\byou\b/g, "it");
  return installedModules()
    .filter((m) => ws.activeModules.includes(m.id) && (!allowed || allowed.includes(m.id)))
    .map((m) => ({ app: m.name, items: m.permissions.filter((d) => hasPermission(effective, d.key)).map((d) => about(d.label)) }));
}

export async function agentCapabilityGroups(ws: Workspace, agentId: string): Promise<{ app: string; items: string[] }[] | null> {
  if (!/^[0-9a-f-]{36}$/i.test(agentId)) return null;
  const [r] = await sql()<{ permissions: string[]; allowed_modules: string[] | null }[]>`
    select r.permissions, ap.allowed_modules
    from one.principals p
    join one.memberships m on m.principal_id = p.id and m.workspace_id = ${ws.id}
    join one.roles r on r.workspace_id = m.workspace_id and r.id = m.role_id
    left join one.agent_profiles ap on ap.agent_id = p.id and ap.workspace_id = ${ws.id}
    where p.id = ${agentId} and p.kind = 'agent' and p.workspace_id = ${ws.id}`;
  if (!r) return null;
  const effective = narrowToModules(r.permissions, allPermissions().map((d) => d.key), r.allowed_modules);
  return capabilityGroups(effective, ws, r.allowed_modules);
}
