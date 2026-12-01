"use client";
import { useSyncExternalStore } from "react";
import type { Tone, ToastOptions } from "../types";
import { cn } from "./cn";
import { Icon } from "./Icon";

interface ToastEntry {
  id: number;
  title: string;
  tone: Tone;
  description?: string;
}

let entries: ToastEntry[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();
const EMPTY: ToastEntry[] = [];

function emit() {
  for (const l of listeners) l();
}
function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

export function dismissToast(id: number) {
  const t = timers.get(id);
  if (t) clearTimeout(t);
  timers.delete(id);
  entries = entries.filter((e) => e.id !== id);
  emit();
}

/** Show a toast. Returns its id (for dismissToast). Needs <Toaster /> mounted once (AppShell does this). */
export function toast(title: string, opts: ToastOptions = {}): number {
  const id = nextId++;
  const tone = opts.tone ?? "neutral";
  entries = [...entries.slice(-4), { id, title, tone, description: opts.description }];
  emit();
  const ms = opts.durationMs ?? (tone === "danger" ? 7000 : 4000);
  if (ms > 0 && typeof window !== "undefined") timers.set(id, setTimeout(() => dismissToast(id), ms));
  return id;
}

const toneIcon: Record<Tone, { name: string; cls: string }> = {
  neutral: { name: "info", cls: "text-muted" },
  accent: { name: "sparkles", cls: "text-accent" },
  success: { name: "circle-check", cls: "text-success" },
  warning: { name: "triangle-alert", cls: "text-warning" },
  danger: { name: "circle-alert", cls: "text-danger" },
};

export function Toaster() {
  const list = useSyncExternalStore(subscribe, () => entries, () => EMPTY);
  return (
    <div
      aria-live="polite"
      aria-relevant="additions"
      className="pointer-events-none fixed inset-x-0 bottom-0 z-[80] flex flex-col items-center gap-2 px-3 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] md:items-end md:px-4"
    >
      {list.map((t) => {
        const ic = toneIcon[t.tone];
        return (
          <div
            key={t.id}
            role={t.tone === "danger" ? "alert" : "status"}
            className="pointer-events-auto flex w-[360px] max-w-[calc(100vw-24px)] items-start gap-3 rounded-[16px] bg-surface py-3.5 pl-4 pr-2 shadow-pop animate-fade-in"
          >
            <Icon name={ic.name} size={18} className={cn("mt-0.5 shrink-0", ic.cls)} />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-fg">{t.title}</p>
              {t.description ? <p className="mt-0.5 text-[13px] leading-[18px] text-muted">{t.description}</p> : null}
            </div>
            <button
              type="button"
              onClick={() => dismissToast(t.id)}
              aria-label="Dismiss notification"
              className="-mt-2 grid h-9 w-9 shrink-0 place-items-center rounded-full text-faint transition-colors duration-100 ease-one hover:bg-subtle hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent max-md:h-11 max-md:w-11"
            >
              <Icon name="x" size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
