import "server-only";
import type { ModuleContext, PermissionKey, Principal, Workspace, AgentTool, RecordTypeInfo, RecordUpsertResult } from "@one/contract";
import { AgentPausedError, ModuleInactiveError, PermissionDeniedError } from "@one/contract";
import { agentContext } from "./agents";
import { getModule as _gm, installedModules } from "./registry";
import { tokensFor } from "./tokens";
import { safeHttp } from "./http";
import { tenantTx } from "./db";
import { config } from "./env";
import { hasPermission } from "./perm";
import { rateLimit } from "./ratelimit";
import {
  businessProfile, aiFor, auditFor, eventsFor, filesFor, jobsFor, membersOf, realtimeFor, searchFor, sendNotification, settingsFor,
} from "./services";
import { integrationsFor } from "./integrations";
import { telegramStatus, setTelegramToken } from "./admin";
import { registerTelegramWebhook } from "./integrations/telegram";
import { connectionsFor } from "./connections";
import { recordSource } from "./record-source";

export interface Actor {
  workspace: Workspace;
  principal: Principal;
  roleId: string;
  permissions: string[];
  /** Upper bound on permissions (tool runs on behalf of a user): effective = permissions AND ceiling. */
  ceiling?: string[];
  /** Anonymous public-route visitor (no permissions until elevate). */
  publicVisitor?: boolean;
  /** v1.2.1: agents only; apps it may use (null/absent = all). Permissions are already narrowed to these. */
  allowedModules?: string[] | null;
}

/** 1.3.8: bot token management for the Integrations catalogue card (was Settings > Integrations, owner 2026-11-29). */
function withTelegramAdmin(i: ModuleContext["integrations"], actor: Actor, can: (p: PermissionKey) => boolean): ModuleContext["integrations"] {
  const person = actor.principal.kind === "user";
  return {
    ...i,
    telegram: {
      ...i.telegram,
      async status() {
        const s = await telegramStatus(actor);
        return { ...s, canEdit: person && can("core.settings.manage") };
      },
      async setToken(token) {
        if (!person || !can("core.settings.manage")) throw new PermissionDeniedError("core.settings.manage");
        const { botUsername, previousToken } = await setTelegramToken(actor, token);
        const r = await registerTelegramWebhook(actor.workspace.id, previousToken);
        return r.ok ? { botUsername } : { botUsername, warning: r.error ?? "Telegram could not be reached." };
      },
    },
  };
}

/** Build the runtime context a module receives. Everything is bound to (workspace, principal, module). */
export function buildContext(actor: Actor, moduleId: string, triggeredBy: string | null = actor.principal.id, depth = 0): ModuleContext {
  const { workspace: ws, principal } = actor;
  const can = (p: PermissionKey) => hasPermission(actor.permissions, p) && (!actor.ceiling || hasPermission(actor.ceiling, p));
  const ai = aiFor(ws.id, moduleId, principal.id);
  const recordType = (ref: string, need: "read" | "write") => {
    const dot = ref.indexOf(".");
    const mod = _gm(ref.slice(0, dot));
    const def = mod?.records?.[ref.slice(dot + 1)];
    if (!mod || !def) throw new Error(`Unknown record type "${ref}"`);
    if (!ws.activeModules.includes(mod.id)) throw new ModuleInactiveError(mod.id);
    if (actor.allowedModules && mod.id !== moduleId && !actor.allowedModules.includes(mod.id)) throw new PermissionDeniedError(def.permissions[need]);
    if (!can(def.permissions[need])) throw new PermissionDeniedError(def.permissions[need]);
    if (depth > 4) throw new Error("Module call depth exceeded");
    return { mod, def };
  };
  const ctx: ModuleContext = {
    moduleId,
    workspace: ws,
    principal,
    triggeredBy,
    roleId: actor.roleId,
    can,
    requirePermission(p) {
      if (!can(p)) throw new PermissionDeniedError(p);
    },
    db: { tx: (fn) => tenantTx(ws.id, principal.id, fn) },
    events: eventsFor(ws.id, moduleId, triggeredBy),
    realtime: realtimeFor(ws.id, moduleId),
    notify: (input) => sendNotification(ws, moduleId, input),
    jobs: jobsFor(ws.id, moduleId, triggeredBy),
    files: filesFor(ws, moduleId, principal.id),
    search: searchFor(ws.id, moduleId, principal.id, can),
    settings: settingsFor(ws.id, moduleId),
    audit: auditFor(ws.id, moduleId, principal.id),
    ai,
    integrations: withTelegramAdmin(integrationsFor(ws.id, moduleId, settingsFor(ws.id, "core"), ai, principal.kind === "user" ? principal.id : null), actor, can),
    members: () => membersOf(ws.id, { emails: can("core.members.contact") }),
    rateLimit: (key, max, windowSeconds) => rateLimit(`m:${ws.id}:${moduleId}:${key}`, max, windowSeconds),
    modules: {
      isActive: (id) => ws.activeModules.includes(id),
      async resolveEntity(ref) {
        const mod = _gm(ref.module);
        if (!mod || !ws.activeModules.includes(mod.id)) return { found: false, reason: "module_off" };
        if (actor.allowedModules && mod.id !== moduleId && !actor.allowedModules.includes(mod.id)) return { found: false, reason: "no_access" };
        const resolver = mod.entities?.[ref.entity];
        if (!resolver) return { found: false, reason: "not_found" };
        try {
          const card = await resolver(ref.id, buildContext(actor, mod.id, triggeredBy, depth + 1));
          return card ? { found: true, card } : { found: false, reason: "not_found" };
        } catch (e) {
          if (e instanceof PermissionDeniedError) return { found: false, reason: "no_access" };
          throw e;
        }
      },
      async call(name, input) {
        const [target, fn] = [name.slice(0, name.indexOf(".")), name.slice(name.indexOf(".") + 1)];
        const mod = _gm(target);
        const f = mod?.exports?.[fn];
        if (!mod || !f) throw new Error(`Unknown module call "${name}"`);
        if (!ws.activeModules.includes(mod.id)) throw new ModuleInactiveError(mod.id);
        if (actor.allowedModules && mod.id !== moduleId && !actor.allowedModules.includes(mod.id)) throw new PermissionDeniedError(`${mod.id}.*` as PermissionKey);
        if (depth > 4) throw new Error("Module call depth exceeded");
        return f(input as never, buildContext(actor, mod.id, triggeredBy, depth + 1)) as never;
      },
    },
    tokens: tokensFor(ws.id, moduleId, config.secretKey()),
    http: safeHttp,
    business: () => businessProfile(ws),
    agents: { context: (agentId) => agentContext(ws, agentId) },
    // v1.3.0/1.3.1 (W5): credential vault, scoped to workspace + module (connections.ts).
    connections: connectionsFor(ws.id, moduleId, principal.id, can, async () => {
      if (actor.publicVisitor) return false;
      const { systemAgentId } = await import("./workspaces");
      return principal.id === (await systemAgentId(ws.id));
    }, !!actor.publicVisitor),
    records: {
      async types() {
        const out: RecordTypeInfo[] = [];
        for (const m of installedModules()) {
          if (!ws.activeModules.includes(m.id) || !m.records) continue;
          if (actor.allowedModules && m.id !== moduleId && !actor.allowedModules.includes(m.id)) continue;
          for (const [type, d] of Object.entries(m.records)) {
            if (!can(d.permissions.read)) continue;
            out.push({ ref: `${m.id}.${type}`, module: m.id, type, label: d.label, pluralLabel: d.pluralLabel, fields: d.fields,
              canImport: !!d.upsert && can(d.permissions.write), canExport: !!d.list && can(d.permissions.export ?? d.permissions.read),
              ...(d.importOptions ? { importOptions: d.importOptions } : {}), ...(d.matchKeys ? { matchKeys: d.matchKeys } : {}),
              ...(d.dependsOn ? { dependsOn: d.dependsOn } : {}), ...(d.batchSize ? { batchSize: d.batchSize } : {}) });
          }
        }
        return out;
      },
      async upsert(ref, input) {
        const { mod, def } = recordType(ref, "write");
        if (!def.upsert) throw new Error(`${ref} cannot be imported`);
        const size = Math.max(1, def.batchSize ?? 200);
        const c = buildContext(actor, mod.id, triggeredBy, depth + 1);
        const results: RecordUpsertResult["results"] = [];
        const source = { provider: String(input.source?.provider ?? "import"), kind: input.source?.kind === "sync" ? "sync" as const : "import" as const, connectionId: input.source?.connectionId ?? null };
        for (let i = 0; i < input.rows.length; i += size)
          results.push(...(await recordSource.run(source, () => def.upsert!({ ...input, rows: input.rows.slice(i, i + size) }, c))).results);
        return { results };
      },
      async list(ref, input) {
        const { mod, def } = recordType(ref, "read");
        if (!def.list) throw new Error(`${ref} cannot be exported`);
        if (def.permissions.export && !can(def.permissions.export)) throw new PermissionDeniedError(def.permissions.export);
        return def.list(input, buildContext(actor, mod.id, triggeredBy, depth + 1));
      },
      async removeImported(ref, input) {
        const { mod, def } = recordType(ref, "write");
        if (!def.removeImported) throw new Error(`${ref} does not support removing imported records`);
        return def.removeImported(input, buildContext(actor, mod.id, triggeredBy, depth + 1));
      },
    },
    tools: {
      list: () => activeTools(ws).filter((t) => can(t.permission)),
      async run(toolId, input, opts) {
        const tool = activeTools(ws).find((t) => t.id === toolId);
        if (!tool) throw new Error(`Unknown or inactive tool "${toolId}"`);
        if (principal.paused) throw new AgentPausedError(principal.id, principal.name);
        if (!can(tool.permission)) throw new PermissionDeniedError(tool.permission);
        let ceiling = actor.ceiling;
        if (opts?.onBehalfOf) {
          const { actorFor } = await import("./workspaces");
          const user = await actorFor(ws.slug, opts.onBehalfOf);
          if (!user || !hasPermission(user.permissions, tool.permission)) throw new PermissionDeniedError(tool.permission);
          ceiling = intersectCeiling(actor.ceiling, user.permissions);
        }
        const owner = tool.id.slice(0, tool.id.indexOf("."));
        const out = await tool.run(input, buildContext({ ...actor, ceiling }, owner, opts?.onBehalfOf ?? triggeredBy, depth + 1));
        await auditFor(ws.id, owner, principal.id).log({ action: "core.tool.ran", targetType: "tool", targetId: tool.id, data: { onBehalfOf: opts?.onBehalfOf ?? null } });
        return out;
      },
    },
    async as(principalId) {
      const { actorFor, systemAgentId } = await import("./workspaces");
      const isSystem = !actor.publicVisitor && principal.id === (await systemAgentId(ws.id));
      if (!isSystem && !can("core.agents.manage")) throw new PermissionDeniedError("core.agents.manage");
      const target = await actorFor(ws.slug, principalId);
      if (!target || target.principal.kind !== "agent") throw new Error("Only agent principals of this workspace can be assumed");
      if (!isSystem) {
        if (principalId === (await systemAgentId(ws.id))) throw new PermissionDeniedError("core.agents.manage");
        const extra = target.permissions.find((p) => !hasPermission(actor.permissions, p));
        if (extra) throw new PermissionDeniedError(extra as PermissionKey);
      }
      return buildContext({ ...target, ceiling: actor.ceiling }, moduleId, triggeredBy, depth + 1);
    },
    async elevate(reason) {
      const { systemActor, systemAgentId } = await import("./workspaces");
      const isSystem = !actor.publicVisitor && principal.id === (await systemAgentId(ws.id));
      if (!actor.publicVisitor && !isSystem) throw new PermissionDeniedError("core.system.elevate" as PermissionKey);
      if (actor.publicVisitor) await auditFor(ws.id, moduleId, null).log({ action: "core.context.elevated", data: { reason: String(reason).slice(0, 200) } });
      return buildContext(await systemActor(ws.id), moduleId, triggeredBy, depth + 1);
    },
    href: (...segments) => `/w/${ws.slug}/${moduleId}${segments.length ? "/" + segments.map(encodeURIComponent).join("/") : ""}`,
    // Hosted marketing sites live on their own domain when ONE_SITES_HOST is set, so their links point there.
    publicHref: (...segments) => `${moduleId === "marketing" && segments[0] === "s" && process.env.ONE_SITES_HOST ? `https://${process.env.ONE_SITES_HOST}` : config.appUrl()}/p/${ws.slug}/${moduleId}${segments.length ? "/" + segments.map(encodeURIComponent).join("/") : ""}`,
  };
  return ctx;
}

function activeTools(ws: Workspace): AgentTool[] {
  return [...CORE_TOOLS, ...installedModules().filter((m) => ws.activeModules.includes(m.id)).flatMap((m) => m.tools ?? [])];
}

/** Core's own agent tools (v1.3.0): an AI teammate with the permission can answer "what is our biggest bottleneck?". */
const CORE_TOOLS: AgentTool[] = [
  {
    id: "core.business_health",
    description: "Business health for this workspace this week compared with a usual week: Output (work getting done), Coordination (work going in circles), Leaks (customers, revenue or follow-ups slipping away), the biggest bottleneck right now and the records causing it.",
    inputSchema: { type: "object", properties: { fresh: { type: "boolean", description: "Recompute instead of using the last 5 minutes' result." } }, additionalProperties: false },
    permission: "core.health.view",
    destructive: false,
    async run(input, c) {
      const { workspaceHealth, healthSummaryText } = await import("./health/server");
      const h = await workspaceHealth(c.workspace, { fresh: !!(input as { fresh?: boolean } | null)?.fresh });
      return { summary: healthSummaryText(h), bottleneck: h.bottleneck?.sentence ?? null, cards: h.cards.map((x) => ({ label: x.label, value: x.valueText, status: x.status, trend: x.trend })), causing: h.drill.slice(0, 20).map((d) => ({ type: d.typeLabel, title: d.title, state: d.state, owner: d.owner, link: d.href })) };
    },
  },
];

/** Ceiling for a tool run on behalf of a user: their permissions, further capped by any existing ceiling. */
function intersectCeiling(existing: string[] | undefined, user: string[]): string[] {
  if (!existing) return user;
  return user.filter((p) => hasPermission(existing, p)).concat(existing.filter((p) => hasPermission(user, p)));
}
