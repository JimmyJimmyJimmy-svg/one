"use client";
/** Pipeline board (drag between stages) + the "why was it lost?" dialog shared with the deal page. */
import { Badge, Button, Field, Kanban, Modal, Spinner, Textarea, toast, type KanbanColumn } from "@one/ui";
import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import { stageView } from "../../domain/pipeline.ts";
import { useCrmApi } from "../kit.tsx";

export interface BoardCard {
  id: string;
  columnId: string;
  title: string;
  company: string | null;
  amount: string | null;
  idleDays: number | null;
  nextTask: string | null;
  status: string;
}

export interface BoardStage { id: string; name: string; kind: string }

/** Ask for a lost reason; resolves with the reason, or null when cancelled. */
function useLostReason() {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const pending = useRef<((v: string | null) => void) | null>(null);
  const ask = () => new Promise<string | null>((resolve) => { pending.current = resolve; setReason(""); setOpen(true); });
  const finish = (v: string | null) => { pending.current?.(v); pending.current = null; setOpen(false); };
  const dialog = (
    <Modal open={open} onClose={() => finish(null)} title="Why was it lost?" size="sm"
      footer={<>
        <Button variant="secondary" onClick={() => finish(null)}>Cancel</Button>
        <Button variant="danger" disabled={!reason.trim()} onClick={() => finish(reason.trim())}>Mark as lost</Button>
      </>}>
      <Field label="Reason" htmlFor="lost-reason" hint="A few words help you spot patterns later.">
        <Textarea id="lost-reason" rows={3} value={reason} autoFocus onChange={(e) => setReason(e.target.value)} placeholder="Went with another vendor, no budget, timing…" />
      </Field>
    </Modal>
  );
  return { ask, dialog };
}

export function Board({ ws, columns, stages, cards, dealHref, canMove }: {
  ws: string; columns: KanbanColumn[]; stages: BoardStage[]; cards: BoardCard[]; dealHref: string; canMove: boolean;
}) {
  const call = useCrmApi(ws);
  const router = useRouter();
  const lost = useLostReason();
  async function onMove(id: string, stageId: string, toIndex: number) {
    const stage = stages.find((s) => s.id === stageId);
    const card = cards.find((c) => c.id === id);
    let lostReason: string | undefined;
    if (stage?.kind === "lost" && card?.columnId !== stageId) {
      const r = await lost.ask();
      if (!r) throw new Error("cancelled");
      lostReason = r;
    }
    try {
      await call(`deals/${id}/move`, "POST", { stageId, toIndex, lostReason });
      router.refresh();
    } catch (err) {
      toast((err as Error).message || "Couldn't move the deal.", { tone: "danger" });
      throw err;
    }
  }
  return (
    <>
      <Kanban
        columns={columns}
        items={cards}
        cardHref={(c) => `${dealHref}/${c.id}`}
        onMove={canMove ? onMove : undefined}
        renderCard={(c) => (
          <div className="flex flex-col gap-1.5">
            <div className="flex items-start justify-between gap-2">
              <span className="text-sm font-semibold leading-snug text-fg">{c.title}</span>
            </div>
            {c.company ? <span className="truncate text-xs text-muted">{c.company}</span> : null}
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
              {c.amount ? <span className="font-display text-[17px] leading-[22px] tabular-nums text-fg">{c.amount}</span> : null}
              {c.idleDays !== null ? <Badge tone="warning">Idle {c.idleDays}d</Badge> : null}
              {c.nextTask ? <span className="text-muted">Next: {c.nextTask}</span> : null}
            </div>
          </div>
        )}
      />
      {lost.dialog}
    </>
  );
}

/** Stage bar + Won/Lost buttons on the deal page. */
export function StageBar({ ws, dealId, stageId, stages, canMove }: { ws: string; dealId: string; stageId: string; stages: BoardStage[]; canMove: boolean }) {
  const call = useCrmApi(ws);
  const router = useRouter();
  const lost = useLostReason();
  // Busy from the click until the refreshed page has rendered (moves can take seconds on slow links: W2 checker 3).
  const [pending, setPending] = useState<BoardStage | null>(null);
  const [refreshing, startRefresh] = useTransition();
  const busy = !!pending || refreshing;
  const { current, currentKind, open, won, lostStage, shownId } = stageView(stages, stageId, pending);
  async function move(to: BoardStage) {
    if (to.id === stageId || busy) return;
    let lostReason: string | undefined;
    if (to.kind === "lost") { const r = await lost.ask(); if (!r) return; lostReason = r; }
    setPending(to);
    try {
      await call(`deals/${dealId}/move`, "POST", { stageId: to.id, lostReason });
      toast(to.kind === "won" ? "Marked as won" : to.kind === "lost" ? "Marked as lost" : `Moved to ${to.name}`, { tone: "success" });
      // Cleared inside the transition, so the new stage stays shown until the refreshed page replaces it.
      startRefresh(() => { setPending(null); router.refresh(); });
    } catch (err) {
      setPending(null);
      toast((err as Error).message || "Couldn't move the deal.", { tone: "danger" });
    }
  }
  return (
    <div className="flex flex-col gap-3">
      <ol className="flex w-full flex-wrap gap-1.5 pb-1 @lg/main:flex-nowrap @lg/main:overflow-x-auto" aria-label="Stage">
        {open.map((s) => {
          const idx = stages.indexOf(s);
          const reached = currentKind === "open" ? idx <= current : currentKind === "won";
          return (
            <li key={s.id} className="min-w-[72px] flex-auto @lg/main:flex-1">
              <button type="button" disabled={!canMove || busy} onClick={() => move(s)} aria-current={s.id === shownId ? "step" : undefined}
                className={`flex h-9 w-full items-center justify-center truncate rounded-full px-3 text-xs font-semibold transition-colors disabled:cursor-default max-lg:h-11 ${s.id === shownId ? "bg-ink text-ink-fg" : reached ? "bg-accent-soft text-fg hover:bg-accent-soft/70" : "bg-subtle text-fg hover:bg-accent-soft"}`}>
                {s.name}
              </button>
            </li>
          );
        })}
      </ol>
      {canMove ? (
        <div className="flex flex-wrap gap-2">
          {won && currentKind !== "won" ? <Button size="sm" variant="secondary" icon="check" loading={busy} onClick={() => move(won)}>Won</Button> : null}
          {lostStage && currentKind !== "lost" ? <Button size="sm" variant="secondary" icon="x" disabled={busy} onClick={() => move(lostStage)}>Lost</Button> : null}
          {currentKind !== "open" && open[0] ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => move(open[open.length - 1]!)}>Reopen</Button> : null}
        </div>
      ) : null}
      {busy ? (
        <p role="status" className="flex items-center gap-2 text-sm text-muted">
          {/* After the move is saved the page may take seconds to re-render (W2 checker 5 M3): say it's saved. */}
          <Spinner /> {pending && !refreshing ? `Moving to ${pending.name}...` : pending ? `Saved as ${pending.name}. Updating the page...` : "Updating..."}
        </p>
      ) : null}
      {lost.dialog}
    </div>
  );
}

