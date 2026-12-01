/** Pure helpers for the email area (no database, no core). Unit-tested in ./test. */
import type { ConsentBasis, ConsentEvent } from "../../domain/consent.ts";
import type { Condition, Rule } from "../../domain/segments.ts";

/** How a person chose (or did not choose) to get email, as picked by the person adding/importing them. */
export type ConsentChoice = "express" | "implied" | "none";
export const CONSENT_CHOICES: Array<{ value: ConsentChoice; label: string; hint: string }> = [
  { value: "express", label: "They asked to get emails", hint: "Signed up, ticked a box or asked you directly." },
  { value: "implied", label: "Existing customers", hint: "Bought from you recently. Allowed for up to 2 years." },
  { value: "none", label: "Not yet, don't email them", hint: "Saved as contacts; no marketing email." },
];

export function isConsentChoice(v: unknown): v is ConsentChoice {
  return v === "express" || v === "implied" || v === "none";
}

/**
 * Consent event for a staff-entered contact (manual add or import). Always the "import" event, so a person
 * who opted out, bounced or complained is never resubscribed by someone else.
 */
export function consentEventFor(choice: ConsentChoice): { event: ConsentEvent; basis: ConsentBasis | null } {
  if (choice === "none") return { event: { type: "import", consent: "pending" }, basis: null };
  return { event: { type: "import", consent: "subscribed" }, basis: choice };
}

/** Sequence step delay <-> days + hours. */
export function toMinutes(days: unknown, hours: unknown): number {
  const d = Math.max(0, Math.floor(Number(days) || 0));
  const h = Math.max(0, Math.floor(Number(hours) || 0));
  return d * 1440 + h * 60;
}
export function fromMinutes(min: number): { days: number; hours: number } {
  const m = Math.max(0, Math.floor(min));
  return { days: Math.floor(m / 1440), hours: Math.floor((m % 1440) / 60) };
}
export function describeDelay(min: number): string {
  const { days, hours } = fromMinutes(min);
  if (!days && !hours) return "right away";
  const parts = [days ? `${days} day${days === 1 ? "" : "s"}` : "", hours ? `${hours} hour${hours === 1 ? "" : "s"}` : ""].filter(Boolean);
  return `after ${parts.join(" ")}`;
}

/** Rule-builder value typed by a person: "true"/"false" become booleans so attrs.customer eq true matches. */
export function coerceRuleValue(op: string, raw: unknown): unknown {
  if (op === "exists" || op === "not_exists") return undefined;
  if (op === "within_days" || op === "older_than_days") return Math.max(0, Number(raw) || 0);
  if (op === "in" || op === "not_in") {
    if (Array.isArray(raw)) return raw;
    return String(raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t === "true") return true;
    if (t === "false") return false;
    return t;
  }
  return raw;
}

/** The flat shape the rule builder edits: one match mode + a list of conditions. */
export interface FlatRule { match: "all" | "any"; conditions: Condition[] }

export function flattenRule(rule: unknown): FlatRule {
  const r = rule as Partial<Record<"all" | "any", unknown>> | null;
  const match: "all" | "any" = r && Array.isArray(r.any) ? "any" : "all";
  const list = (r && Array.isArray(r[match]) ? r[match] : []) as Array<Rule | Condition>;
  return { match, conditions: list.filter((c): c is Condition => typeof (c as Condition).field === "string") };
}

export function buildRule(flat: FlatRule): Rule {
  const conditions = flat.conditions.map((c) => {
    const value = coerceRuleValue(c.op, c.value);
    return value === undefined ? { field: c.field, op: c.op } : { field: c.field, op: c.op, value };
  });
  return flat.match === "any" ? { any: conditions } : { all: conditions };
}

/**
 * The plain-text part lists button links as raw URLs; swap each trackable URL for its tracked form so clicks
 * from text-only mail clients are counted too. Longest URLs first so a prefix never clobbers a longer link.
 */
export function trackTextLinks(text: string, links: string[], track: (href: string) => string): string {
  let out = text;
  for (const url of [...links].sort((a, b) => b.length - a.length)) out = out.split(url).join(track(url));
  return out;
}

/** /p/<ws>/<module>/... (publicHref) -> /api/public/<ws>/<module>/... for routes served by publicApi. */
export function publicApiFromPageHref(pageHref: string, workspaceSlug: string): string {
  const marker = `/p/${workspaceSlug}/`;
  const at = pageHref.indexOf(marker);
  if (at < 0) throw new Error("unexpected public link shape");
  return `${pageHref.slice(0, at)}/api/public/${workspaceSlug}/${pageHref.slice(at + marker.length)}`;
}

/** 1x1 transparent GIF. */
export const PIXEL_GIF = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"), (c) => c.charCodeAt(0));

/**
 * Email permission labels. ONE label set shared with CRM (W2 checker 3, M2; agreed by wall with crm, whose copy is
 * crm/src/domain/consent.ts SHARED_PERMISSION_LABELS): the same person reads the same words and tones in both apps.
 * Change a word here only together with CRM. "Bounced" and "Marked as spam" exist only in Marketing.
 */
export const SHARED_PERMISSION_LABELS = {
  subscribed: { label: "Subscribed", tone: "success" },
  implied: { label: "Existing customer", tone: "neutral" },
  none: { label: "No permission", tone: "neutral" },
  pending: { label: "No consent yet", tone: "neutral" },
  unsubscribed: { label: "Unsubscribed", tone: "neutral" },
} as const;

/** What CRM recorded for someone Marketing has no consent for yet (consent "pending"): shown instead of "No consent yet". */
export type CrmPermissionMark = "none" | "implied" | null;

/** Short readable label for a consent value (crmMark: CRM's permission for a pending contact; true = legacy "none"). */
export function consentLabel(consent: string, crmMark: CrmPermissionMark | boolean = null): { label: string; tone: "success" | "neutral" | "warning" | "danger" } {
  const L = SHARED_PERMISSION_LABELS;
  const mark = crmMark === true ? "none" : crmMark === false ? null : crmMark;
  if (consent === "pending" && mark) return { ...L[mark] };
  switch (consent) {
    case "subscribed": return { ...L.subscribed };
    case "unsubscribed": return { ...L.unsubscribed };
    case "bounced": return { label: "Bounced", tone: "warning" };
    case "complained": return { label: "Marked as spam", tone: "danger" };
    default: return { ...L.pending };
  }
}

/**
 * The note for someone who signed up on a form while CRM records "No permission" (same words in CRM; consent
 * adjudication 2026-11-28). null when it does not apply.
 */
export function signedUpAfterNoNote(consent: string, at: string | null | undefined): string | null {
  if (consent !== "subscribed" || !at) return null;
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return null;
  return `Signed up again on ${utcDay(d)} after permission was removed`;
}

/** "Nov 28, 2026" in UTC, so Marketing and CRM show the same date for the same moment. */
function utcDay(d: Date): string {
  return d.toLocaleDateString("en", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

/**
 * The note for someone who ticked a form's permission box after they unsubscribed, bounced or marked an email as spam.
 * A form can't prove the address is theirs, so it doesn't undo that (CRM may still record the sign-up and staff may
 * restore permission there); this tells staff why Marketing still won't email them. null when it does not apply.
 */
export function signedUpWhileOutNote(consent: string, at: string | null | undefined): string | null {
  if (!at) return null;
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return null;
  const why = consent === "unsubscribed" ? "they unsubscribed earlier, and a form sign-up can't confirm the address is theirs"
    : consent === "bounced" ? "emails to this address bounced"
    : consent === "complained" ? "they marked an email as spam"
    : null;
  return why ? `Signed up again on ${utcDay(d)}. Still not emailed: ${why}` : null;
}

/**
 * Leave out of the send list everyone who signed up again after CRM "No permission": staff's No stays in force, and
 * the send-time CRM check would skip them anyway, so the estimate ("will send") matches what is sent.
 */
export function holdSignedUpAfterNo<T extends { signedUpAfterNoAt?: string | null }, R extends string>(
  p: { send: Array<{ recipient: T; email: string }>; suppressed: Array<{ recipient: T; reason: R }> },
): { send: Array<{ recipient: T; email: string }>; suppressed: Array<{ recipient: T; reason: R | "crm_no_permission" }> } {
  const send = p.send.filter((s) => !s.recipient.signedUpAfterNoAt);
  const held = p.send.filter((s) => !!s.recipient.signedUpAfterNoAt).map((s) => ({ recipient: s.recipient, reason: "crm_no_permission" as const }));
  return { send, suppressed: [...p.suppressed, ...held] };
}

/**
 * Someone a send leaves out for lack of permission: unsubscribed, bounced, complained, CRM "No permission", or a
 * subscription that was withdrawn (pending with a consent date). Never someone who could be emailed, so adding them
 * to a send list only adds Skipped rows (J3b). People who were simply never asked are not listed.
 */
export function permissionExcluded(c: { consent: string; noPermission?: boolean; consentAt?: string | null }): boolean {
  if (c.consent === "unsubscribed" || c.consent === "bounced" || c.consent === "complained") return true;
  return c.consent === "pending" && (!!c.noPermission || !!c.consentAt);
}

/**
 * The one send/skip split used by the estimate and the fan-out (so the count shown is what is sent): consent +
 * test-recipient checks, the "signed up again after No" hold, and CRM "No permission" named as such.
 */
export function splitAudience<T extends { signedUpAfterNoAt?: string | null; noPermission?: boolean }, R extends string>(
  p: { send: Array<{ recipient: T; email: string }>; suppressed: Array<{ recipient: T; reason: R }> },
): { send: Array<{ recipient: T; email: string }>; suppressed: Array<{ recipient: T; reason: R | "crm_no_permission" }> } {
  const h = holdSignedUpAfterNo(p);
  return { send: h.send, suppressed: h.suppressed.map((s) => (s.reason === "no_consent" && s.recipient.noPermission ? { ...s, reason: "crm_no_permission" as const } : s)) };
}

/** One plain line under the label for a pending contact CRM marked (why they are not in broadcasts). */
export function crmMarkHint(consent: string, mark: CrmPermissionMark): string | null {
  if (consent !== "pending") return null;
  if (mark === "implied") return "Existing customer in CRM. Not in broadcasts until they say yes.";
  if (mark === "none") return "CRM records no permission. Not emailed.";
  return null;
}

/** Why a message was not sent, in plain words. */
export function suppressReasonLabel(reason: string | null | undefined): string {
  switch (reason) {
    case "invalid_email": return "Not a valid address";
    case "unsubscribed": return "Unsubscribed";
    case "bounced": return "Address bounced before";
    case "complained": return "Marked an email as spam";
    case "no_consent": return "Hasn't agreed to get emails";
    case "implied_consent_expired": return "Customer permission expired (2 years)";
    case "not_on_staging_allowlist": return "Not on the test recipients list";
    case "duplicate": return "Duplicate address";
    case "crm_no_permission": return "No permission in CRM";
    case "crm_opted_out": return "Opted out in CRM";
    case "crm_unchecked": return "Couldn't check permission in CRM";
    case "archived": return "Removed from an import in CRM";
    default: return reason ?? "";
  }
}

/** Plain-text clean-up for names/labels coming from the API. */
export function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return t ? t.slice(0, max) : null;
}

/** Tags from an array or a comma-separated string: trimmed, unique, max 20 of 40 chars. */
export function cleanTags(v: unknown): string[] {
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [];
  const out = new Set<string>();
  for (const t of list) {
    const s = typeof t === "string" ? t.trim().slice(0, 40) : "";
    if (s) out.add(s);
  }
  return [...out].slice(0, 20);
}

/* ───────── consent change fan-out (no echo loops) ───────── */

/**
 * Where a consent change came from. "person" = the recipient (unsubscribe link, one-click header);
 * "staff" = a team member or agent; "provider" = bounce/complaint feedback; "crm" = mirrored from a CRM opt-out.
 */
export type ConsentOrigin = "person" | "staff" | "provider" | "crm";
export type ConsentNotice = "marketing.contact.unsubscribed" | "marketing.contact.consent_changed";

/**
 * Which marketing events a consent change emits. Opt-out is one fact in two places: the module that records it
 * first emits; the other mirrors it silently. A change that came from CRM therefore emits nothing (no echo loop).
 */
export function consentNotices(origin: ConsentOrigin, changed: boolean, consent: string): ConsentNotice[] {
  if (!changed || origin === "crm") return [];
  if (consent === "unsubscribed" && origin === "person") return ["marketing.contact.unsubscribed", "marketing.contact.consent_changed"];
  return ["marketing.contact.consent_changed"];
}

/* ───────── click redirect ───────── */

/**
 * Destination for a tracked click: only a URL recorded on that message (by index) and only http(s).
 * Anything else returns null, so the redirect can never be pointed at an arbitrary site.
 */
export function clickTarget(links: unknown, index: unknown): string | null {
  if (!Array.isArray(links)) return null;
  const i = typeof index === "number" ? index : typeof index === "string" && /^\d+$/.test(index) ? Number(index) : NaN;
  if (!Number.isInteger(i) || i < 0 || i >= links.length) return null;
  const url = links[i];
  if (typeof url !== "string" || /[\s"'<>\u0000-\u001f]/.test(url)) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/* ───────── CRM payloads (read defensively: fields may be missing) ───────── */

export type CrmConsentBasis = "express" | "implied" | "none";
export interface CrmContactFacts {
  crmId: string | null; email: string | null; name: string | null; optedOut: boolean; mergedFromId: string | null;
  consentBasis: CrmConsentBasis | null | undefined; consentRecordedAt: string | null; changedFields: string[] | null;
}

/**
 * What a CRM "Permission to message" value does to the marketing mirror. One fact, two places:
 *  - "Said yes" subscribes someone who has no consent yet (never someone who opted out, bounced or complained:
 *    only their own action brings them back). "Existing customer" is not auto-subscribed (cannot be dated).
 *  - Changing it to "Existing customer" / "Not recorded" withdraws a subscription that CRM itself gave, and only then;
 *    a person who subscribed themselves stays subscribed.
 *  - Changing it to "No permission" (an explicit edit of that field) withdraws ANY subscription, including one the
 *    person gave on a form: staff saying no is never overridden by an older yes (W2 checker 5 B2). Also when a new
 *    CRM contact is saved with "No permission" (CRM's field starts blank, so that is a choice). Not on merge.
 *    Reversible: setting "Said yes" again re-subscribes. Sending also asks CRM at send time (crmSendBlock).
 *  - For someone with no consent yet, "No permission" is recorded so the label matches CRM (never emailed either way).
 *  - Unchanged on an update (another field edited) does nothing, so marketing-side changes are not overwritten.
 */
/** consent_source marking a contact with no consent yet whom CRM records as "No permission". */
export const CRM_NO_PERMISSION = "crm_none";
/** consent_source marking a contact with no consent yet whom CRM records as "Existing customer or inquiry". */
export const CRM_IMPLIED = "crm_implied";

/** The CRM mark held in consent_source for a pending contact. */
export function crmMarkOf(r: { consent: string; consent_source?: string | null }): CrmPermissionMark {
  if (r.consent !== "pending") return null;
  return r.consent_source === CRM_NO_PERMISSION ? "none" : r.consent_source === CRM_IMPLIED ? "implied" : null;
}
/** consent_source value for a CRM mark. */
export function crmMarkSource(mark: CrmPermissionMark): string {
  return mark === "none" ? CRM_NO_PERMISSION : mark === "implied" ? CRM_IMPLIED : "crm";
}

export type CrmConsentAction =
  | { type: "subscribe"; basis: "express" | "implied" }
  | { type: "withdraw"; mark: CrmPermissionMark; anySource?: boolean }
  | { type: "mark"; mark: CrmPermissionMark }
  /** CRM no longer says "No permission" for someone who signed up again meanwhile: drop the "signed up again" note. */
  | { type: "clear_after_no" };

export function crmConsentAction(
  current: { consent: string; consent_source?: string | null; signed_up_after_no_at?: unknown } | null,
  f: Pick<CrmContactFacts, "consentBasis" | "changedFields"> & { consentRecordedAt?: string | null },
  isCreate: boolean,
): CrmConsentAction | null {
  if (!current || f.consentBasis === undefined) return null;
  const changed = isCreate || !f.changedFields || f.changedFields.includes("consent_basis") || f.changedFields.includes("consentBasis") || f.changedFields.includes("merged");
  if (!changed) return null;
  // Signed up again after "No permission" and CRM now says anything else (staff restored it, or changed it): the
  // person's own sign-up stands and is sent; the note goes. Consent adjudication 2026-11-28.
  if (current.consent === "subscribed" && current.signed_up_after_no_at && f.consentBasis !== "none") return { type: "clear_after_no" };
  if (f.consentBasis === "express") {
    return current.consent === "pending" ? { type: "subscribe", basis: f.consentBasis } : null;
  }
  // "Existing customer" consent runs 2 years from the customer relationship. CRM records when the field was set,
  // not when the relationship started, so it cannot be dated: not subscribed automatically (maintainer review).
  // Someone with no consent yet gets the CRM label ("Existing customer" / "No permission") so both apps say the same.
  const mark: CrmPermissionMark = f.consentBasis === "implied" ? "implied" : f.consentBasis === "none" ? "none" : null;
  if (current.consent === "pending") {
    return crmMarkOf(current) === mark ? null : { type: "mark", mark };
  }
  // Staff explicitly set "No permission" (an edit of that field, or a new CRM contact saved with it: CRM's field
  // starts blank): withdraw whatever the subscription's source (W2 checker 5 B2). Not on merge.
  const explicit = isCreate || (!!f.changedFields && (f.changedFields.includes("consent_basis") || f.changedFields.includes("consentBasis")));
  if (mark === "none" && explicit && current.consent === "subscribed") {
    return current.consent_source === "crm" ? { type: "withdraw", mark } : { type: "withdraw", mark, anySource: true };
  }
  if (isCreate) return null;
  // "Existing customer" / "No permission" / "Not recorded" withdraws only a subscription CRM itself gave ("Said yes"
  // earlier): an existing customer is not in broadcasts until they say yes, the same rule as for a new contact.
  return current.consent === "subscribed" && current.consent_source === "crm" ? { type: "withdraw", mark } : null;
}

/**
 * Send-time check against CRM, the record of truth for a person it holds (W2 B2 parent adjudication). Does not
 * depend on CRM -> Marketing events having arrived. `crm` = crm.getContact result (null: CRM has no such person).
 * Blocks: opted out in CRM; "No permission" in CRM; a subscription CRM itself gave that CRM no longer backs
 * ("Said yes" changed to anything else). A person's own sign-up with CRM "Existing customer"/"Not recorded" is sent.
 */
export function crmSendBlock(
  local: { consent_source?: string | null },
  crm: { optedOutEmail?: boolean; consent?: { basis?: string | null; emailOptOutAt?: string | null } | null } | null,
): "crm_no_permission" | "crm_opted_out" | null {
  if (!crm) return null;
  if (crm.optedOutEmail || crm.consent?.emailOptOutAt) return "crm_opted_out";
  const basis = crm.consent?.basis ?? null;
  if (basis === "none") return "crm_no_permission";
  if (local.consent_source === "crm" && basis !== "express") return "crm_no_permission";
  return null;
}

export function crmContactFacts(payload: unknown): CrmContactFacts {
  const p = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const first = str(p.firstName), last = str(p.lastName);
  const name = str(p.name) ?? ([first, last].filter(Boolean).join(" ") || null);
  const email = str(p.email);
  const consent = p.consent && typeof p.consent === "object" && !Array.isArray(p.consent) ? (p.consent as Record<string, unknown>) : null;
  return {
    crmId: str(p.contactId),
    email: email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email.toLowerCase() : null,
    name: name ? name.slice(0, 200) : null,
    optedOut: p.optedOut === true || p.optedOutEmail === true || !!str(consent?.emailOptOutAt),
    // CRM "Permission to message" (payload consent: {basis, recordedAt, emailOptOutAt}; flat names accepted too):
    // express ("Said yes"), implied ("Existing customer or inquiry"), none, or null = not recorded.
    // undefined = the payload did not say (older CRM payloads).
    consentBasis: (() => {
      const has = consent ? "basis" in consent : "consentBasis" in p;
      if (!has) return undefined;
      const b = consent ? consent.basis : p.consentBasis;
      return b === "express" || b === "implied" || b === "none" ? b : null;
    })(),
    consentRecordedAt: (() => {
      const raw = consent ? consent.recordedAt : p.consentRecordedAt;
      const t = typeof raw === "string" ? Date.parse(raw) : NaN;
      return Number.isNaN(t) || t > Date.now() + 60_000 ? null : new Date(t).toISOString();
    })(),
    changedFields: Array.isArray(p.changedFields) ? p.changedFields.filter((x): x is string => typeof x === "string") : null,
    // CRM merge: crm.contact.updated on the survivor with changedFields ["merged"] and mergedFrom {contactId, email}.
    mergedFromId: (() => {
      const m = p.mergedFrom && typeof p.mergedFrom === "object" ? (p.mergedFrom as Record<string, unknown>) : null;
      return m ? str(m.contactId) : null;
    })(),
  };
}

/** One-click unsubscribe (RFC 8058) posts exactly this form body. */
export function isOneClickBody(body: Record<string, unknown>): boolean {
  return body["List-Unsubscribe"] === "One-Click";
}

/* ───────── core send refusals ───────── */

/**
 * Core refuses workspace email before it reaches the provider: owner not verified, the workspace's (or new account's)
 * daily cap, or the platform's hourly cap. Every later send in the same window would be refused too, so the senders
 * stop and wait instead of trying every recipient or every tick. Core gives no code yet, only its text
 * (core/src/integrations/email.ts sendTrust + caps); unknown failures stay ordinary failures.
 */
export type SendRefusalKind = "unverified" | "workspace_daily" | "account_daily" | "busy";
export interface SendRefusal { kind: SendRefusalKind; retryAt: Date; text: string }

const nextUtcDay = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 1));
const nextUtcHour = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours() + 1, 1));

export function sendRefusal(error: string | null | undefined, now: Date = new Date()): SendRefusal | null {
  const e = (error ?? "").toLowerCase();
  if (e.startsWith("verify your email address")) {
    return { kind: "unverified", retryAt: new Date(now.getTime() + 3600_000),
      text: "Email is paused until the workspace owner verifies their email address. Once they have, paused emails go out within the hour." };
  }
  if (e.startsWith("daily email limit reached for new workspaces")) {
    return { kind: "account_daily", retryAt: nextUtcDay(now),
      text: "Your new workspaces have used today's shared email allowance. The rest go out automatically after 00:00 UTC." };
  }
  if (e.startsWith("daily email limit reached")) {
    return { kind: "workspace_daily", retryAt: nextUtcDay(now),
      text: "This workspace has used today's email allowance. The rest go out automatically after 00:00 UTC." };
  }
  if (e.startsWith("email is busy right now")) {
    return { kind: "busy", retryAt: nextUtcHour(now), text: "Email is busy right now. The rest go out automatically within the hour." };
  }
  return null;
}

/**
 * Tracked-click links live on the hosted-sites host, not the app's: the app origin
 * must not redirect to whatever a workspace put in an email. `href` is the click path built under the sites prefix
 * (/api/public/<ws>/marketing/s/-/c/<token>; "-" can never be a site slug). With ONE_SITES_HOST set it is rewritten
 * onto that host; unset (dev, staging) it stays on the app origin like hosted sites do.
 */
export function onSitesHost(href: string, sitesHost: string | null | undefined): string {
  const host = (sitesHost ?? "").trim().toLowerCase();
  if (!host) return href;
  let path = href;
  try { const u = new URL(href); path = u.pathname + u.search; } catch { /* already a path */ }
  return `https://${host}${path.startsWith("/") ? path : `/${path}`}`;
}

/** Path segments of the click route under the sites prefix (see onSitesHost). */
export const CLICK_SEGMENTS = ["s", "-", "c"] as const;
