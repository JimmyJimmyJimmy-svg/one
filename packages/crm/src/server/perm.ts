import type { ModuleContext, PermissionDefinition, PermissionKey } from "@one/contract";
import { HttpError } from "./http.ts";
import { canSeeOwned, editDenied, ownerChange, seesUnowned as seesUnownedCaps, type Caps } from "../domain/access.ts";

export const P = {
  view: "crm.records.view",
  viewAll: "crm.records.view_all",
  edit: "crm.records.edit",
  editAll: "crm.records.edit_all",
  del: "crm.records.delete",
  export: "crm.records.export",
  import: "crm.records.import",
  pipelines: "crm.pipelines.manage",
  send: "crm.messages.send",
  inboxAll: "crm.inbox.view_all",
  seqManage: "crm.sequences.manage",
  seqEnroll: "crm.sequences.enroll",
  automations: "crm.automations.manage",
  agrEdit: "crm.agreements.edit",
  agrSend: "crm.agreements.send",
  reports: "crm.reports.view",
  settings: "crm.settings.manage",
} as const satisfies Record<string, PermissionKey>;

export const PERMISSIONS: PermissionDefinition[] = [
  { key: P.view, label: "See the CRM and records you own", defaultRoles: ["admin", "member", "guest"] },
  { key: P.viewAll, label: "See everyone's records", defaultRoles: ["admin", "member"] },
  { key: P.edit, label: "Create and edit records you own", defaultRoles: ["admin", "member"] },
  { key: P.editAll, label: "Edit anyone's records and reassign owners", defaultRoles: ["admin"] },
  { key: P.del, label: "Delete records", defaultRoles: ["admin"] },
  { key: P.export, label: "Export to CSV", defaultRoles: ["admin"] },
  { key: P.import, label: "Import from CSV", defaultRoles: ["admin", "member"] },
  { key: P.pipelines, label: "Manage pipelines and stages", defaultRoles: ["admin"] },
  { key: P.send, label: "Email, text and message contacts", defaultRoles: ["admin", "member"] },
  { key: P.inboxAll, label: "See all replies, not only your own", defaultRoles: ["admin"] },
  { key: P.seqManage, label: "Create and edit sequences and templates", defaultRoles: ["admin"] },
  { key: P.seqEnroll, label: "Add contacts to sequences", defaultRoles: ["admin", "member"] },
  { key: P.automations, label: "Manage automations", defaultRoles: ["admin"] },
  { key: P.agrEdit, label: "Write agreements", defaultRoles: ["admin", "member"] },
  { key: P.agrSend, label: "Send agreements for signature", defaultRoles: ["admin", "member"] },
  { key: P.reports, label: "See reports", defaultRoles: ["admin", "member"] },
  { key: P.settings, label: "Change CRM settings", defaultRoles: ["admin"] },
];

/** null = no owner filter (may see all); otherwise only rows owned by / assigned to this principal. */
export function viewScope(ctx: ModuleContext): string | null {
  ctx.requirePermission(P.view);
  return ctx.can(P.viewAll) ? null : ctx.principal.id;
}

/** Capabilities of the caller, for the pure rules in domain/access.ts. */
export function caps(ctx: ModuleContext): Caps {
  return { me: ctx.principal.id, view: ctx.can(P.view), viewAll: ctx.can(P.viewAll), edit: ctx.can(P.edit), editAll: ctx.can(P.editAll) };
}

/** Who sees records nobody owns yet (web-form leads): teammates who can work them; never view-only guests. */
export function seesUnowned(ctx: ModuleContext): boolean {
  return seesUnownedCaps(caps(ctx));
}

/** Own-scope write check; an unowned record must be claimed first (`claim` = this write assigns it to the caller). */
export function requireEditOf(ctx: ModuleContext, ownerId: string | null | undefined, opts: { claim?: boolean } = {}) {
  const why = editDenied(caps(ctx), ownerId, !!opts.claim);
  if (why) throw new HttpError(403, why);
}

/** A non-admin may change the owner only from nobody to themselves. Returns true when this write is that claim. */
export function ownerChangeAllowed(ctx: ModuleContext, curOwner: string | null | undefined, next: string | null | undefined): boolean {
  const r = ownerChange(caps(ctx), curOwner, next);
  if (r === "forbidden") throw new HttpError(403, "Only admins can reassign owners.");
  return r === "claim";
}

export function canSee(ctx: ModuleContext, ownerId: string | null | undefined): boolean {
  return canSeeOwned(caps(ctx), ownerId);
}

/** The workspace AI gate for one feature: on, closed by plan, or closed because today's allowance is used up. */
export async function aiState(ctx: ModuleContext, feature: string): Promise<import("../ui/ai-note.tsx").AiState> {
  try { await ctx.ai.require(feature); return "on"; }
  catch (e) {
    const r = (e as { code?: string; reason?: string });
    if (r?.code === "AI_GATE_CLOSED") return r.reason === "daily_limit" ? "daily_limit" : "plan";
    throw e;
  }
}
