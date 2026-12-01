"use client";
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { moduleFetch } from "@one/core/client";
import { Avatar, Badge, Button, Input, Modal, toast } from "@one/ui";
import type { PersonView } from "../lib/views";
import { startOpening } from "./switching";

/** Pick people (and agents) for a direct or group conversation, or for adding to a channel. */
export function PeoplePicker({ ws, meId, selected, onToggle, exclude = [] }: { ws: string; meId: string; selected: string[]; onToggle: (p: PersonView) => void; exclude?: string[] }) {
  const [people, setPeople] = useState<PersonView[] | null>(null);
  const [failed, setFailed] = useState(0);
  const [err, setErr] = useState(false);
  const [q, setQ] = useState("");
  useEffect(() => {
    setErr(false);
    moduleFetch<{ members: PersonView[] }>(ws, "messaging", "members").then((r) => setPeople(r.members)).catch(() => setErr(true));
  }, [ws, failed]);
  const list = useMemo(() => (people ?? []).filter((p) => p.id !== meId && !exclude.includes(p.id) && p.name.toLowerCase().includes(q.toLowerCase())), [people, q, meId, exclude]);
  return (
    <div className="space-y-3">
      <Input aria-label="Find people" placeholder="Find people or agents" value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
      <ul className="max-h-72 space-y-0.5 overflow-y-auto" role="listbox" aria-multiselectable="true" aria-label="People">
        {err ? <li className="flex items-center gap-2 p-2 text-sm text-muted">Couldn't load people. <button type="button" onClick={() => setFailed((n) => n + 1)} className="font-medium text-accent hover:underline">Try again</button></li> : people === null ? <li className="p-2 text-sm text-faint">Loading people…</li> : null}
        {people && !list.length ? <li className="p-2 text-sm text-faint">{q ? "No one matches." : "No one else here yet. Invite teammates from Settings."}</li> : null}
        {list.map((p) => {
          const on = selected.includes(p.id);
          return (
            <li key={p.id}>
              <button type="button" role="option" aria-selected={on} onClick={() => onToggle(p)} className={`flex min-h-12 w-full items-center gap-3 rounded-md px-2.5 text-left text-sm focus-visible:outline-offset-[-2px] ${on ? "bg-accent-soft" : "hover:bg-subtle"}`}>
                <span aria-hidden className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] border text-xs ${on ? "border-ink bg-ink text-ink-fg" : "border-control bg-surface"}`}>{on ? "✓" : ""}</span>
                <Avatar name={p.name} src={p.avatarUrl} size="sm" agent={p.kind === "agent"} />
                <span className="min-w-0 flex-1 truncate">{p.name}{p.kind === "agent" && p.description ? <span className="ml-2 text-faint">{p.description}</span> : null}</span>
                {p.kind === "agent" ? <Badge tone="accent">AI</Badge> : null}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function DmPicker({ ws, base, open, onClose, meId }: { ws: string; base: string; open: boolean; onClose: () => void; meId: string }) {
  const router = useRouter();
  const [sel, setSel] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) setSel([]);
  }, [open]);
  const go = async () => {
    setBusy(true);
    try {
      const r = await moduleFetch<{ id: string }>(ws, "messaging", "dm", { method: "POST", body: JSON.stringify({ with: sel }) });
      onClose();
      startOpening({ id: r.id }); router.push(`${base}/c/${r.id}`);
    } catch (e) {
      toast((e as Error).message, { tone: "danger" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New message"
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button onClick={go} disabled={!sel.length} loading={busy}>{sel.length > 1 ? "Start group conversation" : "Open conversation"}</Button></>}
    >
      <PeoplePicker ws={ws} meId={meId} selected={sel} onToggle={(p) => setSel((s) => (s.includes(p.id) ? s.filter((x) => x !== p.id) : [...s, p.id].slice(0, 9)))} />
    </Modal>
  );
}
