"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { admin, billing, auth, AuthError, workspaces, currentUser, agentTeam, buildContext, WorkspaceError, startSession, endSession, requireUser, requireActor, installedModules, safeNext, clientIp } from "@/lib/one";

export type FormState = { error?: string; ok?: string } | undefined;

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();

function fail(e: unknown): FormState {
  if (e instanceof AuthError || e instanceof WorkspaceError) return { error: e.message };
  console.error(e);
  return { error: "Something went wrong. Please try again." };
}

export async function signUpAction(_: FormState, f: FormData): Promise<FormState> {
  let verified: boolean;
  try {
    const p = await auth.signUp({
      name: str(f, "name"), email: str(f, "email"), password: String(f.get("password") ?? ""), ip: await clientIp(),
      acceptTerms: true, // the form states that creating an account means agreeing to the Terms and Privacy policy
      honeypot: f.get(auth.HONEYPOT_FIELD),
    });
    verified = p.verified;
    await startSession(p.id);
  } catch (e) {
    return fail(e);
  }
  const next = safeNext(str(f, "next"));
  // Invite links verify the email on accept, so invited people go straight there; everyone else sees "Check your email".
  redirect(verified || next.startsWith("/invite/") ? (next === "/" ? "/onboarding" : next) : "/onboarding");
}

/* ───────── email verification ───────── */

export async function resendVerificationAction(_: FormState): Promise<FormState> {
  const user = await requireUser("/onboarding");
  try {
    await auth.resendVerification(user.id, await clientIp());
    return { ok: "Sent. Check your inbox (and spam folder) for the new link." };
  } catch (e) {
    return fail(e);
  }
}

export async function changeEmailAction(_: FormState, f: FormData): Promise<FormState> {
  const user = await requireUser("/onboarding");
  try {
    const email = await auth.changeUnverifiedEmail(user.id, str(f, "email"), await clientIp());
    revalidatePath("/onboarding");
    return { ok: `Address changed. We sent a new link to ${email}.` };
  } catch (e) {
    return fail(e);
  }
}

/** Opening the link is a GET (scanners prefetch links); confirming is this POST. */
export async function verifyEmailAction(token: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const me = await currentUser();
    const p = await auth.consumeEmailVerification(token, { sessionPrincipalId: me?.id ?? null, password: String(f.get("password") ?? ""), ip: await clientIp() });
    if (me?.id !== p.id) await startSession(p.id);
  } catch (e) {
    return fail(e);
  }
  redirect("/");
}

/* ───────── account deletion ───────── */

export async function deleteAccountAction(slug: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const actor = await requireActor(slug);
    await admin.deleteAccount(actor.user.id, str(f, "confirm"));
  } catch (e) {
    if (e instanceof admin.AdminError) return { error: e.message };
    return fail(e);
  }
  await endSession();
  redirect("/login?deleted=1");
}

export async function signInAction(_: FormState, f: FormData): Promise<FormState> {
  try {
    const p = await auth.signInWithPassword(str(f, "email"), String(f.get("password") ?? ""), await clientIp());
    await startSession(p.id);
  } catch (e) {
    return fail(e);
  }
  redirect(safeNext(str(f, "next")));
}

export async function magicLinkAction(_: FormState, f: FormData): Promise<FormState> {
  try {
    await auth.requestMagicLink(str(f, "email"), str(f, "next") ? safeNext(str(f, "next")) : undefined, await clientIp());
    return { ok: "Check your inbox for a sign-in link." };
  } catch (e) {
    return fail(e);
  }
}

export async function signOutAction() {
  await endSession();
  redirect("/login");
}

export async function createWorkspaceAction(_: FormState, f: FormData): Promise<FormState> {
  const user = await requireUser();
  let slug: string;
  try {
    const modules = installedModules().map((m) => m.id).filter((id) => f.get(`module_${id}`) === "on");
    const ws = await workspaces.createWorkspace(user, { name: str(f, "name"), slug: str(f, "slug") || undefined, modules });
    slug = ws.slug;
  } catch (e) {
    return fail(e);
  }
  redirect(`/w/${slug}`);
}

export async function acceptInviteAction(token: string, _: FormState): Promise<FormState> {
  const user = await requireUser(`/invite/${token}`);
  let slug: string;
  try {
    slug = await workspaces.acceptInvite(token, user);
  } catch (e) {
    return fail(e);
  }
  redirect(`/w/${slug}`);
}

/** Magic link is consumed by an explicit POST (link scanners only GET). */
export async function consumeMagicLinkAction(token: string, next: string, _: FormState): Promise<FormState> {
  try {
    const p = await auth.consumeMagicLink(token);
    await startSession(p.id);
  } catch (e) {
    return fail(e);
  }
  redirect(safeNext(next));
}

/* ───────── settings ───────── */

export async function renameWorkspaceAction(slug: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    await workspaces.renameWorkspace(await requireActor(slug), str(f, "name"));
  } catch (e) {
    return fail(e);
  }
  revalidatePath(`/w/${slug}`, "layout");
  return { ok: "Saved." };
}

export async function toggleModuleAction(slug: string, moduleId: string, active: boolean): Promise<FormState> {
  try {
    await workspaces.setModuleActive(await requireActor(slug), moduleId, active);
  } catch (e) {
    return fail(e);
  }
  revalidatePath(`/w/${slug}`, "layout");
  return { ok: active ? "App turned on." : "App turned off." };
}

export async function inviteAction(slug: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const r = await workspaces.createInvite(await requireActor(slug), str(f, "email"), str(f, "role") || "member");
    revalidatePath(`/w/${slug}/settings/members`);
    return { ok: `Invite sent. Link: ${r.link}` };
  } catch (e) {
    return fail(e);
  }
}

export async function revokeInviteAction(slug: string, inviteId: string) {
  await workspaces.revokeInvite(await requireActor(slug), inviteId);
  revalidatePath(`/w/${slug}/settings/members`);
}

export async function setRoleAction(slug: string, principalId: string, roleId: string): Promise<FormState> {
  try {
    await workspaces.setMemberRole(await requireActor(slug), principalId, roleId);
  } catch (e) {
    return fail(e);
  }
  revalidatePath(`/w/${slug}/settings/members`);
  return { ok: "Role updated." };
}

export async function removeMemberAction(slug: string, principalId: string): Promise<FormState> {
  try {
    await workspaces.removeMember(await requireActor(slug), principalId);
  } catch (e) {
    return fail(e);
  }
  revalidatePath(`/w/${slug}/settings/members`);
  return { ok: "Removed." };
}

export async function saveRoleAction(slug: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const permissions = f.getAll("perm").map(String);
    await workspaces.saveRole(await requireActor(slug), { id: str(f, "id") || undefined, name: str(f, "name"), permissions });
  } catch (e) {
    return fail(e);
  }
  revalidatePath(`/w/${slug}/settings/roles`);
  return { ok: "Role saved." };
}

export async function createAgentAction(slug: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const r = await workspaces.createAgent(await requireActor(slug), { name: str(f, "name"), description: str(f, "description"), roleId: str(f, "role") || "member" });
    revalidatePath(`/w/${slug}/agents`);
    return { ok: `AI teammate created. Its key for connecting other tools (copy it now, it is shown only once): ${r.token}` };
  } catch (e) {
    return fail(e);
  }
}

/* ───────── AI team (contract v1.2.1) ───────── */
const UUID = /^[0-9a-f-]{36}$/i;
const teamPath = (slug: string, id?: string) => revalidatePath(id ? `/w/${slug}/agents/${id}` : `/w/${slug}/agents`);

export async function saveAgentProfileAction(slug: string, agentId: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const actor = await requireActor(slug);
    await agentTeam.saveAgentProfile(actor, agentId, { name: str(f, "name"), description: str(f, "description"), roleId: str(f, "role") || undefined });
    teamPath(slug, agentId); teamPath(slug);
    return { ok: "Saved" };
  } catch (e) { return fail(e); }
}

export async function saveAgentInstructionsAction(slug: string, agentId: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    await agentTeam.saveAgentProfile(await requireActor(slug), agentId, { instructions: String(f.get("instructions") ?? "") });
    teamPath(slug, agentId);
    return { ok: "Instructions saved" };
  } catch (e) { return fail(e); }
}

/** One Save for the agent page: profile, apps, instructions, and channels
 *  when the form carries them. Same services and checks as the single-purpose actions below. */
export async function saveAgentAllAction(slug: string, agentId: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const actor = await requireActor(slug);
    const all = f.get("all") === "on";
    await agentTeam.saveAgentProfile(actor, agentId, {
      name: str(f, "name"), description: str(f, "description"), roleId: str(f, "role") || undefined,
      instructions: String(f.get("instructions") ?? ""), allowedModules: all ? null : f.getAll("app").map(String),
    });
    let note = "";
    if (f.get("has_channels") === "1") {
      const ctx = buildContext(actor, "core");
      if (ctx.modules.isActive("messaging")) {
        const r = await ctx.modules.call("messaging.set_agent_channels", { agentId, channelIds: f.getAll("channel").map(String) });
        if (r.added.length || r.removed.length) note = `. Channels saved (${r.added.length} added, ${r.removed.length} removed)`;
      }
    }
    teamPath(slug, agentId); teamPath(slug);
    return { ok: `Saved${note}` };
  } catch (e) {
    if (e instanceof Error && e.name === "PermissionDeniedError") return { error: "You can't change one of those channels." };
    return fail(e);
  }
}

export async function saveAgentAppsAction(slug: string, agentId: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const all = f.get("all") === "on";
    const apps = f.getAll("app").map(String);
    await agentTeam.saveAgentProfile(await requireActor(slug), agentId, { allowedModules: all ? null : apps });
    teamPath(slug, agentId);
    return { ok: "Apps saved" };
  } catch (e) { return fail(e); }
}

const TEXT_FILE = /\.(txt|md|markdown|csv)$/i;
export async function saveAgentNoteAction(slug: string, agentId: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const actor = await requireActor(slug);
    const file = f.get("file");
    let title = str(f, "title"), body = String(f.get("body") ?? "").trim();
    if (file instanceof File && file.size > 0) {
      if (!TEXT_FILE.test(file.name)) return { error: "Upload a text file (.txt, .md or .csv). For PDFs or documents, paste the important parts as a note." };
      if (file.size > 64 * 1024) return { error: "That file is over 64 KB. Paste the important parts as a note instead." };
      const text = (await file.text()).trim();
      if (text.length > 4000) return { error: `That file has ${text.length.toLocaleString("en")} characters; a note holds up to 4,000. Split it or paste the important parts.` };
      title = title || file.name; body = text;
    }
    const id = str(f, "id");
    await agentTeam.saveAgentNote(actor, agentId, { id: UUID.test(id) ? id : undefined, title, body });
    teamPath(slug, agentId);
    return { ok: "Note saved" };
  } catch (e) { return fail(e); }
}

export async function deleteAgentNoteAction(slug: string, agentId: string, noteId: string): Promise<FormState> {
  try {
    await agentTeam.deleteAgentNote(await requireActor(slug), agentId, noteId);
    teamPath(slug, agentId);
    return { ok: "Note deleted" };
  } catch (e) { return fail(e); }
}

export async function setAgentPausedAction(slug: string, agentId: string, paused: boolean): Promise<FormState> {
  try {
    await agentTeam.setAgentPaused(await requireActor(slug), agentId, paused);
    teamPath(slug, agentId); teamPath(slug);
    return { ok: paused ? "Paused" : "Resumed" };
  } catch (e) { return fail(e); }
}

export async function saveAgentChannelsAction(slug: string, agentId: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const actor = await requireActor(slug);
    const ctx = buildContext(actor, "core");
    if (!ctx.modules.isActive("messaging")) return { error: "Turn on Chat to add agents to channels." };
    const r = await ctx.modules.call("messaging.set_agent_channels", { agentId, channelIds: f.getAll("channel").map(String) });
    teamPath(slug, agentId);
    return { ok: r.added.length || r.removed.length ? `Channels saved (${r.added.length} added, ${r.removed.length} removed)` : "No changes" };
  } catch (e) {
    if (e instanceof Error && e.name === "PermissionDeniedError") return { error: "You can't change one of those channels." };
    return fail(e);
  }
}

export async function requestAiAction(slug: string, kind: "ai" | "plan" = "ai"): Promise<FormState> {
  try {
    const actor = await requireActor(slug);
    const r = await billing.requestAi(actor.workspace.id, actor.principal.id, actor.permissions, kind);
    revalidatePath(`/w/${slug}/settings/ai`);
    if (kind === "plan") return { ok: r.already ? "You already asked. We'll be in touch about the plan." : "Thanks. We'll be in touch about changing the plan." };
    return { ok: r.already ? "You already asked. We'll tell you here when AI is available." : "Thanks. We'll tell you here when AI is available." };
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("Only admins")) return { error: e.message };
    return fail(e);
  }
}
