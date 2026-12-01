"use client";
/** Small client helpers shared by the email screens. Every action goes through the module api (same as agents). */
import { useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { controlClass, Field, Input, Textarea, cn } from "@one/ui";
import { useLiveRefresh } from "@one/core/client";

export const TAP = "max-lg:min-h-11"; // 44px below lg (Daylight rule); the kit controls carry the same rule
/** Icon-only buttons (trash, move, remove): 44x44 at every width; min-size wins over the kit's h-7/w-7. */
export const ICON_TAP = "min-h-11 min-w-11";

/** Re-render the server page when any of these realtime channels signal a change (core coalesced refresh). */
export function LiveRefresh({ ws, channels, safetyMs }: { ws: string; channels: string[]; safetyMs?: number }) {
  useLiveRefresh(ws, channels);
  // A change that lands between the server render and the subscription is never delivered: one early re-check,
  // then a slow one while the page stays in this state (it unmounts once the state is final).
  const router = useRouter();
  useEffect(() => {
    if (!safetyMs) return;
    const first = setTimeout(() => router.refresh(), 3000);
    const every = setInterval(() => router.refresh(), safetyMs);
    return () => { clearTimeout(first); clearInterval(every); };
  }, [safetyMs, router]);
  return null;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly errors: string[], readonly code?: string) {
    super(message);
  }
}

/** Call /api/w/<slug>/marketing/email/<path>. Throws ApiError with the server's message (and list, when given). */
export async function api<T = any>(slug: string, path: string, method = "GET", data?: unknown): Promise<T> {
  const res = await fetch(`/api/w/${encodeURIComponent(slug)}/marketing/email/${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const out = (await res.json().catch(() => ({}))) as { error?: string; code?: string; details?: unknown };
  if (!res.ok) {
    const msg = out.error ?? `Something went wrong (${res.status}). Try again.`;
    const list = Array.isArray(out.details) ? out.details.filter((x): x is string => typeof x === "string") : [];
    throw new ApiError(msg, res.status, list.length ? list : [msg], out.code);
  }
  return out as T;
}

export const errorsOf = (e: unknown): string[] => (e instanceof ApiError ? e.errors : [(e as Error)?.message || "Something went wrong. Try again."]);

/** Busy flag + error list around one async action. */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  async function run<T>(key: string, fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(key);
    setErrors([]);
    try {
      return await fn();
    } catch (e) {
      setErrors(errorsOf(e));
      return undefined;
    } finally {
      setBusy(null);
    }
  }
  return { busy, errors, setErrors, run };
}

export function ErrorList({ errors }: { errors: string[] }) {
  if (!errors.length) return null;
  return (
    <div role="alert" className="rounded-[16px] bg-danger-soft py-3 pl-4 pr-3 text-sm text-danger">
      {errors.length === 1 ? errors[0] : <ul className="list-disc pl-5">{errors.slice(0, 8).map((e, i) => <li key={i}>{e}</li>)}</ul>}
    </div>
  );
}

export function TextField(props: { id: string; label: string; value: string; onChange: (v: string) => void; hint?: string; error?: string; multiline?: boolean; rows?: number; placeholder?: string; type?: string; maxLength?: number }) {
  const { id, label, value, onChange, hint, error, multiline, rows, placeholder, type, maxLength } = props;
  return (
    <Field label={label} htmlFor={id} hint={hint} error={error}>
      {multiline ? (
        <Textarea id={id} rows={rows ?? 3} value={value} placeholder={placeholder} maxLength={maxLength} onChange={(e) => onChange(e.target.value)} />
      ) : (
        <Input id={id} type={type ?? "text"} className={TAP} value={value} placeholder={placeholder} maxLength={maxLength} onChange={(e) => onChange(e.target.value)} />
      )}
    </Field>
  );
}

/** Same box as the kit Input (36px, 44px on phones): selects, date-time and number fields line up with text fields. */
export const FIELD_BOX = cn("h-10", TAP);

const CHEVRON = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%239ca3af' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m7 15 5 5 5-5M7 9l5-5 5 5'/%3E%3C/svg%3E")`;

/**
 * Native select styled like the text inputs. The browser's own look is turned off (appearance-none) so it takes
 * the same height, border and radius; a chevron is drawn as a background so the select stays the single child
 * of Field (label + hint wiring keep working).
 */
export function Choice(props: { id: string; label?: string; value: string; onChange: (v: string) => void; options: { value: string; label: string }[]; hint?: string; error?: string; className?: string }) {
  const sel = (
    <select id={props.id} value={props.value} onChange={(e) => props.onChange(e.target.value)}
      className={cn(controlClass, FIELD_BOX, "w-full cursor-pointer appearance-none truncate bg-no-repeat pr-9", props.className)}
      style={{ backgroundImage: CHEVRON, backgroundPosition: "right 0.625rem center", backgroundSize: "14px 14px" }}>
      {props.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  );
  return props.label ? <Field label={props.label} htmlFor={props.id} hint={props.hint} error={props.error}>{sel}</Field> : sel;
}

/** Date + time picker (the browser's own), boxed like the text inputs. */
export function DateTimeField(props: { id: string; label: string; value: string; onChange: (v: string) => void; hint?: string; min?: string }) {
  return (
    <Field label={props.label} htmlFor={props.id} hint={props.hint}>
      <Input id={props.id} type="datetime-local" className={cn(TAP, "cursor-pointer")} value={props.value} min={props.min} onChange={(e) => props.onChange(e.target.value)} />
    </Field>
  );
}

/** Whole-number field boxed like the text inputs. */
export function NumberField(props: { id: string; label: string; value: number; onChange: (v: string) => void; min: number; max: number; hint?: string; className?: string }) {
  return (
    <Field label={props.label} htmlFor={props.id} hint={props.hint}>
      <Input id={props.id} type="number" inputMode="numeric" min={props.min} max={props.max} className={cn(TAP, "tabular-nums", props.className)} value={props.value} onChange={(e) => props.onChange(e.target.value)} />
    </Field>
  );
}

export function RadioCards<V extends string>(props: { name: string; legend: string; value: V | ""; onChange: (v: V) => void; options: { value: V; label: string; hint?: string }[]; error?: string }) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1 text-sm font-medium text-fg">{props.legend}</legend>
      {props.options.map((o) => (
        <label key={o.value} className={cn("flex min-h-11 cursor-pointer items-start gap-3 rounded-md border px-3.5 py-2.5", props.value === o.value ? "border-accent bg-accent-soft" : "border-control hover:bg-subtle")}>
          <input type="radio" name={props.name} value={o.value} checked={props.value === o.value} onChange={() => props.onChange(o.value)} className="mt-1" />
          <span className="flex flex-col">
            <span className="text-sm font-medium text-fg">{o.label}</span>
            {o.hint ? <span className="text-xs text-muted">{o.hint}</span> : null}
          </span>
        </label>
      ))}
      {props.error ? <p className="text-xs text-danger">{props.error}</p> : null}
    </fieldset>
  );
}

export function Row({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("flex flex-wrap items-center gap-2", className)}>{children}</div>;
}
