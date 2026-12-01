/**
 * Merge rules for contacts arriving from another app or a file (contract 1.3.1 records). Pure, no dependencies.
 *
 * - name: three-way merge against what the caller wrote last time (`previous`); edited on both sides = conflict.
 * - tags: set changes (incoming minus previous are added, previous minus incoming removed); never a conflict.
 * - consent ("merge: module"): only opt-outs travel in. "subscribed" from outside is ignored; permission comes from
 *   the batch's consent choice or from the person. An opt-out the caller already sent before is not re-applied, so
 *   a person who signed up again in One is not unsubscribed by the next sync.
 */
import type { Consent } from "./segments.ts";

export type OptOut = "unsubscribe" | "hard_bounce" | "complaint";
export type ConflictPolicy = "keep_one" | "take_incoming";
export type FieldValue = string | number | boolean | null | string[];

export interface ContactNow { name: string | null; tags: string[]; consent: Consent }
export interface ContactIncoming { name?: string | null; tags?: string[]; consent?: string | null }

export interface MergeInput {
  now: ContactNow | null;
  incoming: ContactIncoming;
  /** What the caller wrote last time (absent = first import of this row). Only keys present are compared. */
  previous?: ContactIncoming;
  extraTags?: string[];
  policy?: ConflictPolicy;
  /** `now` is the record the caller linked last time (same id), so `previous` describes it. */
  sameRecord?: boolean;
}

export interface MergePlan {
  name: string | null;
  tags: string[];
  optOut: OptOut | null;
  /**
   * The list's permission choice may apply to this row: no status column, or the other app says "subscribed".
   * Any other value (opt-outs, unconfirmed "pending", "transactional", "archived"...) gets no permission.
   */
  listChoiceApplies: boolean;
  conflicts: { field: string; one: FieldValue; incoming: FieldValue }[];
}

export const MAX_TAGS = 20;

/** Incoming consent values that mean "do not email" (values and their labels; Mailchimp's "cleaned" = bounced). */
const OPT_OUTS: Record<string, OptOut> = {
  unsubscribed: "unsubscribe", unsubscribe: "unsubscribe",
  bounced: "hard_bounce", "email bounced": "hard_bounce", cleaned: "hard_bounce",
  complained: "complaint", "marked as spam": "complaint", spam: "complaint",
};


export function optOutOf(v: unknown): OptOut | null {
  return typeof v === "string" ? OPT_OUTS[v.trim().toLowerCase()] ?? null : null;
}

const has = (o: object | undefined, k: string) => !!o && Object.prototype.hasOwnProperty.call(o, k);

export function mergeContact(input: MergeInput): MergePlan {
  const now = input.now;
  const inc = input.incoming;
  const prev = input.previous;
  const conflicts: MergePlan["conflicts"] = [];

  // name
  let name = now?.name ?? null;
  if (has(inc, "name")) {
    const n = inc.name ?? null;
    if (!now) name = n;
    else if (n !== name) {
      if (!has(prev, "name")) {
        // First time we see this row: fill an empty name; an empty incoming name changes nothing.
        if (name === null) name = n;
        else if (n !== null) {
          if (input.policy === "take_incoming") name = n;
          else conflicts.push({ field: "name", one: name, incoming: n });
        }
      } else if (n !== (prev!.name ?? null)) {
        // The other app changed it. One unchanged since -> take it; both changed -> conflict.
        if (name === (prev!.name ?? null) || input.policy === "take_incoming") name = n;
        else conflicts.push({ field: "name", one: name, incoming: n });
      }
    }
  }

  // tags: set changes, then the batch's extra tags
  const cur = now?.tags ?? [];
  let tags: string[];
  if (!has(inc, "tags")) tags = [...cur];
  else if (!has(prev, "tags")) tags = [...new Set([...cur, ...(inc.tags ?? [])])];
  else {
    const n = new Set(inc.tags ?? []);
    const p = new Set(prev!.tags ?? []);
    const removed = new Set([...p].filter((t) => !n.has(t)));
    tags = [...new Set([...cur.filter((t) => !removed.has(t)), ...[...n].filter((t) => !p.has(t))])];
  }
  for (const t of input.extraTags ?? []) if (!tags.includes(t)) tags.push(t);
  tags = tags.slice(0, MAX_TAGS);

  // consent: opt-outs only, and only when the caller's value changed since last time
  let optOut: OptOut | null = null;
  const o = has(inc, "consent") ? optOutOf(inc.consent) : null;
  // Sent before for this same record: the person may have signed up again in One since, so not re-applied.
  // A new or different record (e.g. a changed address) always gets it: an opt-out is never lost.
  const alreadySent = !!now && !!input.sameRecord && has(prev, "consent") && optOutOf(prev!.consent) === o;
  // Already opted out in any way: nothing to apply (an unsubscribe never turns into a bounce or back).
  const out = now && (now.consent === "unsubscribed" || now.consent === "bounced" || now.consent === "complained");
  if (o && !alreadySent && !out) optOut = o;

  const cv = has(inc, "consent") && typeof inc.consent === "string" ? inc.consent.trim().toLowerCase() : "";
  const listChoiceApplies = !o && (cv === "" || cv === "subscribed");

  return { name, tags, optOut, listChoiceApplies, conflicts };
}

export function sameTags(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((t) => s.has(t));
}
