"use client";
import { useRouter } from "next/navigation";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CommandItem } from "../types";
import { Icon } from "./Icon";
import { useFocusTrap } from "./useFocusTrap";

export const COMMAND_PALETTE_EVENT = "one:command-palette";

/** Open the palette from anywhere (e.g. a search button). */
export function openCommandPalette() {
  window.dispatchEvent(new CustomEvent(COMMAND_PALETTE_EVENT));
}

export interface CommandPaletteProps {
  commands: CommandItem[];
  /** GET endpoint returning { hits: { title, url, module, snippet }[] } for ?q= */
  searchUrl?: string;
}

interface SearchHit {
  title: string;
  url: string;
  module: string;
  snippet?: string;
}

interface Row {
  key: string;
  label: string;
  href: string;
  group: string;
  icon?: string;
  hint?: string;
}

/** Substring beats subsequence; earlier and word-start matches score higher. 0 = no match. */
function score(query: string, text: string): number {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const at = t.indexOf(q);
  if (at >= 0) return 1000 - at + (at === 0 || /\W/.test(t[at - 1] ?? "") ? 200 : 0);
  let ti = 0;
  let gaps = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return 0;
    gaps += found - ti;
    ti = found + 1;
  }
  return Math.max(1, 500 - gaps * 10);
}

/** Highlight (U14 K17, spec: `<mark>` styling): the first case-insensitive occurrence of the query. Rendering only. No px-0.5: the padding split the word ("Oper ations"). */
function Hl({ text, q }: { text: string; q: string }) {
  const at = q.length >= 2 ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <mark className="rounded-[3px] bg-accent-soft text-fg">{text.slice(at, at + q.length)}</mark>
      {text.slice(at + q.length)}
    </>
  );
}

export function CommandPalette({ commands, searchUrl }: CommandPaletteProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(0);
  const panel = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  useEffect(() => setMounted(true), []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    const onEvent = () => setOpen(true);
    window.addEventListener("keydown", onKey);
    window.addEventListener(COMMAND_PALETTE_EVENT, onEvent);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(COMMAND_PALETTE_EVENT, onEvent);
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setHits([]);
      setActive(0);
    }
  }, [open]);

  // Debounced server search.
  useEffect(() => {
    const q = query.trim();
    if (!open || !searchUrl || q.length < 2) {
      setHits([]);
      setLoading(false);
      return;
    }
    const ctl = new AbortController();
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const sep = searchUrl.includes("?") ? "&" : "?";
        const res = await fetch(`${searchUrl}${sep}q=${encodeURIComponent(q)}`, {
          signal: ctl.signal,
          headers: { accept: "application/json" },
        });
        if (!res.ok) throw new Error(String(res.status));
        const data = (await res.json()) as { hits?: SearchHit[] };
        setHits(Array.isArray(data.hits) ? data.hits.slice(0, 20) : []);
      } catch {
        if (!ctl.signal.aborted) setHits([]);
      } finally {
        if (!ctl.signal.aborted) setLoading(false);
      }
    }, 200);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [query, open, searchUrl]);

  const groups = useMemo(() => {
    const q = query.trim();
    const matched: (Row & { s: number })[] = [];
    for (const c of commands) {
      const s = q ? Math.max(score(q, c.label) * 2, score(q, `${c.keywords ?? ""} ${c.group}`)) : 1;
      if (s > 0) matched.push({ key: `c:${c.id}`, label: c.label, href: c.href, group: c.group, icon: c.icon, s });
    }
    if (q) matched.sort((a, b) => b.s - a.s);
    const byGroup = new Map<string, Row[]>();
    const limit = q ? 8 : 50;
    for (const r of matched) {
      const g = byGroup.get(r.group) ?? [];
      if (g.length < limit) g.push(r);
      byGroup.set(r.group, g);
    }
    const out: { name: string; rows: Row[] }[] = [];
    for (const [name, rows] of byGroup) out.push({ name, rows });
    if (hits.length) {
      out.push({
        name: "Search results",
        rows: hits.map((h, i) => ({
          key: `h:${i}:${h.url}`,
          label: h.title,
          href: h.url,
          group: "Search results",
          icon: "search",
          hint: [h.module, h.snippet].filter(Boolean).join(" · "),
        })),
      });
    }
    return out;
  }, [commands, hits, query]);

  const flat = useMemo(() => groups.flatMap((g) => g.rows), [groups]);

  useEffect(() => setActive(0), [query, hits]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  useFocusTrap(panel, open, () => setOpen(false));

  const go = (row: Row | undefined) => {
    if (!row) return;
    setOpen(false);
    if (/^https?:\/\//.test(row.href)) window.location.assign(row.href);
    else router.push(row.href);
  };

  if (!mounted || !open) return null;

  let index = -1;
  const q = query.trim();
  return createPortal(
    <div className="fixed inset-0 z-[75] flex items-start justify-center px-3 pt-[12dvh]">
      <div className="absolute inset-0 bg-scrim/40 backdrop-blur-[2px] animate-fade-in" onClick={() => setOpen(false)} aria-hidden="true" />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Command menu"
        className="relative flex max-h-[70dvh] w-[640px] max-w-full flex-col overflow-hidden rounded-xl bg-surface shadow-pop animate-fade-in"
      >
        <div className="flex h-14 shrink-0 items-center gap-3 border-b border-border px-5 focus-within:shadow-[inset_0_-2px_0_rgb(var(--one-accent))]">
          <Icon name="search" size={18} className="shrink-0 text-faint" />
          <input
            data-autofocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActive((a) => (flat.length ? (a + 1) % flat.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActive((a) => (flat.length ? (a - 1 + flat.length) % flat.length : 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                go(flat[active]);
              }
            }}
            placeholder="Search or jump to…"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={flat[active] ? `${listId}-${active}` : undefined}
            aria-autocomplete="list"
            className="h-full min-w-0 flex-1 bg-transparent text-base text-fg outline-none placeholder:text-faint focus:outline-none"
          />
          {loading ? <Icon name="loader" size={14} className="shrink-0 animate-spin text-faint" /> : null}
          <kbd className="hidden shrink-0 rounded-[6px] bg-subtle px-1.5 py-0.5 font-sans text-2xs font-semibold text-faint sm:inline">Esc</kbd>
        </div>
        <div ref={listRef} id={listId} role="listbox" aria-label="Results" className="max-h-[60vh] min-h-0 flex-1 overflow-y-auto p-2">
          {flat.length === 0 ? (
            <p className="px-3 py-8 text-center text-sm text-muted">
              {loading ? "Searching…" : query.trim() ? `No results for “${query.trim()}”.` : "Type to search."}
            </p>
          ) : (
            groups.map((g) => (
              <div key={g.name} role="group" aria-label={g.name} className="mb-1 last:mb-0">
                <div className="px-3 pb-1.5 pt-2 text-2xs font-semibold text-faint">{g.name}</div>
                {g.rows.map((row) => {
                  index++;
                  const i = index;
                  const on = i === active;
                  return (
                    <div
                      key={row.key}
                      id={`${listId}-${i}`}
                      data-index={i}
                      role="option"
                      aria-selected={on}
                      onMouseMove={() => !on && setActive(i)}
                      onClick={() => go(row)}
                      className="flex h-11 cursor-pointer items-center gap-3 rounded-md px-3 text-sm font-medium text-fg aria-selected:bg-subtle aria-selected:shadow-[inset_3px_0_0_rgb(var(--one-accent))]"
                    >
                      <Icon name={row.icon ?? "arrow-right"} size={17} className="shrink-0 text-muted" />
                      <span className="min-w-0 flex-1 truncate"><Hl text={row.label} q={q} /></span>
                      {row.hint ? <span className="ml-auto max-w-[50%] shrink-0 truncate text-2xs font-normal text-faint"><Hl text={row.hint} q={q} /></span> : null}
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
