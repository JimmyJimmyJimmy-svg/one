"use client";
/**
 * Client primitives every Integrations page uses. Shared: every page depends on these, so change them additively.
 *  - useIntApi(ws): call /api/w/<ws>/integrations/<path> with JSON; throws Error(plain message) on failure.
 *  - <ActionButton>: one API call (optionally confirmed), toast, then refresh / navigate.
 *  - <SecretOnce>: shows a value exactly once with Copy, and a clear "you will not see this again" line.
 *  - ago(iso), every(minutes), statusTone(status): consistent plain wording across pages.
 * Server views and route shapes: src/server/service.ts (types) and src/server/api.ts (route list at the top).
 */
import { moduleFetch } from "@one/core/client";
import { Button, ConfirmDialog, Icon, toast } from "@one/ui";
import { useRouter } from "next/navigation";
import { useCallback, useState, useTransition, type ReactNode } from "react";

export type Method = "GET" | "POST" | "PATCH" | "DELETE";

export function useIntApi(ws: string) {
  return useCallback(<T = any,>(path: string, method: Method = "POST", body?: unknown) =>
    moduleFetch<T>(ws, "integrations", path, { method, body: body === undefined || method === "GET" ? undefined : JSON.stringify(body) }), [ws]);
}

/** Multipart upload (file import). Same error contract as useIntApi. */
export async function uploadFile<T = any>(ws: string, path: string, form: FormData): Promise<T> {
  const res = await fetch(`/api/w/${encodeURIComponent(ws)}/integrations/${path}`, { method: "POST", body: form });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(body.error ?? `Upload failed (${res.status})`);
  return body as T;
}

export interface ActionButtonProps {
  ws: string;
  path: string;
  method?: Method;
  body?: unknown;
  /** "refresh" (default), "none", or a URL ("{id}" = response id). */
  then?: string;
  success?: string;
  confirm?: { title: string; description?: string; confirmLabel?: string; danger?: boolean };
  variant?: "primary" | "secondary" | "ghost" | "danger";
  size?: "sm" | "md";
  icon?: string;
  disabled?: boolean;
  children?: ReactNode;
  "aria-label"?: string;
  onDone?: (res: any) => void;
}

export function ActionButton({ ws, path, method = "POST", body, then = "refresh", success, confirm, variant = "secondary", size = "sm", icon, disabled, children, onDone, ...rest }: ActionButtonProps) {
  const call = useIntApi(ws);
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  const [navigating, startNav] = useTransition();
  const [asking, setAsking] = useState(false);
  async function run() {
    setSaving(true);
    try {
      const res = await call<any>(path, method, body ?? {});
      if (success) toast(success, { tone: "success" });
      onDone?.(res);
      if (then === "refresh") startNav(() => router.refresh());
      else if (then !== "none") startNav(() => router.push(then.replace("{id}", String(res?.id ?? ""))));
    } catch (err) {
      toast((err as Error).message || "Something went wrong.", { tone: "danger" });
    } finally {
      setSaving(false); setAsking(false);
    }
  }
  return (
    <>
      <Button type="button" variant={variant} size={size} icon={icon} disabled={disabled} loading={saving || navigating} onClick={() => (confirm ? setAsking(true) : run())} aria-label={rest["aria-label"]}>{children}</Button>
      {confirm ? (
        <ConfirmDialog open={asking} onClose={() => setAsking(false)} title={confirm.title} description={confirm.description}
          confirmLabel={confirm.confirmLabel ?? "Confirm"} tone={confirm.danger ? "danger" : "primary"} onConfirm={run} />
      ) : null}
    </>
  );
}

/** A secret or address shown once (webhook signing secret, inbound URL). */
export function SecretOnce({ label, value, note }: { label: string; value: string; note?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex flex-col gap-2 rounded-[16px] bg-subtle py-3 pl-4 pr-3">
      <p className="text-[13px] font-semibold text-fg">{label}</p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all rounded-[10px] bg-surface px-2.5 py-2 font-mono text-xs text-fg">{value}</code>
        <Button type="button" size="sm" variant="secondary" className="max-lg:min-h-11" icon={copied ? "check" : "copy"}
          onClick={async () => { try { await navigator.clipboard.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { toast("Copy did not work. Select the text and copy it.", { tone: "danger" }); } }}>
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <p className="flex items-center gap-1.5 text-[13px] text-muted"><Icon name="lock" size={14} />{note ?? "Copy it now. For your safety you will not see it again."}</p>
    </div>
  );
}

// Pure formatting helpers live in format.ts (usable from server components too); re-exported for client files.
export { ago, every, INTERVALS, statusTone, streamBadge, showValue, type Tone } from "./format.ts";
