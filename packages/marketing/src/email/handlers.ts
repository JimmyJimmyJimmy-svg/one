/**
 * Event consumers + jobs of the email area. Every handler is idempotent (shared/data firstDelivery keyed by the
 * subscription id + event id) and reads other modules' payloads defensively (fields may be missing).
 * Opt-out is one fact in two places: a change mirrored from CRM is recorded with origin "crm" and emits nothing.
 *
 * Replayed events (delivered late because Marketing was off; ev.replayed=true): facts are applied as usual
 * (contacts, consent, opt-outs, bounces, customer flags); automatic actions are NOT run (no sequence starts).
 * Each replayed event is listed in offline_items for review (server/offline.ts).
 */
import type { EventSubscription, JobDefinition, ModuleContext, OneEvent, Sql } from "@one/contract";
import { exitIfMatched, triggerMatches } from "../domain/sequences.ts";
import { firstDelivery } from "../shared/data.ts";
import { consentLabel, crmConsentAction, crmContactFacts, crmMarkOf, CRM_IMPLIED, CRM_NO_PERMISSION } from "./lib/util.ts";
import { applyCrmConsent, applyPersonConsent, exitEnrollments } from "./server/audience.ts";
import { saveEnrollment, seedSystemSegments, sequenceById, toDomainEnrollment, toDomainSequence, type ContactDb, type EnrollmentDb } from "./server/db.ts";
import { enrollByTrigger, runSendChunk, runTick } from "./server/engine.ts";
import { isReplayed, recordOffline, wouldStart } from "./server/offline.ts";
import { onAgentReplied, runAgentMessage } from "./server/agent.ts";

type Payload = Record<string, unknown>;
const rec = (v: unknown): Payload => (v && typeof v === "object" && !Array.isArray(v) ? (v as Payload) : {});
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Subscription helper for events this module does not declare (CRM, core): payload typed loosely on purpose. */
type Replay = { replayed: boolean; note: (summary: string, contactId?: string | null, sequenceIds?: string[]) => Promise<void> };
function sub(id: string, type: string, handler: (p: Payload, ev: OneEvent<any>, ctx: ModuleContext, sql: Sql, r: Replay) => Promise<void>): EventSubscription<any> {
  return {
    id, type: type as never,
    handler: async (ev, ctx) => {
      await ctx.db.tx(async (sql) => {
        if (!(await firstDelivery(sql, ctx, id, ev.id))) return;
        // CRM marks events it publishes while applying ITS OWN replay (CRM was off) with payload.fromReplay:
        // same policy here (facts yes, automatic emails no).
        const ownReplay = isReplayed(ev);
        const replayed = ownReplay || rec(ev.payload).fromReplay === true;
        // Listed for review only when Marketing itself was off (CRM catching up while Marketing was on is not
        // "arrived while this app was off"); automatic emails are skipped in both cases.
        const note: Replay["note"] = async (summary, contactId, sequenceIds) => {
          if (ownReplay) await recordOffline(sql, ctx, ev, { summary, contactId, sequenceIds });
        };
        await handler(rec(ev.payload), ev, ctx, sql, { replayed, note });
      });
    },
  };
}

const who = (c: { name?: string | null; email: string } | null | undefined) => (c ? c.name?.trim() || c.email : "someone");

/** Start matching sequences, or (replayed) list the ones that would have started instead. */
async function startOrList(sql: Sql, ctx: ModuleContext, r: Replay, contactId: string, match: (s: { trigger: unknown }) => boolean, summary: string) {
  if (!r.replayed) {
    await enrollByTrigger(sql, ctx, contactId, match as never);
    return;
  }
  const pausedOnOff = await ctx.settings.get<string[]>("paused_on_deactivate");
  const ids = await wouldStart(sql, contactId, match as never, Array.isArray(pausedOnOff) ? pausedOnOff : []);
  await r.note(ids.length ? `${summary} Automatic emails were not started.` : summary, contactId, ids);
}

async function contactByCrmId(sql: Sql, crmId: string | null): Promise<ContactDb | null> {
  if (!crmId) return null;
  const [c] = await sql<ContactDb>`select * from one_marketing.contacts where crm_contact_id = ${crmId}`;
  return c ?? null;
}

/**
 * Mirror a CRM contact (created/updated): find by CRM id, else by email; never steal a link held by another row,
 * never overwrite an address with one another contact already uses. New mirrors start without consent.
 */
export async function mirrorCrmContact(sql: Sql, ctx: ModuleContext, payload: unknown, isCreate = false): Promise<ContactDb | null> {
  const f = crmContactFacts(payload);
  if (!f.crmId) return null;
  if (f.mergedFromId && f.mergedFromId !== f.crmId) await absorbCrmMerge(sql, ctx, f.mergedFromId, f.crmId);
  let c: ContactDb | null | undefined = await contactByCrmId(sql, f.crmId);
  if (c) {
    let email = c.email;
    if (f.email && f.email !== c.email) {
      const [taken] = await sql`select 1 from one_marketing.contacts where email = ${f.email}`;
      if (!taken) email = f.email;
    }
    [c] = await sql<ContactDb>`update one_marketing.contacts set email = ${email}, name = coalesce(${f.name}, name), updated_at = now()
      where id = ${c.id} returning *`;
  } else if (f.email) {
    let [byEmail] = await sql<ContactDb>`select * from one_marketing.contacts where email = ${f.email}`;
    // The address of someone archived in CRM, now on a different (live) CRM record: show the row again for that
    // record (M3 checker H1; CRM lets the address be used again). Not for a restore of the same record (restoreFromCrm).
    if (byEmail?.archived_at && byEmail.crm_contact_id !== f.crmId) {
      [byEmail] = await sql<ContactDb>`update one_marketing.contacts set archived_at = null, crm_contact_id = null, signed_up_after_no_at = null,
        consent_source = case when consent = 'pending' and consent_source in (${CRM_NO_PERMISSION}, ${CRM_IMPLIED}) then null else consent_source end,
        updated_at = now() where id = ${byEmail.id} returning *`;
    }
    if (byEmail) {
      [c] = await sql<ContactDb>`update one_marketing.contacts set crm_contact_id = coalesce(crm_contact_id, ${f.crmId}),
        name = coalesce(name, ${f.name}), updated_at = now() where id = ${byEmail.id} returning *`;
      // First link to CRM of someone who already opted out here: CRM never had that fact, so tell it once.
      // Not an echo (CRM records it silently and does not re-emit).
      if (c && !byEmail.crm_contact_id && c.crm_contact_id === f.crmId && c.consent !== "subscribed" && c.consent !== "pending" && !f.optedOut) {
        await ctx.events.publish("marketing.contact.consent_changed", { contactId: c.id, email: c.email, crmContactId: c.crm_contact_id, consent: c.consent });
      }
    } else {
      [c] = await sql<ContactDb>`insert into one_marketing.contacts (workspace_id, email, name, crm_contact_id)
        values (${ctx.workspace.id}, ${f.email}, ${f.name}, ${f.crmId}) on conflict do nothing returning *`;
    }
  }
  if (c && f.optedOut && (c.consent === "subscribed" || c.consent === "pending")) {
    await applyPersonConsent(sql, ctx, c.id, { type: "unsubscribe" }, { source: "crm", origin: "crm" });
    return (await contactByCrmId(sql, f.crmId)) ?? c;
  }
  if (c && !f.optedOut) {
    const action = crmConsentAction(c, f, isCreate);
    if (action) c = (await applyCrmConsent(sql, ctx, c.id, action, f.consentRecordedAt)) ?? c;
  }
  return c ?? null;
}

/**
 * CRM merged contact `fromId` into `intoId`. Re-link the merged-away mirror to the survivor; if both are mirrored,
 * keep the stricter consent on the survivor (any opt-out wins) and unlink the merged-away row (it stays as its own
 * address). Recorded silently: CRM already holds both facts.
 */
async function absorbCrmMerge(sql: Sql, ctx: ModuleContext, fromId: string, intoId: string) {
  const from = await contactByCrmId(sql, fromId);
  if (!from) return;
  const into = await contactByCrmId(sql, intoId);
  if (!into) {
    await sql`update one_marketing.contacts set crm_contact_id = ${intoId}, updated_at = now() where id = ${from.id}`;
    return;
  }
  // Unlinked: CRM's permission label no longer belongs to this address (W2 checker 3 follow-up).
  await sql`update one_marketing.contacts set crm_contact_id = null,
    consent_source = case when consent = 'pending' and consent_source in (${CRM_NO_PERMISSION}, ${CRM_IMPLIED}) then null else consent_source end,
    signed_up_after_no_at = null, updated_at = now() where id = ${from.id}`;
  const optedOut = (x: ContactDb) => x.consent === "unsubscribed" || x.consent === "complained";
  if (optedOut(from) && !optedOut(into)) {
    await applyPersonConsent(sql, ctx, into.id, { type: "unsubscribe" }, { source: "crm_merge", origin: "crm" });
  }
  await ctx.audit.log({ action: "marketing.contact.crm_merged", targetType: "contact", targetId: into.id, data: { mergedContactId: from.id } });
}

/**
 * CRM brought back a record archived from an import (crm.contact.created restored:true, M3). Show the kept row again
 * (history intact), then mirror as usual. An opt-out recorded here while they were archived (an unsubscribe link,
 * matched by address) is told to CRM once, since CRM's record was archived when it happened. Sequences stopped at
 * archive stay stopped. Not listed as a new contact.
 */
async function restoreFromCrm(sql: Sql, ctx: ModuleContext, p: Payload, r: Replay) {
  const crmId = str(p.contactId), email = str(p.email)?.toLowerCase() ?? null;
  // The row archived for this CRM record; else (CRM id changed) an archived row with the address that is not linked to
  // another CRM record. One row at most.
  let [prior] = await sql<ContactDb>`update one_marketing.contacts set archived_at = null, updated_at = now()
    where archived_at is not null and crm_contact_id = ${crmId} returning *`;
  if (!prior && email) {
    [prior] = await sql<ContactDb>`update one_marketing.contacts set archived_at = null, crm_contact_id = null, updated_at = now()
      where archived_at is not null and email = ${email} and crm_contact_id is null returning *`;
  }
  // Same record as before, so the rules for an edit apply (not those of a newly created CRM contact).
  const c = await mirrorCrmContact(sql, ctx, p, false);
  if (!c) return;
  if (!prior) return; // not hidden here (e.g. archived before this app kept archived rows): mirrored as usual
  await ctx.audit.log({ action: "marketing.contact.restored", targetType: "contact", targetId: c.id, data: { source: "crm" } });
  // CRM's own opt-out set: unsubscribed, complained (a bounce is Marketing's own reason, CRM does not record it).
  if ((c.consent === "unsubscribed" || c.consent === "complained") && crmContactFacts(p).optedOut !== true) {
    await ctx.events.publish("marketing.contact.consent_changed", { contactId: c.id, email: c.email, crmContactId: c.crm_contact_id, consent: c.consent });
  }
  await r.note(`${who(c)} was brought back in CRM and shows here again.`, c.id);
}

/** CRM's live record for an address (null when none, CRM off, or the check fails: then the archive goes ahead). */
async function liveCrmIdFor(ctx: ModuleContext, email: string): Promise<string | null> {
  if (!ctx.modules.isActive("crm")) return null;
  try {
    const r = (await ctx.modules.call("crm.getContact", { email })) as { id?: unknown } | null;
    return r && typeof r.id === "string" ? r.id : null;
  } catch {
    return null;
  }
}

/** Contact for a CRM opt-out / deal: by CRM id first, then by email. */
async function findForCrm(sql: Sql, p: Payload): Promise<ContactDb | null> {
  const byId = await contactByCrmId(sql, str(p.contactId) ?? str(p.primaryContactId));
  if (byId) return byId;
  const email = str(p.email)?.toLowerCase();
  if (!email) return null;
  const [c] = await sql<ContactDb>`select * from one_marketing.contacts where email = ${email}`;
  return c ?? null;
}

async function setAttr(sql: Sql, id: string, key: string, value: unknown) {
  await sql`update one_marketing.contacts set attrs = attrs || ${sql.json({ [key]: value })}, updated_at = now() where id = ${id}`;
}

export const consumes: EventSubscription<any>[] = [
  // A visitor submitted a form on our site: start the sequences that this form triggers.
  sub("email-form-enroll", "marketing.form.submitted", async (p, _ev, ctx, sql, r) => {
    const contactId = str(p.contactId), formId = str(p.formId);
    if (!contactId || !formId) return;
    const [c] = await sql<{ id: string; email: string; name: string | null; signed_up_after_no_at: Date | null }>`select id, email, name, signed_up_after_no_at from one_marketing.contacts where id = ${contactId}`;
    if (!c) return;
    // Signed up again after CRM "No permission": staff's No stays in force, so no automatic emails are started
    // (they would be skipped step by step and used up). Staff can restore permission in CRM (adjudication 2026-11-28).
    if (c.signed_up_after_no_at) return;
    await startOrList(sql, ctx, r, contactId, (s) => triggerMatches(s.trigger as never, { type: "form_submitted", formId }), `${who(c)} filled in a form on your website.`);
  }),
  sub("email-crm-contact-created", "crm.contact.created", async (p, _ev, ctx, sql, r) => {
    if (p.restored === true) {
      await restoreFromCrm(sql, ctx, p, r);
      return;
    }
    const c = await mirrorCrmContact(sql, ctx, p, true);
    if (c) await r.note(`New contact from CRM: ${who(c)}${c.consent === "subscribed" ? " (agreed to get email)" : ""}.`, c.id);
  }),
  sub("email-crm-contact-updated", "crm.contact.updated", async (p, _ev, ctx, sql, r) => {
    const before = r.replayed ? await contactByCrmId(sql, str(p.contactId)) : null;
    const c = await mirrorCrmContact(sql, ctx, p);
    // Only consent changes are worth listing; plain edits (name, company) are just applied.
    if (c && before && before.consent !== c.consent) await r.note(`${who(c)}: email permission changed in CRM (now: ${consentLabel(c.consent, crmMarkOf(c)).label}).`, c.id);
  }),
  // CRM erased the person: erase the mirror too (sent-message rows keep counts, lose the address).
  // archived:true (M3: a member undid their import; CRM can bring them back): keep the row, hide it, send nothing.
  sub("email-crm-contact-deleted", "crm.contact.deleted", async (p, _ev, ctx, sql, r) => {
    const c = await contactByCrmId(sql, str(p.contactId));
    if (!c) return;
    if (p.archived === true) {
      if (c.archived_at) return;
      // Late archive (checker M2): CRM already has a live record with this address (e.g. a new contact created after
      // the archive was delivered out of order): link to it instead of hiding a live person.
      const live = c.email ? await liveCrmIdFor(ctx, c.email) : null;
      if (live && live !== c.crm_contact_id) {
        await sql`update one_marketing.contacts set crm_contact_id = ${live}, updated_at = now() where id = ${c.id}`;
        return;
      }
      await sql`update one_marketing.contacts set archived_at = now(), updated_at = now() where id = ${c.id}`;
      const stopped = await exitEnrollments(sql, c.id, "contact_archived");
      await r.note(`${who(c)} was removed from an import in CRM and is hidden here until CRM brings them back.`, null);
      await ctx.audit.log({ action: "marketing.contact.archived", targetType: "contact", targetId: c.id, data: { source: "crm", sequencesStopped: stopped } });
      return;
    }
    await r.note("A contact was erased in CRM and removed here too.", null);
    await sql`update one_marketing.messages set to_email = null where contact_id = ${c.id}`;
    await sql`update one_marketing.analytics_events set contact_id = null where contact_id = ${c.id}`;
    await sql`delete from one_marketing.contacts where id = ${c.id}`;
    await ctx.audit.log({ action: "marketing.contact.deleted", targetType: "contact", targetId: c.id, data: { erased: true, source: "crm" } });
  }),
  // CRM recorded an email opt-out: mirror it silently (no marketing.contact.unsubscribed echo).
  sub("email-crm-opted-out", "crm.contact.opted_out", async (p, _ev, ctx, sql, r) => {
    if (p.channel !== undefined && p.channel !== "email") return;
    const c = await findForCrm(sql, p);
    if (!c) return;
    await applyPersonConsent(sql, ctx, c.id, { type: "unsubscribe" }, { source: "crm", origin: "crm" });
    await r.note(`${who(c)} opted out of email (recorded in CRM). They will not get marketing email.`, c.id);
  }),
  sub("email-crm-stage", "crm.deal.stage_changed", async (p, _ev, ctx, sql, r) => {
    const c = await contactByCrmId(sql, str(p.primaryContactId));
    const stage = str(p.toStageName);
    if (!c || !stage) return;
    await setAttr(sql, c.id, "stage", stage);
    await startOrList(sql, ctx, r, c.id, (s) => triggerMatches(s.trigger as never, { type: "crm_stage_changed", stage }), `${who(c)}'s deal moved to "${stage.slice(0, 60)}".`);
  }),
  // Won deal: the person is a customer; sequences that exit on a won deal stop for them.
  sub("email-crm-deal-won", "crm.deal.won", async (p, _ev, ctx, sql, r) => {
    const c = await contactByCrmId(sql, str(p.primaryContactId));
    if (!c) return;
    await r.note(`${who(c)} became a customer (deal won in CRM).`, c.id);
    await setAttr(sql, c.id, "customer", true);
    const rows = await sql<EnrollmentDb>`select * from one_marketing.enrollments where contact_id = ${c.id} and status = 'active'`;
    for (const row of rows) {
      const next = exitIfMatched(toDomainSequence(await sequenceById(sql, row.sequence_id), []), toDomainEnrollment(row), "deal_won");
      if (next.status === "exited") await saveEnrollment(sql, next);
    }
    await ctx.audit.log({ action: "marketing.contact.became_customer", targetType: "contact", targetId: c.id, data: { dealId: str(p.dealId) } });
  }),
  // Delivery feedback from the email provider for messages we sent.
  sub("email-delivery", "core.email.delivery", async (p, _ev, ctx, sql, r) => {
    if (p.module !== undefined && p.module !== "marketing") return;
    const providerId = str(p.messageId);
    if (!providerId) return;
    const [m] = await sql<{ id: string; contact_id: string | null; send_id: string | null; campaign_id: string | null }>`
      select id, contact_id, send_id, campaign_id from one_marketing.messages where provider_message_id = ${providerId}`;
    if (!m) return;
    const status = p.status;
    if (status === "delivered") {
      await sql`update one_marketing.messages set status = 'delivered' where id = ${m.id} and status = 'sent'`;
    } else if (status === "bounced" || status === "failed") {
      await sql`update one_marketing.messages set status = ${status}, status_reason = ${str(p.detail)?.slice(0, 300) ?? null} where id = ${m.id}`;
    }
    if (m.contact_id && (status === "bounced" || status === "complained")) {
      await applyPersonConsent(sql, ctx, m.contact_id, { type: status === "bounced" ? "hard_bounce" : "complaint" },
        { source: `provider:${status}`, origin: "provider", messageId: m.id, sendId: m.send_id, campaignId: m.campaign_id });
      await r.note(status === "bounced" ? "An email bounced; that address will not be emailed again." : "Someone marked an email as spam; they will not be emailed again.", m.contact_id);
    }
  }),
  // "Message an agent" (contract 1.2.1): the agent's answer for a message one of our sequences sent.
  { id: "email-agent-replied", type: "messaging.agent.replied", handler: (ev, ctx) => onAgentReplied(ev as never, ctx) },
];

export const jobs: JobDefinition<any>[] = [
  { name: "marketing.send.chunk", handler: (p: { sendId: string; offset: number; after?: string }, ctx: ModuleContext) => runSendChunk(ctx, p) },
  { name: "marketing.email.tick", handler: (_p: Record<string, never>, ctx: ModuleContext) => runTick(ctx), cron: "*/5 * * * *" },
  { name: "marketing.agent.message", handler: (p: { id: string; attempt?: number }, ctx: ModuleContext) => runAgentMessage(ctx, p) },
];

export async function onActivate(ctx: ModuleContext): Promise<void> {
  await ctx.db.tx((sql) => seedSystemSegments(sql, ctx));
}

/** Switched off: nothing goes out while the app is off. Sequences pause; scheduled emails go back to drafts. */
export async function onDeactivate(ctx: ModuleContext): Promise<void> {
  await ctx.db.tx(async (sql) => {
    const seqs = await sql<{ id: string }>`update one_marketing.sequences set status = 'paused', updated_at = now() where status = 'active' returning id`;
    // Remembered so items arriving while off list only sequences that were on (not ones someone had paused on purpose).
    await ctx.settings.set("paused_on_deactivate", seqs.map((r) => r.id));
    const sends = await sql`update one_marketing.email_sends set status = 'draft', scheduled_at = null, updated_at = now() where status = 'scheduled' returning id`;
    if (seqs.length || sends.length) await ctx.audit.log({ action: "marketing.email.paused_on_deactivate", data: { sequences: seqs.length, broadcasts: sends.length } });
  });
}
