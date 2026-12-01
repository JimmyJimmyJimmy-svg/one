/**
 * Send gate: decides, per recipient, whether a marketing email may go out.
 * Every send path (broadcast fan-out, sequence step, test send) passes through `canSend`.
 * Order of checks is fixed so the recorded reason is stable.
 */
import type { Consent } from "./segments.ts";
import { normalizeEmail } from "./text.ts";

export type ConsentBasis = "express" | "implied" | "imported";

export interface Recipient {
  email: string;
  consent: Consent;
  consentBasis?: ConsentBasis | null;
  /** When consent was recorded; implied consent expires (CASL: 2 years from the business relationship). */
  consentAt?: string | null;
}

export type SuppressReason =
  | "invalid_email"
  | "unsubscribed"
  | "bounced"
  | "complained"
  | "no_consent"
  | "implied_consent_expired"
  | "not_on_staging_allowlist"
  | "duplicate"
  /** Checked with CRM right before sending: CRM says "No permission" (or no longer backs a CRM-given yes). */
  | "crm_no_permission"
  /** Checked with CRM right before sending: opted out there. */
  | "crm_opted_out"
  /** CRM holds this person but could not be asked (no access for the sending agent, or an error): not sent. */
  | "crm_unchecked"
  /** Archived in CRM (removed from an import; can be brought back): nothing is sent meanwhile. */
  | "archived";

export type SendDecision = { ok: true; email: string } | { ok: false; reason: SuppressReason };

export interface SendPolicy {
  /** In staging only addresses on this list may receive mail. `null` = production (no list). */
  allowlist: string[] | null;
  /** Implied-consent lifetime in days (default 730). */
  impliedConsentDays?: number;
  /** Test sends to a teammate skip the consent check but never the allow-list. */
  isTestSend?: boolean;
  now?: Date;
}

const DAY_MS = 86_400_000;

/** Allow-list entries may be exact addresses or `@domain.com` wildcards. */
export function onAllowlist(email: string, allowlist: string[]): boolean {
  return allowlist.some((entry) => {
    const e = entry.trim().toLowerCase();
    return e.startsWith("@") ? email.endsWith(e) : e === email;
  });
}

export function canSend(r: Recipient, policy: SendPolicy): SendDecision {
  const email = normalizeEmail(r.email);
  if (!email) return { ok: false, reason: "invalid_email" };
  if (!policy.isTestSend) {
    if (r.consent === "unsubscribed") return { ok: false, reason: "unsubscribed" };
    if (r.consent === "bounced") return { ok: false, reason: "bounced" };
    if (r.consent === "complained") return { ok: false, reason: "complained" };
    if (r.consent !== "subscribed") return { ok: false, reason: "no_consent" };
    if (r.consentBasis === "implied") {
      const days = policy.impliedConsentDays ?? 730;
      const at = r.consentAt ? Date.parse(r.consentAt) : NaN;
      const now = (policy.now ?? new Date()).getTime();
      if (Number.isNaN(at) || now - at > days * DAY_MS) return { ok: false, reason: "implied_consent_expired" };
    }
  }
  if (policy.allowlist && !onAllowlist(email, policy.allowlist)) {
    return { ok: false, reason: "not_on_staging_allowlist" };
  }
  return { ok: true, email };
}

/** Split a recipient list into deliverable and suppressed, de-duplicating by normalized email. */
export function partitionRecipients<T extends Recipient>(
  recipients: T[],
  policy: SendPolicy,
): { send: Array<{ recipient: T; email: string }>; suppressed: Array<{ recipient: T; reason: SuppressReason }> } {
  const seen = new Set<string>();
  const send: Array<{ recipient: T; email: string }> = [];
  const suppressed: Array<{ recipient: T; reason: SuppressReason }> = [];
  for (const recipient of recipients) {
    const d = canSend(recipient, policy);
    if (!d.ok) {
      suppressed.push({ recipient, reason: d.reason });
    } else if (seen.has(d.email)) {
      suppressed.push({ recipient, reason: "duplicate" });
    } else {
      seen.add(d.email);
      send.push({ recipient, email: d.email });
    }
  }
  return { send, suppressed };
}

/** Consent transitions. Unsubscribe/complaint are sticky: only a fresh express opt-in clears them. */
export type ConsentEvent =
  | { type: "opt_in"; basis: ConsentBasis }
  | { type: "unsubscribe" }
  | { type: "hard_bounce" }
  | { type: "complaint" }
  | { type: "import"; consent: Consent };

export function nextConsent(current: Consent, event: ConsentEvent): Consent {
  switch (event.type) {
    case "unsubscribe": return current === "complained" ? "complained" : "unsubscribed";
    case "complaint": return "complained";
    case "hard_bounce": return current === "complained" || current === "unsubscribed" ? current : "bounced";
    case "opt_in":
      if (current === "subscribed") return current;
      if (current === "pending") return "subscribed";
      // A person who opted out (or whose address bounced) only comes back on their own explicit action.
      return event.basis === "express" ? "subscribed" : current;
    case "import":
      // Imports never resurrect an opted-out, bounced or complained contact.
      return current === "pending" ? event.consent : current;
  }
}
