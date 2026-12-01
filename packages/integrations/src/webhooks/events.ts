/**
 * Events that outbound webhooks (and Zapier / Make triggers) can send. Curated: business moments people automate
 * on, not internal ticks. Safe for client components (pure data).
 */
export interface WebhookEventDef { type: string; label: string; group: "CRM" | "Operations" | "Marketing" }

export const WEBHOOK_EVENTS: WebhookEventDef[] = [
  { type: "crm.contact.created", label: "Contact added", group: "CRM" },
  { type: "crm.contact.updated", label: "Contact changed", group: "CRM" },
  { type: "crm.company.created", label: "Company added", group: "CRM" },
  { type: "crm.deal.created", label: "Deal added", group: "CRM" },
  { type: "crm.deal.stage_changed", label: "Deal moved to another stage", group: "CRM" },
  { type: "crm.deal.won", label: "Deal won", group: "CRM" },
  { type: "crm.deal.lost", label: "Deal lost", group: "CRM" },
  { type: "crm.message.received", label: "Reply received from a contact", group: "CRM" },
  { type: "erp.invoice.issued", label: "Invoice sent", group: "Operations" },
  { type: "erp.invoice.paid", label: "Invoice paid", group: "Operations" },
  { type: "erp.invoice.overdue", label: "Invoice overdue", group: "Operations" },
  { type: "erp.payment.received", label: "Payment received", group: "Operations" },
  { type: "marketing.form.submitted", label: "Form submitted", group: "Marketing" },
  { type: "marketing.contact.unsubscribed", label: "Someone unsubscribed", group: "Marketing" },
];

/** Internal fields that never leave One in a webhook body. */
const INTERNAL = new Set(["depth", "fromReplay"]);

export function publicPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  return Object.fromEntries(Object.entries(payload as Record<string, unknown>).filter(([k]) => !INTERNAL.has(k)));
}
