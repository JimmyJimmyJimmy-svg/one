/**
 * Channel feeds: events from other apps that can be posted into a channel as a live card.
 * The card itself is resolved from the owning app on every render (ctx.modules.resolveEntity), so it never goes
 * stale and respects the viewer's access. Payload id keys differ by app; pickId tries each candidate.
 * Pure data, no imports.
 */
export interface FeedDefinition {
  type: string;
  module: string;
  label: string;
  entity: string;
  idKeys: string[];
  /** Short line shown above the card. */
  verb: string;
}

export const FEEDS: FeedDefinition[] = [
  { type: "crm.deal.created", module: "crm", label: "New deals", entity: "deal", idKeys: ["dealId", "deal_id", "id"], verb: "New deal" },
  { type: "crm.deal.stage_changed", module: "crm", label: "Deal stage changes", entity: "deal", idKeys: ["dealId", "deal_id", "id"], verb: "Deal moved" },
  { type: "crm.deal.won", module: "crm", label: "Deals won", entity: "deal", idKeys: ["dealId", "deal_id", "id"], verb: "Deal won" },
  { type: "crm.deal.lost", module: "crm", label: "Deals lost", entity: "deal", idKeys: ["dealId", "deal_id", "id"], verb: "Deal lost" },
  { type: "erp.invoice.issued", module: "erp", label: "Invoices sent", entity: "invoice", idKeys: ["invoiceId", "invoice_id", "id"], verb: "Invoice sent" },
  { type: "erp.invoice.paid", module: "erp", label: "Invoices paid", entity: "invoice", idKeys: ["invoiceId", "invoice_id", "id"], verb: "Invoice paid" },
  { type: "erp.invoice.overdue", module: "erp", label: "Invoices overdue", entity: "invoice", idKeys: ["invoiceId", "invoice_id", "id"], verb: "Invoice overdue" },
  { type: "marketing.campaign.status_changed", module: "marketing", label: "Campaign status changes", entity: "campaign", idKeys: ["campaignId", "campaign_id", "id"], verb: "Campaign update" },
];

/** Followed by a new workspace's #general. */
export const DEFAULT_FEEDS = ["crm.deal.won", "erp.invoice.paid"];

export const FEED_BY_TYPE = new Map(FEEDS.map((f) => [f.type, f]));

export function feedSubscriptionId(type: string): string {
  return `feed-${type.replace(/\./g, "-")}`;
}
