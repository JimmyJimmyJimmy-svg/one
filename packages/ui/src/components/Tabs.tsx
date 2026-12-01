"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import type { TabsProps } from "../types";
import { cn } from "./cn";

export function Tabs({ tabs }: TabsProps) {
  // Right-edge fade while more tabs sit off-screen (phones), so the row reads as "scrolls sideways".
  const scroller = useRef<HTMLElement>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const check = () => setMore(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
    check();
    // Keep the active tab in view without scrolling the page itself.
    const a = el.querySelector<HTMLElement>('[aria-current="page"]');
    if (a && a.offsetLeft + a.offsetWidth > el.clientWidth) el.scrollLeft = a.offsetLeft - 16;
    el.addEventListener("scroll", check, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(check) : null;
    ro?.observe(el);
    return () => { el.removeEventListener("scroll", check); ro?.disconnect(); };
  }, [tabs.length]);

  // No bottom margin: the shell page column's gap (14 / 24 px) sets tabs -> content; inside a plain block wrapper the
  // fallback margin gives the same rhythm (see PageHeader).
  return (
    <div className="relative w-max max-w-full [:not(.flex):not(.grid)>&]:mb-3.5 @lg/main:[:not(.flex):not(.grid)>&]:mb-6">
      <nav
        ref={scroller}
        className="max-w-full overflow-x-auto rounded-full bg-surface p-1 shadow-card [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        aria-label="Sections"
      >
        <ul className="flex w-max gap-1">
          {tabs.map((t) => (
            <li key={t.href}>
              <Link
                href={t.href}
                aria-current={t.active ? "page" : undefined}
                className={cn(
                  "inline-flex h-9 items-center gap-2 whitespace-nowrap rounded-full px-3.5 text-sm font-semibold transition-colors duration-150 ease-one max-lg:h-11 motion-reduce:transition-none",
                  t.active ? "bg-ink text-ink-fg hover:bg-ink" : "text-muted hover:bg-subtle hover:text-fg",
                )}
              >
                {t.label}
                {t.count != null ? (
                  <span
                    className={cn(
                      "grid h-5 min-w-5 place-items-center rounded-full px-1.5 text-2xs font-semibold tabular-nums",
                      t.active ? "bg-white/20 text-ink-fg" : "bg-subtle text-muted",
                    )}
                  >
                    {t.count}
                  </span>
                ) : null}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      {more ? (
        <div aria-hidden="true" data-tabs-more="" className="pointer-events-none absolute inset-y-0 right-0 w-10 rounded-r-full bg-gradient-to-r from-transparent to-bg" />
      ) : null}
    </div>
  );
}
