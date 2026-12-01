/**
 * Record scope by role (pure; server/perm.ts applies it). W2 release blocker:
 * guest (view only) = records assigned to them; member (view_all + edit) = sees all, edits own, claims unowned;
 * admin (edit_all) = everything, reassigns owners.
 */
export interface Caps { me: string; view: boolean; viewAll: boolean; edit: boolean; editAll: boolean }

/** Unowned records (web-form leads) are visible to teammates who can work them, never to view-only guests. */
export const seesUnowned = (c: Caps) => c.viewAll || c.edit;

export function canSeeOwned(c: Caps, owner: string | null | undefined): boolean {
  if (!c.view) return false;
  if (c.viewAll || (!!owner && owner === c.me)) return true;
  return !owner && seesUnowned(c);
}

/** null = allowed; otherwise the reason. `claim` = this write assigns the unowned record to the caller. */
export function editDenied(c: Caps, owner: string | null | undefined, claim = false): string | null {
  if (c.editAll) return null;
  if (!c.edit) return "You don't have permission to edit records.";
  if (!owner) return claim ? null : "This record has no owner yet. Assign it to yourself to edit it.";
  return owner === c.me ? null : "You can only edit records you own.";
}

/**
 * Why a record's details are read-only, in the page's words (checker 7, J7: greyed fields with no reason).
 * Same rule as editDenied; null = editable. `noun` = "contact" | "company" | "deal".
 */
export function readOnlyNote(c: Caps, owner: string | null | undefined, noun: string, ownerName?: string | null, ownerCanEdit = true): string | null {
  if (!editDenied(c, owner)) return null;
  if (!c.edit) return `You can view this ${noun} but not change it.`;
  if (!owner) return `No one owns this ${noun} yet. Use Assign to me to edit it.`;
  // A guest (view only) or the Automations agent owns it: naming them as an editor would be wrong (checker low 1).
  if (!ownerCanEdit) return `Only an admin can edit this ${noun}.`;
  return `Only the owner${ownerName ? ` (${ownerName})` : ""} or an admin can edit this ${noun}.`;
}

/** none = owner unchanged or caller may reassign freely; claim = unowned -> caller; forbidden otherwise. */
export function ownerChange(c: Caps, cur: string | null | undefined, next: string | null | undefined): "none" | "claim" | "forbidden" {
  if (next === undefined || next === (cur ?? null) || c.editAll) return "none";
  if (!cur && next === c.me && c.edit) return "claim";
  return "forbidden";
}

/**
 * Contract v1: the system agent stays out of owner / assignee / "who" pickers.
 * Guests stay pickable (a guest sees only records assigned to them, so this is how you share one) but are labelled
 * view-only and listed last: a guest owner can't edit the record and teammates can't claim it.
 */
export function pickable(list: { value: string; label: string; system?: boolean; guest?: boolean }[]) {
  const people = list.filter((m) => !m.system);
  return [...people.filter((m) => !m.guest), ...people.filter((m) => m.guest)]
    .map(({ value, label, guest }) => ({ value, label: guest ? `${label} (guest, view only)` : label }));
}
