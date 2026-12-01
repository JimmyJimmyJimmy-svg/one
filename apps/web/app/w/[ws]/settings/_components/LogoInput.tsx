"use client";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@one/ui";

/** File picker for the logo: blocks submit for files over the size limit or of the wrong type before upload.
 *  Daylight: the native input stays in the form (id, name, accept, required), visually hidden but focusable; the visible
 *  control is a secondary pill button plus the chosen file name (same pattern as lib/FilePick). */
export function LogoInput({ maxBytes }: { maxBytes: number }) {
  const ref = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<string | null>(null);
  // The upload form resets after success: forget the chosen name too.
  useEffect(() => {
    const f = ref.current?.form; if (!f) return;
    const clear = () => setFile(null);
    f.addEventListener("reset", clear); return () => f.removeEventListener("reset", clear);
  }, []);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-3">
      <label
        htmlFor="logo"
        className="inline-flex h-10 shrink-0 cursor-pointer items-center gap-2 rounded-full border border-control bg-surface px-[18px] text-sm font-semibold text-fg hover:bg-subtle has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent max-lg:h-11"
      >
        <Icon name="upload" size={16} /><span aria-hidden="true">Choose a file</span>
        <input
          ref={ref}
          id="logo"
          name="logo"
          type="file"
          accept="image/png,image/jpeg,image/webp"
          required
          className="sr-only"
          onChange={(e) => {
            const el = e.currentTarget;
            const f = el.files?.[0];
            setFile(f?.name ?? null);
            let msg = "";
            if (f && f.size > maxBytes) msg = "The logo must be 1 MB or smaller.";
            else if (f && !/^image\/(png|jpeg|webp)$/.test(f.type)) msg = "Use a PNG, JPEG or WebP image.";
            el.setCustomValidity(msg);
            if (msg) el.reportValidity();
          }}
        />
      </label>
      <span className="min-w-0 truncate text-sm text-muted" aria-live="polite">{file ?? "No file chosen"}</span>
    </div>
  );
}
