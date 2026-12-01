import "server-only";
import type { BuiltInRole, ModuleContext, Principal, Role, Workspace, Plan } from "@one/contract";
import { sql, poolSize, privilegedTx } from "./db";
import { randomToken, sha256 } from "./crypto";
import { config } from "./env";
import { CORE_PERMISSIONS } from "@one/contract";
import { allPermissions, defaultPermissionsFor, getModule, hasPermission, installedModules } from "./registry";
import { narrowToModules, systemPermissions } from "./perm";
import { rateLimit } from "./ratelimit";
import { activeModuleIds, afterResponse, auditFor, eventsFor, releaseHeldEvents } from "./services";
import { buildContext, type Actor } from "./context";
import { createAgentToken, isEmailVerified, normalizeEmail, toPrincipal } from "./auth";
import { LIMITS, inboxKey } from "./account-email";
import { sendSystemEmail } from "./integrations/email";

const BUILT_IN: { id: BuiltInRole; name: string }[] = [
  { id: "owner", name: "Owner" },
  { id: "admin", name: "Admin" },
  { id: "member", name: "Member" },
  { id: "guest", name: "Guest" },
];

type WsRow = { id: string; slug: string; name: string; plan: Plan; created_at: Date };
async function toWorkspace(r: WsRow): Promise<Workspace> {
  return { id: r.id, slug: r.slug, name: r.name, plan: r.plan, activeModules: await activeModuleIds(r.id), createdAt: r.created_at.toISOString() };
}

export class WorkspaceError extends Error {
  constructor(readonly code: "SLUG_TAKEN" | "INVALID" | "NOT_FOUND" | "LAST_OWNER" | "FORBIDDEN" | "UNVERIFIED", message: string) {
    super(message);
    this.name = "WorkspaceError";
  }
}

export function slugify(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "workspace";
}

/**
 * Creates a workspace with built-in roles, the creator as owner, a system "Automations" agent, and the chosen apps on.
 * Round trips are what it costs (staging DB is ~100 ms away): rows go in as one statement per phase, and the apps'
 * activation hooks run in parallel (disjoint modules; each sees every chosen app as active). Target < 3 s.
 */
export async function createWorkspace(owner: Principal, input: { name: string; slug?: string; modules?: string[] }): Promise<Workspace> {
  const name = input.name.trim();
  if (!name) throw new WorkspaceError("INVALID", "Give your workspace a name.");
  if (owner.kind !== "user" || !(await isEmailVerified(owner.id)))
    throw new WorkspaceError("UNVERIFIED", "Confirm your email first. We sent you a link when you signed up.");
  if (!(await rateLimit(`ws:create:${owner.id}`, LIMITS.workspacesPerAccountDay, 86400)))
    throw new WorkspaceError("FORBIDDEN", "You've created a lot of workspaces today. Please try again tomorrow.");
  const slug = slugify(input.slug || name);
  if (slug.length < 2) throw new WorkspaceError("INVALID", "Use at least 2 letters or digits in the address.");
  const t0 = Date.now();
  const tm = (label: string) => { if (process.env.ONE_TIMING) console.log(`[timing] createWorkspace ${label} +${Date.now() - t0}ms`); };
  const mods = [...new Set(input.modules ?? [])].map((m) => getModule(m)).filter((m): m is NonNullable<typeof m> => !!m);
  const modIds = mods.map((m) => m.id);
  // Roles start with their full defaults for core + the chosen apps, recorded in role_default_grants in the same
  // statement (what syncDefaultGrants would do next, without its extra round trips).
  const roles = BUILT_IN.map((r) => ({ id: r.id, name: r.name, permissions: defaultPermissionsFor(r.id, modIds) }));
  const grants = [...CORE_PERMISSIONS.map((p) => ({ module: "core", p })), ...mods.flatMap((m) => m.permissions.map((p) => ({ module: m.id, p })))]
    .flatMap((d) => d.p.defaultRoles.map((role) => ({ role, key: d.p.key })));
  let row: { id: string; slug: string; name: string; plan: Plan; created_at: Date; agent_id: string } | undefined;
  try {
    [row] = await sql()<(WsRow & { agent_id: string })[]>`
      with w as (
        insert into one.workspaces (slug, name, created_by) values (${slug}, ${name}, ${owner.id}) returning id, slug, name, plan, created_at),
      r as (
        insert into one.roles (workspace_id, id, name, built_in, permissions)
        select w.id, x.id, x.name, true, array(select jsonb_array_elements_text(x.permissions)) from w,
          jsonb_to_recordset(${sql().json(roles as never)}) as x(id text, name text, permissions jsonb) returning 1),
      a as (
        insert into one.principals (kind, name, workspace_id, created_by, description)
        select 'agent', 'Automations', w.id, ${owner.id}, 'Runs automations and scheduled work for this workspace.' from w returning id),
      m as (
        insert into one.memberships (workspace_id, principal_id, role_id)
        select w.id, ${owner.id}, 'owner' from w union all select w.id, a.id, 'admin' from w, a returning 1),
      st as (
        insert into one.settings (workspace_id, module_id, key, value) select w.id, 'core', 'system_agent_id', to_jsonb(a.id::text) from w, a returning 1),
      wm as (
        insert into one.workspace_modules (workspace_id, module_id, active) select w.id, x, true from w, unnest(${modIds}::text[]) x returning 1),
      g as (
        insert into one.role_default_grants (workspace_id, role_id, key)
        select w.id, x.role, x.key from w, jsonb_to_recordset(${sql().json(grants as never)}) as x(role text, key text) on conflict do nothing returning 1),
      au as (
        insert into one.audit_log (workspace_id, actor_id, module_id, action, target_type, target_id)
        select w.id, ${owner.id}, 'core', 'core.workspace.created', 'workspace', w.id::text from w returning 1)
      select w.*, a.id as agent_id from w, a`;
  } catch (e) {
    if ((e as { code?: string }).code === "23505" && /slug/.test(String((e as { constraint_name?: string }).constraint_name ?? (e as Error).message)))
      throw new WorkspaceError("SLUG_TAKEN", "That address is taken. Try another.");
    throw e;
  }
  const ws = row!;
  tm("rows");
  const activeModules = mods.map((m) => m.id).filter((id) => installedModules().some((im) => im.id === id));
  const workspace: Workspace = { id: ws.id, slug: ws.slug, name: ws.name, plan: ws.plan, activeModules, createdAt: ws.created_at.toISOString() };
  const sys: Actor = { workspace, principal: { id: ws.agent_id, kind: "agent", name: "Automations", email: null, avatarUrl: null, system: true } as Principal, roleId: "admin", permissions: systemPermissions(roles.find((r) => r.id === "admin")!.permissions, allPermissions().map((d) => d.key)) };
  // Bounded lanes, not one per app: an activation hook holds a transaction connection and may need a second one from the
  // pool (ctx.business(), settings), so unbounded fan-out across concurrent sign-ups can hold every pooled
  // connection while each waits for another (staging 2026-11-26: sign-ups hung 60 s under parallel test load).
  const queue = [...mods];
  const lane = async () => {
    for (let mod = queue.shift(); mod; mod = queue.shift()) {
      await mod.onActivate?.(buildContext(sys, mod.id, owner.id));
      tm(`onActivate ${mod.id}`);
      // Audit + the activated event go out after the response (asynchronous for other apps anyway).
      void afterResponse(() => Promise.all([
        auditFor(ws.id, "core", owner.id).log({ action: "core.module.activated", targetType: "module", targetId: mod.id }),
        eventsFor(ws.id, "core", owner.id).publish("core.module.activated", { moduleId: mod.id }),
      ]));
    }
  };
  // A quarter of the pool (2 lanes at the default 8): concurrent sign-ups still leave connections for nested reads.
  await Promise.all(Array.from({ length: Math.max(1, Math.min(mods.length, Math.floor(poolSize() / 4))) }, lane));
  tm("done");
  return workspace;
}

export async function getWorkspaceBySlug(slug: string): Promise<Workspace | null> {
  const [r] = await sql()<WsRow[]>`select id, slug, name, plan, created_at from one.workspaces where slug = ${slug}`;
  return r ? toWorkspace(r) : null;
}

export async function workspacesFor(principalId: string): Promise<{ slug: string; name: string; roleId: string }[]> {
  return sql()<{ slug: string; name: string; roleId: string }[]>`
    select w.slug, w.name, m.role_id as "roleId" from one.memberships m join one.workspaces w on w.id = m.workspace_id
    where m.principal_id = ${principalId} order by w.created_at`;
}

/** Resolve (workspace slug, principal) to an Actor, or null when not a member. */
export async function actorFor(slug: string, principalId: string): Promise<Actor | null> {
  return (await actorWhere(slug, sql()`m.principal_id = ${principalId}`))?.actor ?? null;
}

/**
 * Session token hash + slug -> Actor and its user in ONE query (the session lookup folded in): every page and action
 * resolves both, and each query is a round trip away on staging. null = no valid session or not a member.
 */
export async function actorForSession(slug: string, tokenHash: string): Promise<{ actor: Actor; isPlatformAdmin: boolean } | null> {
  const r = await actorWhere(slug, sql()`m.principal_id = (select s.principal_id from one.sessions s where s.token_hash = ${tokenHash} and s.expires_at > now())`);
  return r && r.actor.principal.kind === "user" ? r : null;
}

async function actorWhere(slug: string, who: ReturnType<ReturnType<typeof sql>>): Promise<{ actor: Actor; isPlatformAdmin: boolean } | null> {
  const [r] = await sql()<(WsRow & { role_id: string; permissions: string[]; kind: "user" | "agent"; pname: string; email: string | null; avatar_url: string | null; is_system: boolean; is_platform_admin: boolean; active_modules: string[]; pid: string; allowed_modules: string[] | null; paused: boolean })[]>`
    select w.id, w.slug, w.name, w.plan, w.created_at, m.role_id, r.permissions, p.id as pid, p.kind, p.name as pname, p.email, p.avatar_url, p.is_platform_admin,
      ap.allowed_modules, (ap.paused_at is not null) as paused,
      array(select wm.module_id from one.workspace_modules wm where wm.workspace_id = w.id and wm.active) as active_modules,
      exists (select 1 from one.settings s where s.workspace_id = w.id and s.module_id = 'core' and s.key = 'system_agent_id' and (s.value #>> '{}') = p.id::text) as is_system
    from one.workspaces w
    join one.memberships m on m.workspace_id = w.id and ${who}
    join one.roles r on r.workspace_id = w.id and r.id = m.role_id
    join one.principals p on p.id = m.principal_id
    left join one.agent_profiles ap on ap.agent_id = p.id and ap.workspace_id = w.id
    where w.slug = ${slug}`;
  if (!r) return null;
  const allKeys = allPermissions().map((d) => d.key);
  const installed = new Set(installedModules().map((m) => m.id));
  return {
    isPlatformAdmin: r.is_platform_admin,
    actor: {
      workspace: { id: r.id, slug: r.slug, name: r.name, plan: r.plan, activeModules: r.active_modules.filter((m) => installed.has(m)), createdAt: r.created_at.toISOString() },
      principal: { id: r.pid, kind: r.kind, name: r.pname, email: r.email, avatarUrl: r.avatar_url, ...(r.is_system ? { system: true } : {}), ...(r.paused && !r.is_system ? { paused: true } : {}) },
      roleId: r.role_id,
      ...(r.kind === "agent" && !r.is_system && r.allowed_modules ? { allowedModules: r.allowed_modules } : {}),
      permissions: r.is_system ? systemPermissions(r.permissions, allKeys) : r.kind === "agent" ? narrowToModules(r.permissions, allKeys, r.allowed_modules) : r.permissions,
    },
  };
}

/** The workspace's system agent, used for event handlers / jobs with no human actor. */
export async function systemActor(workspaceId: string): Promise<Actor> {
  const [r] = await sql()<{ slug: string; id: string }[]>`
    select w.slug, (s.value #>> '{}') as id from one.workspaces w
    join one.settings s on s.workspace_id = w.id and s.module_id = 'core' and s.key = 'system_agent_id' where w.id = ${workspaceId}`;
  const a = r ? await actorFor(r.slug, r.id) : null;
  if (!a) throw new Error(`No system agent for workspace ${workspaceId}`);
  return a;
}

/**
 * Give built-in roles each default permission of their active modules exactly once (tracked in
 * one.role_default_grants), so new permissions in later module versions reach existing workspaces while keys an
 * admin removed stay removed. Runs on activation and on every cron tick.
 */
export async function syncDefaultGrants(workspaceId?: string): Promise<number> {
  const defs = [...CORE_PERMISSIONS.map((p) => ({ module: "core", p })), ...installedModules().flatMap((m) => m.permissions.map((p) => ({ module: m.id, p })))];
  const rows: { module: string; role: string; key: string }[] = [];
  for (const d of defs) for (const role of d.p.defaultRoles) rows.push({ module: d.module, role, key: d.p.key });
  if (!rows.length) return 0;
  const added = await sql()<{ n: number }[]>`
    with defs as (select * from jsonb_to_recordset(${sql().json(rows as never)}) as x(module text, role text, key text)),
    todo as (
      select r.workspace_id, r.id as role_id, d.key from one.roles r
      join defs d on d.role = r.id
      where r.built_in and (${workspaceId ?? null}::uuid is null or r.workspace_id = ${workspaceId ?? null}::uuid)
        and (d.module = 'core' or exists (select 1 from one.workspace_modules wm where wm.workspace_id = r.workspace_id and wm.module_id = d.module and wm.active))
        and not exists (select 1 from one.role_default_grants g where g.workspace_id = r.workspace_id and g.role_id = r.id and g.key = d.key)),
    ins as (insert into one.role_default_grants (workspace_id, role_id, key) select workspace_id, role_id, key from todo on conflict do nothing returning workspace_id, role_id, key),
    upd as (update one.roles r set permissions = (select array_agg(distinct x) from unnest(r.permissions || (select array_agg(i.key) from ins i where i.workspace_id = r.workspace_id and i.role_id = r.id)) x)
      where exists (select 1 from ins i where i.workspace_id = r.workspace_id and i.role_id = r.id) returning 1)
    select (select count(*)::int from ins) as n`;
  return added[0]?.n ?? 0;
}

/** Every permission in `perms` must already be held by the actor (no granting what you don't have). */
function assertWithin(actor: Actor, perms: string[]) {
  const extra = perms.filter((p) => !hasPermission(actor.permissions, p));
  if (extra.length) throw new WorkspaceError("FORBIDDEN", `You can't grant permissions you don't have (${extra.slice(0, 3).join(", ")}).`);
}

async function rolePermissions(ws: string, roleId: string): Promise<string[] | null> {
  const [r] = await sql()<{ permissions: string[] }[]>`select permissions from one.roles where workspace_id = ${ws} and id = ${roleId}`;
  return r?.permissions ?? null;
}

export async function systemAgentId(ws: string): Promise<string | null> {
  const [r] = await sql()<{ id: string }[]>`select (value #>> '{}') as id from one.settings where workspace_id = ${ws} and module_id = 'core' and key = 'system_agent_id'`;
  return r?.id ?? null;
}

/** Guards for changing someone else's membership. */
async function assertCanTouchMember(actor: Actor, principalId: string) {
  if (principalId === (await systemAgentId(actor.workspace.id))) throw new WorkspaceError("FORBIDDEN", "The Automations agent can't be changed or removed.");
  const [m] = await sql()<{ role_id: string }[]>`select role_id from one.memberships where workspace_id = ${actor.workspace.id} and principal_id = ${principalId}`;
  if (!m) throw new WorkspaceError("NOT_FOUND", "Not a member.");
  if (m.role_id === "owner" && actor.roleId !== "owner") throw new WorkspaceError("FORBIDDEN", "Only owners can change owners.");
}

function assertCan(actor: Actor, perm: string) {
  if (!hasPermission(actor.permissions, perm))
    throw new WorkspaceError("FORBIDDEN", "You don't have permission to do that.");
}

/* ───────── modules on/off ───────── */
export async function setModuleActive(actor: Actor, moduleId: string, active: boolean): Promise<void> {
  assertCan(actor, "core.modules.manage");
  const mod = getModule(moduleId);
  if (!mod) throw new WorkspaceError("NOT_FOUND", "Unknown app.");
  const ws = actor.workspace;
  await sql()`insert into one.workspace_modules (workspace_id, module_id, active) values (${ws.id}, ${moduleId}, ${active})
    on conflict (workspace_id, module_id) do update set active = excluded.active, changed_at = now()`;
  if (active) await syncDefaultGrants(ws.id);
  const sys = await systemActor(ws.id);
  const fresh = { ...sys, workspace: { ...sys.workspace, activeModules: await activeModuleIds(ws.id) } };
  const ctx = buildContext(fresh, moduleId, actor.principal.id);
  if (active) await mod.onActivate?.(ctx);
  else await mod.onDeactivate?.(ctx);
  if (active) await releaseHeldEvents(ws.id, moduleId);
  await auditFor(ws.id, "core", actor.principal.id).log({ action: active ? "core.module.activated" : "core.module.deactivated", targetType: "module", targetId: moduleId });
  await eventsFor(ws.id, "core", actor.principal.id).publish(active ? "core.module.activated" : "core.module.deactivated", { moduleId });
}

/**
 * Demo data hook (ModuleManifest.seedDemo in contract v1). Runs as the Automations agent, once per seed call,
 * for every active module; must be idempotent. Failures are collected, not thrown, so one module can't block the demo.
 */
export type SeedDemoHook = (ctx: ModuleContext) => Promise<void>;
export async function seedDemoModules(workspaceId: string): Promise<{ module: string; ok: boolean; error?: string }[]> {
  const sys = await systemActor(workspaceId);
  const out: { module: string; ok: boolean; error?: string }[] = [];
  for (const id of sys.workspace.activeModules) {
    const hook: SeedDemoHook | undefined = getModule(id)?.seedDemo;
    if (typeof hook !== "function") continue;
    try { await hook(buildContext(sys, id, null)); out.push({ module: id, ok: true }); }
    catch (e) { out.push({ module: id, ok: false, error: e instanceof Error ? e.message : String(e) }); }
  }
  return out;
}

/* ───────── members + invites ───────── */
export async function createInvite(actor: Actor, emailRaw: string, roleId: string): Promise<{ token: string; link: string }> {
  assertCan(actor, "core.members.manage");
  const email = normalizeEmail(emailRaw);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new WorkspaceError("INVALID", "Enter a valid email.");
  if (roleId === "owner" && actor.roleId !== "owner") throw new WorkspaceError("FORBIDDEN", "Only owners can invite owners.");
  const perms = await rolePermissions(actor.workspace.id, roleId);
  if (!perms) throw new WorkspaceError("INVALID", "Unknown role.");
  if (roleId !== "owner") assertWithin(actor, perms);
  if (actor.principal.kind === "user" && !(await isEmailVerified(actor.principal.id)))
    throw new WorkspaceError("UNVERIFIED", "Confirm your email before inviting people.");
  if (!(await rateLimit(`invite:${actor.workspace.id}`, 50, 86400))) throw new WorkspaceError("FORBIDDEN", "Invite limit reached for today.");
  if (!(await rateLimit(`invite:by:${actor.principal.id}`, LIMITS.invitePerInviterDay, 86400))) throw new WorkspaceError("FORBIDDEN", "Invite limit reached for today.");
  if (!(await rateLimit(`invite:to:${inboxKey(email)}`, LIMITS.invitePerRecipientDay, 86400))) throw new WorkspaceError("FORBIDDEN", "This address has had several invites today. Try again tomorrow.");
  const token = randomToken();
  await sql()`insert into one.invites (workspace_id, email, role_id, token_hash, invited_by, expires_at)
    values (${actor.workspace.id}, ${email}, ${roleId}, ${sha256(token)}, ${actor.principal.id}, now() + interval '14 days')`;
  const link = `${config.appUrl()}/invite/${token}`;
  await sendSystemEmail({
    to: [email],
    subject: `${actor.principal.name} invited you to ${actor.workspace.name}`,
    text: `${actor.principal.name} invited you to join ${actor.workspace.name} on One.\n\nAccept: ${link}\n\nThe invite expires in 14 days.`,
  });
  await auditFor(actor.workspace.id, "core", actor.principal.id).log({ action: "core.invite.created", targetType: "invite", data: { email, roleId } });
  return { token, link };
}

export async function inviteInfo(token: string) {
  const [r] = await sql()<{ id: string; email: string; role_id: string; ws_name: string; slug: string; inviter: string | null }[]>`
    select i.id, i.email, i.role_id, w.name as ws_name, w.slug, p.name as inviter
    from one.invites i join one.workspaces w on w.id = i.workspace_id left join one.principals p on p.id = i.invited_by
    where i.token_hash = ${sha256(token)} and i.accepted_at is null and i.expires_at > now()`;
  return r ?? null;
}

export async function acceptInvite(token: string, principal: Principal): Promise<string> {
  const slug = await privilegedTx(async (tx) => {
    const [i] = await tx<{ id: string; workspace_id: string; role_id: string; slug: string }[]>`
      update one.invites i set accepted_at = now() from one.workspaces w
      where i.token_hash = ${sha256(token)} and i.accepted_at is null and i.expires_at > now() and w.id = i.workspace_id
        and lower(i.email) = ${normalizeEmail(principal.email ?? "")}
      returning i.id, i.workspace_id, i.role_id, w.slug`;
    if (!i) throw new WorkspaceError("NOT_FOUND", "This invite is invalid, expired, or was sent to a different email address.");
    // Accepting is NOT proof of the inbox for an unverified password account: the inviter also sees the link, so a
    // stranger who registered this address with a password could verify it that way.
    // Only accounts without a password (created from the invite itself) are marked verified here; others verify by email.
    await tx`update one.principals set email_verified_at = coalesce(email_verified_at, now()) where id = ${principal.id} and password_hash is null`;
    await tx`insert into one.memberships (workspace_id, principal_id, role_id) values (${i.workspace_id}, ${principal.id}, ${i.role_id})
      on conflict (workspace_id, principal_id) do nothing`;
    return { slug: i.slug, ws: i.workspace_id, role: i.role_id };
  });
  await auditFor(slug.ws, "core", principal.id).log({ action: "core.member.joined", targetType: "principal", targetId: principal.id });
  await eventsFor(slug.ws, "core", principal.id).publish("core.member.joined", { principalId: principal.id, roleId: slug.role });
  return slug.slug;
}

export async function pendingInvites(workspaceId: string) {
  return sql()<{ id: string; email: string; role_id: string; expires_at: Date }[]>`
    select id, email, role_id, expires_at from one.invites where workspace_id = ${workspaceId} and accepted_at is null and expires_at > now() order by created_at desc`;
}

export async function revokeInvite(actor: Actor, inviteId: string) {
  assertCan(actor, "core.members.manage");
  await sql()`delete from one.invites where id = ${inviteId} and workspace_id = ${actor.workspace.id}`;
}

export async function setMemberRole(actor: Actor, principalId: string, roleId: string) {
  assertCan(actor, "core.members.manage");
  if (roleId === "owner" && actor.roleId !== "owner") throw new WorkspaceError("FORBIDDEN", "Only owners can make owners.");
  await assertCanTouchMember(actor, principalId);
  const [target] = await sql()<{ kind: string }[]>`select kind from one.principals where id = ${principalId}`;
  if (roleId === "owner" && target?.kind === "agent") throw new WorkspaceError("FORBIDDEN", "Agents cannot be owners.");
  const perms = await rolePermissions(actor.workspace.id, roleId);
  if (!perms) throw new WorkspaceError("INVALID", "Unknown role.");
  if (roleId !== "owner") assertWithin(actor, perms);
  await guardLastOwner(actor.workspace.id, principalId, roleId);
  await sql()`update one.memberships set role_id = ${roleId} where workspace_id = ${actor.workspace.id} and principal_id = ${principalId}`;
  await auditFor(actor.workspace.id, "core", actor.principal.id).log({ action: "core.member.role_changed", targetType: "principal", targetId: principalId, data: { roleId } });
}

export async function removeMember(actor: Actor, principalId: string) {
  if (principalId !== actor.principal.id) {
    assertCan(actor, "core.members.manage");
    await assertCanTouchMember(actor, principalId);
  }
  await guardLastOwner(actor.workspace.id, principalId, null);
  await sql()`delete from one.memberships where workspace_id = ${actor.workspace.id} and principal_id = ${principalId}`;
  await auditFor(actor.workspace.id, "core", actor.principal.id).log({ action: "core.member.removed", targetType: "principal", targetId: principalId });
  await eventsFor(actor.workspace.id, "core", actor.principal.id).publish("core.member.removed", { principalId });
}

async function guardLastOwner(ws: string, principalId: string, newRole: string | null) {
  if (newRole === "owner") return;
  const [r] = await sql()<{ is_owner: boolean; owners: number }[]>`
    select bool_or(principal_id = ${principalId} and role_id = 'owner') as is_owner, count(*) filter (where role_id = 'owner')::int as owners
    from one.memberships where workspace_id = ${ws}`;
  if (r?.is_owner && r.owners <= 1) throw new WorkspaceError("LAST_OWNER", "A workspace needs at least one owner.");
}

/* ───────── roles ───────── */
export async function rolesOf(ws: string): Promise<Role[]> {
  const rows = await sql()<{ id: string; name: string; built_in: boolean; permissions: string[] }[]>`
    select id, name, built_in, permissions from one.roles where workspace_id = ${ws}
    order by case id when 'owner' then 0 when 'admin' then 1 when 'member' then 2 when 'guest' then 3 else 4 end, name`;
  return rows.map((r) => ({ id: r.id, name: r.name, builtIn: r.built_in, permissions: r.permissions }));
}

export async function saveRole(actor: Actor, input: { id?: string; name: string; permissions: string[] }) {
  assertCan(actor, "core.roles.manage");
  if (input.id === "owner") throw new WorkspaceError("FORBIDDEN", "The owner role always has every permission.");
  assertWithin(actor, input.permissions);
  if (input.id && input.id === actor.roleId && actor.roleId !== "owner") throw new WorkspaceError("FORBIDDEN", "You can't edit your own role.");
  const id = input.id || slugify(input.name).slice(0, 24);
  await sql()`insert into one.roles (workspace_id, id, name, built_in, permissions) values (${actor.workspace.id}, ${id}, ${input.name}, false, ${input.permissions})
    on conflict (workspace_id, id) do update set permissions = excluded.permissions, name = case when one.roles.built_in then one.roles.name else excluded.name end`;
  await auditFor(actor.workspace.id, "core", actor.principal.id).log({ action: "core.role.saved", targetType: "role", targetId: id, data: { permissions: input.permissions } });
  return id;
}

/* ───────── workspace settings ───────── */
export async function renameWorkspace(actor: Actor, name: string) {
  assertCan(actor, "core.workspace.manage");
  if (!name.trim()) throw new WorkspaceError("INVALID", "Name can't be empty.");
  await sql()`update one.workspaces set name = ${name.trim()} where id = ${actor.workspace.id}`;
}

/** Platform-admin only (hosted tier): open/close the AI gate for a workspace. */
export async function setAIEnabled(platformAdmin: { isPlatformAdmin: boolean; id: string }, workspaceId: string, on: boolean) {
  if (!platformAdmin.isPlatformAdmin) throw new WorkspaceError("FORBIDDEN", "Only platform admins can change plans.");
  await sql()`update one.workspaces set ai_enabled = ${on} where id = ${workspaceId}`;
  await auditFor(workspaceId, "core", platformAdmin.id).log({ action: on ? "core.ai.enabled" : "core.ai.disabled" });
}

/* ───────── agents ───────── */
export async function createAgent(actor: Actor, input: { name: string; description: string; roleId: string }): Promise<{ agent: Principal; token: string }> {
  assertCan(actor, "core.agents.manage");
  if (input.roleId === "owner") throw new WorkspaceError("FORBIDDEN", "Agents cannot be owners.");
  const perms = await rolePermissions(actor.workspace.id, input.roleId);
  if (!perms) throw new WorkspaceError("INVALID", "Unknown role.");
  assertWithin(actor, perms);
  const [row] = await sql()<{ id: string; kind: "agent"; name: string; email: null; avatar_url: null; is_platform_admin: boolean }[]>`
    insert into one.principals (kind, name, workspace_id, created_by, description)
    values ('agent', ${input.name.trim() || "Assistant"}, ${actor.workspace.id}, ${actor.principal.id}, ${input.description})
    returning id, kind, name, email, avatar_url, is_platform_admin`;
  await sql()`insert into one.memberships (workspace_id, principal_id, role_id) values (${actor.workspace.id}, ${row!.id}, ${input.roleId})`;
  const token = await createAgentToken(actor.workspace.id, row!.id);
  await auditFor(actor.workspace.id, "core", actor.principal.id).log({ action: "core.agent.created", targetType: "principal", targetId: row!.id });
  await eventsFor(actor.workspace.id, "core", actor.principal.id).publish("core.agent.created", { agentId: row!.id });
  return { agent: toPrincipal(row!), token };
}

export async function agentsOf(ws: string) {
  return sql()<{ id: string; name: string; description: string; role_id: string; created_at: Date; tokens: number }[]>`
    select p.id, p.name, p.description, m.role_id, p.created_at,
      (select count(*)::int from one.agent_tokens t where t.agent_id = p.id and t.revoked_at is null) as tokens
    from one.principals p join one.memberships m on m.principal_id = p.id and m.workspace_id = ${ws}
    where p.kind = 'agent' and p.workspace_id = ${ws} order by p.created_at`;
}

export async function auditTrail(ws: string, limit = 100) {
  return sql()<{ id: string; at: Date; action: string; module_id: string; target_type: string | null; target_id: string | null; actor: string | null; actor_kind: string | null; doc_title: string | null; doc_url: string | null; doc_permission: string | null; doc_visible_to: string[] | null }[]>`
    select a.id::text, a.at, a.action, a.module_id, a.target_type, a.target_id, p.name as actor, p.kind as actor_kind,
      d.title as doc_title, d.url as doc_url, d.permission as doc_permission, d.visible_to::text[] as doc_visible_to
    from one.audit_log a left join one.principals p on p.id = a.actor_id
    left join lateral (select title, url, permission, visible_to from one.search_documents sd where sd.workspace_id = a.workspace_id and sd.module_id = a.module_id and sd.doc_id = a.target_id::text limit 1) d on true
    where a.workspace_id = ${ws} order by a.at desc limit ${limit}`;
}

export const listInstalledModules = () => installedModules().map((m) => ({ id: m.id, name: m.name, description: m.description, icon: m.icon }));
