"use client";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@one/ui";

/** File input styled like the app's secondary buttons. The real input stays
 *  in the form (name, accept), visually hidden but focusable through its label. */
export function FilePick({ id, name, accept, label = "Choose a file" }: { id: string; name: string; accept?: string; label?: string }) {
  const ref = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<string | null>(null);
  // The form resets after a successful save: forget the chosen name too.
  useEffect(() => {
    const f = ref.current?.form; if (!f) return;
    const clear = () => setFile(null);
    f.addEventListener("reset", clear); return () => f.removeEventListener("reset", clear);
  }, []);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <label htmlFor={id} className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-md border border-control bg-surface px-3.5 text-sm font-medium text-fg shadow-card hover:bg-subtle focus-within:ring-2 focus-within:ring-accent/30 max-lg:h-11">
        <Icon name="upload" size={16} />{label}
        <input ref={ref} id={id} name={name} type="file" accept={accept} className="sr-only" onChange={(e) => setFile(e.currentTarget.files?.[0]?.name ?? null)} />
      </label>
      <span className="min-w-0 truncate text-sm text-muted" aria-live="polite">{file ?? "No file chosen"}</span>
      {file ? <button type="button" className="text-sm font-medium text-accent hover:underline max-lg:min-h-11" onClick={() => { if (ref.current) ref.current.value = ""; setFile(null); }}>Clear</button> : null}
    </div>
  );
}
