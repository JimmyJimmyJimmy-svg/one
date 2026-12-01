import { cn } from "./cn";
import { renderMarkdown } from "./md";

/** Classes for rendered markdown; exported so read-only views match the preview. */
export const proseClass =
  "text-sm leading-[1.6] text-fg [&_a]:font-semibold [&_a]:text-accent [&_a:hover]:underline [&_a]:underline-offset-2 " +
  "[&_code]:rounded-[6px] [&_code]:bg-subtle [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[13px] " +
  "[&_h1]:mb-2 [&_h1]:mt-4 [&_h1]:font-display [&_h1]:text-xl [&_h1]:font-medium [&_h2]:mb-2 [&_h2]:mt-4 [&_h2]:font-display [&_h2]:text-lg [&_h2]:font-medium " +
  "[&_h3]:mb-1 [&_h3]:mt-3 [&_h3]:font-semibold [&_ol]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:my-2 [&_li]:my-1 " +
  "[&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-md [&_pre]:bg-subtle [&_pre]:p-3 [&_pre_code]:bg-transparent [&_pre_code]:p-0 " +
  "[&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-3 [&_blockquote]:text-muted " +
  "[&_ul]:my-2 [&_ul]:list-disc [&_ul]:pl-5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0";

/** Read-only rendered markdown (safe: HTML is escaped before formatting). Server-safe. */
export function Markdown({ source, className }: { source: string; className?: string }) {
  return <div className={cn(proseClass, className)} dangerouslySetInnerHTML={{ __html: renderMarkdown(source) }} />;
}

