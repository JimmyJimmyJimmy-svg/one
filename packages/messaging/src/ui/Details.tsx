"use client";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { moduleFetch } from "@one/core/client";
import { Avatar, Badge, Button, ConfirmDialog, Field, Icon, Input, Modal, Select, Switch, Tabs, cn, toast } from "@one/ui";
import type { ChannelDetails } from "../lib/views";
import { PeoplePicker } from "./DmPicker";
import { bodyHtml, bytes, fullTime } from "./format";
import { startOpening } from "./switching";

type Tab = "about" | "members" | "pins" | "files" | "updates";

export function DetailsPanel({ ws, base, me, channelId, onClose, onOpenMessage }: { ws: string; base: string; me: string; channelId: string; onClose: () => void; onOpenMessage: (id: string) => void }) {
  const router = useRouter();
  const [d, setD] = useState<ChannelDetails | null>(null);
  const [tab, setTab] = useState<Tab>("about");
  const [adding, setAdding] = useState(false);
  const [sel, setSel] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<null | "archive" | "leave">(null);
  const load = useCallback(() => {
    moduleFetch<ChannelDetails>(ws, "messaging", `channels/${channelId}/details`).then(setD).catch((e) => toast((e as Error).message, { tone: "danger" }));
  }, [ws, channelId]);
  useEffect(load, [load]);

  const call = async (path: string, init: RequestInit, done?: string) => {
    try {
      await moduleFetch(ws, "messaging", path, init);
      if (done) toast(done, { tone: "success" });
      load();
      router.refresh();
    } catch (e) {
      toast((e as Error).message, { tone: "danger" });
    }
  };

  const c = d?.channel;
  const dm = c && (c.kind === "dm" || c.kind === "group_dm");
  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: "about", label: "About" },
    { id: "members", label: "People", count: d?.members.length },
    { id: "pins", label: "Pins", count: d?.pins.length },
    { id: "files", label: "Files", count: d?.files.length },
    ...(!dm ? [{ id: "updates" as Tab, label: "App updates", count: d?.feeds.length }] : []),
  ];

  return (
    <aside aria-label="Conversation details" className="m-3 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg bg-surface shadow-card [@container(min-width:64rem)]:ml-0 [@container(min-width:64rem)]:w-[420px] [@container(min-width:64rem)]:flex-none [@container(min-width:64rem)]:shrink-0">
      <header className="flex h-14 shrink-0 items-center gap-2 px-2 @md/main:px-3">
        <button type="button" onClick={onClose} aria-label="Close details" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-muted hover:bg-subtle hover:text-fg"><Icon name="arrow-left" size={18} className="[@container(min-width:64rem)]:hidden" /><Icon name="x" size={18} className="hidden [@container(min-width:64rem)]:block" /></button>
        <h2 className="min-w-0 flex-1 truncate font-display text-lg font-medium">{c ? (dm ? c.name : `#${c.name}`) : "Details"}</h2>
      </header>
      {!d || !c ? <p className="p-6 text-sm text-faint">Loading…</p> : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="overflow-x-auto px-3 pt-1">
            <div role="tablist" className="flex w-max items-center rounded-full bg-subtle p-[3px]">
              {tabs.map((t) => (
                <button key={t.id} role="tab" type="button" aria-selected={tab === t.id} onClick={() => setTab(t.id)}
                  className={cn("flex h-[30px] shrink-0 items-center gap-1.5 rounded-full px-3.5 text-[13px] font-semibold transition-colors max-lg:h-11", tab === t.id ? "bg-surface text-fg shadow-card" : "text-muted hover:text-fg")}>
                  {t.label}{t.count ? <span className="text-2xs font-medium text-faint">{t.count}</span> : null}
                </button>
              ))}
            </div>
          </div>
          <div className="p-4">
            {tab === "about" ? (
              <About ws={ws} d={d} onSave={(patch) => call(`channels/${c.id}`, { method: "PATCH", body: JSON.stringify(patch) }, "Saved")}
                onPrefs={(p) => call(`channels/${c.id}/prefs`, { method: "POST", body: JSON.stringify(p) })}
                onArchive={() => setConfirm("archive")} onUnarchive={() => call(`channels/${c.id}`, { method: "PATCH", body: JSON.stringify({ archived: false }) }, "Channel restored")}
                onLeave={() => setConfirm("leave")} />
            ) : null}
            {tab === "members" ? (
              <div>
                {!dm && c.isMember && !c.archived ? <Button variant="secondary" icon="user-plus" onClick={() => { setSel([]); setAdding(true); }}>Add people</Button> : null}
                <ul className="mt-3 space-y-0.5">
                  {d.members.map((p) => (
                    <li key={p.id} className="flex min-h-12 items-center gap-3 rounded-md px-1.5">
                      <span className="relative"><Avatar name={p.name} src={p.avatarUrl} size="sm" agent={p.kind === "agent"} /><span aria-label={p.active ? "Active" : "Away"} className={cn("absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-surface", p.active ? "bg-success" : "bg-border")} /></span>
                      <span className="min-w-0 flex-1 truncate text-sm">{p.name}{p.id === me ? <span className="text-faint"> (you)</span> : null}</span>
                      {p.kind === "agent" ? <Badge tone="accent">AI</Badge> : null}
                      {p.role === "owner" ? <span className={c.canManage && !dm && p.id === me ? "mr-3.5" : undefined}><Badge>Owner</Badge></span> : null}
                      {c.canManage && p.id !== me && !dm ? <Button size="sm" variant="ghost" onClick={() => call(`channels/${c.id}/members/${p.id}`, { method: "DELETE" }, `${p.name} removed`)}>Remove</Button> : null}
                    </li>
                  ))}
                </ul>
                {dm ? <Button className="mt-3" variant="secondary" onClick={async () => { const r = await moduleFetch<{ id: string }>(ws, "messaging", "dm", { method: "POST", body: JSON.stringify({ with: d.members.map((m) => m.id).filter((id) => id !== me) }) }); startOpening({ id: r.id }); router.push(`${base}/c/${r.id}`); }}>Open conversation</Button> : null}
              </div>
            ) : null}
            {tab === "pins" ? (
              d.pins.length ? (
                <ul className="space-y-2">
                  {d.pins.map((m) => (
                    <li key={m.id}>
                      <button type="button" onClick={() => onOpenMessage(m.id)} className="block w-full rounded-[16px] bg-subtle px-4 py-3 text-left ring-control [@media(hover:hover)]:hover:ring-1">
                        <span className="block text-2xs text-faint">{m.author.name} · {fullTime(m.createdAt)}</span>
                        <span className="line-clamp-3 block text-sm [&_p]:my-0" dangerouslySetInnerHTML={{ __html: bodyHtml(m.body || (m.card ? "Shared a card" : "Shared a file"), m.mentionNames, me) }} />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-sm text-faint">Nothing pinned yet. Use “Pin to conversation” on any message.</p>
            ) : null}
            {tab === "files" ? (
              d.files.length ? (
                <ul className="space-y-0.5">
                  {d.files.map((f) => (
                    <li key={f.id}>
                      <a href={f.url} className="flex min-h-12 items-center gap-3 rounded-md px-2.5 hover:bg-subtle focus-visible:outline-offset-[-2px]" download>
                        <Icon name={f.contentType.startsWith("image/") ? "image" : "file-text"} size={16} className="text-faint" />
                        <span className="min-w-0 flex-1"><span className="block truncate text-sm">{f.name}</span><span className="block text-2xs text-faint">{f.uploadedBy} · {bytes(f.size)} · {fullTime(f.createdAt)}</span></span>
                        <Icon name="download" size={15} className="text-faint" />
                      </a>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-sm text-faint">Files shared here show up in this list.</p>
            ) : null}
            {tab === "updates" ? (
              <div className="space-y-3">
                <p className="text-sm text-muted">Post a live card here when something happens in your other apps. Cards always show the record's current state.</p>
                {d.feeds.length ? (
                  <ul className="space-y-0.5">
                    {d.feeds.map((f) => (
                      <li key={f.id} className="flex min-h-12 items-center gap-3 rounded-md px-1.5 text-sm">
                        <Icon name="zap" size={15} className="text-faint" /><span className="flex-1">{f.label}</span>
                        {d.canManageFeeds ? <Button size="sm" variant="ghost" onClick={() => call(`feeds/${f.id}`, { method: "DELETE" }, "Removed")}>Remove</Button> : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {d.canManageFeeds ? (
                  d.availableFeeds.length ? <AddFeed options={d.availableFeeds} onAdd={(t) => call(`channels/${c.id}/feeds`, { method: "POST", body: JSON.stringify({ eventType: t }) }, "Added")} /> : <p className="text-sm text-faint">Turn on CRM, Operations or Marketing to post their updates here.</p>
                ) : <p className="text-sm text-faint">Admins choose which app updates are posted here.</p>}
              </div>
            ) : null}
          </div>
        </div>
      )}
      <Modal open={adding} onClose={() => setAdding(false)} title="Add people" footer={<><Button variant="ghost" onClick={() => setAdding(false)}>Cancel</Button><Button disabled={!sel.length} onClick={async () => { setAdding(false); await call(`channels/${channelId}/members`, { method: "POST", body: JSON.stringify({ ids: sel }) }, "Added"); }}>Add</Button></>}>
        <PeoplePicker ws={ws} meId={me} selected={sel} exclude={d?.members.map((m) => m.id) ?? []} onToggle={(p) => setSel((s) => (s.includes(p.id) ? s.filter((x) => x !== p.id) : [...s, p.id]))} />
      </Modal>
      <ConfirmDialog open={confirm === "archive"} onClose={() => setConfirm(null)} title="Archive this channel?" description="No one can post in it. People can still read and search it, and you can restore it later." confirmLabel="Archive" tone="danger"
        onConfirm={async () => { setConfirm(null); await call(`channels/${channelId}`, { method: "PATCH", body: JSON.stringify({ archived: true }) }, "Channel archived"); }} />
      <ConfirmDialog open={confirm === "leave"} onClose={() => setConfirm(null)} title="Leave this channel?" description={c?.kind === "private" ? "You'll need to be added again to see it." : "You can join again any time."} confirmLabel="Leave"
        onConfirm={async () => { setConfirm(null); try { await moduleFetch(ws, "messaging", `channels/${channelId}/leave`, { method: "POST", body: "{}" }); router.push(base); router.refresh(); } catch (e) { toast((e as Error).message, { tone: "danger" }); } }} />
    </aside>
  );
}

function About({ ws: _ws, d, onSave, onPrefs, onArchive, onUnarchive, onLeave }: {
  ws: string; d: ChannelDetails; onSave: (p: Record<string, string>) => void; onPrefs: (p: Record<string, unknown>) => void; onArchive: () => void; onUnarchive: () => void; onLeave: () => void;
}) {
  const c = d.channel;
  const dm = c.kind === "dm" || c.kind === "group_dm";
  const [name, setName] = useState(c.name);
  const [topic, setTopic] = useState(c.topic);
  const [desc, setDesc] = useState(c.description);
  useEffect(() => { setName(c.name); setTopic(c.topic); setDesc(c.description); }, [c.name, c.topic, c.description]);
  const changed = (!dm && name !== c.name) || topic !== c.topic || (!dm && desc !== c.description);
  return (
    <div className="space-y-5">
      {c.prefs ? (
        <section className="space-y-3">
          <h3 className="text-base font-semibold">Notifications</h3>
          <Field label="Notify me about" htmlFor="notify">
            <Select id="notify" value={c.prefs.notify} onChange={(e) => onPrefs({ notify: e.target.value })}
              options={[{ value: "all", label: "Every new message" }, { value: "mentions", label: "Mentions and replies to my threads" }, { value: "none", label: "Nothing" }]} />
          </Field>
          <Switch label="Mute (no notifications, no badges)" checked={c.prefs.muted} onChange={(v) => onPrefs({ muted: v })} />
          <Switch label="Star (keep at the top of the list)" checked={c.prefs.starred} onChange={(v) => onPrefs({ starred: v })} />
        </section>
      ) : null}
      {!dm ? (
        <section className="space-y-3">
          <h3 className="text-base font-semibold">Channel</h3>
          <Field label="Name" htmlFor="cname" hint={c.canManage ? "Lowercase, no spaces." : "Only the owner or an admin can rename."}><Input id="cname" value={name} disabled={!c.canManage} onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="Topic" htmlFor="ctopic" hint="Shown under the name. Any member can change it."><Input id="ctopic" value={topic} disabled={!c.isMember || c.archived} maxLength={250} onChange={(e) => setTopic(e.target.value)} /></Field>
          <Field label="Description" htmlFor="cdesc"><Input id="cdesc" value={desc} disabled={!c.canManage} maxLength={1000} onChange={(e) => setDesc(e.target.value)} /></Field>
          {changed ? <Button onClick={() => onSave({ ...(name !== c.name ? { name } : {}), ...(topic !== c.topic ? { topic } : {}), ...(desc !== c.description ? { description: desc } : {}) })}>Save changes</Button> : null}
          <p className="text-2xs text-faint">{c.kind === "private" ? "Private: only people in it can see it." : "Public: anyone on the team can find and join it."}</p>
        </section>
      ) : null}
      {!dm ? (
        <section className="flex flex-wrap gap-2 border-t border-border pt-4">
          {c.isMember && !c.isDefault ? <Button variant="secondary" onClick={onLeave}>Leave channel</Button> : null}
          {c.canManage && !c.isDefault ? (c.archived ? <Button variant="secondary" onClick={onUnarchive}>Restore channel</Button> : <Button variant="danger" onClick={onArchive}>Archive channel</Button>) : null}
        </section>
      ) : null}
    </div>
  );
}

function AddFeed({ options, onAdd }: { options: { type: string; label: string }[]; onAdd: (type: string) => void }) {
  const [v, setV] = useState(options[0]?.type ?? "");
  return (
    <div className="flex flex-col gap-2 @sm/main:flex-row @sm/main:items-end">
      <Field label="Post updates for" htmlFor="feed"><Select id="feed" value={v} onChange={(e) => setV(e.target.value)} options={options.map((o) => ({ value: o.type, label: o.label }))} /></Field>
      <Button variant="secondary" onClick={() => onAdd(v)} disabled={!v}>Add</Button>
    </div>
  );
}
