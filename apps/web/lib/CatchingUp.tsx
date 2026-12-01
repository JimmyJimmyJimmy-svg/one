"use client";
import { useEffect, useState } from "react";

/** Above this, background work counts as behind and the shell says so. */
export const CATCHING_UP_SECONDS = 60;
const POLL_MS = 30_000;

/**
 * Seconds background work (updates between apps, emails, assistant replies) is behind in this workspace, so the
 * shell can say a missing update is delayed, not lost. Polls a cheap status route while visible.
 */
export function useBackgroundLag(ws: string, initialLagSeconds = 0): number {
  const [lag, setLag] = useState(initialLagSeconds);
  useEffect(() => { setLag(initialLagSeconds); }, [initialLagSeconds]);
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = async () => {
      clearTimeout(timer);
      if (document.visibilityState === "visible") {
        try {
          const r = await fetch(`/api/core/status/${ws}`, { cache: "no-store" });
          if (r.ok) { const j = (await r.json()) as { lagSeconds?: number }; if (!stop) setLag(j.lagSeconds ?? 0); }
        } catch { /* offline: keep the last value */ }
      }
      if (!stop) timer = setTimeout(check, POLL_MS);
    };
    timer = setTimeout(check, POLL_MS);
    const onVis = () => { if (document.visibilityState === "visible") void check(); };
    document.addEventListener("visibilitychange", onVis);
    return () => { stop = true; clearTimeout(timer); document.removeEventListener("visibilitychange", onVis); };
  }, [ws]);
  return lag;
}

export function lagStatus(lagSeconds: number): { label: string; detail: string } | null {
  if (lagSeconds < CATCHING_UP_SECONDS) return null;
  const mins = Math.round(lagSeconds / 60);
  return {
    label: "Catching up",
    detail: `Updates between apps, emails and assistant replies are running about ${mins <= 1 ? "a minute" : `${mins} minutes`} behind. Nothing is lost; they will appear shortly.`,
  };
}
