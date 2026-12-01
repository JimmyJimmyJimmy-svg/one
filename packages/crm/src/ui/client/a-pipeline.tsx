"use client";
/** Stage editor for one pipeline (rename, reorder, probability, kind, idle days, add/remove). */
import { Button, Input, Select, toast } from "@one/ui";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useCrmApi } from "../kit.tsx";

export interface EditStage { id?: string; key: string; name: string; probability: number; kind: "open" | "won" | "lost"; rotDays: number | null; deals: number }

const KINDS = [{ value: "open", label: "Open" }, { value: "won", label: "Won" }, { value: "lost", label: "Lost" }];

export function PipelineEditor({ ws, id, name: initialName, stages: initial }: { ws: string; id: string; name: string; stages: EditStage[] }) {
  const call = useCrmApi(ws);
  const router = useRouter();
  const [name, setName] = useState(initialName);
  const [stages, setStages] = useState<EditStage[]>(initial);
  const [busy, setBusy] = useState(false);
  const set = (i: number, patch: Partial<EditStage>) => setStages((s) => s.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const move = (i: number, d: -1 | 1) => setStages((s) => {
    const j = i + d; if (j < 0 || j >= s.length) return s;
    const n = [...s]; [n[i], n[j]] = [n[j]!, n[i]!]; return n;
  });
  const add = () => {
    const firstClosed = stages.findIndex((s) => s.kind !== "open");
    const at = firstClosed === -1 ? stages.length : firstClosed;
    const n = [...stages]; n.splice(at, 0, { key: `new-${Date.now()}`, name: "", probability: 50, kind: "open", rotDays: 14, deals: 0 });
    setStages(n);
  };
  async function save() {
    setBusy(true);
    try {
      await call("pipelines", "POST", { id, name, stages: stages.map((s) => ({ id: s.id, name: s.name, probability: s.probability, kind: s.kind, rotDays: s.kind === "open" ? s.rotDays : null })) });
      toast("Pipeline saved", { tone: "success" });
      router.refresh();
    } catch (err) { toast((err as Error).message || "Couldn't save.", { tone: "danger" }); }
    finally { setBusy(false); }
  }
  return (
    <div className="flex flex-col gap-4">
      <label className="flex max-w-sm flex-col gap-1.5 text-sm font-medium text-fg">Pipeline name
        <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
      </label>
      <div className="hidden grid-cols-[1fr_128px_110px_128px_auto] gap-2 whitespace-nowrap text-2xs font-semibold text-faint @md/main:grid">
        <span>Stage</span><span>Chance to win %</span><span>Type</span><span>Idle after (days)</span><span aria-hidden="true" className="w-[104px] max-lg:w-[140px]" />
      </div>
      <ol className="flex flex-col gap-3 @md/main:gap-2">
        {stages.map((s, i) => (
          <li key={s.id ?? s.key} className="grid grid-cols-2 gap-2 rounded-[16px] bg-subtle p-3 @md/main:grid-cols-[1fr_128px_110px_128px_auto] @md/main:items-center @md/main:rounded-none @md/main:bg-transparent @md/main:px-0 @md/main:py-1">
            <Input className="col-span-2 @md/main:col-span-1" aria-label="Stage name" value={s.name} placeholder="Stage name" maxLength={80} onChange={(e) => set(i, { name: e.target.value })} />
            <label className="flex flex-col gap-1 text-xs text-muted @md/main:block"><span className="@md/main:sr-only">Chance to win %</span>
              <Input type="number" min={0} max={100} value={s.probability} onChange={(e) => set(i, { probability: Math.max(0, Math.min(100, Number(e.target.value) || 0)) })} />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted @md/main:block"><span className="@md/main:sr-only">Type</span>
              <Select value={s.kind} options={KINDS} onChange={(e) => set(i, { kind: e.target.value as EditStage["kind"] })} />
            </label>
            <label className="flex flex-col gap-1 text-xs text-muted @md/main:block"><span className="@md/main:sr-only">Idle after (days)</span>
              <Input type="number" min={1} max={3650} value={s.kind === "open" ? s.rotDays ?? "" : ""} disabled={s.kind !== "open"} placeholder="—"
                onChange={(e) => set(i, { rotDays: e.target.value ? Math.max(1, Number(e.target.value) || 1) : null })} />
            </label>
            <div className="flex items-end justify-end gap-1 @md/main:items-center">
              <Button type="button" size="sm" variant="ghost" icon="arrow-up" aria-label="Move up" disabled={i === 0} onClick={() => move(i, -1)} />
              <Button type="button" size="sm" variant="ghost" icon="arrow-down" aria-label="Move down" disabled={i === stages.length - 1} onClick={() => move(i, 1)} />
              <Button type="button" size="sm" variant="ghost" icon="x" aria-label={s.deals ? `Remove (has ${s.deals} deals)` : "Remove stage"}
                disabled={s.deals > 0} title={s.deals ? "Move this stage's deals first" : undefined} onClick={() => setStages((x) => x.filter((_, j) => j !== i))} />
            </div>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" icon="plus" onClick={add}>Add stage</Button>
        <Button type="button" variant="primary" loading={busy} onClick={save}>Save pipeline</Button>
      </div>
    </div>
  );
}
