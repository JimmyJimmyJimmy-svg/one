import { Fragment } from "react";

/**
 * Short texts written by apps and agents (notification titles/bodies) may carry light markdown ("Created CRM contact
 * **Gwen**"). Show it as text: **bold** / __bold__ -> <strong>, `code` / *em* / _em_ markers dropped, [label](url) ->
 * label. Never renders HTML from the text.
 */
export function plainInline(text: string): string {
  return text
    .replace(/\[([^\]\n]+)\]\((?:[^)\s]+)\)/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=$|[\s.,;:!?)])/g, "$1$2");
}

export function InlineText({ text }: { text: string }) {
  const parts = plainInline(text).split(/(\*\*[^*\n]+\*\*|__[^_\n]+__)/g);
  return (
    <>
      {parts.map((p, i) =>
        /^(\*\*|__).+(\*\*|__)$/.test(p) ? <strong key={i} className="font-semibold">{p.slice(2, -2)}</strong> : <Fragment key={i}>{p}</Fragment>,
      )}
    </>
  );
}
