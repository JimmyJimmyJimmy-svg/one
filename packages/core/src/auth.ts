import "server-only";
import type { Principal } from "@one/contract";
import { sql } from "./db";
import { hashPassword, randomToken, sha256, verifyPassword } from "./crypto";
import { config } from "./env";
import { sendSystemEmail } from "./integrations/email";
import { rateLimit } from "./ratelimit";
import { LIMITS, TERMS_VERSION, VERIFY_HOURS, cleanEmail, honeypotTripped, inboxKey, signupCeiling, verificationEmail } from "./account-email";

export const SESSION_COOKIE = "__Host-one_session";
export const SESSION_DAYS = 30;

export class AuthError extends Error {
  constructor(readonly code: "INVALID_CREDENTIALS" | "EMAIL_TAKEN" | "WEAK_PASSWORD" | "INVALID_TOKEN" | "SIGNUP_CLOSED" | "INVALID_INPUT" | "RATE_LIMITED", message: string) {
    super(message);
    this.name = "AuthError";
  }
}

type PrincipalRow = { id: string; kind: "user" | "agent"; name: string; email: string | null; avatar_url: string | null; is_platform_admin: boolean };
export const toPrincipal = (r: PrincipalRow): Principal => ({ id: r.id, kind: r.kind, name: r.name, email: r.email, avatarUrl: r.avatar_url });

export { TERMS_VERSION, TERMS_DATE, HONEYPOT_FIELD } from "./account-email";

/** Stored form of an address (trim + lower-case). Use cleanEmail when the address must also be valid. */
export const normalizeEmail = (e: string) => e.normalize("NFC").trim().toLowerCase();

const limited = () => new AuthError("RATE_LIMITED", "Too many attempts. Please wait a bit and try again.");
/** Every limit key passes through here, so all limits share one per-window table row format. */
const allow = (key: string, max: number, seconds: number) => rateLimit(key, max, seconds);

/** Test accounts (@example.com) on dev/staging servers with dev tools on. Dev tools are off in production. */
const isTestAccount = (email: string) => config.devTools() && /@example\.com$/i.test(email.trim());

/**
 * Password sign-up. Records consent (terms version + time). The email is not verified by this: a verification link
 * goes to the address, and until it is opened the account can sign in but cannot create a workspace or invite people
 * (accepting an emailed invite also verifies). A later magic-link verification clears any password set before
 * verification (blocks pre-registration takeover).
 */
export async function signUp(input: { name: string; email: string; password: string; ip?: string | null; acceptTerms?: boolean; honeypot?: unknown }): Promise<Principal & { verified: boolean }> {
  if (!config.openSignup()) throw new AuthError("SIGNUP_CLOSED", "Sign-up is closed.");
  if (honeypotTripped(input.honeypot)) throw new AuthError("INVALID_INPUT", "We couldn't create this account. Please try again.");
  const test = isTestAccount(input.email);
  // Test accounts don't spend the normal per-IP budget (every module's e2e suite signs up from the same address).
  const ipOk = test ? await allow(`signup:test:${input.ip ?? "?"}`, 600, 3600) : await allow(`signup:ip:${input.ip ?? "?"}`, LIMITS.signupPerIpHour, 3600);
  if (!ipOk) throw limited();
  const email = cleanEmail(input.email);
  const name = input.name.trim().replace(/\s+/g, " ");
  if (!email || !name) throw new AuthError("INVALID_INPUT", "Enter your name and a valid email.");
  if (name.length > 100) throw new AuthError("INVALID_INPUT", "Your name is too long (max 100 characters).");
  if (input.password.length < 8) throw new AuthError("WEAK_PASSWORD", "Use at least 8 characters.");
  if (input.password.length > 200) throw new AuthError("WEAK_PASSWORD", "That password is too long.");
  // The form states that creating an account means agreeing; callers pass false only when consent was withheld.
  if (input.acceptTerms === false) throw new AuthError("INVALID_INPUT", "Please agree to the Terms and the Privacy policy.");
  // Global ceiling on new accounts per hour (floods from many addresses). Test accounts are not counted.
  if (!test && !(await allow("signup:global", signupCeiling(process.env.ONE_SIGNUP_HOURLY_CEILING), 3600)))
    throw new AuthError("RATE_LIMITED", "We're getting a lot of sign-ups right now. Please try again in an hour.");
  const hash = await hashPassword(input.password);
  let row: PrincipalRow | undefined;
  try {
    [row] = await sql()<PrincipalRow[]>`
      insert into one.principals (kind, name, email, password_hash, terms_version, terms_accepted_at, email_verified_at)
      values ('user', ${name}, ${email}, ${hash}, ${TERMS_VERSION}, now(), ${test || !config.emailVerification() ? new Date() : null})
      returning id, kind, name, email, avatar_url, is_platform_admin`;
  } catch (e) {
    if (String((e as Error).message).includes("principals_email_uq")) throw new AuthError("EMAIL_TAKEN", "An account with this email already exists. Sign in instead.");
    throw e;
  }
  const p = toPrincipal(row!);
  // With email verification off (config.emailVerification) the account counts as verified at sign-up.
  const verified = test || !config.emailVerification();
  if (!verified) await issueVerification(p.id, email, name);
  return { ...p, verified };
}

export async function signInWithPassword(emailRaw: string, password: string, ip?: string | null): Promise<Principal> {
  const email = normalizeEmail(emailRaw);
  if (!(await allow(`signin:email:${inboxKey(email)}`, 10, 900)) || !(await allow(`signin:ip:${ip ?? "?"}`, 50, 900))) throw limited();
  const [row] = await sql()<(PrincipalRow & { password_hash: string | null })[]>`
    select id, kind, name, email, avatar_url, is_platform_admin, password_hash from one.principals
    where kind = 'user' and lower(email) = ${email} and deleted_at is null`;
  const ok = await verifyPassword(password, row?.password_hash ?? null);
  if (!row || !ok) throw new AuthError("INVALID_CREDENTIALS", "Email or password is incorrect.");
  return toPrincipal(row);
}

/** Creates a session and returns the raw token (store it in the cookie). */
export async function createSession(principalId: string, userAgent?: string | null): Promise<{ token: string; expiresAt: Date }> {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400_000);
  await sql()`insert into one.sessions (principal_id, token_hash, expires_at, user_agent)
    values (${principalId}, ${sha256(token)}, ${expiresAt}, ${userAgent ?? null})`;
  return { token, expiresAt };
}

export async function principalForSession(token: string | undefined | null): Promise<(Principal & { isPlatformAdmin: boolean }) | null> {
  if (!token) return null;
  const [row] = await sql()<PrincipalRow[]>`
    select p.id, p.kind, p.name, p.email, p.avatar_url, p.is_platform_admin
    from one.sessions s join one.principals p on p.id = s.principal_id
    where s.token_hash = ${sha256(token)} and s.expires_at > now() and p.deleted_at is null`;
  return row ? { ...toPrincipal(row), isPlatformAdmin: row.is_platform_admin } : null;
}

export async function destroySession(token: string | undefined | null): Promise<void> {
  if (token) await sql()`delete from one.sessions where token_hash = ${sha256(token)}`;
}

/**
 * Magic link: always responds the same way (no account enumeration). Creates the account on first use.
 * Limits: per inbox (hour + day), per IP, and a global hourly ceiling, so nobody can make One mail arbitrary
 * addresses without bound.
 */
export async function requestMagicLink(emailRaw: string, next?: string, ip?: string | null): Promise<void> {
  const email = cleanEmail(emailRaw);
  if (!email) throw new AuthError("INVALID_INPUT", "Enter a valid email.");
  const box = inboxKey(email);
  if (
    !(await allow(`magic:email:${box}`, LIMITS.magicPerAddressHour, 3600)) ||
    !(await allow(`magic:email-day:${box}`, LIMITS.magicPerAddressDay, 86400)) ||
    !(await allow(`magic:ip:${ip ?? "?"}`, LIMITS.magicPerIpHour, 3600)) ||
    !(await allow("magic:global", LIMITS.magicGlobalHour, 3600))
  ) throw limited();
  const token = randomToken();
  await sql()`insert into one.magic_links (token_hash, email, expires_at)
    values (${sha256(token)}, ${email}, now() + interval '20 minutes')`;
  const link = `${config.appUrl()}/auth/magic?token=${encodeURIComponent(token)}${next ? `&next=${encodeURIComponent(next)}` : ""}`;
  await sendSystemEmail({
    to: [email],
    subject: "Your sign-in link",
    text: `Click to sign in:\n\n${link}\n\nThe link expires in 20 minutes. If you did not ask for it, ignore this email.`,
  });
}

/** Consuming a magic link proves the inbox. A first-time link creates the account (consent shown on the sign-in page). */
/** The address a sign-in link is for (unused and unexpired), so the page can say which account you are signing in to. */
export async function magicLinkEmail(token: string): Promise<string | null> {
  if (!token) return null;
  const [r] = await sql()<{ email: string }[]>`select email from one.magic_links where token_hash = ${sha256(token)} and used_at is null and expires_at > now()`;
  return r?.email ?? null;
}

export async function consumeMagicLink(token: string): Promise<Principal> {
  const [ml] = await sql()<{ email: string }[]>`
    update one.magic_links set used_at = now()
    where token_hash = ${sha256(token)} and used_at is null and expires_at > now()
    returning email`;
  if (!ml) throw new AuthError("INVALID_TOKEN", "This sign-in link is invalid or has expired.");
  const [existing] = await sql()<PrincipalRow[]>`
    select id, kind, name, email, avatar_url, is_platform_admin from one.principals where kind = 'user' and lower(email) = ${ml.email} and deleted_at is null`;
  if (existing) {
    // First proof of inbox ownership: drop any password set before verification and end other sessions.
    const [v] = await sql()<{ cleared: boolean }[]>`
      update one.principals p set email_verified_at = now(), password_hash = null
      where id = ${existing.id} and email_verified_at is null and password_hash is not null returning true as cleared`;
    if (v?.cleared) await sql()`delete from one.sessions where principal_id = ${existing.id}`;
    else await sql()`update one.principals set email_verified_at = coalesce(email_verified_at, now()) where id = ${existing.id}`;
    await sql()`update one.email_verifications set used_at = coalesce(used_at, now()) where principal_id = ${existing.id}`;
    return toPrincipal(existing);
  }
  if (!config.openSignup()) throw new AuthError("SIGNUP_CLOSED", "Sign-up is closed.");
  const [row] = await sql()<PrincipalRow[]>`
    insert into one.principals (kind, name, email, email_verified_at, terms_version, terms_accepted_at)
    values ('user', ${ml.email.split("@")[0]!}, ${ml.email}, now(), ${TERMS_VERSION}, now())
    returning id, kind, name, email, avatar_url, is_platform_admin`;
  return toPrincipal(row!);
}

/* ───────── email verification (password sign-ups) ───────── */

/** Whether the user has proved their email. Unknown / deleted principals count as not verified. */
export async function isEmailVerified(principalId: string): Promise<boolean> {
  const [r] = await sql()<{ v: boolean }[]>`
    select email_verified_at is not null as v from one.principals where id = ${principalId} and kind = 'user' and deleted_at is null`;
  return !!r?.v;
}

export async function verificationState(principalId: string): Promise<{ email: string; verified: boolean; lastSentAt: Date | null } | null> {
  const [r] = await sql()<{ email: string; verified: boolean; last: Date | null }[]>`
    select p.email, p.email_verified_at is not null as verified,
      (select max(v.created_at) from one.email_verifications v where v.principal_id = p.id) as last
    from one.principals p where p.id = ${principalId} and p.kind = 'user' and p.deleted_at is null`;
  return r ? { email: r.email, verified: r.verified, lastSentAt: r.last } : null;
}

/** New single-use link (older unused links stop working) and the email. Callers check limits first. */
async function issueVerification(principalId: string, email: string, name: string): Promise<boolean> {
  const token = randomToken();
  await sql()`update one.email_verifications set used_at = now() where principal_id = ${principalId} and used_at is null`;
  await sql()`insert into one.email_verifications (token_hash, principal_id, email, expires_at)
    values (${sha256(token)}, ${principalId}, ${email}, now() + make_interval(hours => ${VERIFY_HOURS}))`;
  // Per-inbox daily cap also covers the first email (one inbox can't be flooded by sign-ups under new +tags).
  if (!(await allow(`verify:addr:${inboxKey(email)}`, LIMITS.verifyPerAddressDay, 86400))) return false;
  const m = verificationEmail(name, `${config.appUrl()}/auth/verify?token=${encodeURIComponent(token)}`);
  await sendSystemEmail({ to: [email], subject: m.subject, text: m.text });
  return true;
}

/** Resend the verification link (signed-in, unverified user). */
export async function resendVerification(principalId: string, ip?: string | null): Promise<void> {
  const [p] = await sql()<{ email: string; name: string; verified: boolean }[]>`
    select email, name, email_verified_at is not null as verified from one.principals where id = ${principalId} and kind = 'user' and deleted_at is null`;
  if (!p) throw new AuthError("INVALID_INPUT", "Account not found.");
  if (p.verified) return;
  if (
    !(await allow(`verify:resend:${principalId}`, LIMITS.verifyResendPerAccountHour, 3600)) ||
    !(await allow(`verify:resend-day:${principalId}`, LIMITS.verifyResendPerAccountDay, 86400)) ||
    !(await allow(`verify:ip:${ip ?? "?"}`, LIMITS.verifyPerIpHour, 3600))
  ) throw new AuthError("RATE_LIMITED", "We've sent a few links already. Check your spam folder, or try again in an hour.");
  if (!(await issueVerification(principalId, p.email, p.name)))
    throw new AuthError("RATE_LIMITED", "We've sent a few links to this address today. Check your spam folder, or try again tomorrow.");
}

/** Fix a typo in the address before it is verified. Sends a new link to the new address. */
export async function changeUnverifiedEmail(principalId: string, emailRaw: string, ip?: string | null): Promise<string> {
  const email = cleanEmail(emailRaw);
  if (!email) throw new AuthError("INVALID_INPUT", "Enter a valid email.");
  if (!(await allow(`verify:change:${principalId}`, LIMITS.changeEmailPerAccountDay, 86400)) || !(await allow(`verify:ip:${ip ?? "?"}`, LIMITS.verifyPerIpHour, 3600)))
    throw new AuthError("RATE_LIMITED", "You've changed the address a few times today. Please try again tomorrow.");
  let name: string;
  try {
    const [r] = await sql()<{ name: string }[]>`
      update one.principals set email = ${email} where id = ${principalId} and kind = 'user' and email_verified_at is null and deleted_at is null
      returning name`;
    if (!r) throw new AuthError("INVALID_INPUT", "Your email is already confirmed.");
    name = r.name;
  } catch (e) {
    if (String((e as Error).message).includes("principals_email_uq")) throw new AuthError("EMAIL_TAKEN", "An account with this email already exists.");
    throw e;
  }
  await issueVerification(principalId, email, name);
  return email;
}

/** True when the link belongs to this principal (the confirm page then needs no password). */
/** True while a verification link can still be used (exists, unused, unexpired). Lets the page say so before asking for anything. */
export async function verificationTokenUsable(token: string): Promise<boolean> {
  if (!token) return false;
  const r = await sql()`select 1 from one.email_verifications where token_hash = ${sha256(token)} and used_at is null and expires_at > now()`;
  return r.length > 0;
}

export async function verificationTokenIsFor(token: string, principalId: string): Promise<boolean> {
  const r = await sql()`select 1 from one.email_verifications where token_hash = ${sha256(token)} and principal_id = ${principalId} and used_at is null and expires_at > now()`;
  return r.length > 0;
}

/**
 * Open a verification link. The link alone is not enough when nobody is signed in as that account: whoever opens it
 * must also know the password (so a stranger who signed up with your address can't get it confirmed by you clicking).
 * Returns the principal (start a session with it when the caller wasn't signed in).
 */
export async function consumeEmailVerification(token: string, opts: { sessionPrincipalId?: string | null; password?: string; ip?: string | null }): Promise<Principal> {
  if (!(await allow(`verify:open:${opts.ip ?? "?"}`, 30, 900))) throw limited();
  const [v] = await sql()<{ principal_id: string; email: string }[]>`
    select principal_id, email from one.email_verifications where token_hash = ${sha256(token)} and used_at is null and expires_at > now()`;
  const bad = () => new AuthError("INVALID_TOKEN", "This link is invalid, already used, or expired. Sign in and ask for a new one.");
  if (!v) throw bad();
  const [p] = await sql()<(PrincipalRow & { password_hash: string | null })[]>`
    select id, kind, name, email, avatar_url, is_platform_admin, password_hash from one.principals
    where id = ${v.principal_id} and kind = 'user' and deleted_at is null and lower(email) = ${v.email}`;
  if (!p) throw bad();
  if (opts.sessionPrincipalId !== p.id) {
    if (!(await allow(`signin:email:${inboxKey(v.email)}`, 10, 900))) throw limited();
    if (!(await verifyPassword(opts.password ?? "", p.password_hash))) throw new AuthError("INVALID_CREDENTIALS", "That password is incorrect.");
  }
  const [used] = await sql()<{ ok: boolean }[]>`
    update one.email_verifications set used_at = now() where token_hash = ${sha256(token)} and used_at is null returning true as ok`;
  if (!used) throw bad();
  await sql()`update one.principals set email_verified_at = coalesce(email_verified_at, now()) where id = ${p.id}`;
  return toPrincipal(p);
}

/* ───────── agent tokens (agent-callable API surface) ───────── */

export async function createAgentToken(workspaceId: string, agentId: string, name = "default"): Promise<string> {
  const token = `one_agent_${randomToken(24)}`;
  await sql()`insert into one.agent_tokens (workspace_id, agent_id, name, token_hash) values (${workspaceId}, ${agentId}, ${name}, ${sha256(token)})`;
  return token;
}

export async function principalForAgentToken(token: string): Promise<{ principal: Principal; workspaceId: string } | null> {
  if (!token.startsWith("one_agent_")) return null;
  const [row] = await sql()<(PrincipalRow & { workspace_id: string })[]>`
    update one.agent_tokens t set last_used_at = now()
    from one.principals p
    where t.token_hash = ${sha256(token)} and t.revoked_at is null and p.id = t.agent_id
    returning p.id, p.kind, p.name, p.email, p.avatar_url, p.is_platform_admin, t.workspace_id`;
  return row ? { principal: toPrincipal(row), workspaceId: row.workspace_id } : null;
}
