"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { moduleFetch } from "@one/core/client";
import { AI_ASK_LABEL, AI_COMING_TEXT, Avatar, Badge, Button, ConfirmDialog, Icon, aiAskHref, cn, proseClass, toast } from "@one/ui";
import type { AgentRunView, MessageView } from "../lib/views";
import { QUICK_EMOJI, bodyHtml, bytes, encodeMentions, fullTime, timeOf, tokensToNames } from "./format";
import { shownCardFields, statusAddsInfo, toolLabel } from "../lib/text";
import { stepsHeader } from "../lib/agentloop";
import { aiOffRunText, isAiComingNote } from "../lib/failure";

export interface MessageActions {
  ws: string;
  base: string;
  me: string;
  onThread?: (m: MessageView) => void;
  onChanged: (m: MessageView) => void;
  onRemoved?: (id: string) => void;
}

const TONE: Record<string, "neutral" | "accent" | "success" | "warning" | "danger"> = { neutral: "neutral", accent: "accent", success: "success", warning: "warning", danger: "danger" };
/** App card fill + label colour per record status tone (Daylight: soft tinted cards, no border). */
const CARD_TONE: Record<string, { box: string; verb: string }> = {
  neutral: { box: "bg-subtle ring-control", verb: "text-muted" },
  accent: { box: "bg-accent-soft ring-accent/40", verb: "text-accent" },
  success: { box: "bg-success-soft ring-success/40", verb: "text-success" },
  warning: { box: "bg-warning-soft ring-warning/40", verb: "text-warning" },
  danger: { box: "bg-danger-soft ring-danger/40", verb: "text-danger" },
};

export function MessageItem({ m, compact, highlight, inThread, actions }: { m: MessageView; compact: boolean; highlight?: boolean; inThread?: boolean; actions: MessageActions }) {
  const [editing, setEditing] = useState(false);
  const [menu, setMenu] = useState(false);
  const [picker, setPicker] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { ws } = actions;
  const row = useRef<HTMLDivElement>(null);
  // An open menu closes on a tap or click outside this message, or Escape. Not on "mouse leave" on touch screens: the
  // browser keeps a pretend mouse at the last tap, so any re-layout (a new message, the list scrolling to the bottom)
  // fires a leave and closed the menu the person had just opened.
  const open = menu || picker;
  useEffect(() => {
    if (!open) return;
    const close = () => { setMenu(false); setPicker(false); };
    const down = (e: PointerEvent) => { if (!row.current?.contains(e.target as Node)) close(); };
    // Innermost layer first: Escape closes this menu, not also the chat panel around it.
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("pointerdown", down, true); document.removeEventListener("keydown", key, true); };
  }, [open]);

  if (m.kind === "system") {
    return (
      <div id={`m-${m.id}`} className="flex items-center gap-2 px-3 py-1 text-sm text-faint">
        <span className="min-w-0 flex-1" dangerouslySetInnerHTML={{ __html: bodyHtml(m.body, m.mentionNames, actions.me).replace(/^<p>|<\/p>$/g, "") }} />
        <time dateTime={m.createdAt} title={fullTime(m.createdAt)} className="shrink-0 text-2xs">{timeOf(m.createdAt)}</time>
      </div>
    );
  }

  const react = async (emoji: string) => {
    setPicker(false);
    try {
      const r = await moduleFetch<{ message: MessageView }>(ws, "messaging", `messages/${m.id}/reactions`, { method: "POST", body: JSON.stringify({ emoji }) });
      actions.onChanged({ ...r.message, card: m.card });
    } catch (e) {
      toast((e as Error).message, { tone: "danger" });
    }
  };
  const pin = async () => {
    setMenu(false);
    try {
      await moduleFetch(ws, "messaging", `messages/${m.id}/pin`, { method: "POST", body: JSON.stringify({ pinned: !m.pinned }) });
      actions.onChanged({ ...m, pinned: !m.pinned });
      toast(m.pinned ? "Unpinned" : "Pinned to this conversation", { tone: "success" });
    } catch (e) {
      toast((e as Error).message, { tone: "danger" });
    }
  };
  const del = async () => {
    try {
      await moduleFetch(ws, "messaging", `messages/${m.id}`, { method: "DELETE" });
      actions.onChanged({ ...m, body: "", deletedAt: new Date().toISOString(), attachments: [], reactions: [], card: null, unfurls: [], canEdit: false, canDelete: false });
    } catch (e) {
      toast((e as Error).message, { tone: "danger" });
    }
  };
  const copyLink = async () => {
    setMenu(false);
    const href = `${location.origin}${m.threadRootId ? `${actions.base}/c/${m.channelId}/t/${m.threadRootId}` : `${actions.base}/c/${m.channelId}?m=${m.id}`}`;
    await navigator.clipboard?.writeText(href).then(() => toast("Link copied"), () => toast(href));
  };

  const deleted = !!m.deletedAt;
  return (
    <div
      id={`m-${m.id}`}
      className={cn("group relative flex gap-3 rounded-md pl-3 pr-12 [@media(hover:hover)]:hover:bg-subtle/60 [@media(hover:hover)_and_(pointer:fine)]:pr-3", compact ? "py-0.5" : "pb-1 pt-2.5", highlight && "bg-warning-soft/60")}
      ref={row}
      onMouseLeave={() => { if (matchMedia("(hover: hover) and (pointer: fine)").matches) { setMenu(false); setPicker(false); } }}
    >
      <div className="w-9 shrink-0">
        {compact ? (
          <time dateTime={m.createdAt} title={fullTime(m.createdAt)} className="hidden whitespace-nowrap pt-0.5 text-right text-2xs text-faint group-hover:block">{timeOf(m.createdAt)}</time>
        ) : (
          <Avatar name={m.author.name} src={m.author.avatarUrl} size="md" agent={m.author.kind === "agent" && !m.author.system} />
        )}
      </div>
      <div className="min-w-0 flex-1">
        {!compact ? (
          <div className="flex items-baseline gap-2">
            <span className="truncate text-sm font-semibold text-fg">{m.author.name}</span>
            {m.author.system ? <Badge tone="neutral">App</Badge> : m.author.kind === "agent" ? <Badge tone="accent">AI</Badge> : null}
            <time dateTime={m.createdAt} title={fullTime(m.createdAt)} className="shrink-0 text-2xs text-faint">{timeOf(m.createdAt)}</time>
            {m.pinned ? <span className="flex items-center gap-1 text-2xs font-semibold text-warning"><Icon name="pin" size={12} />Pinned</span> : null}
          </div>
        ) : null}
        {m.threadRootId && m.alsoInChannel && !inThread ? <p className="text-2xs text-faint">Replied in a thread</p> : null}
        {deleted ? (
          <p className="text-sm italic text-faint">This message was deleted.</p>
        ) : editing ? (
          <EditBox ws={ws} m={m} onDone={(nm) => { setEditing(false); if (nm) actions.onChanged({ ...nm, card: m.card }); }} />
        ) : m.body ? (
          <div className={cn(proseClass, "break-words text-sm leading-[1.55] text-fg [&_p]:my-0")} dangerouslySetInnerHTML={{ __html: bodyHtml(m.body, m.mentionNames, actions.me) + (m.editedAt ? ' <span class="text-2xs text-faint">(edited)</span>' : "") }} />
        ) : null}
        {!deleted && m.card ? <CardBlock card={m.card} /> : null}
        {!deleted && m.attachments.length ? (
          <div className="mt-1.5 flex flex-wrap gap-2">
            {m.attachments.map((a) =>
              a.contentType.startsWith("image/") ? (
                <a key={a.id} href={a.url} target="_blank" rel="noopener noreferrer" className="block overflow-hidden rounded-md bg-subtle ring-1 ring-border">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={a.url} alt={a.name} loading="lazy" className="max-h-60 max-w-full object-contain @sm/main:max-w-sm" />
                </a>
              ) : (
                <a key={a.id} href={a.url} className="flex min-h-11 items-center gap-2 rounded-md bg-subtle px-3.5 text-sm font-medium text-fg ring-border [@media(hover:hover)]:hover:ring-1" download>
                  <Icon name="file-text" size={16} className="text-faint" />
                  <span className="max-w-[14rem] truncate">{a.name}</span>
                  <span className="text-2xs text-faint">{bytes(a.size)}</span>
                </a>
              ),
            )}
          </div>
        ) : null}
        {!deleted && m.unfurls.length ? (
          <div className="mt-1.5 space-y-1.5">
            {m.unfurls.map((u) => (
              <a key={u.url} href={u.url} target="_blank" rel="noopener noreferrer nofollow" className="block max-w-lg rounded-md bg-subtle px-3.5 py-2.5 ring-border [@media(hover:hover)]:hover:ring-1">
                {u.siteName ? <span className="block text-2xs text-faint">{u.siteName}</span> : null}
                <span className="block text-sm font-medium text-accent">{u.title}</span>
                {u.description ? <span className="line-clamp-2 block text-sm text-muted">{u.description}</span> : null}
              </a>
            ))}
          </div>
        ) : null}
        {m.reactions.length ? (
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {m.reactions.map((r) => (
              <button key={r.emoji} type="button" onClick={() => react(r.emoji)} title={r.names.join(", ")} aria-pressed={r.mine} aria-label={`${r.emoji} ${r.count}, ${r.names.join(", ")}`}
                className={cn("relative flex h-7 items-center gap-1 rounded-full border px-2 text-sm before:absolute before:-inset-y-2 before:inset-x-0 before:content-[''] lg:before:hidden", r.mine ? "border-accent bg-accent-soft font-semibold text-accent" : "border-transparent bg-subtle text-fg hover:border-control")}>
                <span>{r.emoji}</span><span className="text-2xs font-medium">{r.count}</span>
              </button>
            ))}
          </div>
        ) : null}
        {!inThread && m.replyCount > 0 && actions.onThread ? (
          <button type="button" onClick={() => actions.onThread!(m)} className="-ml-1 mt-1 flex min-h-11 items-center gap-2 rounded-full py-0.5 pl-1 pr-3 text-sm hover:bg-subtle lg:min-h-8">
            <span className="flex -space-x-1">{m.replyParticipants.slice(0, 3).map((p) => <Avatar key={p.id} name={p.name} src={p.avatarUrl} size="xs" agent={p.kind === "agent"} />)}</span>
            <span className="font-semibold text-accent">{m.replyCount} {m.replyCount === 1 ? "reply" : "replies"}</span>
            {m.lastReplyAt ? <span className="whitespace-nowrap text-2xs text-faint">Last reply {timeOf(m.lastReplyAt)}</span> : null}
          </button>
        ) : null}
        {m.agentRuns.map((r) => <AgentRunLine key={r.id} run={r} ws={ws} />)}
      </div>

      {!deleted && !editing ? (
        <div className={cn("absolute -top-4 right-3 z-10 items-center gap-0.5 rounded-full bg-surface p-1 shadow-pop", menu || picker ? "hidden [@media(hover:hover)_and_(pointer:fine)]:flex" : "hidden [@media(hover:hover)_and_(pointer:fine)]:group-hover:flex [@media(hover:hover)_and_(pointer:fine)]:group-focus-within:flex")} data-hover-toolbar>
          <ToolButton label="Add reaction" onClick={() => { setPicker((v) => !v); setMenu(false); }}>☺</ToolButton>
          {!inThread && actions.onThread && !m.threadRootId ? <ToolButton label="Reply in thread" onClick={() => actions.onThread!(m)}><Icon name="message-square" size={15} /></ToolButton> : null}
          <ToolButton label="More actions" onClick={() => { setMenu((v) => !v); setPicker(false); }}><Icon name="more-horizontal" size={15} /></ToolButton>
        </div>
      ) : null}
      {/* Touch (no fine hover pointer, any width): always-visible action button instead of the hover toolbar */}
      {!deleted && !editing ? (
        <button type="button" aria-label="Message actions" onClick={() => setMenu((v) => !v)} className="absolute right-0.5 top-0.5 flex h-11 w-11 items-center justify-center rounded-full text-muted [@media(hover:hover)_and_(pointer:fine)]:hidden">
          <Icon name="more-vertical" size={16} />
        </button>
      ) : null}
      {picker ? (
        <div role="menu" aria-label="Pick a reaction" className="absolute right-3 top-5 z-20 grid grid-cols-6 gap-1 rounded-lg bg-surface p-2 shadow-pop">
          {QUICK_EMOJI.map((e) => <button key={e} type="button" role="menuitem" onClick={() => react(e)} className="flex h-9 w-9 items-center justify-center rounded-full text-lg hover:bg-subtle max-lg:h-11 max-lg:w-11" aria-label={`React with ${e}`}>{e}</button>)}
        </div>
      ) : null}
      {menu ? (
        <div role="menu" aria-label="Message actions" className="absolute right-3 top-8 z-20 w-56 rounded-lg bg-surface p-2 shadow-pop">
          <MenuItem onClick={() => { setMenu(false); setPicker(true); }}>Add reaction</MenuItem>
          {!inThread && actions.onThread && !m.threadRootId ? <MenuItem onClick={() => { setMenu(false); actions.onThread!(m); }}>Reply in thread</MenuItem> : null}
          {m.canEdit ? <MenuItem onClick={() => { setMenu(false); setEditing(true); }}>Edit message</MenuItem> : null}
          <MenuItem onClick={pin}>{m.pinned ? "Unpin" : "Pin to conversation"}</MenuItem>
          <MenuItem onClick={copyLink}>Copy link</MenuItem>
          {m.canDelete ? <MenuItem danger onClick={() => { setMenu(false); setConfirmDelete(true); }}>Delete message</MenuItem> : null}
        </div>
      ) : null}
      <ConfirmDialog open={confirmDelete} onClose={() => setConfirmDelete(false)} onConfirm={async () => { setConfirmDelete(false); await del(); }} title="Delete this message?" description="It will be removed for everyone. This can't be undone." confirmLabel="Delete" tone="danger" />
    </div>
  );
}

function ToolButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return <button type="button" aria-label={label} title={label} onClick={onClick} className="flex h-8 w-8 items-center justify-center rounded-full text-muted hover:bg-subtle hover:text-fg">{children}</button>;
}
function MenuItem({ onClick, danger, children }: { onClick: () => void; danger?: boolean; children: React.ReactNode }) {
  return <button type="button" role="menuitem" onClick={onClick} className={cn("flex min-h-10 w-full items-center gap-3 rounded-md px-3 py-2 text-left text-sm font-medium hover:bg-subtle focus-visible:outline-offset-[-2px] max-lg:min-h-11", danger ? "text-danger" : "text-fg")}>{children}</button>;
}

function EditBox({ ws, m, onDone }: { ws: string; m: MessageView; onDone: (m: MessageView | null) => void }) {
  const [initial] = useState(() => tokensToNames(m.body, m.mentionNames));
  const [v, setV] = useState(initial.text);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!v.trim() || v === initial.text) return onDone(null);
    setBusy(true);
    try {
      const r = await moduleFetch<{ message: MessageView }>(ws, "messaging", `messages/${m.id}`, { method: "PATCH", body: JSON.stringify({ body: encodeMentions(v, initial.map) }) });
      onDone(r.message);
    } catch (e) {
      toast((e as Error).message, { tone: "danger" });
      setBusy(false);
    }
  };
  return (
    <div className="my-1 rounded-md border border-control bg-surface p-2 focus-within:border-accent">
      <textarea aria-label="Edit message" value={v} onChange={(e) => setV(e.target.value)} rows={Math.min(8, v.split("\n").length + 1)} autoFocus
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void save(); } if (e.key === "Escape") onDone(null); }}
        className="w-full resize-none bg-transparent px-1 text-sm text-fg outline-none" />
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={() => onDone(null)}>Cancel</Button>
        <Button size="sm" onClick={save} loading={busy}>Save</Button>
      </div>
    </div>
  );
}

function CardBlock({ card }: { card: NonNullable<MessageView["card"]> }) {
  if (!card.found) {
    const why = card.reason === "no_access" ? "You don't have access to this record." : card.reason === "module_off" ? "This app is turned off." : "This record no longer exists.";
    return <div className="mt-1.5 max-w-md rounded-[16px] bg-subtle px-4 py-3 text-sm text-muted">{card.verb ? `${card.verb} · ` : ""}{why}</div>;
  }
  const c = card.card;
  // Daylight: an app card is a soft tinted block in the record's status colour (deal won, invoice paid: success).
  const tone = CARD_TONE[c.status?.tone ?? ""] ?? CARD_TONE.neutral!;
  return (
    <Link prefetch={false} href={c.url} className={cn("mt-1.5 block max-w-md rounded-[16px] px-4 py-3.5 ring-inset [@media(hover:hover)]:hover:ring-1", tone.box)}>
      {card.verb ? <span className={cn("mb-1 block text-xs font-semibold", tone.verb)}>{card.verb}</span> : null}
      <span className="flex items-start gap-2">
        {c.icon ? <Icon name={c.icon} size={16} className="mt-0.5 text-muted" /> : null}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold text-fg">{c.title}</span>
          {c.subtitle ? <span className="block truncate text-sm text-muted">{c.subtitle}</span> : null}
        </span>
        {c.status && statusAddsInfo(card.verb, c.status.label) ? <Badge tone={TONE[c.status.tone ?? "neutral"] ?? "neutral"}>{c.status.label}</Badge> : null}
      </span>
      {shownCardFields(c.fields).length ? (
        <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1">
          {shownCardFields(c.fields).slice(0, 4).map((f) => (
            <div key={f.label} className="min-w-0"><dt className="text-2xs text-muted">{f.label}</dt><dd className="truncate text-sm tabular-nums text-fg">{f.value}</dd></div>
          ))}
        </dl>
      ) : null}
    </Link>
  );
}

function AgentRunLine({ run, ws }: { run: AgentRunView; ws: string }) {
  const [busy, setBusy] = useState(false);
  const answer = async (approve: boolean) => {
    setBusy(true);
    try {
      // The key binds Approve to exactly the input shown below.
      await moduleFetch(ws, "messaging", `runs/${run.id}/confirm`, { method: "POST", body: JSON.stringify({ approve, key: run.pending?.key }) });
    } catch (e) {
      toast((e as Error).message, { tone: "danger" });
    } finally {
      setBusy(false);
    }
  };
  // AI is off in this workspace (not a fault): calm, with the way to ask for it (checker 11 MAJOR 2).
  const aiOff = run.status === "failed" && isAiComingNote(run.error, AI_COMING_TEXT);
  const text =
    // Current name (the stored note keeps the name it had then; an agent can be renamed).
    aiOff ? aiOffRunText(run.agent.name, AI_COMING_TEXT)
    : run.status === "queued" || run.status === "running" ? `${run.agent.name} is working on it…`
    // "<name> is paused. …" / "<name> isn't allowed to use Chat …" already name the agent: shown as they are.
    : run.status === "failed" ? (run.error?.startsWith(`${run.agent.name} `) ? run.error : `${run.agent.name} couldn't reply: ${run.error ?? "something went wrong."}`)
    : run.status === "awaiting_confirmation" ? `${run.agent.name} wants to make a change`
    : run.error === "Cancelled." ? `You cancelled ${run.agent.name}'s change.`
    // the answer used the requester's access, so it went only to them.
    : run.answeredPrivately ? (run.requesterName ? `${run.agent.name} answered ${run.requesterName} in a direct message, because the answer uses their access.` : `${run.agent.name} answered you in your direct conversation, because the answer uses your access.`)
    : null;
  return (
    <div className="mt-1 max-w-lg text-sm">
      {text ? <p className={cn("flex items-center gap-2", run.status === "failed" && !aiOff ? "text-danger" : "text-muted")}>{run.status === "running" || run.status === "queued" ? <Icon name="loader" size={14} className="animate-spin" /> : <Icon name="bot" size={14} className="shrink-0" />}<span>{text}{aiOff ? <> <Link href={aiAskHref(ws)} className="inline-flex items-center font-medium text-accent hover:underline max-lg:min-h-11">{AI_ASK_LABEL}</Link></> : null}</span></p> : null}
      {run.steps.length ? (
        <details className="mt-0.5 text-2xs text-faint">
          <summary className="flex min-h-11 cursor-pointer select-none items-center gap-1 lg:min-h-0 lg:inline-flex">{stepsHeader(run.steps)} (recorded in the activity log)</summary>
          <ul className="mt-1 space-y-0.5 pl-3">{run.steps.map((s, i) => <li key={i}>{s.ok ? "✓" : "✕ Failed:"} {toolLabel(s.tool)}{stepDetail(s.summary)}</li>)}</ul>
        </details>
      ) : null}
      {run.pending ? (
        <div className="mt-1.5 rounded-[16px] bg-warning-soft py-3 pl-4 pr-3">
          <p className="text-sm text-fg">{run.pending.description}</p>
          <p className="mt-1 text-sm font-medium text-fg">{run.pending.title ?? run.pending.tool}</p>
          {run.pending.rows?.length ? (
            // Exactly what runs on Approve, every value in full.
            <dl className="mt-2 max-h-72 space-y-1.5 overflow-y-auto pr-1" data-approval-input>
              {run.pending.rows.map((r, i) => (
                <div key={i} className="min-w-0"><dt className="text-2xs text-muted">{r.label}</dt><dd className="whitespace-pre-wrap break-words text-sm text-fg">{r.value}</dd></div>
              ))}
            </dl>
          ) : null}
          {run.pending.note ? <p className="mt-2 text-2xs text-muted"><span className="font-medium">Note from {run.agent.name}, not what runs:</span> {run.pending.note}</p> : null}
          {run.canConfirm ? (
            <div className="mt-2 flex gap-2">
              <Button size="sm" onClick={() => answer(true)} loading={busy} disabled={!run.pending.key}>Approve</Button>
              <Button size="sm" variant="secondary" onClick={() => answer(false)} disabled={busy}>Cancel</Button>
            </div>
          ) : <p className="mt-1 text-2xs text-faint">{run.noRequester ? "Waiting for someone who manages AI agents to approve." : "Waiting for the person who asked to approve."}</p>}
        </div>
      ) : null}
    </div>
  );
}

/** Older runs stored raw tool output; never show JSON or ids to a person. */
function stepDetail(summary: string): string {
  const t = summary.trim();
  if (!t || t === "done" || /^[[{"]/.test(t) || /\b[0-9a-f]{8}-[0-9a-f]{4}-/i.test(t)) return "";
  return `: ${t}`;
}
