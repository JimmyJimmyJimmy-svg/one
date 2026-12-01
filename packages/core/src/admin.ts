import "server-only";
/**
 * Shell-only admin services for Settings screens (business profile, module settings, notification prefs,
 * account/password). Owned by the W1 settings work; apps/web imports as `admin` from "@/lib/one".
 * Every function takes an Actor (or the signed-in principal) and checks permissions itself.
 * All queries use the privileged pool with explicit workspace_id / principal_id filters.
 */
import type { SettingDefinition } from "@one/contract";
import type { Actor } from "./context";
import { sql, privilegedTx } from "./db";
import { CORE_SETTINGS, auditFor, filesFor, settingsFor } from "./services";
import { getModule, installedModules } from "./registry";
import { hasPermission } from "./perm";
import { hashPassword, sha256, verifyPassword } from "./crypto";
import { rateLimit } from "./ratelimit";
import { NANO_PER_CENT, STRIPE_MIN_CHARGE_CENTS } from "./billing-pure";

/** User-showable error (the message is safe to display). */
export class AdminError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminError";
  }
}

const MANAGE = "core.settings.manage";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function requireManage(actor: Actor) {
  if (!hasPermission(actor.permissions, MANAGE)) throw new AdminError("You don't have permission to change these settings.");
}

async function rawSettings(ws: string, moduleId: string): Promise<Map<string, unknown>> {
  const rows = await sql()<{ key: string; value: unknown }[]>`
    select key, value from one.settings where workspace_id = ${ws} and module_id = ${moduleId}`;
  return new Map(rows.map((r) => [r.key, r.value]));
}

async function clearSetting(ws: string, moduleId: string, key: string) {
  await sql()`delete from one.settings where workspace_id = ${ws} and module_id = ${moduleId} and key = ${key}`;
}

/* ───────── business profile ───────── */

export const PROFILE_KEYS = ["legal_name", "postal_address", "country", "timezone", "currency", "default_from_name", "reply_to", "brand_voice"] as const;
export type ProfileKey = (typeof PROFILE_KEYS)[number];

export function timeZones(): string[] {
  const list = Intl.supportedValuesOf("timeZone");
  return list.includes("UTC") ? list : ["UTC", ...list];
}

const LIMITS: Record<ProfileKey, number> = {
  legal_name: 200, postal_address: 500, country: 100, timezone: 64, currency: 3, default_from_name: 60, reply_to: 254, brand_voice: 2000,
};

/** Current profile values (strings; "" when unset) plus the logo preview. */
export async function businessSettings(actor: Actor) {
  const raw = await rawSettings(actor.workspace.id, "core");
  const values = {} as Record<ProfileKey, string>;
  for (const k of PROFILE_KEYS) {
    const v = raw.get(k);
    values[k] = typeof v === "string" ? v : "";
  }
  const logoId = raw.get("logo_file_id");
  let logo: { name: string; dataUrl: string } | null = null;
  if (typeof logoId === "string" && logoId) {
    // Through FileStorage: bytes may live in object storage (row data is null then).
    const f = await filesFor(actor.workspace, "core", actor.principal.id).get(logoId).catch(() => null);
    if (f && /^image\/(png|jpeg|webp)$/.test(f.contentType)) logo = { name: f.name, dataUrl: `data:${f.contentType};base64,${Buffer.from(f.data).toString("base64")}` };
  }
  return { values, logo, canEdit: hasPermission(actor.permissions, MANAGE), defaults: { timezone: "UTC", currency: "USD" } };
}

function cleanProfileValue(key: ProfileKey, raw: string): string {
  let v = raw.trim();
  if (key !== "postal_address" && key !== "brand_voice") v = v.replace(/\s+/g, " ");
  if (v.length > LIMITS[key]) throw new AdminError(`${CORE_SETTINGS.find((s) => s.key === key)?.label ?? key} is too long (max ${LIMITS[key]} characters).`);
  if (!v) return "";
  switch (key) {
    case "timezone":
      if (!timeZones().includes(v)) throw new AdminError("Choose a time zone from the list.");
      break;
    case "currency":
      v = v.toUpperCase();
      if (!/^[A-Z]{3}$/.test(v) || !Intl.supportedValuesOf("currency").includes(v)) throw new AdminError("Use a 3-letter currency code, like USD or EUR.");
      break;
    case "reply_to":
      v = v.toLowerCase();
      if (!EMAIL_RE.test(v)) throw new AdminError("Enter a valid reply-to email.");
      break;
    case "default_from_name":
      v = v.replace(/[<>"\\]/g, "");
      break;
  }
  return v;
}

/** Saves the given profile fields; empty clears. Returns the keys that changed. */
export async function saveBusinessProfile(actor: Actor, input: Partial<Record<ProfileKey, string>>): Promise<string[]> {
  requireManage(actor);
  const ws = actor.workspace.id;
  const next: [ProfileKey, string][] = [];
  for (const k of PROFILE_KEYS) if (typeof input[k] === "string") next.push([k, cleanProfileValue(k, input[k]!)]);
  const raw = await rawSettings(ws, "core");
  const settings = settingsFor(ws, "core");
  const changed: string[] = [];
  for (const [k, v] of next) {
    const cur = raw.get(k);
    if ((typeof cur === "string" ? cur : "") === v) continue;
    if (v) await settings.set(k, v);
    else await clearSetting(ws, "core", k);
    changed.push(k);
  }
  if (changed.length) await auditFor(ws, "core", actor.principal.id).log({ action: "core.settings.updated", data: { keys: changed } });
  return changed;
}

export const LOGO_MAX_BYTES = 1_000_000;

function sniffImage(b: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | null {
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 12 && String.fromCharCode(...b.slice(0, 4)) === "RIFF" && String.fromCharCode(...b.slice(8, 12)) === "WEBP") return "image/webp";
  return null;
}

export async function setLogo(actor: Actor, file: { name: string; data: Uint8Array }) {
  requireManage(actor);
  if (!file.data.byteLength) throw new AdminError("Choose an image to upload.");
  if (file.data.byteLength > LOGO_MAX_BYTES) throw new AdminError("The logo must be 1 MB or smaller.");
  const type = sniffImage(file.data);
  if (!type) throw new AdminError("Use a PNG, JPEG or WebP image.");
  const ws = actor.workspace.id;
  const settings = settingsFor(ws, "core");
  const old = await settings.get<string>("logo_file_id");
  const stored = await filesFor(actor.workspace, "core", actor.principal.id).put({ name: file.name.slice(0, 120) || "logo", contentType: type, data: file.data });
  await settings.set("logo_file_id", stored.id);
  if (typeof old === "string" && old) await filesFor(actor.workspace, "core", actor.principal.id).remove(old)
    .catch((e) => console.error("logo cleanup failed; file kept for retry", old, e));
  await auditFor(ws, "core", actor.principal.id).log({ action: "core.settings.updated", data: { keys: ["logo_file_id"] } });
}

export async function removeLogo(actor: Actor) {
  requireManage(actor);
  const ws = actor.workspace.id;
  const old = await settingsFor(ws, "core").get<string>("logo_file_id");
  await clearSetting(ws, "core", "logo_file_id");
  if (typeof old === "string" && old) await filesFor(actor.workspace, "core", actor.principal.id).remove(old)
    .catch((e) => console.error("logo cleanup failed; file kept for retry", old, e));
  await auditFor(ws, "core", actor.principal.id).log({ action: "core.settings.updated", data: { keys: ["logo_file_id"] } });
}

/* ───────── integrations: Telegram ───────── */

const TG_USERNAME_KEY = "telegram_bot_username"; // non-secret display cache, refreshed on save

export async function telegramStatus(actor: Actor): Promise<{ connected: boolean; botUsername: string | null; canEdit: boolean }> {
  const raw = await rawSettings(actor.workspace.id, "core");
  const tok = raw.get("telegram_bot_token");
  const user = raw.get(TG_USERNAME_KEY);
  return { connected: typeof tok === "string" && !!tok, botUsername: typeof user === "string" && user ? user : null, canEdit: hasPermission(actor.permissions, MANAGE) };
}

/** Saves (token) or removes (null) the workspace bot token. Rejects tokens Telegram says are invalid. */
export async function setTelegramToken(actor: Actor, token: string | null): Promise<{ botUsername: string | null; previousToken: string | null }> {
  requireManage(actor);
  const ws = actor.workspace.id;
  const settings = settingsFor(ws, "core");
  const prev = await settings.get<string>("telegram_bot_token").catch(() => undefined);
  const previousToken = typeof prev === "string" && prev ? prev : null;
  let botUsername: string | null = null;
  if (token === null) {
    await clearSetting(ws, "core", "telegram_bot_token");
    await clearSetting(ws, "core", TG_USERNAME_KEY);
  } else {
    const t = token.trim();
    if (!/^\d{3,}:[A-Za-z0-9_-]{20,}$/.test(t)) throw new AdminError("That doesn't look like a bot token. Copy it from @BotFather, like 123456:ABC-DEF…");
    if (!(await rateLimit(`tg-token:${ws}`, 20, 3600))) throw new AdminError("Too many attempts. Please wait a bit and try again.");
    try {
      const r = await fetch(`https://api.telegram.org/bot${t}/getMe`, { signal: AbortSignal.timeout(6000) });
      const j = (await r.json().catch(() => null)) as { ok?: boolean; result?: { username?: string } } | null;
      if (r.status === 401 || r.status === 404) throw new AdminError("Telegram didn't accept this token. Check it in @BotFather and try again.");
      botUsername = j?.result?.username ?? null;
    } catch (e) {
      if (e instanceof AdminError) throw e;
      // Telegram unreachable: keep the token; the status shows "Connected" without a name.
    }
    await settings.set("telegram_bot_token", t);
    if (botUsername) await settings.set(TG_USERNAME_KEY, botUsername);
    else await clearSetting(ws, "core", TG_USERNAME_KEY);
  }
  await auditFor(ws, "core", actor.principal.id).log({ action: "core.settings.updated", data: { keys: ["telegram_bot_token"], removed: token === null } });
  return { botUsername, previousToken: previousToken && previousToken !== token?.trim() ? previousToken : null };
}

/* ───────── per-app settings ───────── */

export type ModuleSettingView = {
  def: SettingDefinition;
  canEdit: boolean;
  /** Display value (never the secret itself). For secrets: whether one is stored. */
  value: string | number | boolean | null;
  isSet: boolean;
};

function activeModule(actor: Actor, moduleId: string) {
  const mod = getModule(moduleId);
  if (!mod || moduleId === "core" || !actor.workspace.activeModules.includes(mod.id)) return null;
  return mod;
}

/** Active modules that declare settings the actor may edit (for links from the Apps page). */
export function modulesWithSettings(actor: Actor) {
  return installedModules()
    .filter((m) => actor.workspace.activeModules.includes(m.id) && (m.settings?.length ?? 0) > 0)
    .map((m) => ({ id: m.id, name: m.name, canEdit: m.settings!.some((s) => hasPermission(actor.permissions, s.permission ?? MANAGE)) }));
}

/** null when the module is unknown or not active. */
export async function moduleSettings(actor: Actor, moduleId: string) {
  const mod = activeModule(actor, moduleId);
  if (!mod) return null;
  const raw = await rawSettings(actor.workspace.id, mod.id);
  const items: ModuleSettingView[] = (mod.settings ?? []).map((def) => {
    const stored = raw.get(def.key);
    const has = stored !== undefined && stored !== null && stored !== "";
    if (def.type === "secret") return { def, canEdit: hasPermission(actor.permissions, def.permission ?? MANAGE), value: null, isSet: has };
    const v = has ? stored : def.default ?? null;
    return { def, canEdit: hasPermission(actor.permissions, def.permission ?? MANAGE), value: v as string | number | boolean | null, isSet: has };
  });
  return { module: { id: mod.id, name: mod.name, description: mod.description }, items };
}

/**
 * Saves the actor-editable settings of a module from form fields named "s_<key>".
 * Secrets: blank keeps the stored value; "clear_<key>" = "on" removes it. Empty non-secret = back to default.
 */
export async function saveModuleSettings(actor: Actor, moduleId: string, form: (name: string) => string | null): Promise<string[]> {
  const mod = activeModule(actor, moduleId);
  if (!mod) throw new AdminError("This app is not turned on.");
  const ws = actor.workspace.id;
  const editable = (mod.settings ?? []).filter((d) => hasPermission(actor.permissions, d.permission ?? MANAGE));
  if (!editable.length) throw new AdminError("You don't have permission to change these settings.");
  const raw = await rawSettings(ws, mod.id);
  const settings = settingsFor(ws, mod.id);
  const writes: [string, unknown][] = [];
  for (const d of editable) {
    const field = form(`s_${d.key}`);
    if (d.type === "secret") {
      if (form(`clear_${d.key}`) === "on") { if (raw.has(d.key)) writes.push([d.key, null]); continue; }
      const v = (field ?? "").trim();
      if (v) {
        if (v.length > 4000) throw new AdminError(`${d.label} is too long.`);
        writes.push([d.key, v]);
      }
      continue;
    }
    if (field === null) continue; // not on the form
    let v: unknown;
    const s = (field ?? "").trim();
    switch (d.type) {
      case "boolean": v = field === "on"; break;
      case "number":
        if (!s) { v = null; break; }
        v = Number(s);
        if (!Number.isFinite(v as number)) throw new AdminError(`${d.label} must be a number.`);
        break;
      case "select":
        if (!s) { v = null; break; }
        if (!d.options?.some((o) => o.value === s)) throw new AdminError(`Choose a value for ${d.label} from the list.`);
        v = s;
        break;
      default:
        if (s.length > (d.type === "text" ? 10000 : 500)) throw new AdminError(`${d.label} is too long.`);
        v = s || null;
    }
    const cur = raw.get(d.key);
    if ((cur ?? null) === v) continue;
    writes.push([d.key, v]);
  }
  for (const [k, v] of writes) {
    if (v === null) await clearSetting(ws, mod.id, k);
    else await settings.set(k, v);
  }
  const keys = writes.map(([k]) => k);
  if (keys.length) await auditFor(ws, "core", actor.principal.id).log({ action: "core.settings.updated", data: { module: mod.id, keys } });
  return keys;
}

/* ───────── notification preferences (signed-in user) ───────── */

export type NotificationPrefView = { kind: string; label: string; app: string; email: boolean; custom: boolean; emailByDefault: boolean };

function notificationKinds(actor: Actor) {
  return installedModules()
    .filter((m) => actor.workspace.activeModules.includes(m.id))
    .flatMap((m) => (m.notifications ?? []).map((n) => ({ ...n, app: m.name })));
}

export async function notificationPrefs(actor: Actor): Promise<NotificationPrefView[]> {
  const rows = await sql()<{ kind: string; channels: string[] }[]>`
    select kind, channels from one.notification_prefs where workspace_id = ${actor.workspace.id} and principal_id = ${actor.principal.id}`;
  return notificationKinds(actor).map((k) => {
    const row = rows.find((r) => r.kind === k.kind);
    const channels: string[] = row?.channels ?? k.defaultChannels;
    return { kind: k.kind, label: k.label, app: k.app, email: channels.includes("email"), custom: !!row, emailByDefault: k.defaultChannels.includes("email") };
  });
}

/** In-app is always on; this toggles email (other default channels are kept). */
export async function setNotificationEmail(actor: Actor, kind: string, email: boolean) {
  const def = notificationKinds(actor).find((k) => k.kind === kind);
  if (!def) throw new AdminError("Unknown notification.");
  const others = def.defaultChannels.filter((c) => c !== "in_app" && c !== "email");
  const channels = ["in_app", ...(email ? ["email"] : []), ...others];
  await sql()`insert into one.notification_prefs (workspace_id, principal_id, kind, channels)
    values (${actor.workspace.id}, ${actor.principal.id}, ${kind}, ${channels})
    on conflict (workspace_id, principal_id, kind) do update set channels = excluded.channels`;
}

export async function resetNotificationPref(actor: Actor, kind: string) {
  await sql()`delete from one.notification_prefs where workspace_id = ${actor.workspace.id} and principal_id = ${actor.principal.id} and kind = ${kind}`;
}

/* ───────── your account ───────── */

export async function accountInfo(principalId: string) {
  const [r] = await sql()<{ name: string; email: string | null; has_password: boolean; verified: boolean }[]>`
    select name, email, password_hash is not null as has_password, email_verified_at is not null as verified
    from one.principals where id = ${principalId} and kind = 'user'`;
  if (!r) throw new AdminError("Account not found.");
  return { name: r.name, email: r.email, hasPassword: r.has_password, emailVerified: r.verified };
}

export async function updateName(principalId: string, nameRaw: string) {
  const name = nameRaw.trim().replace(/\s+/g, " ");
  if (!name) throw new AdminError("Enter your name.");
  if (name.length > 100) throw new AdminError("Your name is too long (max 100 characters).");
  await sql()`update one.principals set name = ${name} where id = ${principalId} and kind = 'user'`;
}

/**
 * Sets or changes the password. With an existing password the current one is required; without one the email
 * must be verified. Ends every other session of the user (keeps the one whose raw token is `keepSessionToken`).
 */
export async function changePassword(principalId: string, input: { current?: string; next: string; confirm?: string }, keepSessionToken: string | null, auditWorkspaceId?: string) {
  if (!(await rateLimit(`pwchange:${principalId}`, 10, 900))) throw new AdminError("Too many attempts. Please wait a bit and try again.");
  const [r] = await sql()<{ password_hash: string | null; verified: boolean }[]>`
    select password_hash, email_verified_at is not null as verified from one.principals where id = ${principalId} and kind = 'user'`;
  if (!r) throw new AdminError("Account not found.");
  if (r.password_hash) {
    if (!(await verifyPassword(input.current ?? "", r.password_hash))) throw new AdminError("Your current password is incorrect.");
  } else if (!r.verified) {
    throw new AdminError("Confirm your email first: sign out, then sign in with an email link.");
  }
  if (input.next.length < 8) throw new AdminError("Use at least 8 characters.");
  if (input.next.length > 200) throw new AdminError("That password is too long.");
  if (input.confirm !== undefined && input.confirm !== input.next) throw new AdminError("The new passwords don't match.");
  const hash = await hashPassword(input.next);
  // Guard against a concurrent change: only update if the hash is still the one we checked.
  const upd = r.password_hash
    ? await sql()`update one.principals set password_hash = ${hash} where id = ${principalId} and password_hash = ${r.password_hash} returning id`
    : await sql()`update one.principals set password_hash = ${hash} where id = ${principalId} and password_hash is null and email_verified_at is not null returning id`;
  if (!upd.length) throw new AdminError("Your password was changed elsewhere. Reload and try again.");
  const keep = keepSessionToken ? sha256(keepSessionToken) : "";
  await sql()`delete from one.sessions where principal_id = ${principalId} and token_hash <> ${keep}`;
  if (auditWorkspaceId) await auditFor(auditWorkspaceId, "core", principalId).log({ action: "core.account.password_changed", targetType: "principal", targetId: principalId });
}

/* ───────── your data: export + account deletion ───────── */

/** The person's own data: profile, consent record, workspaces they belong to, sign-in devices, email preferences. */
export async function exportAccount(principalId: string) {
  const [p] = await sql()<{ id: string; name: string; email: string; created_at: Date; email_verified_at: Date | null; terms_version: string | null; terms_accepted_at: Date | null; has_password: boolean }[]>`
    select id, name, email, created_at, email_verified_at, terms_version, terms_accepted_at, password_hash is not null as has_password
    from one.principals where id = ${principalId} and kind = 'user' and deleted_at is null`;
  if (!p) throw new AdminError("Account not found.");
  const memberships = await sql()<{ workspace: string; slug: string; role: string; joined_at: Date }[]>`
    select w.name as workspace, w.slug, m.role_id as role, m.joined_at from one.memberships m join one.workspaces w on w.id = m.workspace_id
    where m.principal_id = ${principalId} order by m.joined_at`;
  const sessions = await sql()<{ created_at: Date; expires_at: Date; device: string | null }[]>`
    select created_at, expires_at, user_agent as device from one.sessions where principal_id = ${principalId} and expires_at > now() order by created_at`;
  const emailPrefs = await sql()<{ workspace: string; kind: string; channels: string[] }[]>`
    select w.slug as workspace, n.kind, n.channels from one.notification_prefs n join one.workspaces w on w.id = n.workspace_id
    where n.principal_id = ${principalId}`;
  return {
    exportedAt: new Date().toISOString(),
    profile: { id: p.id, name: p.name, email: p.email, createdAt: p.created_at, emailConfirmedAt: p.email_verified_at, signsInWithPassword: p.has_password },
    consent: { termsVersion: p.terms_version, acceptedAt: p.terms_accepted_at },
    memberships,
    signedInDevices: sessions,
    emailPreferences: emailPrefs,
  };
}

const SECRETISH = /token|secret|password|api_?key|private/i;

/**
 * JSON export of a workspace's shared records (owners only): workspace, apps, roles, members, settings (secrets left
 * out), every record listed in search (title, text, link, per app), file details (not file contents), and the
 * activity log. Each app's full data is exported from that app.
 */
export async function exportWorkspace(actor: Actor) {
  if (actor.roleId !== "owner" || actor.principal.kind !== "user") throw new AdminError("Only workspace owners can download the workspace data.");
  const ws = actor.workspace.id;
  const secretKeys = new Set(installedModules().flatMap((m) => (m.settings ?? []).filter((s) => s.type === "secret").map((s) => `${m.id}:${s.key}`)));
  const [w] = await sql()<{ id: string; slug: string; name: string; plan: string; created_at: Date }[]>`select id, slug, name, plan, created_at from one.workspaces where id = ${ws}`;
  const apps = await sql()`select module_id as app, active, changed_at from one.workspace_modules where workspace_id = ${ws} order by module_id`;
  const roles = await sql()`select id, name, built_in, permissions from one.roles where workspace_id = ${ws} order by id`;
  const members = await sql()`
    select p.id, p.kind, p.name, case when p.kind = 'user' then p.email end as email, m.role_id as role, m.joined_at
    from one.memberships m join one.principals p on p.id = m.principal_id where m.workspace_id = ${ws} order by m.joined_at`;
  const settings = (await sql()<{ module_id: string; key: string; value: unknown; updated_at: Date }[]>`
    select module_id, key, value, updated_at from one.settings where workspace_id = ${ws} order by module_id, key`)
    .filter((s) => !SECRETISH.test(s.key) && !secretKeys.has(`${s.module_id}:${s.key}`))
    .map((s) => ({ app: s.module_id, key: s.key, value: s.value, updatedAt: s.updated_at }));
  const records = await sql()`
    select module_id as app, type, doc_id as id, title, body as text, url, updated_at from one.search_documents
    where workspace_id = ${ws}
      -- Records shown only to named people (private channels, direct messages, payslips) are left out unless the
      -- owner is one of them, as on the Activity page.
      and (visible_to is null or cardinality(visible_to) = 0 or ${actor.principal.id}::uuid = any(visible_to))
    order by module_id, type, updated_at`;
  const files = await sql()`
    select id, module_id as app, name, content_type, size, created_at, is_public from one.files where workspace_id = ${ws} order by created_at`;
  const activity = await sql()`
    select a.at, a.module_id as app, a.action, a.target_type, a.target_id, p.name as actor
    from one.audit_log a left join one.principals p on p.id = a.actor_id where a.workspace_id = ${ws} order by a.at`;
  await auditFor(ws, "core", actor.principal.id).log({ action: "core.workspace.exported", targetType: "workspace", targetId: ws });
  return { exportedAt: new Date().toISOString(), workspace: w, apps, roles, members, settings, records, files, activity };
}

export type DeletionPlan = {
  /** Workspaces where the person is the only owner and other people are members: deletion is blocked. */
  blockedBy: { name: string; slug: string }[];
  /** Workspaces where the person is the only person (agents aside): deleted with the account. */
  deletes: { name: string; slug: string }[];
  /** Other workspaces: the person just leaves. */
  leaves: { name: string; slug: string }[];
};

export async function deletionPlan(principalId: string): Promise<DeletionPlan> {
  const rows = await sql()<{ id: string; name: string; slug: string; role: string; other_owners: number; other_people: number }[]>`
    select w.id, w.name, w.slug, m.role_id as role,
      (select count(*)::int from one.memberships o join one.principals op on op.id = o.principal_id
        where o.workspace_id = w.id and o.principal_id <> ${principalId} and o.role_id = 'owner' and op.kind = 'user' and op.deleted_at is null) as other_owners,
      (select count(*)::int from one.memberships o join one.principals op on op.id = o.principal_id
        where o.workspace_id = w.id and o.principal_id <> ${principalId} and op.kind = 'user' and op.deleted_at is null) as other_people
    from one.memberships m join one.workspaces w on w.id = m.workspace_id where m.principal_id = ${principalId} order by w.created_at`;
  const plan: DeletionPlan = { blockedBy: [], deletes: [], leaves: [] };
  for (const r of rows) {
    const ref = { name: r.name, slug: r.slug };
    if (r.other_people === 0) plan.deletes.push(ref);
    else if (r.role === "owner" && r.other_owners === 0) plan.blockedBy.push(ref);
    else plan.leaves.push(ref);
  }
  return plan;
}

/**
 * Deletes the account: confirm by typing the account email. Blocked while the person is the only owner of a workspace
 * with other people in it. Workspaces with nobody else in them are deleted with all their data. The principal row
 * is kept but anonymised (other people's records point at it), sessions, memberships, notifications and pending
 * links are removed, and every workspace the person leaves gets an activity entry.
 */
export async function deleteAccount(principalId: string, confirmEmail: string): Promise<{ deletedWorkspaces: number; leftWorkspaces: number }> {
  if (!(await rateLimit(`account-delete:${principalId}`, 10, 3600))) throw new AdminError("Too many attempts. Please wait a bit and try again.");
  const [p] = await sql()<{ email: string }[]>`select email from one.principals where id = ${principalId} and kind = 'user' and deleted_at is null`;
  if (!p) throw new AdminError("Account not found.");
  if (confirmEmail.normalize("NFC").trim().toLowerCase() !== p.email.toLowerCase()) throw new AdminError("Type your email exactly as shown to confirm.");
  const plan = await deletionPlan(principalId);
  if (plan.blockedBy.length)
    throw new AdminError(`You're the only owner of ${plan.blockedBy.map((w) => w.name).join(", ")}. Make someone else an owner, or remove the other members, then try again.`);
  // AI owed by a workspace that would be deleted: deleting it would erase the debt and free the card.
  // Below Stripe's minimum charge (carried amounts) does not block, so an account can always be closed once paid up.
  if (plan.deletes.length) {
    const owing = await sql()<{ name: string }[]>`select w.name from one.workspaces w
      where w.slug = any(${plan.deletes.map((w) => w.slug)}) and w.id in (select workspace_id from one.memberships where principal_id = ${principalId})
        and (exists (select 1 from one.ai_invoices i where i.workspace_id = w.id and i.status in ('pending', 'open', 'failed'))
          or (select coalesce(sum(u.billed_nano), 0) from one.ai_usage u where u.workspace_id = w.id and u.billable and u.invoice_id is null) >= ${STRIPE_MIN_CHARGE_CENTS * NANO_PER_CENT})`;
    if (owing.length)
      throw new AdminError(`${owing.map((w) => w.name).join(", ")} has AI use that isn't paid yet. Keep the card in Settings > AI until the next AI bill (on the 1st) is paid; then you can delete your account.`);
  }
  const leaveIds = await sql()<{ id: string }[]>`
    select w.id from one.memberships m join one.workspaces w on w.id = m.workspace_id where m.principal_id = ${principalId} and w.slug = any(${plan.leaves.map((w) => w.slug)})`;
  for (const w of leaveIds) await auditFor(w.id, "core", principalId).log({ action: "core.account.deleted", targetType: "principal", targetId: principalId });
  await privilegedTx(async (tx) => {
    if (plan.deletes.length) await tx`delete from one.workspaces where slug = any(${plan.deletes.map((w) => w.slug)})
      and id in (select workspace_id from one.memberships where principal_id = ${principalId})`;
    await tx`delete from one.memberships where principal_id = ${principalId}`;
    await tx`delete from one.sessions where principal_id = ${principalId}`;
    await tx`delete from one.notifications where recipient_id = ${principalId}`;
    await tx`delete from one.notification_prefs where principal_id = ${principalId}`;
    await tx`delete from one.email_verifications where principal_id = ${principalId}`;
    await tx`delete from one.magic_links where lower(email) = ${p.email.toLowerCase()}`;
    await tx`delete from one.invites where lower(email) = ${p.email.toLowerCase()} and accepted_at is null`;
    await tx`update one.principals set name = 'Deleted user', email = ${`deleted-${principalId}@deleted.invalid`}, password_hash = null,
      avatar_url = null, email_verified_at = null, is_platform_admin = false, description = '', deleted_at = now() where id = ${principalId}`;
  });
  console.info(`[account] deleted principal ${principalId}: ${plan.deletes.length} workspace(s) deleted, ${plan.leaves.length} left`);
  return { deletedWorkspaces: plan.deletes.length, leftWorkspaces: plan.leaves.length };
}
