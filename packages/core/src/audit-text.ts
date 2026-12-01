import { hasPermission } from "./perm";
import { getModule } from "./registry";

/**
 * Plain words for audit rows.
 * "crm.contact.created" -> "Created contact"; "core.tool.ran" -> "Used a tool"; unknown shapes fall back to the
 * action's words without the module prefix.
 */
const VERBS: Record<string, string> = {
  created: "Created", updated: "Updated", deleted: "Deleted", restored: "Restored", posted: "Posted", logged: "Logged",
  issued: "Issued", sent: "Sent", paid: "Paid", made: "Made", ran: "Ran", saved: "Saved", activated: "Turned on",
  deactivated: "Turned off", enrolled: "Added to", paused: "Paused", resumed: "Resumed", approved: "Approved",
  rejected: "Rejected", invited: "Invited", joined: "Joined", removed: "Removed", requested: "Asked for", imported: "Imported",
  exported: "Exported", archived: "Archived", won: "Won", lost: "Lost", assigned: "Assigned", closed: "Closed",
};
const words = (s: string) => s.replace(/[_-]+/g, " ").trim();

export function describeAuditAction(action: string, targetId?: string | null): string {
  // Tool runs record the tool id as target, e.g. "crm.search_contacts" -> 'Used "Search contacts"'.
  if (action === "core.tool.ran") return targetId && targetId.includes(".") ? `Used "${words(targetId.slice(targetId.indexOf(".") + 1)).replace(/^./, (c) => c.toUpperCase())}"` : "Used a tool";
  if (action === "core.module.activated") return targetId && getModule(targetId) ? `Turned on ${getModule(targetId)!.name}` : "Turned on an app";
  if (action === "core.module.deactivated") return targetId && getModule(targetId) ? `Turned off ${getModule(targetId)!.name}` : "Turned off an app";
  const parts = action.split(".");
  if (parts.length >= 3) {
    const verb = parts[parts.length - 1]!;
    const thing = words(parts.slice(1, -1).join(" "));
    const v = VERBS[verb];
    if (v) return `${v} ${thing}`;
    return `${words(thing)} ${words(verb)}`.replace(/^./, (c) => c.toUpperCase());
  }
  return words(parts.slice(1).join(" ") || action).replace(/^./, (c) => c.toUpperCase());
}

/** The record an audit row points at, named and linked when this person may see its search entry; else null. */
export function auditTarget(
  row: { doc_title: string | null; doc_url: string | null; doc_permission: string | null; doc_visible_to: string[] | null },
  permissions: readonly string[], principalId: string,
): { title: string; url: string | null } | null {
  if (!row.doc_title) return null;
  if (row.doc_permission && !hasPermission(permissions, row.doc_permission)) return null;
  if (row.doc_visible_to && row.doc_visible_to.length && !row.doc_visible_to.includes(principalId)) return null;
  return { title: row.doc_title, url: row.doc_url };
}
