/** depth = how many automation hops caused the event (loop guard); absent = a person or system did it. */
/** CRM's public API to other modules: events, jobs, module calls (contract augmentation, no contract change). */
import type { Id } from "@one/contract";

/**
 * Email consent as CRM records it (W2: Marketing showed "No consent yet" for people CRM marked "Said yes").
 * basis: express = said yes, implied = existing customer/enquiry, none = recorded as no consent, null = not recorded.
 * emailOptOutAt set = unsubscribed (wins over any basis).
 */
export type CrmConsent = { basis: "express" | "implied" | "none" | null; recordedAt: string | null; emailOptOutAt: string | null };
export function consentOf(c: { consent_basis?: string | null; consent_recorded_at?: Date | string | null; email_opt_out_at?: Date | string | null }): CrmConsent {
  const t = (v: Date | string | null | undefined) => (v ? new Date(v).toISOString() : null);
  return { basis: (c.consent_basis as CrmConsent["basis"]) ?? null, recordedAt: t(c.consent_recorded_at), emailOptOutAt: t(c.email_opt_out_at) };
}

declare module "@one/contract" {
  interface OneEvents {
    "crm.contact.created": { contactId: Id; email: string | null; name: string; companyId: Id | null; companyName: string | null; optedOut: boolean; consent: CrmConsent; depth?: number; fromReplay?: boolean; /** M3: an archived import record was brought back (not a new person). */ restored?: boolean };
    "crm.contact.updated": { contactId: Id; email: string | null; name: string; companyName: string | null; optedOut: boolean; consent: CrmConsent; changedFields: string[]; mergedFrom?: { contactId: Id; email: string | null }; fromReplay?: boolean };
    "crm.contact.deleted": { contactId: Id; email: string | null; /** M3: archived from an import (can be brought back), not deleted. */ archived?: boolean };
    "crm.contact.opted_out": { contactId: Id; email: string | null; channel: "email" | "sms" | "telegram" };
    "crm.company.created": { companyId: Id; name: string; domain: string | null };
    "crm.company.updated": { companyId: Id; name: string; domain: string | null };
    "crm.deal.created": { dealId: Id; pipelineId: Id; stageId: Id; amountCents: number | null; currency: string; ownerId: Id | null; depth?: number };
    "crm.deal.stage_changed": { dealId: Id; fromStageId: Id | null; toStageId: Id; toStageKind: "open" | "won" | "lost"; toStageName: string; primaryContactId: Id | null; depth?: number };
    "crm.deal.won": { dealId: Id; title: string; companyId: Id | null; companyName: string | null; primaryContactId: Id | null; primaryContact: { id: Id; name: string; email: string | null; phone: string | null } | null; amountCents: number | null; currency: string; ownerId: Id | null; depth?: number; fromReplay?: boolean };
    "crm.deal.lost": { dealId: Id; lostReason: string | null; depth?: number };
    "crm.activity.logged": { activityId: Id; type: string; contactId: Id | null; dealId: Id | null; depth?: number };
    "crm.message.sent": { messageId: Id; channel: "email" | "sms" | "telegram"; contactId: Id | null; enrollmentId: Id | null };
    "crm.message.received": { messageId: Id; channel: "email" | "sms" | "telegram"; contactId: Id | null; enrollmentId: Id | null };
    "crm.enrollment.ended": { enrollmentId: Id; sequenceId: Id; contactId: Id; status: string; depth?: number };
    "crm.agreement.sent": { agreementId: Id; dealId: Id | null; contactId: Id | null; contentSha256: string };
    "crm.agreement.accepted": { agreementId: Id; dealId: Id | null; contactId: Id | null; contentSha256: string };
    "crm.agreement.declined": { agreementId: Id; dealId: Id | null; contactId: Id | null; contentSha256: string };
  }
  interface OneJobs {
    "crm.sequences.tick": Record<string, never>;
    "crm.tasks.remind": Record<string, never>;
    "crm.search.reindex": Record<string, never>;
  }
  interface OneModuleCalls {
    "crm.getContact": { input: { id?: string; email?: string }; output: { id: string; name: string; email: string | null; phone: string | null; companyId: string | null; companyName: string | null; optedOutEmail: boolean; consent: CrmConsent } | null };
    "crm.getCompany": { input: { id: string }; output: { id: string; name: string; domain: string | null; address: string | null; phone: string | null } | null };
    "crm.getDeal": { input: { id: string }; output: { id: string; title: string; status: string; amountCents: number | null; currency: string; companyId: string | null; primaryContactId: string | null } | null };
    "crm.upsertLead": { input: { email: string; firstName?: string; lastName?: string; company?: string; phone?: string; note?: string; source?: "form" | "api" }; output: { contactId: string; created: boolean } };
  }
}

export const EMITS = [
  "crm.contact.created", "crm.contact.updated", "crm.contact.deleted", "crm.contact.opted_out",
  "crm.company.created", "crm.company.updated", "crm.deal.created", "crm.deal.stage_changed", "crm.deal.won",
  "crm.deal.lost", "crm.activity.logged", "crm.message.sent", "crm.message.received", "crm.enrollment.ended",
  "crm.agreement.sent", "crm.agreement.accepted", "crm.agreement.declined",
] as const;

/** Events an automation may be triggered by (CRM events + selected consumed ones). */
export const AUTOMATION_TRIGGERS = [
  { event: "crm.deal.created", label: "A deal is created" },
  { event: "crm.deal.stage_changed", label: "A deal moves to a stage" },
  { event: "crm.deal.won", label: "A deal is won" },
  { event: "crm.deal.lost", label: "A deal is lost" },
  { event: "crm.contact.created", label: "A contact is created" },
  { event: "crm.message.received", label: "A reply arrives" },
  { event: "crm.agreement.accepted", label: "An agreement is signed" },
  { event: "crm.enrollment.ended", label: "A sequence ends for a contact" },
] as const;
