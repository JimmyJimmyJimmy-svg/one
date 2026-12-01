import { renderMarkdown } from "@one/ui";
import { decorateHtml } from "../lib/html";
export { markTerms } from "../lib/html";
export { encodeMentions, tokensToNames } from "../lib/html";

/** Safe HTML for a message body: markdown (escaped first) + mention chips + links on text segments only. */
export function bodyHtml(body: string, names: Record<string, string>, me: string): string {
  return decorateHtml(renderMarkdown(body), names, me);
}

export function timeOf(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

export function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const y = new Date();
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric", ...(d.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) });
}

export function fullTime(iso: string): string {
  return new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export const QUICK_EMOJI = ["👍", "❤️", "😂", "🎉", "👀", "🙏", "✅", "🔥", "😮", "😢", "🚀", "💯"];

export { TYPING_MS, typingSince } from "../lib/text";
