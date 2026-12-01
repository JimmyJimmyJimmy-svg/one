"use client";
/**
 * Client primitives every CRM page uses. FROZEN for this build wave (pages depend on these signatures).
 *  - <ApiForm>: serializes named controls to JSON, calls the CRM API, toasts, then redirects or refreshes.
 *  - <ApiButton>: one-click API call (optionally confirmed).
 *  - useCrmApi(): imperative calls for richer client components.
 *  - <LiveRefresh>: coalesced refresh (core useLiveRefresh) when a realtime channel signals a change.
 */
import { moduleFetch, useLiveRefresh } from "@one/core/client";
import { Button, ConfirmDialog, Spinner, toast } from "@one/ui";
import { useRouter } from "next/navigation";
import { useCallback, useState, useTransition, type FormEvent, type ReactNode } from "react";

export type Method = "POST" | "PATCH" | "DELETE" | "GET";

export function useCrmApi(ws: string) {
  return useCallback(<T = any,>(path: string, method: Method = "POST", body?: unknown) =>
    moduleFetch<T>(ws, "crm", path, { method, body: body === undefined || method === "GET" ? undefined : JSON.stringify(body) }), [ws]);
}

/** Read a form into JSON: checkboxes -> boolean, multi-selects / repeated names -> arrays, "a.b" -> nested. Empty strings stay "". */
export function formToJson(form: HTMLFormElement): Record<string, unknown> {
  const out: Record<string, any> = {};
  const set = (key: string, v: unknown, multi: boolean) => {
    const parts = key.split(".");
    let cur = out;
    for (const p of parts.slice(0, -1)) cur = cur[p] ??= {};
    const last = parts[parts.length - 1]!;
    if (multi) (cur[last] ??= []).push(v);
    else cur[last] = v;
  };
  for (const el of Array.from(form.elements) as (HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement)[]) {
    if (!el.name || el.disabled) continue;
    if (el instanceof HTMLInputElement && el.type === "checkbox") {
      if (el.dataset.multi !== undefined) continue; // collected below
      set(el.name, el.checked, false); continue;
    }
    if (el instanceof HTMLInputElement && el.type === "radio") { if (el.checked) set(el.name, el.value, false); continue; }
    if (el instanceof HTMLSelectElement && el.multiple) { set(el.name, Array.from(el.selectedOptions).map((o) => o.value), false); continue; }
    if (el instanceof HTMLInputElement && (el.type === "submit" || el.type === "button" || el.type === "file")) continue;
    set(el.name, el.value, el.dataset.multi !== undefined);
  }
  // checkbox groups (data-multi): array of checked values, [] when none
  for (const el of Array.from(form.querySelectorAll<HTMLInputElement>("input[type=checkbox][data-multi]"))) {
    const arr = Array.from(form.querySelectorAll<HTMLInputElement>(`input[type=checkbox][data-multi][name="${el.name}"]`)).filter((x) => x.checked).map((x) => x.value);
    out[el.name] = arr;
  }
  return out;
}

export interface ApiFormProps {
  ws: string;
  path: string;
  method?: Method;
  /** After success: "refresh" (default), "none", or a URL; "{id}" is replaced by the response id. */
  then?: string;
  success?: string;
  /** Merged into the body (fixed ids etc.). */
  extra?: Record<string, unknown>;
  /** Ask before submitting (destructive). */
  confirm?: string;
  className?: string;
  children: ReactNode;
  /** Reset the form after success (composers). */
  reset?: boolean;
}

export function ApiForm({ ws, path, method = "POST", then = "refresh", success, extra, confirm, className, children, reset }: ApiFormProps) {
  const call = useCrmApi(ws);
  const router = useRouter();
  const [saving, setBusy] = useState(false);
  // Keep the form busy until the follow-up navigation / refresh has rendered (slow links: several seconds).
  const [navigating, startNav] = useTransition();
  const busy = saving || navigating;
  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    if (confirm && !window.confirm(confirm)) return;
    const form = e.currentTarget;
    setBusy(true);
    try {
      const res = await call<any>(path, method, { ...formToJson(form), ...extra });
      if (success) toast(success, { tone: "success" });
      if (reset) form.reset();
      if (then === "refresh") startNav(() => router.refresh());
      else if (then !== "none") startNav(() => router.push(then.replace("{id}", String(res?.id ?? ""))));
    } catch (err) {
      toast((err as Error).message || "Something went wrong.", { tone: "danger" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={onSubmit} className={className} aria-busy={busy}>
      <fieldset disabled={busy} className="contents">{children}</fieldset>
      {busy ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted">
          <Spinner /> {saving ? "Saving..." : then === "refresh" ? "Saved. Updating the page..." : "Saved. Opening..."}
        </p>
      ) : null}
    </form>
  );
}

export interface ApiButtonProps {
  ws: string;
  path: string;
  method?: Method;
  body?: unknown;
  then?: string;
  success?: string;
  confirm?: { title: string; description?: string; confirmLabel?: string; danger?: boolean };
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
  icon?: string;
  children?: ReactNode;
  "aria-label"?: string;
  /** Download the response as a file instead (CSV export). */
  download?: string;
}

export function ApiButton({ ws, path, method = "POST", body, then = "refresh", success, confirm, variant = "secondary", size = "sm", icon, children, download, ...rest }: ApiButtonProps) {
  const call = useCrmApi(ws);
  const router = useRouter();
  const [saving, setBusy] = useState(false);
  const [navigating, startNav] = useTransition();
  const busy = saving || navigating;
  const [asking, setAsking] = useState(false);
  async function run() {
    setBusy(true);
    try {
      if (download) {
        const r = await fetch(`/api/w/${encodeURIComponent(ws)}/crm/${path}`);
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `Download failed (${r.status})`);
        const url = URL.createObjectURL(await r.blob());
        const a = document.createElement("a");
        // The server's file name (e.g. contacts-2026-11-29.csv) wins, so CRM and Integrations exports match.
        const named = /filename="?([^";]+)"?/i.exec(r.headers.get("content-disposition") ?? "")?.[1];
        a.href = url; a.download = named || download; a.click(); URL.revokeObjectURL(url);
        // Same words as Integrations' exports (W5 B3 n16): say where the file went.
        toast(`Downloaded ${named || download}. Look in your downloads folder.`, { tone: "success" });
        return;
      }
      const res = await call<any>(path, method, body ?? {});
      if (success) toast(success, { tone: "success" });
      if (then === "refresh") startNav(() => router.refresh());
      else if (then !== "none") startNav(() => router.push(then.replace("{id}", String(res?.id ?? ""))));
    } catch (err) {
      toast((err as Error).message || "Something went wrong.", { tone: "danger" });
    } finally {
      setBusy(false); setAsking(false);
    }
  }
  return (
    <>
      <Button type="button" variant={variant} size={size} icon={icon} loading={busy} onClick={() => (confirm ? setAsking(true) : run())} aria-label={rest["aria-label"]}>{children}</Button>
      {confirm ? (
        <ConfirmDialog open={asking} onClose={() => setAsking(false)} title={confirm.title} description={confirm.description}
          confirmLabel={confirm.confirmLabel ?? "Confirm"} tone={confirm.danger ? "danger" : "primary"} onConfirm={run} />
      ) : null}
    </>
  );
}

/** Refresh server data when any of these realtime channels fire (e.g. "crm:pipeline:<id>", "crm:inbox"). */
export function LiveRefresh({ ws, channels }: { ws: string; channels: string[] }) {
  useLiveRefresh(ws, channels);
  return null;
}
