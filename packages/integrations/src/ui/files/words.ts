/**
 * Plain wording shared by the import / export and developer pages (server and client safe: pure data + functions).
 */
import type { Tone } from "../format.ts";

/** Import session status -> words + badge tone. */
export function importStatus(status: string): { label: string; tone: Tone } {
  switch (status) {
    // check B3 n7: the file is uploaded and saved; the import waits at a step and opening it continues there
    case "mapping": return { label: "Not imported yet. Waiting at Match columns", tone: "neutral" };
    case "previewed": return { label: "Not imported yet. Waiting at Check", tone: "neutral" };
    case "running": return { label: "Importing", tone: "accent" };
    case "done": return { label: "Imported", tone: "success" };
    case "undone": return { label: "Undone", tone: "neutral" };
    case "failed": return { label: "Did not finish", tone: "danger" };
    default: return { label: "Not imported yet", tone: "neutral" };
  }
}

const n = (c: Record<string, number> | undefined, ...keys: string[]) => keys.reduce((s, k) => s + (Number(c?.[k]) || 0), 0);
const plural = (v: number, one: string, many = `${one}s`) => `${v.toLocaleString("en")} ${v === 1 ? one : many}`;

/** Count groups for an import result (real or trial run). */
export function countsOf(c: Record<string, number> | undefined) {
  return {
    created: n(c, "created"),
    updated: n(c, "updated"),
    unchanged: n(c, "unchanged", "archived"),
    problems: n(c, "invalid", "error", "skipped", "conflict", "needs_review"),
  };
}

/** "12 added, 3 updated, 1 with a problem" (empty parts left out). */
export function countsLine(c: Record<string, number> | undefined): string {
  const x = countsOf(c);
  const parts = [
    x.created ? `${x.created.toLocaleString("en")} added` : "",
    x.updated ? `${x.updated.toLocaleString("en")} updated` : "",
    x.unchanged ? `${x.unchanged.toLocaleString("en")} unchanged` : "",
    x.problems ? `${plural(x.problems, "row")} with problems` : "",
  ].filter(Boolean);
  return parts.join(", ");
}

export { plural };

/** Webhook delivery status -> words + tone. */
export function deliveryStatus(status: string): { label: string; tone: Tone } {
  switch (status) {
    case "delivered": return { label: "Delivered", tone: "success" };
    case "failed": return { label: "Failed", tone: "warning" };
    case "gave_up": return { label: "Stopped trying", tone: "danger" };
    case "pending": case "queued": return { label: "Waiting to send", tone: "neutral" };
    default: return { label: "Not delivered", tone: "neutral" };
  }
}
