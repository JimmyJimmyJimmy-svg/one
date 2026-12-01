"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { moduleFetch } from "@one/core/client";
import { Button, Field, Input, toast, cn } from "@one/ui";
import { PeoplePicker } from "./DmPicker";
import { slugify } from "../lib/text";

export function NewChannelForm({ ws, base, me }: { ws: string; base: string; me: string }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [topic, setTopic] = useState("");
  const [kind, setKind] = useState<"public" | "private">("public");
  const [people, setPeople] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await moduleFetch<{ id: string }>(ws, "messaging", "channels", { method: "POST", body: JSON.stringify({ name, kind, topic, memberIds: people }) });
      router.push(`${base}/c/${r.id}`);
      router.refresh();
    } catch (err) {
      toast((err as Error).message, { tone: "danger" });
      setBusy(false);
    }
  };
  const slug = slugify(name);
  return (
    <form onSubmit={submit} className="space-y-5">
      <Field label="Name" htmlFor="name" hint={slug ? `Will appear as #${slug}` : "For example: sales, launch-plan"}>
        <Input id="name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} autoFocus />
      </Field>
      <Field label="Topic (optional)" htmlFor="topic"><Input id="topic" value={topic} onChange={(e) => setTopic(e.target.value)} maxLength={250} /></Field>
      <fieldset>
        <legend className="mb-2 text-sm font-semibold text-fg">Who can see it</legend>
        <div className="grid gap-2 @sm/main:grid-cols-2">
          {([["public", "Public", "Anyone on the team can find and join it."], ["private", "Private", "Only people you add can see it."]] as const).map(([v, l, d]) => (
            <label key={v} className={cn("flex cursor-pointer gap-3 rounded-[16px] border p-4", kind === v ? "border-accent bg-accent-soft" : "border-control bg-surface hover:bg-subtle")}>
              <input type="radio" name="kind" value={v} checked={kind === v} onChange={() => setKind(v)} className="mt-1 accent-[rgb(var(--one-accent))]" />
              <span><span className="block text-sm font-medium">{l}</span><span className="block text-sm text-muted">{d}</span></span>
            </label>
          ))}
        </div>
      </fieldset>
      <div>
        <p className="mb-2 text-sm font-semibold text-fg">Add people {people.length ? <span className="text-faint">({people.length})</span> : "(optional)"}</p>
        <PeoplePicker ws={ws} meId={me} selected={people} onToggle={(p) => setPeople((s) => (s.includes(p.id) ? s.filter((x) => x !== p.id) : [...s, p.id]))} />
      </div>
      <div className="flex gap-2">
        <Button type="submit" loading={busy} disabled={slug.length < 2}>Create channel</Button>
        <Button href={base} variant="ghost">Cancel</Button>
      </div>
    </form>
  );
}

export function JoinButton({ ws, base, id, joined }: { ws: string; base: string; id: string; joined: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  if (joined) return <Button size="sm" variant="ghost" href={`${base}/c/${id}`}>Open</Button>;
  return (
    <Button size="sm" variant="secondary" loading={busy} onClick={async () => {
      setBusy(true);
      try {
        await moduleFetch(ws, "messaging", `channels/${id}/join`, { method: "POST", body: "{}" });
        router.push(`${base}/c/${id}`);
        router.refresh();
      } catch (e) {
        toast((e as Error).message, { tone: "danger" });
        setBusy(false);
      }
    }}>Join</Button>
  );
}
