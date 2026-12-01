import type { AvatarProps } from "../types";
import { cn } from "./cn";

const tints = [
  "bg-accent-soft text-accent",
  "bg-success-soft text-success",
  "bg-warning-soft text-warning",
  "bg-danger-soft text-danger",
  "bg-subtle text-muted",
];

const sizes = {
  xs: "h-5 w-5 text-[9px]",
  sm: "h-7 w-7 text-[11px]",
  md: "h-9 w-9 text-[13px]",
} as const;

/** Agent marker per avatar size: on xs it sits outside the circle's corner so the initials stay readable (KNOWN_UX C7). */
const BADGE = {
  xs: "-bottom-1.5 -right-1.5 h-2.5 w-2.5",
  sm: "-bottom-[3px] -right-[3px] h-3 w-3",
  md: "-bottom-[3px] -right-[3px] h-[13px] w-[13px]",
} as const;
const GLYPH = { xs: 6, sm: 8, md: 9 } as const;

function initials(name: string): string {
  const parts = name.trim().split(/[\s._@-]+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const first = parts[0]?.[0] ?? "";
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? "") : (parts[0]?.[1] ?? "");
  return (first + last).toUpperCase();
}

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

export function Avatar({ name, src, size = "sm", agent = false }: AvatarProps) {
  return (
    <span className={cn("relative inline-flex shrink-0", sizes[size])} title={name}>
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt={name} className="h-full w-full rounded-full object-cover ring-1 ring-border" />
      ) : (
        <span
          role="img"
          aria-label={name}
          className={cn(
            "flex h-full w-full select-none items-center justify-center rounded-full font-semibold leading-none tracking-[.02em]",
            tints[hash(name) % tints.length],
          )}
        >
          {initials(name)}
        </span>
      )}
      {agent ? (
        <span
          className={cn("absolute flex items-center justify-center rounded-full bg-accent text-accent-fg ring-2 ring-surface", BADGE[size])}
          aria-label="Assistant"
          role="img"
        >
          <svg width={GLYPH[size]} height={GLYPH[size]} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M12 3c.6 4.6 2.4 6.4 7 7-4.6.6-6.4 2.4-7 7-.6-4.6-2.4-6.4-7-7 4.6-.6 6.4-2.4 7-7z" />
          </svg>
        </span>
      ) : null}
    </span>
  );
}
