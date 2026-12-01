"use client";
import Link from "next/link";
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import type { KanbanItem, KanbanProps } from "../types";
import { toneDot } from "./Badge";
import { cn } from "./cn";
import { Icon } from "./Icon";

type Drop = { columnId: string; index: number } | null;

/** Move `id` to `toColumnId` at `toIndex` (index among that column's items after removal). */
function reorder<T extends KanbanItem>(items: T[], id: string, toColumnId: string, toIndex: number): T[] {
  const moving = items.find((i) => i.id === id);
  if (!moving) return items;
  const rest = items.filter((i) => i.id !== id);
  const moved = { ...moving, columnId: toColumnId };
  const inCol = rest.filter((i) => i.columnId === toColumnId);
  const anchor = inCol[toIndex];
  if (anchor) {
    const at = rest.indexOf(anchor);
    return [...rest.slice(0, at), moved, ...rest.slice(at)];
  }
  const last = inCol[inCol.length - 1];
  if (last) {
    const at = rest.indexOf(last) + 1;
    return [...rest.slice(0, at), moved, ...rest.slice(at)];
  }
  return [...rest, moved];
}

export function Kanban<T extends KanbanItem>({ columns, items, renderCard, onMove, cardHref }: KanbanProps<T>) {
  const [local, setLocal] = useState<T[]>(items);
  const [dragId, setDragId] = useState<string | null>(null);
  const [drop, setDrop] = useState<Drop>(null);
  const [announce, setAnnounce] = useState("");
  const listRefs = useRef<Record<string, HTMLOListElement | null>>({});

  useEffect(() => setLocal(items), [items]);

  const move = (id: string, toColumnId: string, toIndex: number) => {
    const before = local;
    const current = before.find((i) => i.id === id);
    if (!current) return;
    const colItems = before.filter((i) => i.columnId === toColumnId && i.id !== id);
    const index = Math.max(0, Math.min(toIndex, colItems.length));
    const same =
      current.columnId === toColumnId && before.filter((i) => i.columnId === toColumnId).indexOf(current) === index;
    if (same) return;
    setLocal(reorder(before, id, toColumnId, index));
    const colTitle = columns.find((c) => c.id === toColumnId)?.title ?? toColumnId;
    setAnnounce(`Moved to ${colTitle}, position ${index + 1}.`);
    const res = onMove?.(id, toColumnId, index);
    if (res && typeof (res as Promise<void>).catch === "function") {
      (res as Promise<void>).catch(() => {
        setLocal(before);
        setAnnounce("Move failed; reverted.");
      });
    }
  };

  const indexFromPointer = (columnId: string, clientY: number): number => {
    const list = listRefs.current[columnId];
    if (!list) return 0;
    const cards = Array.from(list.querySelectorAll<HTMLElement>("[data-kanban-card]")).filter(
      (el) => el.dataset.kanbanCard !== dragId,
    );
    for (let i = 0; i < cards.length; i++) {
      const r = cards[i]!.getBoundingClientRect();
      if (clientY < r.top + r.height / 2) return i;
    }
    return cards.length;
  };

  const onDragOver = (e: DragEvent, columnId: string) => {
    if (!dragId) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const index = indexFromPointer(columnId, e.clientY);
    setDrop((d) => (d?.columnId === columnId && d.index === index ? d : { columnId, index }));
  };

  const onDrop = (e: DragEvent, columnId: string) => {
    e.preventDefault();
    const id = dragId ?? e.dataTransfer.getData("text/plain");
    const index = drop?.columnId === columnId ? drop.index : indexFromPointer(columnId, e.clientY);
    setDragId(null);
    setDrop(null);
    if (id) move(id, columnId, index);
  };

  const indicator = <li aria-hidden="true" className="mx-1.5 -my-[3px] h-0.5 shrink-0 rounded-full bg-accent" />;

  // Right-edge fade while more columns sit off-screen, so a cut column reads as "scrolls sideways".
  const scroller = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const check = () => setMore(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
    check();
    el.addEventListener("scroll", check, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(check) : null;
    ro?.observe(el);
    return () => { el.removeEventListener("scroll", check); ro?.disconnect(); };
  }, [columns.length]);

  // Compact main (< 960 px: phones, 1024 windows, chat pane open) stacks the stages as full-width cards in one
  // column, so nothing is clipped and no fade is needed. Wide main: side-by-side columns that hug their content.
  return (
    <div className="relative">
    <div ref={scroller} className="-mx-3 overflow-x-auto px-3 pb-2 @sm/main:mx-0 @sm/main:px-0">
      <p className="sr-only" aria-live="polite">
        {announce}
      </p>
      <div className="flex flex-col gap-3 @lg/main:min-w-max @lg/main:flex-row @lg/main:items-start @xl/main:min-w-0">
        {columns.map((col) => {
          const colItems = local.filter((i) => i.columnId === col.id);
          const draggingVisible = colItems.filter((i) => i.id !== dragId);
          const isOver = drop?.columnId === col.id;
          return (
            <section
              key={col.id}
              aria-label={col.title}
              className={cn(
                "flex min-w-0 flex-col gap-2 rounded-lg bg-subtle p-3 transition-colors duration-150 ease-one motion-reduce:transition-none @lg/main:flex-[0_0_248px] @xl/main:min-w-[232px] @xl/main:max-w-[320px] @xl/main:flex-[1_1_232px]",
                isOver && "bg-accent-soft",
              )}
              onDragOver={(e) => onDragOver(e, col.id)}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrop(null);
              }}
              onDrop={(e) => onDrop(e, col.id)}
            >
              <header className="flex flex-col gap-0.5 px-1 pb-0.5 pt-1">
                <div className="flex min-w-0 items-center gap-2">
                  <span className={cn("h-2 w-2 shrink-0 rounded-full", toneDot[col.tone ?? "neutral"])} aria-hidden="true" />
                  <h3 className="min-w-0 break-words text-sm font-semibold leading-5 text-fg">{col.title}</h3>
                  <span className="ml-auto shrink-0 text-2xs tabular-nums text-faint">{colItems.length}</span>
                </div>
                {col.meta ? (
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 break-words pl-4 text-2xs tabular-nums text-faint">{col.meta}</div>
                ) : null}
              </header>
              <ol
                ref={(el) => {
                  listRefs.current[col.id] = el;
                }}
                className="flex min-h-11 flex-col gap-2 @lg/main:min-h-[72px]"
              >
                {colItems.map((item) => {
                  const visIndex = draggingVisible.indexOf(item);
                  const href = cardHref?.(item);
                  return (
                    <KanbanCardShell
                      key={item.id}
                      item={item}
                      href={href}
                      dragging={dragId === item.id}
                      before={isOver && drop?.index === visIndex ? indicator : null}
                      columns={columns}
                      onDragStart={(e) => {
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", item.id);
                        setDragId(item.id);
                      }}
                      onDragEnd={() => {
                        setDragId(null);
                        setDrop(null);
                      }}
                      onMoveTo={(toCol) => move(item.id, toCol, local.filter((i) => i.columnId === toCol).length)}
                    >
                      {renderCard(item)}
                    </KanbanCardShell>
                  );
                })}
                {isOver && drop?.index === draggingVisible.length ? indicator : null}
                {colItems.length === 0 && !isOver ? (
                  <li className="flex items-center justify-center gap-2.5 py-1 text-[13px] text-faint @lg/main:flex-col @lg/main:py-5">
                    <span aria-hidden="true" className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-surface text-muted shadow-card @lg/main:h-10 @lg/main:w-10">
                      <Icon name="inbox" size={16} />
                    </span>
                    No items
                  </li>
                ) : null}
              </ol>
            </section>
          );
        })}
      </div>
    </div>
    {more ? <div aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 w-24 bg-gradient-to-r from-transparent to-bg" /> : null}
    </div>
  );
}

function KanbanCardShell<T extends KanbanItem>({
  item,
  href,
  dragging,
  before,
  columns,
  onDragStart,
  onDragEnd,
  onMoveTo,
  children,
}: {
  item: T;
  href?: string;
  dragging: boolean;
  before: ReactNode;
  columns: KanbanProps<T>["columns"];
  onDragStart: (e: DragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
  onMoveTo: (columnId: string) => void;
  children: ReactNode;
}) {
  return (
    <>
      {before}
      <li data-kanban-card={item.id} className="list-none">
        <div
          draggable
          onDragStart={onDragStart}
          onDragEnd={onDragEnd}
          className={cn(
            "group relative flex flex-col gap-2 rounded-[16px] bg-surface p-3.5 text-sm shadow-card transition duration-150 ease-one motion-reduce:transition-none",
            "md:cursor-grab md:active:cursor-grabbing hover:shadow-pop",
            dragging && "rotate-[.5deg] opacity-60 shadow-pop motion-reduce:rotate-0",
          )}
        >
          {href ? (
            <Link href={href} draggable={false} className="block rounded-sm text-fg after:absolute after:inset-0 after:content-['']">
              {children}
            </Link>
          ) : (
            children
          )}
          {/* Touch / narrow screens: drag is unreliable, offer an explicit move menu. */}
          {/* 32 px pill with a 44 px tall native select over it, so the control costs one short row, not a 52 px band. */}
          <div className="relative z-[1] -mt-0.5 hidden justify-end max-md:flex [@media(pointer:coarse)]:flex">
            <label className="relative inline-flex h-8 items-center gap-1 rounded-full bg-subtle px-3 text-[13px] font-semibold text-fg focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent">
              Move to…
              <select
                aria-label="Move to column"
                value={item.columnId}
                onChange={(e) => onMoveTo(e.target.value)}
                className="absolute inset-x-0 -inset-y-1.5 cursor-pointer opacity-0"
              >
                {columns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
      </li>
    </>
  );
}
