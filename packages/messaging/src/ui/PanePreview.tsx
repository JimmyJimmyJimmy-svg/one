"use client";
import { useEffect, useState } from "react";
import { Button } from "@one/ui";
import { ChatPane } from "./ChatPane";

/**
 * Dev/staging only (ONE_DEV_TOOLS): the chat panel in a stand-in for the shell's panel slot, so it can be tested
 * and timed outside the shell. Behaves like the shell's panel (core decision 2026-11-28T05:22Z): from lg up it is
 * non-modal (outside clicks keep it open; Esc closes when focus is inside), below lg a full-screen modal sheet. Unlike
 * the shell it overlays this page instead of sitting beside it; layout beside the panel is tested from the shell.
 */
export function PanePreview({ ws, me, fullHref }: { ws: string; me: string; fullHref: string }) {
  const [open, setOpen] = useState(false);
  const [wide, setWide] = useState(true);
  useEffect(() => {
    const q = window.matchMedia("(min-width: 1024px)");
    const f = () => setWide(q.matches);
    f();
    q.addEventListener("change", f);
    return () => q.removeEventListener("change", f);
  }, []);
  return (
    <div className="p-6">
      <h1 className="mb-2 text-xl font-semibold">Chat panel preview</h1>
      <p className="mb-4 text-sm text-muted">Stand-in for the shell's panel slot (testing only).</p>
      <Button onClick={() => setOpen((v) => !v)}>{open ? "Close chat panel" : "Open chat panel"}</Button>
      {open ? (
        <div
          className={wide ? "fixed inset-y-0 right-0 z-50 flex h-full w-[400px] flex-col bg-surface p-3 shadow-pop" : "fixed inset-0 z-50 h-full w-full bg-surface"}
          role={wide ? "complementary" : "dialog"}
          aria-modal={wide ? undefined : true}
          aria-label="Chat"
          onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } }}
        >
          <ChatPane ws={ws} me={me} close={() => setOpen(false)} fullHref={fullHref} layout={wide ? "side" : "sheet"} />
        </div>
      ) : null}
    </div>
  );
}
