/**
 * Pure formatting helpers shared by server and client components (no "use client": server pages may call these).
 * Shared; kit.tsx re-exports them.
 */
/** "just now", "5 minutes ago", "3 hours ago", "2 days ago", else a date. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "never";
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "never";
  const s = Math.round((now - t) / 1000);
  if (s < 0) return inFuture(-s);
  if (s < 60) return "just now";
  const m = Math.round(s / 60); if (m < 60) return `${m} minute${m === 1 ? "" : "s"} ago`;
  const h = Math.round(m / 60); if (h < 24) return `${h} hour${h === 1 ? "" : "s"} ago`;
  const d = Math.round(h / 24); if (d < 14) return `${d} day${d === 1 ? "" : "s"} ago`;
  return new Date(iso).toLocaleDateString("en", { day: "numeric", month: "short", year: "numeric" });
}
function inFuture(s: number): string {
  if (s < 60) return "in under a minute";
  const m = Math.round(s / 60); if (m < 60) return `in ${m} minute${m === 1 ? "" : "s"}`;
  const h = Math.round(m / 60); return `in ${h} hour${h === 1 ? "" : "s"}`;
}

export const INTERVALS: { value: number; label: string }[] = [
  { value: 15, label: "Every 15 minutes" }, { value: 60, label: "Every hour" }, { value: 360, label: "Every 6 hours" },
  { value: 1440, label: "Once a day" }, { value: 10080, label: "Once a week" },
];
export const every = (minutes: number) => INTERVALS.find((i) => i.value === minutes)?.label ?? `Every ${minutes} minutes`;

export type Tone = "success" | "accent" | "warning" | "danger" | "neutral";
/** Connection or stream status -> badge tone + words. */
export function statusTone(status: string): { tone: Tone; label: string } {
  switch (status) {
    case "connected": case "idle": return { tone: "success", label: "Up to date" };
    case "running": case "syncing": return { tone: "accent", label: "Syncing" };
    case "backoff": return { tone: "warning", label: "Retrying soon" };
    case "needs_attention": return { tone: "danger", label: "Needs attention" };
    case "paused": return { tone: "neutral", label: "Paused" };
    default: return { tone: "neutral", label: status };
  }
}

/** Badge for one stream: problems and "never ran" win over the raw status (check A M4, m4). */
export function streamBadge(s: { status: string; lastSuccessAt: string | null; failed: unknown[]; retrying?: unknown[] }): { tone: Tone; label: string } {
  if ((s.status === "idle" || s.status === "connected") && !s.lastSuccessAt) return { tone: "neutral", label: "Waiting for first sync" };
  if ((s.status === "idle" || s.status === "connected") && (s.failed.length > 0 || (s.retrying?.length ?? 0) > 0)) return { tone: "warning", label: "Some rows need attention" };
  return statusTone(s.status);
}

/** Display a record field value from a conflict or preview (lists joined, booleans as Yes/No, empty as a dash). */
export function showValue(v: unknown): string {
  if (v === null || v === undefined || v === "") return "(empty)";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (Array.isArray(v)) return v.length ? v.join(", ") : "(empty)";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** "Customers", "Invoices" -> "Customers, invoices" (sentence case across the joined list; acronyms kept). */
export function sentence(items: string[]): string {
  return items.map((x, i) => (i === 0 || /^[A-Z]{2}/.test(x) ? x : x.charAt(0).toLowerCase() + x.slice(1))).join(", ");
}
