/** Pure HTML post-processing for chat bodies (no imports; unit-tested). Input = output of @one/ui renderMarkdown. */
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const MENTION = "rounded px-0.5 font-medium text-accent bg-accent-soft";
const MENTION_ME = "rounded px-0.5 font-semibold text-warning bg-warning-soft";
const TOKEN = /&lt;@([0-9a-fA-F-]{36})&gt;/g;

/**
 * Safe HTML for a message body. The markdown renderer escapes HTML first and emits a fixed tag set. Our additions
 * (mention chips, @channel highlight, bare-link anchors) are applied ONLY to text segments between tags, and never
 * inside <a> or <code>/<pre>, so they can't land inside an attribute or nest anchors.
 */
export function decorateHtml(html: string, names: Record<string, string>, me: string): string {
  const parts = html.split(/(<[^>]*>)/);
  let inA = 0;
  let inCode = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.startsWith("<")) {
      const m = p.match(/^<(\/?)(a|code|pre)\b/i);
      if (m) {
        const d = m[1] ? -1 : 1;
        if (m[2]!.toLowerCase() === "a") inA = Math.max(0, inA + d);
        else inCode = Math.max(0, inCode + d);
      }
      continue;
    }
    if (!p || inCode) continue;
    parts[i] = decorateText(p, names, me, inA > 0);
  }
  return parts.join("");
}

/** Text segment (already HTML-escaped, contains no tags). */
export function decorateText(text: string, names: Record<string, string>, me: string, insideLink: boolean): string {
  let s = text.replace(TOKEN, (_m, id: string) => {
    const key = id.toLowerCase();
    const name = esc(names[key] ?? "someone");
    return `<span class="${key === me ? MENTION_ME : MENTION}">@${name}</span>`;
  });
  s = s.replace(/(^|[\s(])@(channel|here|everyone)\b/g, (_m: string, pre: string, w: string) => `${pre}<span class="${MENTION_ME}">@${w}</span>`);
  if (!insideLink) {
    // Escaped text has no quotes or angle brackets (escapeHtml), so the URL can't break out of the attribute.
    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)])/g, (_m, pre: string, url: string) => `${pre}<a href="${url}" target="_blank" rel="noopener noreferrer nofollow">${url}</a>`);
  }
  return s;
}

/** Edit box text: tokens shown as "@Name"; returns the reverse map for re-encoding on save. */
export function tokensToNames(body: string, names: Record<string, string>): { text: string; map: Map<string, string> } {
  const map = new Map<string, string>();
  const text = body.replace(/<@([0-9a-fA-F-]{36})>/g, (_m, id: string) => {
    const key = id.toLowerCase();
    const label = `@${names[key] ?? "someone"}`;
    if (names[key]) map.set(label, key);
    return label;
  });
  return { text, map };
}

/** "@Ada Lovelace" (a picked label) -> "<@id>", longest labels first, only at a word boundary (so @Ada != @Adam). */
export function encodeMentions(text: string, map: Map<string, string>): string {
  let out = text;
  for (const [label, id] of [...map.entries()].sort((a, b) => b[0].length - a[0].length)) {
    const re = new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`, "gu");
    out = out.replace(re, `<@${id}>`);
  }
  return out;
}


/**
 * Wrap search words in <mark> inside an already-safe HTML body. Only text segments between tags are touched (never
 * attributes or code), and only plain word terms (letters/digits, 2+ chars) are used, so no markup can be injected.
 */
export function markTerms(html: string, query: string): string {
  const words = [...new Set(query.toLowerCase().split(/\s+/).filter((w) => /^[\p{L}\p{N}]{2,}$/u.test(w)))].slice(0, 8);
  if (!words.length) return html;
  const re = new RegExp(`(${words.join("|")})`, "giu");
  let inCode = 0;
  return html.split(/(<[^>]*>)/).map((p) => {
    if (p.startsWith("<")) {
      const m = p.match(/^<(\/?)(code|pre)\b/i);
      if (m) inCode = Math.max(0, inCode + (m[1] ? -1 : 1));
      return p;
    }
    return !p || inCode ? p : p.replace(re, '<mark class="rounded-sm bg-warning/30 px-0.5 font-semibold text-fg">$1</mark>');
  }).join("");
}
