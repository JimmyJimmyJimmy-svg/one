import "server-only";
import { cookies, headers } from "next/headers";
import { redirect, notFound } from "next/navigation";
import { after } from "next/server";
import { cache } from "react";
import type { ModuleContext, Principal } from "@one/contract";
import { SESSION_COOKIE, SESSION_DAYS, createSession, destroySession, principalForAgentToken, principalForSession } from "./auth";
import { actorFor, actorForSession, getWorkspaceBySlug, systemActor } from "./workspaces";
import { sha256 } from "./crypto";
import { buildContext, type Actor } from "./context";
import { getModule } from "./registry";
import { setJobKicker, setDeferrer } from "./services";
import { runDueJobs } from "./runner";
import { outsideTx } from "./db";
import { coalescing } from "./coalesce";

setDeferrer((fn) => {
  try { after(() => outsideTx(fn)); return true; } catch { return false; } // outside a request scope: run inline
});

// One kicker run per process at a time (coalescing): each published event used to start its own runner after the
// response, so a burst of events ran that many runners at once and could fill the DB pool (2026-11-30 deadlock).
// Calls during a run are served by one follow-up run sized to them (3 jobs per call, up to 100), in pool/4 lanes,
// claiming for at most 25 s (started jobs finish inside the function's time; the rest waits for the cron sweep).
const kick = coalescing((calls) => runDueJobs(Math.min(3 * calls, 100), undefined, { cron: false, lanes: "pool", deadlineMs: 25_000 }));

setJobKicker(() => {
  try {
    // Only work a person is waiting for; recurring cron ticks are left to the cron sweep.
    after(() => outsideTx(kick));
  } catch {
    /* outside a request scope: the cron sweep handles it */
  }
});

export type SessionUser = Principal & { isPlatformAdmin: boolean };

/**
 * Per-request memo of the session lookup (layout, page and metadata each ask; the DB is a round trip away). Keyed by
 * the token, so signing in or out within a request can't return a stale user.
 */
const sessionPrincipal = cache((token: string | undefined) => principalForSession(token));

// Not memoized: a server action that changes apps or roles is followed by a render in the same request.
const sessionActor = (slug: string, token: string) => actorForSession(slug, sha256(token));

export async function currentUser(): Promise<SessionUser | null> {
  const jar = await cookies();
  const p = await sessionPrincipal(jar.get(SESSION_COOKIE)?.value);
  return p && p.kind === "user" ? p : null;
}

export async function requireUser(next?: string): Promise<SessionUser> {
  const u = await currentUser();
  if (!u) redirect(`/login${next ? `?next=${encodeURIComponent(next)}` : ""}`);
  return u;
}

export async function startSession(principalId: string) {
  const h = await headers();
  const { token, expiresAt } = await createSession(principalId, h.get("user-agent"));
  const jar = await cookies();
  jar.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true, // required by the __Host- prefix; browsers accept it on http://localhost
    sameSite: "lax",
    path: "/",
    expires: expiresAt,
    maxAge: SESSION_DAYS * 86400,
  });
}

export async function endSession() {
  const jar = await cookies();
  await destroySession(jar.get(SESSION_COOKIE)?.value);
  jar.delete(SESSION_COOKIE);
}

/** For pages: signed-in member of the workspace, else redirect/404. */
export async function requireActor(slug: string): Promise<Actor & { user: SessionUser }> {
  // Fast path: session + membership in one query.
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const hit = token ? await sessionActor(slug, token) : null;
  if (hit) return { ...hit.actor, user: { ...hit.actor.principal, isPlatformAdmin: hit.isPlatformAdmin } as SessionUser };
  const user = await requireUser(`/w/${slug}`);
  const actor = await actorFor(slug, user.id);
  if (!actor) {
    if (!(await getWorkspaceBySlug(slug))) notFound();
    redirect("/");
  }
  return { ...actor, user };
}

/**
 * For module server actions and route handlers: the module context for the signed-in member.
 * Throws if the module is not active in the workspace.
 */
export async function getModuleContext(slug: string, moduleId: string): Promise<ModuleContext> {
  const actor = await requireActor(slug);
  if (!getModule(moduleId) || !actor.workspace.activeModules.includes(moduleId)) notFound();
  return buildContext(actor, moduleId);
}

/**
 * For API routes: resolves either a browser session (cookie) or an agent bearer token.
 * Agent tokens are bound to one workspace; the slug must match.
 */
export async function apiActor(req: Request, slug: string): Promise<Actor | null> {
  const auth = req.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) {
    const a = await principalForAgentToken(auth.slice(7).trim());
    if (!a) return null;
    const actor = await actorFor(slug, a.principal.id);
    // v1.2.1: a paused agent's token is refused (401) until it is resumed on the AI team page.
    return actor && actor.workspace.id === a.workspaceId && !actor.principal.paused ? actor : null;
  }
  const jar = await cookies();
  const p = await principalForSession(jar.get(SESSION_COOKIE)?.value);
  return p ? actorFor(slug, p.id) : null;
}

/** Context for public (no sign-in) module routes: acts as the workspace's Automations agent. null if unavailable. */
export async function publicModuleContext(slug: string, moduleId: string): Promise<ModuleContext | null> {
  const ws = await getWorkspaceBySlug(slug);
  const mod = getModule(moduleId);
  if (!ws || !mod || !ws.activeModules.includes(mod.id)) return null;
  const sys = await systemActor(ws.id);
  return buildContext({ ...sys, roleId: "public", permissions: [], publicVisitor: true, principal: { ...sys.principal, name: "Public visitor" } }, mod.id, null);
}

/** Best-effort client IP for rate limiting (Vercel sets x-forwarded-for). */
export async function clientIp(): Promise<string | null> {
  const h = await headers();
  return h.get("x-real-ip") ?? h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
}

export { safeNext } from "./safe";
