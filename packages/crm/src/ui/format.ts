/** Display helpers shared by every CRM page (server and client safe). */

export function money(cents: number | string | null | undefined, currency = "USD", opts: { compact?: boolean } = {}): string {
  if (cents === null || cents === undefined || cents === "") return "—";
  const v = Number(cents) / 100;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, ...(opts.compact && Math.abs(v) >= 1_000
      ? { notation: "compact" as const, minimumFractionDigits: 0, maximumFractionDigits: 1 } // $8.5K, $13K, $1.2M: one rule for every compact amount (design review M2)
      : { maximumFractionDigits: opts.compact || Number.isInteger(v) ? 0 : 2 }) }).format(v);
  } catch {
    return `${v.toFixed(2)} ${currency}`;
  }
}

export function date(d: Date | string | null | undefined): string {
  if (!d) return "—";
  const x = new Date(d);
  return x.toLocaleDateString("en-US", { month: "short", day: "numeric", year: x.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
}

export function dateTime(d: Date | string | null | undefined): string {
  if (!d) return "—";
  return new Date(d).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** "3h ago", "in 2d", "just now". */
export function rel(d: Date | string | null | undefined, now = Date.now()): string {
  if (!d) return "—";
  const diff = new Date(d).getTime() - now;
  const abs = Math.abs(diff), past = diff < 0;
  const units: [number, string][] = [[86_400_000 * 365, "y"], [86_400_000 * 30, "mo"], [86_400_000, "d"], [3_600_000, "h"], [60_000, "m"]];
  for (const [ms, u] of units) if (abs >= ms) { const n = Math.floor(abs / ms); return past ? `${n}${u} ago` : `in ${n}${u}`; }
  return "just now";
}

export function personName(c: { first_name?: string | null; last_name?: string | null; email?: string | null; contact_email?: string | null; phone?: string | null } | null | undefined): string {
  if (!c) return "—";
  return [c.first_name, c.last_name].filter(Boolean).join(" ").trim() || c.email || c.contact_email || c.phone || "Unnamed contact";
}

/** datetime-local input value from a Date (local time). */
export function toLocalInput(d: Date | string | null | undefined): string {
  if (!d) return "";
  const x = new Date(d);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}T${p(x.getHours())}:${p(x.getMinutes())}`;
}

export const STATUS_TONE: Record<string, "neutral" | "accent" | "success" | "warning" | "danger"> = {
  open: "accent", won: "success", lost: "neutral", active: "success", paused: "warning", draft: "neutral", archived: "neutral",
  completed: "neutral", replied: "success", bounced: "danger", unsubscribed: "warning", stopped: "neutral", failed: "danger",
  sent: "accent", viewed: "accent", accepted: "success", declined: "danger", void: "neutral", suppressed: "neutral", received: "accent",
  succeeded: "success", skipped: "neutral",
};

export const LABEL: Record<string, string> = {
  open: "Open", won: "Won", lost: "Lost", active: "On", paused: "Paused", draft: "Draft", archived: "Archived", completed: "Finished",
  replied: "Replied", bounced: "Bounced", unsubscribed: "Unsubscribed", stopped: "Stopped", failed: "Failed", sent: "Sent", viewed: "Viewed",
  accepted: "Signed", declined: "Declined", void: "Withdrawn", suppressed: "Sent (test)", received: "Received", succeeded: "Done", skipped: "Skipped",
  lead: "Lead", prospect: "Prospect", customer: "Customer", partner: "Partner", other: "Other",
  email: "Email", sms: "Text", telegram: "Telegram", task: "Task", note: "Note", call: "Call", meeting: "Meeting", stage_change: "Stage", system: "Update",
};
export const label = (k: string | null | undefined) => (k ? LABEL[k] ?? k : "—");

/** When a meeting is, in the workspace's time zone: "Tue, Nov 4 · 10:00 – 10:30 AM EST", "All day · Tue, Nov 4". */
export function meetingWhen(start: Date | string | null | undefined, end?: Date | string | null, allDay?: boolean, date?: string | null, tz = "UTC"): string {
  if (!start && !date) return "—";
  const day = (d: Date, zone = tz) => d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: zone });
  if (allDay) return `All day · ${date ? day(new Date(`${date}T12:00:00Z`), "UTC") : day(new Date(start!))}`;
  const s = new Date(start!);
  const time = (d: Date, zoneName = false) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz, ...(zoneName ? { timeZoneName: "short" as const } : {}) });
  const e = end ? new Date(end) : null;
  if (!e || Number.isNaN(e.getTime()) || e <= s) return `${day(s)} · ${time(s, true)}`;
  if (day(e) === day(s)) return `${day(s)} · ${time(s)} – ${time(e, true)}`;
  return `${day(s)}, ${time(s)} – ${day(e)}, ${time(e, true)}`;
}
