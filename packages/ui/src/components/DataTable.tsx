"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import type { DataTableColumn, DataTableProps } from "../types";
import { Checkbox as BaseCheckbox } from "./Checkbox";
import { cn } from "./cn";
import { controlClass } from "./form";
import { Icon } from "./Icon";

type Dir = "asc" | "desc";

function rawValue<T>(col: DataTableColumn<T>, row: T): string | number | null {
  if (col.value) return col.value(row);
  const v = (row as Record<string, unknown>)[col.key];
  if (v == null) return null;
  if (typeof v === "number") return v;
  if (v instanceof Date) return v.getTime();
  return String(v);
}

function compare(a: string | number | null, b: string | number | null): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1; // nulls last
  if (b == null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

function Checkbox({ checked, indeterminate, onChange, label }: { checked: boolean; indeterminate?: boolean; onChange: (v: boolean) => void; label: string }) {
  return <BaseCheckbox aria-label={label} checked={checked} indeterminate={indeterminate} onChange={(e) => onChange(e.target.checked)} />;
}

export function DataTable<T>({ columns, rows, rowKey, rowHref, filterable, empty, onSelectionChange }: DataTableProps<T>) {
  const router = useRouter();
  const [sort, setSort] = useState<{ key: string; dir: Dir } | null>(null);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const selectable = Boolean(onSelectionChange);

  const visible = useMemo(() => {
    let out = rows;
    const q = query.trim().toLowerCase();
    if (q) {
      out = out.filter((r) =>
        columns.some((c) => {
          const v = rawValue(c, r);
          return v != null && String(v).toLowerCase().includes(q);
        }),
      );
    }
    if (sort) {
      const col = columns.find((c) => c.key === sort.key);
      if (col) {
        const m = sort.dir === "asc" ? 1 : -1;
        out = [...out].sort((a, b) => m * compare(rawValue(col, a), rawValue(col, b)));
      }
    }
    return out;
  }, [rows, columns, query, sort]);

  // Drop selections for rows that no longer exist.
  useEffect(() => {
    if (!selectable) return;
    const keys = new Set(rows.map(rowKey));
    setSelected((prev) => {
      const next = new Set([...prev].filter((k) => keys.has(k)));
      return next.size === prev.size ? prev : next;
    });
  }, [rows, rowKey, selectable]);

  const updateSelection = (next: Set<string>) => {
    setSelected(next);
    onSelectionChange?.([...next]);
  };

  const visibleKeys = visible.map(rowKey);
  const allChecked = visibleKeys.length > 0 && visibleKeys.every((k) => selected.has(k));
  const someChecked = visibleKeys.some((k) => selected.has(k));

  const toggleSort = (key: string) => {
    setSort((s) => (s?.key !== key ? { key, dir: "asc" } : s.dir === "asc" ? { key, dir: "desc" } : null));
  };

  const onRowClick = (e: MouseEvent<HTMLTableRowElement>, href: string) => {
    const target = e.target as HTMLElement;
    if (target.closest("a,button,input,select,textarea,label,[role=button]")) return;
    if (window.getSelection()?.toString()) return; // user is selecting text
    if (e.metaKey || e.ctrlKey) window.open(href, "_blank", "noopener");
    else router.push(href);
  };

  const cellContent = (col: DataTableColumn<T>, row: T): ReactNode => {
    if (col.cell) return col.cell(row);
    const v = (row as Record<string, unknown>)[col.key];
    return v == null ? <span className="text-faint">—</span> : String(v);
  };

  return (
    <div className="min-w-0 overflow-hidden rounded-lg bg-surface shadow-card">
      {filterable ? (
        <div className="flex flex-wrap items-center gap-3 px-5 py-4">
          <div className="relative w-[280px] max-w-full">
          <Icon name="search" size={16} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-faint" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter…"
            aria-label="Filter rows"
            className={cn(controlClass, "block h-10 !rounded-full pl-10 max-lg:h-11")}
          />
          </div>
        </div>
      ) : null}

      <div className="max-h-[75dvh] overflow-auto">
        <table className="w-full border-separate border-spacing-0 text-sm">
          <thead>
            <tr>
              {selectable ? (
                <th scope="col" className="sticky top-0 z-10 h-10 w-11 bg-surface pl-5 pr-0 text-left">
                  <Checkbox
                    label="Select all rows"
                    checked={allChecked}
                    indeterminate={!allChecked && someChecked}
                    onChange={(v) => {
                      const next = new Set(selected);
                      for (const k of visibleKeys) {
                        if (v) next.add(k);
                        else next.delete(k);
                      }
                      updateSelection(next);
                    }}
                  />
                </th>
              ) : null}
              {columns.map((c) => {
                const active = sort?.key === c.key;
                return (
                  <th
                    key={c.key}
                    scope="col"
                    aria-sort={active ? (sort?.dir === "asc" ? "ascending" : "descending") : undefined}
                    className={cn(
                      "sticky top-0 z-10 h-10 whitespace-nowrap bg-surface px-4 text-2xs font-semibold text-faint",
                      c.align === "right" ? "text-right" : "text-left",
                      c.hideOnMobile && "hidden @lg/main:table-cell",
                    )}
                  >
                    {c.sortable ? (
                      <button
                        type="button"
                        onClick={() => toggleSort(c.key)}
                        className={cn(
                          "-mx-1.5 inline-flex h-8 items-center gap-1 rounded-sm px-1.5 transition-colors hover:bg-subtle hover:text-fg",
                          c.align === "right" && "flex-row-reverse",
                          active && "text-fg",
                        )}
                      >
                        {c.header}
                        <Icon
                          name={active ? (sort?.dir === "asc" ? "arrow-up" : "arrow-down") : "chevrons-up-down"}
                          size={14}
                          className={active ? "text-fg" : "text-faint"}
                        />
                      </button>
                    ) : (
                      c.header
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 ? (
              <tr>
                {/* An EmptyState passed as `empty` sits flat inside the table card (one container, not a box in a box). */}
                <td
                  colSpan={columns.length + (selectable ? 1 : 0)}
                  className="border-t border-border px-4 py-10 text-center text-sm text-muted has-[[data-empty-state]]:p-0 [&_[data-empty-state]]:rounded-none [&_[data-empty-state]]:bg-transparent"
                >
                  {query && rows.length > 0 ? `No rows match “${query}”.` : (empty ?? "Nothing here yet.")}
                </td>
              </tr>
            ) : (
              visible.map((row) => {
                const key = rowKey(row);
                const href = rowHref?.(row);
                const isSel = selected.has(key);
                return (
                  <tr
                    key={key}
                    onClick={href ? (e) => onRowClick(e, href) : undefined}
                    className={cn(
                      "group transition-colors",
                      href && "cursor-pointer hover:bg-subtle",
                      isSel && "bg-subtle",
                    )}
                  >
                    {selectable ? (
                      <td className="h-14 w-11 border-t border-border pl-5 pr-0">
                        <Checkbox
                          label="Select row"
                          checked={isSel}
                          onChange={(v) => {
                            const next = new Set(selected);
                            if (v) next.add(key);
                            else next.delete(key);
                            updateSelection(next);
                          }}
                        />
                      </td>
                    ) : null}
                    {columns.map((c, i) => (
                      <td
                        key={c.key}
                        className={cn(
                          "h-14 whitespace-nowrap border-t border-border px-4 text-sm tabular-nums text-fg",
                          c.align === "right" ? "text-right" : "text-left",
                          c.hideOnMobile && "hidden @lg/main:table-cell",
                          i === 0 && "font-medium",
                        )}
                      >
                        {i === 0 && href ? (
                          <Link href={href} className="rounded-sm text-fg hover:underline focus-visible:underline">
                            {cellContent(c, row)}
                          </Link>
                        ) : (
                          cellContent(c, row)
                        )}
                      </td>
                    ))}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
