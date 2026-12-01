"use client";
/**
 * Keeps a public page current while something is about to change on the server (an invoice awaiting payment):
 * refreshes the server data when the visitor comes back to the tab (back from checkout, bfcache restore, focus)
 * and every `everyMs` while the tab is visible, for at most `forMs`. Renders nothing.
 */
import { useRouter } from "next/navigation";
import { useEffect } from "react";

export function RefreshWhileOpen({ everyMs = 4000, forMs = 10 * 60_000 }: { everyMs?: number; forMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    const until = Date.now() + forMs;
    const refresh = () => { if (document.visibilityState === "visible" && Date.now() < until) router.refresh(); };
    const onShow = (e: PageTransitionEvent) => { if (e.persisted) router.refresh(); };
    const onVisible = () => { if (document.visibilityState === "visible") refresh(); };
    const id = window.setInterval(refresh, everyMs);
    window.addEventListener("pageshow", onShow);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("pageshow", onShow);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [router, everyMs, forMs]);
  return null;
}
