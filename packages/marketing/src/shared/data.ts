/**
 * Data helpers used by more than one area. FROZEN for the wave (parent-owned). Each takes the `sql` of an open
 * ctx.db.tx (RLS binds the workspace; we still pass workspace_id explicitly on insert).
 */
import type { ModuleContext, Sql } from "@one/contract";
import { nextConsent, type ConsentBasis, type ConsentEvent } from "../domain/consent.ts";
import type { Consent } from "../domain/segments.ts";
import type { EventKind, Utm } from "../domain/analytics.ts";
import { normalizeEmail } from "../domain/text.ts";

export interface ContactRow {
  id: string;
  email: string;
  name: string | null;
  crm_contact_id: string | null;
  consent: Consent;
  consent_basis: ConsentBasis | null;
  consent_at: string | null;
  consent_source?: string | null;
  /** The person signed up on a form while CRM recorded "No permission" (latest such sign-up). See migration 0003. */
  signed_up_after_no_at?: string | null;
  tags: string[];
  attrs: Record<string, unknown>;
  created_at: string;
  last_engaged_at: string | null;
  archived_at?: Date | string | null;
}

/**
 * Create or update an audience contact by email and apply a consent event (sticky rules from domain/consent).
 * Returns the row and whether consent changed. Name/attrs merge; never blanks existing values.
 */
export async function upsertContact(
  sql: Sql,
  ctx: ModuleContext,
  input: { email: string; name?: string | null; attrs?: Record<string, unknown>; tags?: string[]; crmContactId?: string | null; consentEvent?: ConsentEvent; consentSource?: string; utm?: Utm },
): Promise<{ contact: ContactRow; created: boolean; consentChanged: boolean }> {
  const email = normalizeEmail(input.email);
  if (!email) throw new Error("upsertContact: invalid email");
  const [existing] = await sql<ContactRow>`select * from one_marketing.contacts where workspace_id = ${ctx.workspace.id} and email = ${email} for update`;
  const before: Consent = existing?.consent ?? "pending";
  const after = input.consentEvent ? nextConsent(before, input.consentEvent) : before;
  const consentChanged = after !== before;
  // A person's own opt-in is recorded as the source even when they were already subscribed (e.g. CRM had added
  // them): a later CRM "No permission" must not withdraw consent the person gave themselves.
  const ownOptIn = input.consentEvent?.type === "opt_in" && after === "subscribed";
  const basis = input.consentEvent?.type === "opt_in" && (consentChanged || ownOptIn) ? input.consentEvent.basis : existing?.consent_basis ?? null;
  // Signed up again while CRM records "No permission" (consent adjudication 2026-11-28): staff's No stays in force for
  // sending; the date is kept so both apps can say so and the send estimate leaves them out. Only the public form
  // sends opt_in. Cleared when CRM's permission changes (applyCrmConsent).
  const signedUpAfterNo = ownOptIn && !!existing &&
    ((existing.consent === "pending" && existing.consent_source === "crm_none") || !!existing.signed_up_after_no_at);
  // Archived in CRM (M3) and the address is used again (own sign-up, staff add, import; not an opt-out): the row is
  // shown again as its own person, unlinked from the archived CRM record (CRM lets the address be used again; a later
  // Bring back re-links by address). Opt-outs stay with the address.
  const revive = !!existing?.archived_at && !["unsubscribe", "hard_bounce", "complaint"].includes(input.consentEvent?.type ?? "");
  if (!existing) {
    const [row] = await sql<ContactRow>`
      insert into one_marketing.contacts (workspace_id, email, name, crm_contact_id, consent, consent_basis, consent_source, consent_at, unsubscribed_at, tags, attrs, first_utm)
      values (${ctx.workspace.id}, ${email}, ${input.name ?? null}, ${input.crmContactId ?? null}, ${after}, ${basis},
        ${consentChanged ? input.consentSource ?? null : null}, ${consentChanged ? new Date().toISOString() : null},
        ${after === "unsubscribed" ? new Date().toISOString() : null}, ${input.tags ?? []}, ${sql.json(input.attrs ?? {})},
        ${input.utm && Object.keys(input.utm).length ? sql.json(input.utm) : null})
      returning *`;
    return { contact: row!, created: true, consentChanged };
  }
  const [row] = await sql<ContactRow>`
    update one_marketing.contacts set
      name = coalesce(${input.name ?? null}, name),
      crm_contact_id = case when ${revive} then ${input.crmContactId ?? null} else coalesce(${input.crmContactId ?? null}, crm_contact_id) end,
      archived_at = case when ${revive} then null else archived_at end,
      consent = ${after},
      consent_basis = ${basis},
      consent_source = case when ${consentChanged || ownOptIn} then ${input.consentSource ?? null}
        when ${revive} and consent = 'pending' and consent_source in ('crm_none', 'crm_implied') then null else consent_source end,
      consent_at = case when ${consentChanged || ownOptIn} then now() else consent_at end,
      signed_up_after_no_at = case when ${revive} then null when ${signedUpAfterNo} then now() else signed_up_after_no_at end,
      unsubscribed_at = case when ${consentChanged && after === "unsubscribed"} then now() else unsubscribed_at end,
      tags = (select array(select distinct unnest(tags || ${input.tags ?? []}::text[]))),
      attrs = attrs || ${sql.json(input.attrs ?? {})},
      first_utm = coalesce(first_utm, ${input.utm && Object.keys(input.utm).length ? sql.json(input.utm) : null}),
      updated_at = now()
    where id = ${existing.id}
    returning *`;
  return { contact: row!, created: false, consentChanged };
}

/** Append one analytics event (pageview, form_submit, email_open, email_click, unsubscribe). */
export async function recordEvent(
  sql: Sql,
  ctx: ModuleContext,
  ev: { kind: EventKind; siteId?: string | null; pageId?: string | null; campaignId?: string | null; sendId?: string | null; messageId?: string | null; contactId?: string | null; visitorHash?: string | null; utm?: Utm; path?: string | null },
): Promise<void> {
  await sql`
    insert into one_marketing.analytics_events (workspace_id, kind, site_id, page_id, campaign_id, send_id, message_id, contact_id, visitor_hash, utm, path)
    values (${ctx.workspace.id}, ${ev.kind}, ${ev.siteId ?? null}, ${ev.pageId ?? null}, ${ev.campaignId ?? null}, ${ev.sendId ?? null},
      ${ev.messageId ?? null}, ${ev.contactId ?? null}, ${ev.visitorHash ?? null}, ${sql.json(ev.utm ?? {})}, ${ev.path ?? null})`;
}

/** At-least-once delivery guard: true the first time (subscription, event) is seen, false afterwards. */
export async function firstDelivery(sql: Sql, ctx: ModuleContext, subscriptionId: string, eventId: string): Promise<boolean> {
  const rows = await sql`
    insert into one_marketing.processed_events (workspace_id, subscription_id, event_id)
    values (${ctx.workspace.id}, ${subscriptionId}, ${eventId}) on conflict do nothing returning event_id`;
  return rows.length === 1;
}

/** Secret for the cookieless visitor hash, created once per workspace (module setting, encrypted). */
export async function visitorSecret(ctx: ModuleContext): Promise<string> {
  const existing = await ctx.settings.get<string>("visitor_secret");
  if (typeof existing === "string" && existing.length >= 32) return existing;
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const secret = Buffer.from(bytes).toString("hex");
  await ctx.settings.set("visitor_secret", secret);
  return secret;
}

/** Staging allow-list for marketing sends (module setting; comma separated). null = production. */
export async function sendAllowlist(ctx: ModuleContext): Promise<string[] | null> {
  const mode = process.env.ONE_ENV ?? process.env.VERCEL_ENV ?? "development";
  if (mode === "production" && process.env.ONE_MARKETING_ALLOW_ALL === "1") return null;
  const raw = (await ctx.settings.get<string>("staging_allowlist")) ?? "";
  // Test recipients (e2e) are always allowed; core's adapter is log-only on staging anyway.
  return ["@example.com", ...raw.split(",").map((s) => s.trim()).filter(Boolean)];
}
