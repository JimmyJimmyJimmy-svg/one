"use client";
/**
 * Client parts of the import / export landing: choose what a file contains + upload, and the download form.
 */
import { Button, Field, Icon, Select, cn, controlClass, toast } from "@one/ui";
import { useRouter } from "next/navigation";
import { useId, useRef, useState, useTransition, type MouseEvent, type ReactNode } from "react";
import { uploadFile } from "../kit.tsx";

export interface TypeOption { ref: string; label: string; app: string }

const MAX_BYTES = 4 * 1024 * 1024;

/** Native select with one group per app (names from names.ts: "CRM", "Operations"...). */
export function GroupedTypeSelect({ id, value, onChange, types, placeholder }: { id: string; value: string; onChange: (v: string) => void; types: TypeOption[]; placeholder: string }) {
  const apps = [...new Set(types.map((t) => t.app))];
  return (
    <div className="relative">
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className={cn(controlClass, "h-10 w-full cursor-pointer appearance-none pr-10 max-lg:h-11")}>
        <option value="">{placeholder}</option>
        {apps.map((app) => (
          <optgroup key={app} label={app}>
            {types.filter((t) => t.app === app).map((t) => <option key={t.ref} value={t.ref}>{`${app}: ${t.label}`}</option>)}
          </optgroup>
        ))}
      </select>
      <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-faint"><Icon name="chevron-down" size={16} /></span>
    </div>
  );
}

export function ImportForm({ ws, base, types }: { ws: string; base: string; types: TypeOption[] }) {
  const router = useRouter();
  const typeId = useId(), fileId = useId();
  const [ref, setRef] = useState(types.length === 1 ? types[0]!.ref : "");
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [navigating, startNav] = useTransition();
  const input = useRef<HTMLInputElement>(null);

  function pick(f: File | null) {
    setError(null);
    if (f && !/\.(csv|xlsx)$/i.test(f.name)) { setFile(null); setError("Choose a .csv or .xlsx file."); return; }
    if (f && f.size > MAX_BYTES) { setFile(null); setError("The file is larger than 4 MB. Split it into smaller files."); return; }
    setFile(f);
  }

  async function upload() {
    if (!ref) { setError("Choose what the file contains."); return; }
    if (!file) { setError("Choose a file to upload."); return; }
    setBusy(true); setError(null);
    try {
      const form = new FormData();
      form.set("file", file);
      form.set("recordRef", ref);
      const s = await uploadFile<{ id: string }>(ws, "files/imports", form);
      startNav(() => router.push(`${base}/import/${s.id}`));
    } catch (e) {
      const msg = (e as Error).message || "The upload did not work. Try again.";
      setError(msg);
      toast(msg, { tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="flex w-full max-w-xl flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void upload(); }}>
      <Field label="What does the file contain?" htmlFor={typeId}>
        <GroupedTypeSelect id={typeId} value={ref} onChange={(v) => { setRef(v); setError(null); }} types={types} placeholder="Choose a kind of record" />
      </Field>
      <Field label="File" htmlFor={fileId} hint="A .csv or .xlsx file, up to 4 MB. The first row must name the columns.">
        <div className="flex flex-col gap-2 @sm/main:flex-row @sm/main:items-center @sm/main:gap-3">
          <input ref={input} id={fileId} type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            className="sr-only" onChange={(e) => pick(e.target.files?.[0] ?? null)} />
          <Button type="button" variant="secondary" icon="paperclip" onClick={() => input.current?.click()}>{file ? "Choose another file" : "Choose a file"}</Button>
          <span className="min-w-0 truncate text-sm text-muted">{file ? `${file.name} (${formatSize(file.size)})` : "No file chosen"}</span>
        </div>
      </Field>
      {error ? <p role="alert" className="flex items-start gap-1.5 text-[13px] font-medium text-danger"><Icon name="circle-alert" size={16} className="mt-0.5 shrink-0" />{error}</p> : null}
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2 [&>button]:w-full @sm/main:[&>button]:w-auto">
        {!ref || !file ? <span className="text-[13px] text-faint">{!ref && !file ? "Choose a kind of record and a file" : !ref ? "Choose a kind of record" : "Choose a file"}</span> : null}
        <Button type="submit" icon="upload" loading={busy || navigating} disabled={!ref || !file}>Upload and continue</Button>
      </div>
    </form>
  );
}

function formatSize(b: number): string {
  if (b < 1024) return `${b} bytes`;
  if (b < 1024 * 1024) return `${Math.round(b / 1024)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

export function ExportForm({ ws, types }: { ws: string; types: TypeOption[] }) {
  const typeId = useId(), fmtId = useId();
  const [ref, setRef] = useState(types.length === 1 ? types[0]!.ref : "");
  const [format, setFormat] = useState<"csv" | "xlsx">("xlsx");
  const [done, setDone] = useState<string | null>(null);
  const href = ref ? `/api/w/${encodeURIComponent(ws)}/integrations/files/export/${encodeURIComponent(ref)}?format=${format}` : undefined;
  return (
    <div className="flex w-full max-w-xl flex-col gap-4">
      <div className="grid grid-cols-1 gap-4 @sm/main:grid-cols-2">
        <Field label="What to download" htmlFor={typeId}>
          <GroupedTypeSelect id={typeId} value={ref} onChange={(v) => { setRef(v); setDone(null); }} types={types} placeholder="Choose a kind of record" />
        </Field>
        <Field label="Format" htmlFor={fmtId}>
          <Select id={fmtId} value={format} onChange={(e) => { setFormat(e.target.value === "csv" ? "csv" : "xlsx"); setDone(null); }}
            options={[{ value: "xlsx", label: "Excel (.xlsx)" }, { value: "csv", label: "CSV (.csv)" }]} />
        </Field>
      </div>
      <p className="text-[13px] text-faint">The file includes every record you can see, with one column per field.</p>
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-2 [&>*]:w-full @sm/main:[&>*]:w-auto">
        {/* check B2 m8: say what was made; the browser's own download bar is easy to miss */}
        <p role="status" className="text-sm text-success empty:hidden">{done ? `Downloaded ${done}. Look in your downloads folder.` : ""}</p>
        {href ? (
          <DownloadLink href={href} onDownloaded={setDone}>Download</DownloadLink>
        ) : (
          <div className="flex w-full flex-wrap items-center justify-end gap-x-3 gap-y-2 [&>button]:w-full @sm/main:w-auto @sm/main:[&>button]:w-auto">
            <span className="text-[13px] text-faint">Choose a kind of record</span>
            <Button type="button" icon="download" disabled>Download</Button>
          </div>
        )}
      </div>
    </div>
  );
}

/** File name from Content-Disposition: RFC 6266 filename*=UTF-8''... first, then filename="...". */
export function fileNameFrom(cd: string | null): string | undefined {
  if (!cd) return undefined;
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)?'[^']*'([^;]+)/.exec(cd)?.[1];
  if (star) { try { return decodeURIComponent(star.trim().replace(/^"|"$/g, "")); } catch { /* fall through */ } }
  return /filename\s*=\s*"?([^";]+)"?/.exec(cd)?.[1]?.trim() || undefined;
}

/**
 * A link styled as a button that downloads the file. It fetches first, so a refusal (no permission, expired file)
 * shows as a message instead of being saved as a file; without scripts the plain link still works.
 */
export function DownloadLink({ href, variant = "primary", children, onDownloaded }: { href: string; variant?: "primary" | "secondary"; children: ReactNode; onDownloaded?: (fileName: string) => void }) {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const onClick = async (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; // let the browser open it in a new tab/window
    e.preventDefault();
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      const r = await fetch(href);
      if (!r.ok) {
        const j = await r.json().catch(() => null) as { error?: string } | null;
        toast(j?.error ?? "The file could not be downloaded. Try again.", { tone: "danger" });
        return;
      }
      const name = fileNameFrom(r.headers.get("content-disposition")) ?? "download";
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement("a");
      a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      toast(`Downloaded ${name}.`, { tone: "success" });
      onDownloaded?.(name);
    } catch {
      toast("The file could not be downloaded. Check your connection and try again.", { tone: "danger" });
    } finally { running.current = false; setBusy(false); }
  };
  return (
    <a href={href} download onClick={onClick} aria-busy={busy || undefined}
      className={cn("inline-flex h-10 shrink-0 select-none items-center justify-center gap-2 whitespace-nowrap rounded-full border px-[18px] text-sm font-semibold transition-[background-color,filter,transform] duration-100 ease-one active:translate-y-px active:scale-[.98] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent aria-busy:cursor-progress max-lg:h-11 motion-reduce:transition-none",
        variant === "primary" ? "border-transparent bg-ink text-ink-fg hover:brightness-125 dark:hover:brightness-90" : "border-control bg-surface text-fg hover:bg-subtle active:bg-border")}>
      <Icon name="download" size={16} />{children}
    </a>
  );
}
