"use client";
/** Small client helpers shared by the website screens. */
import { useState } from "react";
import { moduleFetch } from "@one/core/client";
import { Button, Field, Input, Textarea, toast } from "@one/ui";

export const TAP = "max-lg:min-h-11"; // 44px below lg (Daylight rule); the kit controls carry the same rule

export function call<T>(slug: string, path: string, method = "GET", data?: unknown): Promise<T> {
  return moduleFetch<T>(slug, "marketing", path, data === undefined ? { method } : { method, body: JSON.stringify(data) });
}

export class ApiError extends Error {
  constructor(message: string, readonly errors: string[], readonly warnings: string[]) {
    super(message);
  }
}

/** Like call(), but keeps the server's full error list (publish checks, form validation). */
export async function callDetailed<T>(slug: string, path: string, method: string, data?: unknown): Promise<T> {
  const res = await fetch(`/api/w/${encodeURIComponent(slug)}/marketing/${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const out = (await res.json().catch(() => ({}))) as { error?: string; details?: { errors?: string[]; warnings?: string[] } };
  if (!res.ok) {
    const msg = out.error ?? `Request failed (${res.status})`;
    throw new ApiError(msg, out.details?.errors?.length ? out.details.errors : [msg], out.details?.warnings ?? []);
  }
  return out as T;
}

/** Upload an image through the api (multipart). Returns its public URL. */
export async function uploadImage(slug: string, file: File): Promise<string> {
  const fd = new FormData();
  fd.set("file", file);
  const res = await fetch(`/api/w/${encodeURIComponent(slug)}/marketing/sites/upload`, { method: "POST", body: fd });
  const out = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
  if (!res.ok || !out.url) throw new Error(out.error ?? "The image could not be uploaded.");
  return out.url;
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

export function ImageField({ id, slug, label, value, onChange }: { id: string; slug: string; label: string; value: string; onChange: (v: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  return (
    <div className="flex flex-col gap-2">
      <TextField id={id} label={label} value={value} onChange={onChange} placeholder="https://..." hint="Upload a picture or paste a web address." error={error} />
      <div className="flex flex-wrap items-center gap-2">
        <label className={`inline-flex h-10 cursor-pointer items-center gap-1.5 rounded-full border border-control bg-surface px-[18px] text-sm font-semibold hover:bg-subtle ${TAP}`}>
          <input
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            className="sr-only"
            disabled={busy}
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (!f) return;
              setBusy(true);
              setError(undefined);
              try {
                onChange(await uploadImage(slug, f));
                toast("Image uploaded.", { tone: "success" });
              } catch (err) {
                setError((err as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          />
          {busy ? "Uploading..." : "Upload image"}
        </label>
        {value ? <Button variant="ghost" className={TAP} onClick={() => onChange("")}>Remove image</Button> : null}
      </div>
    </div>
  );
}

export function ErrorList({ errors }: { errors: string[] }) {
  if (!errors.length) return null;
  return (
    <div role="alert" className="rounded-[16px] bg-danger-soft py-3 pl-4 pr-3 text-sm text-danger">
      {errors.length === 1 ? errors[0] : (
        <ul className="list-disc pl-5">{errors.slice(0, 8).map((e, i) => <li key={i}>{e}</li>)}</ul>
      )}
    </div>
  );
}

/** Error details from a failed call: the server's list when present. */
export function errorsOf(e: unknown): string[] {
  if (e instanceof ApiError) return e.errors;
  return [(e as Error)?.message || "Something went wrong. Try again."];
}
