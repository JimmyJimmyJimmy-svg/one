"use client";
/**
 * Phone "More" menu for HeaderActions (W6 iter 3): a <details> menu that also closes on Escape (focus back to the
 * button), on a tap/click outside, and after a link is chosen, like the core shell menus. Works without JS (plain details).
 */
import Link from "next/link";
import { useEffect, useRef } from "react";
import { Icon } from "@one/ui";

export interface MoreLink { label: string; href: string; icon?: string; external?: boolean }

export function MoreMenu({ items }: { items: MoreLink[] }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const close = () => { el.open = false; };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !el.open) return;
      close();
      el.querySelector("summary")?.focus();
    };
    const onPointer = (e: PointerEvent) => { if (el.open && !el.contains(e.target as Node)) close(); };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, []);
  const item = "flex h-11 items-center gap-2.5 whitespace-nowrap rounded-md px-3 text-sm font-semibold text-fg hover:bg-subtle focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent";
  return (
    <details ref={ref} className="group relative @sm/main:hidden">
      <summary
        aria-label="More"
        title="More"
        className="flex h-11 w-11 cursor-pointer list-none items-center justify-center rounded-full border border-control bg-surface text-fg hover:bg-subtle focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden"
      >
        <Icon name="more-horizontal" size={18} />
      </summary>
      <div className="absolute right-0 top-full z-20 mt-2 flex min-w-52 flex-col rounded-lg bg-surface p-1.5 shadow-pop">
        {items.map((m) => {
          const body = (
            <>
              {m.icon ? <Icon name={m.icon} size={16} className="text-muted" /> : null}
              {m.label}
            </>
          );
          const done = () => { if (ref.current) ref.current.open = false; };
          return m.external ? (
            <a key={m.href} href={m.href} target="_blank" rel="noopener" className={item} onClick={done}>{body}</a>
          ) : (
            <Link key={m.href} href={m.href} className={item} onClick={done}>{body}</Link>
          );
        })}
      </div>
    </details>
  );
}
