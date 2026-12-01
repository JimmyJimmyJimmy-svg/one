"use client";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { moduleFetch } from "@one/core/client";
import { Avatar, Badge, Icon, Spinner, cn, toast } from "@one/ui";
import type { AttachmentView, PersonView } from "../lib/views";
import { bytes, encodeMentions } from "./format";
import { RESTORE_EVENT, sendMessage } from "./outbox";
import { draftKeyOf } from "./switching";

const MAX_BYTES = 4 * 1024 * 1024;

type Suggest = { id: string; label: string; person?: PersonView; hint?: string };

/** Where a replaced box's focus and caret go: the next box for the same draft (the stand-in hands over to the real one). */
let handoff: { draftKey: string; start: number; end: number; at: number } | null = null;
/** After the page has hydrated, a new box can read its draft on its first render (before that it must match the server's empty box). */
let hydrated = false;

/** Message box: Enter sends, Shift+Enter new line, @ to mention people or agents, attach files. */
export function Composer({ ws, channelId, rootId, people, placeholder, me, where, canBroadcast = true, alsoInChannelOption, autoFocus, opening }: {
  ws: string; channelId: string; rootId?: string; people: PersonView[]; placeholder: string; canBroadcast?: boolean; alsoInChannelOption?: boolean; autoFocus?: boolean;
  /** The sender, shown on the message while it is being sent. */
  me: PersonView;
  /** "#general" / a person's name: named in the notice if a message can't be sent. */
  where: string;
  /** This conversation is still opening (stand-in box): messages send as usual; files wait until it opens. */
  opening?: boolean;
}) {
  const draftKey = draftKeyOf(channelId, rootId);
  // After hydration the saved draft is read on the first render (not in an effect), so a box that replaces another
  // one mid-typing never shows an empty value in between.
  const readDraft = () => {
    try {
      return JSON.parse(sessionStorage.getItem(draftKey) ?? "null") as { text: string; picked: [string, string][] } | null;
    } catch {
      return null;
    }
  };
  const syncDraft = useRef<ReturnType<typeof readDraft> | undefined>(undefined);
  if (syncDraft.current === undefined) syncDraft.current = typeof window !== "undefined" && hydrated ? readDraft() : null;
  const loadedSync = useRef(typeof window !== "undefined" && hydrated);
  const [text, setText] = useState(() => syncDraft.current?.text ?? "");
  const [files, setFiles] = useState<(AttachmentView | { pending: string })[]>([]);
  const [also, setAlso] = useState(false);
  const [mentionQ, setMentionQ] = useState<{ q: string; start: number } | null>(null);
  const [active, setActive] = useState(0);
  const picked = useRef(new Map<string, string>(syncDraft.current?.picked ?? [])); // "@Name" -> id
  const ta = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const lastTyping = useRef(0);
  const textNow = useRef(text);
  textNow.current = text;

  // Focus hand-off: the user was typing in the box this one replaces (same conversation): keep typing here.
  useLayoutEffect(() => {
    const h = handoff;
    const el = ta.current;
    if (!el || !h || h.draftKey !== draftKey || Date.now() - h.at > 3000) return;
    handoff = null;
    el.focus();
    const n = el.value.length;
    el.setSelectionRange(Math.min(h.start, n), Math.min(h.end, n));
  }, [draftKey]);
  useLayoutEffect(() => {
    const el = ta.current;
    return () => {
      if (el && document.activeElement === el) handoff = { draftKey, start: el.selectionStart, end: el.selectionEnd, at: Date.now() };
    };
  }, [draftKey]);

  useEffect(() => {
    hydrated = true;
    // Already loaded on the first render; otherwise (hydration, or another conversation in the same box) load now.
    if (loadedSync.current) { loadedSync.current = false; return; }
    const d = readDraft();
    setText(d?.text ?? "");
    picked.current = new Map(d?.picked ?? []);
    setFiles([]);
  }, [draftKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const restore = (ev: Event) => {
      const d = (ev as CustomEvent<{ draftKey: string; saved: string }>).detail;
      if (d.draftKey !== draftKey) return;
      try {
        const v = JSON.parse(d.saved) as { text: string; picked: [string, string][] };
        if (textNow.current) return; // the user already typed something new: keep it
        picked.current = new Map(v.picked ?? []);
        setText(v.text ?? "");
        ta.current?.focus();
      } catch {
        /* ignore */
      }
    };
    window.addEventListener(RESTORE_EVENT, restore);
    return () => window.removeEventListener(RESTORE_EVENT, restore);
  }, [draftKey]);
  useEffect(() => {
    if (text) sessionStorage.setItem(draftKey, JSON.stringify({ text, picked: [...picked.current.entries()] }));
    else sessionStorage.removeItem(draftKey);
    const el = ta.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
    }
  }, [text, draftKey]);

  const suggestions: Suggest[] = useMemo(() => {
    if (!mentionQ) return [];
    const q = mentionQ.q.toLowerCase();
    const list: Suggest[] = people.filter((p) => p.name.toLowerCase().split(/\s+/).some((w) => w.startsWith(q)) || p.name.toLowerCase().startsWith(q)).slice(0, 8).map((p) => ({ id: p.id, label: p.name, person: p, hint: p.kind === "agent" ? p.description : undefined }));
    if (canBroadcast) for (const w of ["channel", "here"]) if (w.startsWith(q)) list.push({ id: w, label: w, hint: w === "channel" ? "Notify everyone in this conversation" : "Notify everyone active now" });
    return list;
  }, [mentionQ, people, canBroadcast]);

  const detect = (value: string, caret: number) => {
    const upto = value.slice(0, caret);
    const m = upto.match(/(^|\s)@([\p{L}\p{N}_.-]{0,30})$/u);
    if (m) {
      setMentionQ({ q: m[2]!, start: caret - m[2]!.length - 1 });
      setActive(0);
    } else setMentionQ(null);
  };

  const pick = (s: Suggest) => {
    if (!mentionQ || !ta.current) return;
    const caret = ta.current.selectionStart;
    const token = `@${s.label}`;
    const next = `${text.slice(0, mentionQ.start)}${token} ${text.slice(caret)}`;
    if (s.person) picked.current.set(token, s.id);
    setText(next);
    setMentionQ(null);
    requestAnimationFrame(() => {
      const pos = mentionQ.start + token.length + 1;
      ta.current?.focus();
      ta.current?.setSelectionRange(pos, pos);
    });
  };

  /** "@Ada Lovelace" picked from the list -> "<@id>" (longest names first so prefixes don't clash). */
  const encode = (s: string) => encodeMentions(s, picked.current);

  const typing = () => {
    const now = Date.now();
    if (now - lastTyping.current < 3000) return;
    lastTyping.current = now;
    void moduleFetch(ws, "messaging", `channels/${channelId}/typing`, { method: "POST", body: JSON.stringify({ rootId: rootId ?? null }) }).catch(() => undefined);
  };

  const upload = async (list: FileList | File[]) => {
    if (opening) {
      toast(`Files can be added once ${where} opens.`);
      return;
    }
    for (const f of Array.from(list).slice(0, 10 - files.length)) {
      if (f.size > MAX_BYTES) {
        toast(`${f.name} is larger than 4 MB.`, { tone: "danger" });
        continue;
      }
      const tag = `${f.name}-${Math.random()}`;
      setFiles((x) => [...x, { pending: tag }]);
      const fd = new FormData();
      fd.append("file", f);
      try {
        const res = await fetch(`/api/w/${encodeURIComponent(ws)}/messaging/channels/${channelId}/files`, { method: "POST", body: fd });
        const j = (await res.json().catch(() => ({}))) as AttachmentView & { error?: string };
        if (!res.ok) throw new Error(j.error ?? "Upload failed.");
        setFiles((x) => x.map((y) => ("pending" in y && y.pending === tag ? j : y)));
      } catch (e) {
        setFiles((x) => x.filter((y) => !("pending" in y && y.pending === tag)));
        toast((e as Error).message, { tone: "danger" });
      }
    }
  };

  const ready = files.filter((f): f is AttachmentView => !("pending" in f));
  const uploading = files.length !== ready.length;
  // Every Enter either sends (the box empties at once and the message shows in the conversation as "Sending…")
  // or says why it did not. Nothing waits for the previous message, and nothing is held back silently.
  const send = () => {
    const body = encode(text).trim();
    if (uploading) {
      toast("Wait for the file to finish uploading, then send.");
      return;
    }
    if (!body && !ready.length) return;
    const pickedNow = [...picked.current.entries()];
    const mentionNames: Record<string, string> = {};
    for (const [label, id] of pickedNow) mentionNames[id] = label.replace(/^@/, "");
    sendMessage({ ws, channelId, rootId: rootId ?? null, alsoInChannel: also, body, mentionNames, attachments: ready, author: me, label: where, draftKey, picked: pickedNow });
    sessionStorage.removeItem(draftKey);
    textNow.current = "";
    setText("");
    setFiles([]);
    setAlso(false);
    setMentionQ(null);
    picked.current = new Map();
    ta.current?.focus();
  };

  return (
    <div className="relative">
      {suggestions.length ? (
        <ul role="listbox" aria-label="Mention someone" className="absolute bottom-full left-0 z-20 mb-2 w-full max-w-sm overflow-hidden rounded-lg bg-surface p-1.5 shadow-pop">
          {suggestions.map((s, i) => (
            <li key={s.id}>
              <button type="button" role="option" aria-selected={i === active} onMouseDown={(e) => { e.preventDefault(); pick(s); }}
                className={cn("flex min-h-11 w-full items-center gap-2.5 rounded-md px-3 text-left text-sm lg:min-h-10", i === active ? "bg-accent-soft" : "hover:bg-subtle")}>
                {s.person ? <Avatar name={s.person.name} src={s.person.avatarUrl} size="xs" agent={s.person.kind === "agent"} /> : <Icon name="at-sign" size={14} className="text-faint" />}
                <span className="font-medium">{s.person ? s.label : `@${s.label}`}</span>
                {s.person?.kind === "agent" ? <Badge tone="accent">AI</Badge> : null}
                {s.hint ? <span className="truncate text-2xs text-faint">{s.hint}</span> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div
        className="flex flex-wrap items-end gap-x-1 rounded-xl bg-surface py-1.5 pl-4 pr-1.5 shadow-pop ring-accent/60 focus-within:ring-2"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); if (e.dataTransfer.files.length) void upload(e.dataTransfer.files); }}
      >
        {files.length ? (
          <div className="flex basis-full flex-wrap gap-2 pb-1 pt-1">
            {files.map((f, i) =>
              "pending" in f ? (
                <span key={f.pending} className="flex h-9 items-center gap-2 rounded-full bg-subtle px-3 text-sm text-muted"><Spinner /> Uploading…</span>
              ) : (
                <span key={f.id} className="flex h-9 items-center gap-2 rounded-full bg-subtle pl-3 text-sm max-lg:h-11">
                  <Icon name={f.contentType.startsWith("image/") ? "image" : "file-text"} size={14} className="text-faint" />
                  <span className="max-w-[10rem] truncate">{f.name}</span><span className="text-2xs text-faint">{bytes(f.size)}</span>
                  <button type="button" aria-label={`Remove ${f.name}`} onClick={() => setFiles((x) => x.filter((_, j) => j !== i))} className="flex h-11 w-11 items-center justify-center rounded-full text-muted hover:bg-surface hover:text-fg lg:h-9 lg:w-9"><Icon name="x" size={14} /></button>
                </span>
              ),
            )}
          </div>
        ) : null}
        <textarea
          ref={ta}
          aria-label={placeholder}
          placeholder={placeholder}
          value={text}
          rows={1}
          autoFocus={autoFocus}
          onChange={(e) => { setText(e.target.value); detect(e.target.value, e.target.selectionStart); if (e.target.value) typing(); }}
          onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); void upload(e.clipboardData.files); } }}
          onKeyDown={(e) => {
            if (suggestions.length) {
              if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => (a + 1) % suggestions.length); return; }
              if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => (a - 1 + suggestions.length) % suggestions.length); return; }
              if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); pick(suggestions[active]!); return; }
              if (e.key === "Escape") { setMentionQ(null); return; }
            }
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
          }}
          className="block max-h-56 min-w-0 flex-1 basis-40 resize-none self-center bg-transparent py-2.5 text-sm text-fg outline-none placeholder:text-faint"
        />
        <div className="ml-auto flex items-center gap-1">
          <input ref={fileInput} type="file" multiple hidden onChange={(e) => { if (e.target.files) void upload(e.target.files); e.target.value = ""; }} />
          <button type="button" disabled={!!opening} onClick={() => fileInput.current?.click()} aria-label="Attach files" title={opening ? `Files can be added once ${where} opens` : "Attach files"} className="flex h-11 w-11 items-center justify-center rounded-full text-muted hover:bg-subtle hover:text-fg disabled:opacity-40"><Icon name="paperclip" size={18} /></button>
          <button type="button" aria-label="Mention someone" title="Mention someone" onClick={() => { const el = ta.current; if (!el) return; const pos = el.selectionStart; const add = (pos > 0 && !/\s/.test(text[pos - 1] ?? "") ? " @" : "@"); const next = text.slice(0, pos) + add + text.slice(pos); setText(next); el.focus(); requestAnimationFrame(() => { el.setSelectionRange(pos + add.length, pos + add.length); detect(next, pos + add.length); }); }} className="flex h-11 w-11 items-center justify-center rounded-full text-muted hover:bg-subtle hover:text-fg"><Icon name="at-sign" size={18} /></button>
          {alsoInChannelOption ? (
            <label className="ml-1 mr-1 flex min-h-11 cursor-pointer items-center gap-2 text-sm text-muted">
              <input type="checkbox" checked={also} onChange={(e) => setAlso(e.target.checked)} className="h-4 w-4 accent-[rgb(var(--one-accent))]" /> Also send to channel
            </label>
          ) : null}
          {rootId ? null : <span className="mx-1 hidden whitespace-nowrap text-2xs text-faint lg:block">Shift + Enter for a new line</span>}
          <button type="button" onClick={send} disabled={uploading || (!text.trim() && !ready.length)} aria-label="Send" title="Send"
            className="flex h-11 w-11 items-center justify-center rounded-full bg-ink text-ink-fg hover:brightness-125 disabled:bg-subtle disabled:text-faint disabled:hover:brightness-100 dark:hover:brightness-90">
            <Icon name="send" size={17} />
          </button>
        </div>
      </div>
    </div>
  );
}
