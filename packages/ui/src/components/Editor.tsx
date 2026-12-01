"use client";
import { useId, useRef, useState, type KeyboardEvent } from "react";
import type { EditorProps } from "../types";
import { cn } from "./cn";
import { controlClass } from "./form";
import { Icon } from "./Icon";
import { Markdown } from "./Markdown";

type Action = { id: string; icon: string; label: string; shortcut?: string };

const ACTIONS: Action[] = [
  { id: "bold", icon: "bold", label: "Bold", shortcut: "b" },
  { id: "italic", icon: "italic", label: "Italic", shortcut: "i" },
  { id: "heading", icon: "heading", label: "Heading" },
  { id: "ul", icon: "list", label: "Bulleted list" },
  { id: "ol", icon: "list-ordered", label: "Numbered list" },
  { id: "link", icon: "link", label: "Link", shortcut: "k" },
  { id: "code", icon: "code", label: "Code" },
];

export function Editor({ name, defaultValue = "", placeholder, onChange, rows = 6, onSubmit }: EditorProps) {
  const [value, setValue] = useState(defaultValue);
  const [mode, setMode] = useState<"write" | "preview">("write");
  const ref = useRef<HTMLTextAreaElement>(null);
  const id = useId();

  const update = (next: string, selStart?: number, selEnd?: number) => {
    setValue(next);
    onChange?.(next);
    if (selStart != null) {
      requestAnimationFrame(() => {
        const ta = ref.current;
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(selStart, selEnd ?? selStart);
      });
    }
  };

  const apply = (action: string) => {
    const ta = ref.current;
    if (!ta) return;
    const { selectionStart: s, selectionEnd: e } = ta;
    const sel = value.slice(s, e);
    const wrap = (before: string, after: string, fallback: string) => {
      const inner = sel || fallback;
      update(value.slice(0, s) + before + inner + after + value.slice(e), s + before.length, s + before.length + inner.length);
    };
    const prefixLines = (make: (i: number) => string) => {
      const lineStart = value.lastIndexOf("\n", s - 1) + 1;
      const block = value.slice(lineStart, e);
      const next = block
        .split("\n")
        .map((l, i) => make(i) + l)
        .join("\n");
      update(value.slice(0, lineStart) + next + value.slice(e), lineStart, lineStart + next.length);
    };
    switch (action) {
      case "bold":
        return wrap("**", "**", "bold text");
      case "italic":
        return wrap("_", "_", "italic text");
      case "code":
        return sel.includes("\n") ? wrap("```\n", "\n```", "") : wrap("`", "`", "code");
      case "link": {
        const text = sel || "link text";
        const insert = `[${text}](https://)`;
        const urlStart = s + text.length + 3;
        return update(value.slice(0, s) + insert + value.slice(e), urlStart, urlStart + "https://".length);
      }
      case "heading":
        return prefixLines(() => "## ");
      case "ul":
        return prefixLines(() => "- ");
      case "ol":
        return prefixLines((i) => `${i + 1}. `);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const mod = e.metaKey || e.ctrlKey;
    if (!mod) return;
    if (e.key === "Enter") {
      if (onSubmit) {
        e.preventDefault();
        onSubmit(value);
      }
      return;
    }
    const hit = ACTIONS.find((a) => a.shortcut === e.key.toLowerCase());
    if (hit) {
      e.preventDefault();
      apply(hit.id);
    }
  };

  const tabCls = (on: boolean) =>
    cn(
      "h-[30px] rounded-full px-3.5 text-[13px] font-semibold transition-colors max-lg:h-11",
      on ? "bg-surface text-fg shadow-card" : "text-muted hover:text-fg",
    );

  return (
    <div className="flex min-w-0 flex-col gap-2.5 rounded-lg bg-surface p-3 shadow-card">
      <div className="flex min-w-0 items-center gap-2">
        <div role="tablist" aria-label="Editor mode" className="flex shrink-0 items-center rounded-full bg-subtle p-[3px]">
          <button type="button" role="tab" aria-selected={mode === "write"} aria-controls={id} className={tabCls(mode === "write")} onClick={() => setMode("write")}>
            Write
          </button>
          <button type="button" role="tab" aria-selected={mode === "preview"} className={tabCls(mode === "preview")} onClick={() => setMode("preview")}>
            Preview
          </button>
        </div>
        <div className={cn("ml-auto flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]", mode === "preview" && "invisible")} role="toolbar" aria-label="Formatting">
          {ACTIONS.map((a) => (
            <button
              key={a.id}
              type="button"
              title={a.shortcut ? `${a.label} (⌘${a.shortcut.toUpperCase()})` : a.label}
              aria-label={a.label}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => apply(a.id)}
              className="grid h-8 w-8 shrink-0 place-items-center rounded-sm text-muted transition-colors hover:bg-subtle hover:text-fg max-lg:h-11 max-lg:w-11"
            >
              <Icon name={a.icon} size={16} />
            </button>
          ))}
        </div>
      </div>
      <textarea
        id={id}
        ref={ref}
        name={name}
        value={value}
        rows={rows}
        placeholder={placeholder}
        onChange={(e) => update(e.target.value)}
        onKeyDown={onKeyDown}
        className={cn(
          controlClass,
          "block min-h-24 resize-y py-2.5 font-sans leading-relaxed",
          mode === "preview" && "hidden",
        )}
      />
      {mode === "preview" ? (
        <div className="min-h-24 rounded-md border border-border px-3.5 py-2.5">
          {value.trim() ? <Markdown source={value} /> : <p className="text-sm text-faint">Nothing to preview.</p>}
        </div>
      ) : null}
    </div>
  );
}
