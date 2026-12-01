"use client";
import { useState, useTransition } from "react";
import { Button, Checkbox, toast } from "@one/ui";
import { deleteAgentNoteAction, setAgentPausedAction } from "@/app/actions";

type R = { error?: string; ok?: string } | undefined;
function useRun() {
  const [pending, start] = useTransition();
  const run = (p: () => Promise<R>) => start(async () => { const r = await p(); if (r?.error) toast(r.error, { tone: "danger" }); else if (r?.ok) toast(r.ok, { tone: "success" }); });
  return { pending, run };
}

export function PauseButton({ slug, agentId, name, paused }: { slug: string; agentId: string; name: string; paused: boolean }) {
  const { pending, run } = useRun();
  return paused ? (
    <Button icon="play" loading={pending} onClick={() => run(() => setAgentPausedAction(slug, agentId, false))}>Resume</Button>
  ) : (
    <Button variant="secondary" icon="pause" loading={pending}
      onClick={() => { if (confirm(`Pause ${name}? It stops answering and running automations until you resume it.`)) run(() => setAgentPausedAction(slug, agentId, true)); }}>Pause</Button>
  );
}

export function DeleteNoteButton({ slug, agentId, noteId, title }: { slug: string; agentId: string; noteId: string; title: string }) {
  const { pending, run } = useRun();
  return <Button variant="ghost" size="sm" icon="trash-2" className="max-lg:h-11 max-lg:w-11" aria-label={`Delete note ${title}`} disabled={pending}
    onClick={() => { if (confirm(`Delete the note "${title}"?`)) run(() => deleteAgentNoteAction(slug, agentId, noteId)); }} />;
}

/** "All apps" or a chosen list. Unticking All shows the per-app boxes, pre-ticked with the current choice. */
export function AppsChooser({ apps, allowed }: { apps: { id: string; name: string; description: string }[]; allowed: string[] | null }) {
  const [all, setAll] = useState(allowed === null);
  return (
    <div className="space-y-3">
      <Checkbox name="all" label="Every app that is turned on (including ones added later)" checked={all} onChange={(e) => setAll(e.currentTarget.checked)} />
      {!all ? (
        <ul className="space-y-2 border-l border-border pl-4">
          {apps.map((a) => (
            <li key={a.id}>
              <Checkbox name="app" value={a.id} defaultChecked={allowed ? allowed.includes(a.id) : true} label={a.name} />
              <p className="ml-7 text-sm text-muted">{a.description}{a.id === "messaging" ? " Needed to talk with it in chat." : ""}</p>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
