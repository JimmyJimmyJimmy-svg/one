"use server";
import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { admin, auth, requireActor, registerTelegramWebhook } from "@/lib/one";
import type { FormState } from "@/app/actions";

const str = (f: FormData, k: string) => String(f.get(k) ?? "");

function fail(e: unknown): FormState {
  if (e instanceof admin.AdminError) return { error: e.message };
  console.error(e);
  return { error: "Something went wrong. Please try again." };
}

/* ───────── business profile ───────── */

export async function saveBusinessProfileAction(slug: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const input: Partial<Record<admin.ProfileKey, string>> = {};
    for (const k of admin.PROFILE_KEYS) if (f.has(k)) input[k] = str(f, k);
    const changed = await admin.saveBusinessProfile(await requireActor(slug), input);
    revalidatePath(`/w/${slug}/settings`);
    return { ok: changed.length ? "Business profile saved." : "No changes to save." };
  } catch (e) {
    return fail(e);
  }
}

export async function uploadLogoAction(slug: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const file = f.get("logo");
    if (!(file instanceof File) || !file.size) return { error: "Choose an image to upload." };
    if (file.size > admin.LOGO_MAX_BYTES) return { error: "The logo must be 1 MB or smaller." };
    await admin.setLogo(await requireActor(slug), { name: file.name, data: new Uint8Array(await file.arrayBuffer()) });
    revalidatePath(`/w/${slug}/settings`);
    return { ok: "Logo updated." };
  } catch (e) {
    return fail(e);
  }
}

export async function removeLogoAction(slug: string, _: FormState): Promise<FormState> {
  try {
    await admin.removeLogo(await requireActor(slug));
    revalidatePath(`/w/${slug}/settings`);
    return { ok: "Logo removed." };
  } catch (e) {
    return fail(e);
  }
}

/* ───────── integrations ───────── */

async function afterTelegramChange(workspaceId: string, saved: string, previousToken: string | null): Promise<FormState> {
  const r = await registerTelegramWebhook(workspaceId, previousToken);
  if (!r.ok) return { error: `${saved} ${r.error ?? "Telegram could not be reached."}` };
  return { ok: saved };
}

export async function saveTelegramTokenAction(slug: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const actor = await requireActor(slug);
    const token = str(f, "token").trim();
    if (!token) return { error: "Paste your bot token." };
    const { previousToken } = await admin.setTelegramToken(actor, token);
    revalidatePath(`/w/${slug}/settings/integrations`);
    return afterTelegramChange(actor.workspace.id, "Telegram bot saved.", previousToken);
  } catch (e) {
    return fail(e);
  }
}

export async function removeTelegramTokenAction(slug: string, _: FormState): Promise<FormState> {
  try {
    const actor = await requireActor(slug);
    const { previousToken } = await admin.setTelegramToken(actor, null);
    revalidatePath(`/w/${slug}/settings/integrations`);
    return afterTelegramChange(actor.workspace.id, "Telegram bot removed.", previousToken);
  } catch (e) {
    return fail(e);
  }
}

/* ───────── per-app settings ───────── */

export async function saveModuleSettingsAction(slug: string, moduleId: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const keys = await admin.saveModuleSettings(await requireActor(slug), moduleId, (n) => (f.has(n) ? String(f.get(n) ?? "") : null));
    revalidatePath(`/w/${slug}/settings/apps/${moduleId}`);
    return { ok: keys.length ? "Settings saved." : "No changes to save." };
  } catch (e) {
    return fail(e);
  }
}

/* ───────── notification preferences ───────── */

export async function setNotificationEmailAction(slug: string, kind: string, email: boolean): Promise<FormState> {
  try {
    await admin.setNotificationEmail(await requireActor(slug), kind, email);
    revalidatePath(`/w/${slug}/settings/notifications`);
    return { ok: email ? "Email turned on." : "Email turned off." };
  } catch (e) {
    return fail(e);
  }
}

export async function resetNotificationPrefAction(slug: string, kind: string): Promise<FormState> {
  try {
    await admin.resetNotificationPref(await requireActor(slug), kind);
    revalidatePath(`/w/${slug}/settings/notifications`);
    return { ok: "Back to the default." };
  } catch (e) {
    return fail(e);
  }
}

/* ───────── your account ───────── */

export async function updateNameAction(slug: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const actor = await requireActor(slug);
    await admin.updateName(actor.user.id, str(f, "name"));
    revalidatePath(`/w/${slug}`, "layout");
    return { ok: "Name saved." };
  } catch (e) {
    return fail(e);
  }
}

export async function changePasswordAction(slug: string, _: FormState, f: FormData): Promise<FormState> {
  try {
    const actor = await requireActor(slug);
    const jar = await cookies();
    await admin.changePassword(
      actor.user.id,
      { current: f.has("current") ? str(f, "current") : undefined, next: str(f, "password"), confirm: str(f, "confirm") },
      jar.get(auth.SESSION_COOKIE)?.value ?? null,
      actor.workspace.id,
    );
    revalidatePath(`/w/${slug}/settings/account`);
    return { ok: "Password saved. You were signed out everywhere else." };
  } catch (e) {
    return fail(e);
  }
}
