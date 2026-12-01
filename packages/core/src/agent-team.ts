import "server-only";
import { randomUUID } from "node:crypto";
import type { AgentContext } from "@one/contract";
import { sql } from "./db";
import { installedModules } from "./registry";
import { hasPermission } from "./perm";
import { auditFor, eventsFor } from "./services";
import { agentContext } from "./agents";
import { WorkspaceError, setMemberRole, systemAgentId } from "./workspaces";
import type { Actor } from "./context";

/** AI team page (v1.2.1). Every write needs core.agents.manage, is audit-logged and emits core.agent.*. */

const need = (actor: Actor) => {
  if (!hasPermission(actor.permissions, "core.agents.manage")) throw new WorkspaceError("FORBIDDEN", "Only people who manage AI agents can do that.");
};

async function editable(actor: Actor, agentId: string): Promise<AgentContext> {
  need(actor);
  if (agentId === (await systemAgentId(actor.workspace.id))) throw new WorkspaceError("FORBIDDEN", "The Automations agent can't be changed.");
  const c = await agentContext(actor.workspace, agentId);
  if (!c) throw new WorkspaceError("NOT_FOUND", "Agent not found.");
  return c;
}

async function upsert(actor: Actor, agentId: string, set: { instructions?: string; notes?: unknown; file_ids?: string[]; allowed_modules?: string[] | null; paused?: boolean }) {
  const ws = actor.workspace.id, by = actor.principal.id;
  await sql()`insert into one.agent_profiles (agent_id, workspace_id, updated_by) values (${agentId}, ${ws}, ${by}) on conflict (agent_id) do nothing`;
  if (set.instructions !== undefined) await sql()`update one.agent_profiles set instructions = ${set.instructions}, updated_at = now(), updated_by = ${by} where agent_id = ${agentId} and workspace_id = ${ws}`;
  if (set.notes !== undefined) await sql()`update one.agent_profiles set notes = ${sql().json(set.notes as any) as any}, updated_at = now(), updated_by = ${by} where agent_id = ${agentId} and workspace_id = ${ws}`;
  if (set.file_ids !== undefined) await sql()`update one.agent_profiles set file_ids = ${set.file_ids}::uuid[], updated_at = now(), updated_by = ${by} where agent_id = ${agentId} and workspace_id = ${ws}`;
  if (set.allowed_modules !== undefined) await sql()`update one.agent_profiles set allowed_modules = ${set.allowed_modules}, updated_at = now(), updated_by = ${by} where agent_id = ${agentId} and workspace_id = ${ws}`;
  if (set.paused !== undefined) await sql()`update one.agent_profiles set paused_at = ${set.paused ? sql()`now()` : null}, paused_by = ${set.paused ? by : null}, updated_at = now(), updated_by = ${by} where agent_id = ${agentId} and workspace_id = ${ws}`;
}

const log = (actor: Actor, action: string, agentId: string, data?: Record<string, unknown>) =>
  auditFor(actor.workspace.id, "core", actor.principal.id).log({ action, targetType: "principal", targetId: agentId, data });

export async function saveAgentProfile(actor: Actor, agentId: string, input: { name?: string; description?: string; instructions?: string; roleId?: string; allowedModules?: string[] | null }) {
  const before = await editable(actor, agentId);
  const fields: ("instructions" | "allowedModules" | "role" | "profile")[] = [];
  // Only what changed is written and logged: the agent page saves everything with one button.
  const sameName = (input.name === undefined || input.name.trim().slice(0, 80) === before.name) && (input.description === undefined || input.description.slice(0, 500) === before.description);
  if (!sameName) {
    const name = (input.name ?? before.name).trim().slice(0, 80);
    if (!name) throw new WorkspaceError("INVALID", "Give the agent a name.");
    await sql()`update one.principals set name = ${name}, description = ${(input.description ?? before.description).slice(0, 500)} where id = ${agentId} and kind = 'agent' and workspace_id = ${actor.workspace.id}`;
    fields.push("profile");
  }
  if (input.instructions !== undefined && input.instructions !== before.instructions) {
    if (input.instructions.length > 8000) throw new WorkspaceError("INVALID", "Instructions can be up to 8,000 characters.");
    await upsert(actor, agentId, { instructions: input.instructions });
    fields.push("instructions");
  }
  if (input.allowedModules !== undefined) {
    const installed = new Set(installedModules().map((m) => m.id));
    const clean = input.allowedModules === null ? null : [...new Set(input.allowedModules.filter((m) => installed.has(m)))];
    const key = (v: string[] | null) => (v === null ? "*" : [...v].sort().join(","));
    if (key(clean) !== key(before.allowedModules)) {
      await upsert(actor, agentId, { allowed_modules: clean });
      fields.push("allowedModules");
    }
  }
  const [cur] = input.roleId !== undefined ? await sql()<{ role_id: string }[]>`select role_id from one.memberships where workspace_id = ${actor.workspace.id} and principal_id = ${agentId}` : [];
  if (input.roleId !== undefined && input.roleId !== cur?.role_id) {
    if (input.roleId === "owner") throw new WorkspaceError("FORBIDDEN", "Agents can't be owners.");
    await setMemberRole(actor, agentId, input.roleId); // checks grantable-within-yours + audit
    fields.push("role");
  }
  if (fields.length) {
    await log(actor, "core.agent.updated", agentId, { fields });
    await eventsFor(actor.workspace.id, "core", actor.principal.id).publish("core.agent.updated", { agentId, fields });
  }
  return agentContext(actor.workspace, agentId);
}

export async function saveAgentNote(actor: Actor, agentId: string, note: { id?: string; title: string; body: string }) {
  const c = await editable(actor, agentId);
  const title = note.title.trim().slice(0, 120), body = note.body.trim();
  if (!title && !body) throw new WorkspaceError("INVALID", "Write a title or some text.");
  if (body.length > 4000) throw new WorkspaceError("INVALID", "A note can be up to 4,000 characters.");
  const rest = c.knowledge.notes.filter((n) => n.id !== note.id);
  if (!note.id && rest.length >= 20) throw new WorkspaceError("INVALID", "Up to 20 notes per agent. Delete one first.");
  const next = [{ id: note.id ?? randomUUID(), title: title || body.slice(0, 60), body, updatedAt: new Date().toISOString() }, ...rest];
  await upsert(actor, agentId, { notes: next });
  await log(actor, "core.agent.updated", agentId, { fields: ["knowledge"] });
  await eventsFor(actor.workspace.id, "core", actor.principal.id).publish("core.agent.updated", { agentId, fields: ["knowledge"] });
}

export async function deleteAgentNote(actor: Actor, agentId: string, noteId: string) {
  const c = await editable(actor, agentId);
  await upsert(actor, agentId, { notes: c.knowledge.notes.filter((n) => n.id !== noteId) });
  await log(actor, "core.agent.updated", agentId, { fields: ["knowledge"], deletedNote: noteId });
  await eventsFor(actor.workspace.id, "core", actor.principal.id).publish("core.agent.updated", { agentId, fields: ["knowledge"] });
}

export async function setAgentFiles(actor: Actor, agentId: string, fileIds: string[]) {
  await editable(actor, agentId);
  const ids = [...new Set(fileIds)].filter((f) => /^[0-9a-f-]{36}$/i.test(f)).slice(0, 20);
  const owned = ids.length ? await sql()<{ id: string }[]>`select id from one.files where workspace_id = ${actor.workspace.id} and id = any(${ids}::uuid[])` : [];
  await upsert(actor, agentId, { file_ids: owned.map((r) => r.id) });
  await log(actor, "core.agent.updated", agentId, { fields: ["knowledge"], files: owned.length });
  await eventsFor(actor.workspace.id, "core", actor.principal.id).publish("core.agent.updated", { agentId, fields: ["knowledge"] });
}

export async function setAgentPaused(actor: Actor, agentId: string, paused: boolean) {
  const c = await editable(actor, agentId);
  if (c.paused === paused) return;
  await upsert(actor, agentId, { paused });
  await log(actor, paused ? "core.agent.paused" : "core.agent.resumed", agentId);
  await eventsFor(actor.workspace.id, "core", actor.principal.id).publish(paused ? "core.agent.paused" : "core.agent.resumed", { agentId });
}

/** Rows for the AI team list: agent, role, paused, last activity (audit), AI tokens used in the last 30 days. */
export async function teamOf(wsId: string) {
  return sql()<{ id: string; name: string; description: string; role_id: string; paused: boolean; last_at: Date | null; tokens_30d: number; created_at: Date }[]>`
    select p.id, p.name, coalesce(p.description, '') as description, m.role_id, (ap.paused_at is not null) as paused, p.created_at,
      -- last activity = latest audited action or AI use.
      greatest((select max(a.at) from one.audit_log a where a.workspace_id = ${wsId} and a.actor_id = p.id),
        (select max(u.at) from one.ai_usage u where u.workspace_id = ${wsId} and u.principal_id = p.id and u.source is distinct from 'test')) as last_at,
      coalesce((select sum(u.input_tokens + u.output_tokens)::int from one.ai_usage u where u.workspace_id = ${wsId} and u.principal_id = p.id and u.at > now() - interval '30 days' and u.source is distinct from 'test'), 0) as tokens_30d
    from one.principals p
    join one.memberships m on m.principal_id = p.id and m.workspace_id = ${wsId}
    left join one.agent_profiles ap on ap.agent_id = p.id
    where p.kind = 'agent' and p.workspace_id = ${wsId}
      and not exists (select 1 from one.settings s where s.workspace_id = ${wsId} and s.module_id = 'core' and s.key = 'system_agent_id' and (s.value #>> '{}') = p.id::text)
    order by p.created_at`;
}

/** Core's own record of what an agent did (audit log), newest first. */
export async function agentAudit(wsId: string, agentId: string, limit = 30) {
  return sql()<{ at: Date; action: string; module_id: string; target_type: string | null; target_id: string | null; doc_title: string | null; doc_url: string | null; doc_permission: string | null; doc_visible_to: string[] | null }[]>`
    select a.at, a.action, a.module_id, a.target_type, a.target_id,
      d.title as doc_title, d.url as doc_url, d.permission as doc_permission, d.visible_to::text[] as doc_visible_to
    from one.audit_log a
    left join lateral (select title, url, permission, visible_to from one.search_documents sd where sd.workspace_id = a.workspace_id and sd.module_id = a.module_id and sd.doc_id = a.target_id::text limit 1) d on true
    where a.workspace_id = ${wsId} and a.actor_id = ${agentId} order by a.at desc limit ${limit}`;
}
