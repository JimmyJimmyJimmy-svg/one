/**
 * Account emails (verification) and the pure rules behind public sign-up. No server-only import: unit tests load it
 * directly (packages/core/src/__tests__/accounts.test.ts).
 */

/**
 * Version of the server operator's Terms + Privacy policy (ONE_TERMS_VERSION, default "1"), stored with each sign-up's
 * consent: change it when people must agree again. ONE_TERMS_DATE (optional) is shown as the effective date.
 */
export const TERMS_VERSION = (process.env.ONE_TERMS_VERSION || "").trim().slice(0, 40) || "1";
export const TERMS_DATE = (process.env.ONE_TERMS_DATE || "").trim();

/** Verification link lifetime. */
export const VERIFY_HOURS = 24;

/** Limits on public sign-up and account email (per window, fixed windows in one.rate_limits). */
export const LIMITS = {
  signupPerIpHour: 20,
  /** Default global ceiling of new password accounts per hour; ONE_SIGNUP_HOURLY_CEILING overrides. */
  signupGlobalHourDefault: 300,
  verifyResendPerAccountHour: 3,
  verifyResendPerAccountDay: 10,
  verifyPerAddressDay: 6,
  verifyPerIpHour: 20,
  changeEmailPerAccountDay: 5,
  magicPerAddressHour: 5,
  magicPerAddressDay: 10,
  magicPerIpHour: 30,
  magicGlobalHour: 1000,
  invitePerInviterDay: 100,
  invitePerRecipientDay: 5,
  workspacesPerAccountDay: 10,
} as const;

/** The hourly sign-up ceiling from the environment (invalid or missing = default). 0 = closed. */
export function signupCeiling(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return LIMITS.signupGlobalHourDefault;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : LIMITS.signupGlobalHourDefault;
}

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/;

/** Stored form of an address: trimmed, NFC, lower-case. null when it is not a usable address. */
export function cleanEmail(raw: string): string | null {
  const e = raw.normalize("NFC").trim().toLowerCase();
  if (e.length > 254 || !EMAIL_RE.test(e)) return null;
  const [local] = e.split("@");
  if (!local || local.length > 64) return null;
  return e;
}

/**
 * Key for per-address limits: one inbox = one key. Drops "+tag" everywhere and dots for Gmail, so
 * "a.b+1" and "ab" at Gmail share a limit. Never stored as the address itself.
 */
export function inboxKey(email: string): string {
  const [localRaw = "", domainRaw = ""] = email.toLowerCase().split("@");
  const domain = domainRaw === "googlemail.com" ? "gmail.com" : domainRaw;
  let local = localRaw.split("+")[0] ?? "";
  if (domain === "gmail.com") local = local.replace(/\./g, "");
  return `${local}@${domain}`;
}

/** Honeypot: the hidden "website" field must stay empty (people never see it; simple bots fill every field). */
export const HONEYPOT_FIELD = "website";
export const honeypotTripped = (value: unknown) => typeof value === "string" && value.trim().length > 0;

export function verificationEmail(name: string, link: string): { subject: string; text: string } {
  const first = name.trim().split(/\s+/)[0] || "there";
  return {
    subject: "Confirm your email for One",
    text:
      `Hi ${first},\n\nConfirm your email to finish setting up your One account:\n\n${link}\n\n` +
      `The link works once and expires in ${VERIFY_HOURS} hours.\n\n` +
      `If you did not create a One account, ignore this email. Nobody can use the account without confirming it.`,
  };
}
