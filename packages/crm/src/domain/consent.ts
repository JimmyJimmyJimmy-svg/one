/**
 * Opt-out is one fact held in two places (CRM + marketing). Rule: the module that records it first emits;
 * the other mirrors it silently, so an opt-out never echoes back and forth between the two.
 */
import { isValidEmail } from "./dedupe.ts";

export type OptOutOrigin = "person" | "reply" | "provider" | "staff" | "marketing";

/** Events CRM publishes after recording an opt-out. A change mirrored from marketing publishes nothing. */
export function optOutNotices(origin: OptOutOrigin, changed: boolean): "crm.contact.opted_out"[] {
  if (!changed || origin === "marketing") return [];
  return ["crm.contact.opted_out"];
}

/** Marketing consent states that mean "do not email this person" on the CRM side. Bounces stay with marketing. */
const MIRRORED = new Set(["unsubscribed", "complained"]);
export function marketingConsentMeansOptOut(consent: string): boolean {
  return MIRRORED.has(String(consent).toLowerCase());
}

/** Split a single "name" field from a form into first / last. */
export function splitName(name: string | null | undefined): { firstName: string | null; lastName: string | null } {
  // "Lovelace, Ada" (exports from Outlook and many address books) is last name first.
  const comma = String(name ?? "").split(",").map((x) => x.trim());
  if (comma.length === 2 && comma[0] && comma[1]) return { firstName: comma[1], lastName: comma[0] };
  const parts = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: null, lastName: null };
  if (parts.length === 1) return { firstName: parts[0]!, lastName: null };
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1]! };
}

/**
 * Lead fields from another app's form, cleaned so they fit CRM's limits instead of failing (a failed handler would
 * retry the same input forever and the lead would be lost). Returns null only when there is no usable email.
 */
export function cleanLead(i: { email?: unknown; name?: unknown; firstName?: unknown; lastName?: unknown; phone?: unknown; company?: unknown }):
  { email: string; firstName: string | null; lastName: string | null; phone: string | null; company: string | null } | null {
  const text = (v: unknown, max: number) => { const t = typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max).trim() : ""; return t || null; };
  const email = typeof i.email === "string" ? i.email.trim().toLowerCase() : "";
  if (!isValidEmail(email)) return null; // same rule as contact creation, so a cleaned lead never fails later (checker M9)
  const split = i.firstName === undefined && i.lastName === undefined ? splitName(typeof i.name === "string" ? i.name : null) : { firstName: i.firstName, lastName: i.lastName };
  const phone = typeof i.phone === "string" ? i.phone.replace(/[^\d+()\-.\s x]/gi, "").trim().slice(0, 40) || null : null;
  return { email, firstName: text(split.firstName, 100), lastName: text(split.lastName, 100), phone, company: text(i.company, 200) };
}

/**
 * Email permission label. ONE label set shared with Marketing (W2 checker 3, M2): the same words and tones appear in
 * CRM (contact badge, permission picker) and Marketing (audience) for the same person. Agreed by wall with
 * marketing; changing a word here means changing it there too (see SHARED_PERMISSION_LABELS below).
 */
export type PermissionTone = "success" | "neutral" | "warning" | "danger";
/** The shared set: state -> {label, tone}. Marketing shows exactly these for the same states. */
export const SHARED_PERMISSION_LABELS = {
  subscribed: { label: "Subscribed", tone: "success" },
  implied: { label: "Existing customer", tone: "neutral" },
  none: { label: "No permission", tone: "neutral" },
  pending: { label: "No consent yet", tone: "neutral" },
  unsubscribed: { label: "Unsubscribed", tone: "neutral" },
} as const satisfies Record<string, { label: string; tone: PermissionTone }>;

export function emailPermission(c: { consentBasis: string | null | undefined; emailOptedOut: boolean }): { label: string; tone: PermissionTone; hint: string | null } {
  const L = SHARED_PERMISSION_LABELS;
  if (c.emailOptedOut) return { ...L.unsubscribed, hint: "They unsubscribed. No email of any kind." };
  if (c.consentBasis === "express") return { ...L.subscribed, hint: "They said yes: one-to-one email and broadcasts." };
  if (c.consentBasis === "implied") return { ...L.implied, hint: "One-to-one email is fine; not in broadcasts until they say yes." };
  if (c.consentBasis === "none") return { ...L.none, hint: "Don't send them marketing email." };
  return { ...L.pending, hint: "Not recorded yet. Not in broadcasts." };
}

/** Contact lifecycle once one of their invoices is paid: leads and prospects become customers; others stay. */
export function lifecycleAfterPaid(current: string | null | undefined): string | null {
  return !current || current === "lead" || current === "prospect" ? "customer" : null;
}
/** Permission picker: the same words as the badge (unrecorded = "No consent yet"). */
export const PERMISSION_OPTIONS = [
  { value: "", label: SHARED_PERMISSION_LABELS.pending.label },
  { value: "express", label: "Said yes (subscribed)" },
  { value: "implied", label: "Existing customer or inquiry" },
  { value: "none", label: SHARED_PERMISSION_LABELS.none.label },
];

/**
 * Permission picker on a contact (checker 7, J3a: after an unsubscribe it still read "Said yes (subscribed)").
 * Unsubscribed from email -> locked, one option reading "Unsubscribed" (a disabled select is not sent, so the stored
 * value is kept; only the person signing up again lifts an unsubscribe).
 */
export function permissionPicker(c: { consentBasis: string | null | undefined; emailOptedOut: boolean }): { locked: boolean; value: string; options: { value: string; label: string }[] } {
  const value = c.consentBasis ?? "";
  if (c.emailOptedOut) return { locked: true, value, options: [{ value, label: SHARED_PERMISSION_LABELS.unsubscribed.label }] };
  return { locked: false, value, options: PERMISSION_OPTIONS };
}

/**
 * A person says yes to marketing email in another app (form sign-up, or a subscription in Marketing) while CRM already
 * holds a contact for them (adjudication 2026-11-28). Nobody said no -> their yes is recorded ("express"). Staff set
 * "No permission" -> staff's No stays; CRM records that they signed up again so staff can restore it ("signed_up_again").
 * Unsubscribed, already a yes, or a yes older than the current permission -> nothing.
 */
export function consentOnPersonYes(c: { consentBasis: string | null | undefined; emailOptedOut: boolean; recordedAt?: Date | string | null; at?: Date | string | null }): "express" | "signed_up_again" | null {
  if (c.emailOptedOut || c.consentBasis === "express") return null;
  // A yes older than the current permission (retried / held / replayed event) says nothing about it (checker M1).
  if (c.recordedAt && c.at && new Date(c.at).getTime() <= new Date(c.recordedAt).getTime()) return null;
  return c.consentBasis === "none" ? "signed_up_again" : "express";
}

/** Line shown on the contact (same words as Marketing): only while the permission is still "No permission". */
export function signedUpAgainLine(c: { consentBasis: string | null | undefined; emailOptedOut: boolean; resignupAt: unknown }, formatted: string): string | null {
  if (!c.resignupAt || c.emailOptedOut || c.consentBasis !== "none") return null;
  return `Signed up again on ${formatted} after permission was removed`;
}

/**
 * One-to-one email to a contact marked "No permission": allowed (only opt-out refuses) but warned and confirmed
 * (W2 checker 5 m3; kept by adjudication 2026-11-28: a reply to an inquiry can be legitimate). The note names the rule.
 */
export function oneToOneEmailWarning(c: { consentBasis: string | null | undefined; emailOptedOut: boolean; name: string }): { note: string; ask: string } | null {
  if (c.emailOptedOut || c.consentBasis !== "none") return null;
  return {
    note: `${c.name} has no permission for marketing email. A one-to-one reply to something they asked is fine; don't send promotions.`,
    ask: `${c.name} has no permission for marketing email. Send this only if it replies to something they asked. Send it?`,
  };
}

/** Same date words as Marketing's line ("Nov 28, 2026"), in UTC so server-rendered page and history agree. */
export function signUpDate(d: Date | string): string {
  return new Date(d).toLocaleDateString("en", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}
