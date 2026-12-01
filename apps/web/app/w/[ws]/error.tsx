"use client";
import { useEffect } from "react";
import { Button, Icon } from "@one/ui";

/** Workspace-level boundary: one failed render or refresh shows a recoverable message instead of a blank page. */
// Daylight State-Not-found look (centred card, icon circle, display <h1>) with the error's own actions.
export default function WorkspaceError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => console.error(error), [error]);
  return (
    <div role="alert" className="mx-auto w-full max-w-[1120px] @md/main:pt-10">
      <div className="flex flex-col items-center gap-3 rounded-lg bg-surface px-6 py-14 text-center shadow-card @md/main:py-20">
        <span className="grid h-16 w-16 place-items-center rounded-full bg-subtle text-muted"><Icon name="circle-alert" size={26} /></span>
        <h1 className="font-display text-2xl font-medium tracking-[-0.025em] text-fg @md/main:text-3xl">Something went wrong loading this page</h1>
        <p className="max-w-[460px] text-base text-muted">Your last change may already be saved. Try again, and if it keeps happening, reload the page.</p>
        <div className="mt-2 flex flex-wrap justify-center gap-2">
          <Button onClick={() => reset()}>Try again</Button>
          <Button variant="secondary" onClick={() => window.location.reload()}>Reload page</Button>
        </div>
        {error.digest ? <p className="mt-2 text-xs text-faint">Reference: {error.digest}</p> : null}
      </div>
    </div>
  );
}
