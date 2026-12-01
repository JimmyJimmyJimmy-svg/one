/**
 * Calendar events and emails -> CRM meetings and emails (crm.activity).
 * Neutral event/message fields (providers/types.ts) become the activity's field keys, so the default pass-through
 * mapping lands them without per-connection setup:
 *   event   -> type "meeting", subject, occurred_at, ends_at, all_day, location, participants (organizer + attendees), status,
 *              my_response, my_email (the connected account's own address, so CRM says "you")
 *   message -> type "email", subject, body (the provider's short preview, max 300 chars, only when the API returns one), occurred_at, direction,
 *              participants (from + to), thread_key, my_email (the connected mailbox)
 * Privacy (crm ask): no event description and no message body ever leave here; only a preview if Gmail's metadata response carries one (docs do not
 * say it does for format=metadata; never fetched another way, never made up).
 * Text messages (channel sms) are not emails: they are left as they are and CRM refuses them by type.
 * row key stays the provider's stable event/message id (CRM finds a sync row by connection + key after a lost link).
 */
import type { FieldValue, NeutralRecord } from "../providers/types.ts";

export const ACTIVITY_REF = "crm.activity";
const PREVIEW_MAX = 300;

const strs = (v: FieldValue | undefined): string[] =>
  (Array.isArray(v) ? v : typeof v === "string" ? [v] : []).filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim().toLowerCase());
const uniq = (xs: string[]) => [...new Set(xs)];

function put(f: Record<string, FieldValue>, k: string, v: FieldValue | undefined): void {
  if (v !== undefined && v !== null) f[k] = v;
}

export function toActivity(r: NeutralRecord): NeutralRecord {
  const s = r.fields;
  const f: Record<string, FieldValue> = {};
  if (r.kind === "event") {
    f.type = "meeting";
    put(f, "subject", s.title);
    put(f, "occurred_at", s.start);
    put(f, "ends_at", s.end);
    put(f, "all_day", s.all_day);
    put(f, "location", s.location);
    put(f, "video_link", s.video_link);
    put(f, "status", r.deleted ? "cancelled" : s.status);
    put(f, "my_response", s.my_response); // crm.activity declares it
    put(f, "my_email", s.my_email); // the connected account's address on the event
    const people = uniq([...strs(s.organizer_email), ...strs(s.attendees)]);
    // A cancelled event from an incremental sync is a bare {id, status}: do not send it as "nobody attends".
    if (people.length || !r.deleted) f.participants = people;
  } else if (r.kind === "message" && (s.channel ?? "email") === "email") {
    f.type = "email";
    put(f, "subject", s.subject);
    const preview = typeof s.snippet === "string" ? s.snippet : undefined;
    put(f, "body", preview && preview.length > PREVIEW_MAX ? preview.slice(0, PREVIEW_MAX - 1) + "…" : preview);
    put(f, "occurred_at", s.sent_at);
    put(f, "direction", s.direction);
    put(f, "thread_key", s.thread_external_id);
    put(f, "my_email", s.my_email); // the connected mailbox
    f.participants = uniq([...strs(s.from), ...strs(s.to)]);
  } else return r;
  return { ...r, fields: f };
}

export const toActivities = (records: NeutralRecord[]) => records.map(toActivity);

/**
 * CRM's "skipped" on a meeting or email is final (no contact among the people, removed in One, brought in by someone
 * else): sending it again cannot change the answer, so the runner neither retries it nor lists it as a failed row.
 * Most mail has no contact in One (newsletters, colleagues). A later change at the provider sends it again.
 */
export const skipsAreFinal = (recordRef: string | null) => recordRef === ACTIVITY_REF;
