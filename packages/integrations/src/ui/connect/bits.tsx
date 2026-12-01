"use client";
/** Tiny client wrappers so server pages can show kit wording (ago, statusTone, showValue) without calling client code on the server. */
import { Badge } from "@one/ui";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ago, showValue, statusTone } from "../kit.tsx";

/** "5 minutes ago"; renders after mount so server and browser clocks never disagree. */
export function Ago({ iso, prefix }: { iso: string | null | undefined; prefix?: string }) {
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    setText(ago(iso));
    const t = setInterval(() => setText(ago(iso)), 60_000);
    return () => clearInterval(t);
  }, [iso]);
  const title = iso ? new Date(iso).toLocaleString("en") : undefined;
  return <time dateTime={iso ?? undefined} title={title} suppressHydrationWarning>{prefix ? `${prefix} ` : ""}{text ?? ""}</time>;
}

export function StatusBadge({ status }: { status: string }) {
  const s = statusTone(status);
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

export function Value({ v }: { v: unknown }) {
  return <>{showValue(v)}</>;
}

/** Re-reads the page every `seconds` while it is open (first import: the page fills in without a manual reload). */
export function AutoRefresh({ seconds = 15 }: { seconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === "visible") router.refresh(); }, seconds * 1000);
    return () => clearInterval(t);
  }, [router, seconds]);
  return null;
}
