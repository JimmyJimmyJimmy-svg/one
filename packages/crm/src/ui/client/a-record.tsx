"use client";
/** Interactive parts of record pages: timeline composer, research, sequence enroll, task checkbox, CSV export link. */
import { Button, Checkbox, Field, Input, Select, Textarea, toast } from "@one/ui";
import { AiUnavailable, type AiState } from "../ai-note.tsx";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { useCrmApi } from "../kit.tsx";

type Kind = "note" | "call" | "meeting" | "task" | "email" | "sms" | "telegram";
const KIND_LABEL: Record<Kind, string> = { note: "Note", call: "Call", meeting: "Meeting", task: "Task", email: "Email", sms: "Text", telegram: "Telegram" };

export function Composer({ ws, kinds, contactId, dealId, companyId, blocked, warn }: {
  ws: string; kinds: Kind[]; contactId?: string | null; dealId?: string | null; companyId?: string | null;
  /** Channels the contact opted out of, with a short reason shown under the composer. */
  blocked?: Partial<Record<Kind, string>>;
  /** Allowed but risky (e.g. email to a "No permission" contact): shown under the composer and asked before sending. */
  warn?: Partial<Record<Kind, { note: string; ask: string }>>;
}) {
  const call = useCrmApi(ws);
  const router = useRouter();
  const [kind, setKind] = useState<Kind>(kinds[0] ?? "note");
  const [busy, setBusy] = useState(false);
  const isMsg = kind === "email" || kind === "sms" || kind === "telegram";
  const needsSubject = kind === "email" || kind === "task";
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const subject = String(f.get("subject") ?? "");
    const body = String(f.get("body") ?? "");
    const due = String(f.get("dueAt") ?? "");
    const w = warn?.[kind];
    if (w && !window.confirm(w.ask)) return;
    setBusy(true);
    try {
      if (isMsg) {
        await call("messages", "POST", { channel: kind, contactId, dealId: dealId ?? undefined, subject: kind === "email" ? subject : undefined, body });
        toast("Sent", { tone: "success" });
      } else {
        await call("activities", "POST", {
          type: kind, subject: subject || undefined, body: body || undefined, contactId: contactId ?? undefined, dealId: dealId ?? undefined,
          companyId: companyId ?? undefined, dueAt: kind === "task" && due ? new Date(due).toISOString() : undefined,
        });
        toast(kind === "task" ? "Task added" : "Saved", { tone: "success" });
      }
      form.reset();
      router.refresh();
    } catch (err) {
      toast((err as Error).message || "Something went wrong.", { tone: "danger" });
    } finally { setBusy(false); }
  }
  const note = blocked?.[kind] ?? warn?.[kind]?.note;
  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      {kinds.length > 1 ? <div role="tablist" aria-label="What to add" className="flex flex-wrap gap-1.5">
        {kinds.map((k) => (
          <button key={k} type="button" role="tab" aria-selected={k === kind} onClick={() => setKind(k)}
            className={`h-9 shrink-0 rounded-full px-3 text-sm @sm/main:px-3.5 font-semibold transition-colors max-lg:h-11 ${k === kind ? "bg-ink text-ink-fg" : "bg-subtle text-fg hover:bg-border"}`}>
            {KIND_LABEL[k]}
          </button>
        ))}
      </div> : null}
      <fieldset disabled={busy} className="contents">
        {needsSubject || kind === "call" || kind === "meeting" ? (
          <Input name="subject" key={`s-${kind}`} aria-label={kind === "email" ? "Subject" : "Title"} required={needsSubject}
            placeholder={kind === "email" ? "Subject" : kind === "task" ? "What needs doing?" : "Title (optional)"} />
        ) : null}
        {kind !== "task" ? (
          <Textarea name="body" key={`b-${kind}`} rows={3} aria-label="Message" required={isMsg || kind === "note"}
            placeholder={isMsg ? "Write your message…" : kind === "note" ? "Write a note…" : "Notes (optional)"} />
        ) : (
          <Field label="Due" htmlFor="composer-due"><Input type="datetime-local" name="dueAt" /></Field>
        )}
        {note ? <p className="text-xs text-warning">{note}</p> : null}
        <div className="flex justify-end">
          <Button type="submit" size="md" variant="primary" loading={busy} icon={isMsg ? "send" : "plus"}>{isMsg ? "Send" : kind === "task" ? "Add task" : "Save"}</Button>
        </div>
      </fieldset>
    </form>
  );
}

const FIELD_LABEL: Record<string, string> = {
  industry: "Industry", size_band: "Size", website: "Website", phone: "Phone", address: "Address", description: "Description",
  domain: "Domain", title: "Job title", timezone: "Time zone",
};

interface Job { id: string; status: string; result: Record<string, unknown> | null; sources: string[] | null; error: string | null; accepted_at: string | null }

export function Research({ ws, targetKind, targetId, ai, canEdit, allowed, initial }: {
  ws: string; targetKind: "company" | "contact"; targetId: string; ai: AiState; canEdit: boolean; allowed: string[]; initial?: Job | null;
}) {
  const call = useCrmApi(ws);
  const router = useRouter();
  const [job, setJob] = useState<Job | null>(initial && initial.status === "done" && !initial.accepted_at ? initial : null);
  const [busy, setBusy] = useState(false);
  const fields = job ? Object.entries(job.result ?? {}).filter(([k, v]) => allowed.includes(k) && typeof v === "string" && v) as [string, string][] : [];
  async function run() {
    setBusy(true);
    try {
      const j = await call<Job>("research", "POST", { targetKind, targetId });
      if (j.status !== "done") toast(j.error ? `Research didn't finish: ${j.error}` : "Research didn't find anything.", { tone: "warning" });
      setJob(j.status === "done" ? j : null);
    } catch (err) { toast((err as Error).message || "Research failed.", { tone: "danger" }); }
    finally { setBusy(false); }
  }
  async function accept(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const picked = Array.from(e.currentTarget.querySelectorAll<HTMLInputElement>("input[type=checkbox]:checked")).map((x) => x.value);
    if (!picked.length) { toast("Pick at least one field.", { tone: "warning" }); return; }
    setBusy(true);
    try {
      await call(`research/${job!.id}/accept`, "POST", { fields: picked });
      toast("Details updated", { tone: "success" });
      setJob(null);
      router.refresh();
    } catch (err) { toast((err as Error).message || "Couldn't apply.", { tone: "danger" }); }
    finally { setBusy(false); }
  }
  if (ai !== "on") {
    return (
      <div className="flex flex-col gap-1">
        <Button size="sm" variant="secondary" icon="sparkles" className="self-start !border-transparent !bg-accent-soft !text-accent" disabled>Research</Button>
        <AiUnavailable state={ai} what="Research" ws={ws} />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {!job ? <Button size="sm" variant="secondary" icon="sparkles" className="self-start !border-transparent !bg-accent-soft !text-accent" loading={busy} disabled={!canEdit} onClick={run}>Research</Button> : null}
      {job ? (
        fields.length ? (
          <form onSubmit={accept} className="flex flex-col gap-2">
            <p className="text-sm text-muted">Found these details. Tick the ones to keep.</p>
            {fields.map(([k, v]) => (
              <label key={k} className="flex items-start gap-2 text-sm">
                <input type="checkbox" value={k} defaultChecked className="mt-1 h-4 w-4 accent-[rgb(var(--one-accent))]" />
                <span className="min-w-0"><span className="font-medium text-fg">{FIELD_LABEL[k] ?? k}:</span> <span className="break-words text-muted">{v}</span></span>
              </label>
            ))}
            {job.sources?.length ? <p className="break-words text-xs text-faint">Sources: {job.sources.join(", ")}</p> : null}
            <div className="flex gap-2">
              <Button type="submit" size="sm" variant="primary" loading={busy}>Apply</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setJob(null)}>Dismiss</Button>
            </div>
          </form>
        ) : (
          <div className="flex items-center justify-between gap-2 text-sm text-muted">
            <span>Nothing new found.</span>
            <Button size="sm" variant="ghost" onClick={() => setJob(null)}>OK</Button>
          </div>
        )
      ) : null}
    </div>
  );
}

const SKIP_REASON: Record<string, string> = { unsubscribed: "they unsubscribed", "no email": "they have no email", "already in this sequence": "already in this sequence", "not found": "contact not found" };

export function Enroll({ ws, contactId, dealId, sequences }: { ws: string; contactId: string; dealId?: string | null; sequences: { value: string; label: string }[] }) {
  const call = useCrmApi(ws);
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const sequenceId = String(new FormData(e.currentTarget).get("sequenceId") ?? "");
    if (!sequenceId) return;
    setBusy(true);
    try {
      const r = await call<{ enrolled: number; skipped: { reason: string }[] }>("enroll", "POST", { sequenceId, contactId, dealId: dealId ?? undefined });
      if (r.enrolled) toast("Added to sequence", { tone: "success" });
      else toast(`Not added: ${SKIP_REASON[r.skipped[0]?.reason ?? ""] ?? r.skipped[0]?.reason ?? "skipped"}.`, { tone: "warning" });
      router.refresh();
    } catch (err) { toast((err as Error).message || "Couldn't add.", { tone: "danger" }); }
    finally { setBusy(false); }
  }
  if (!sequences.length) return <p className="text-sm text-muted">No sequences yet.</p>;
  return (
    <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
      <div className="min-w-0 flex-1 basis-40"><Select name="sequenceId" aria-label="Sequence" options={sequences} /></div>
      <Button type="submit" variant="secondary" loading={busy}>Add to sequence</Button>
    </form>
  );
}

export function TaskCheck({ ws, id, done, label, disabled }: { ws: string; id: string; done: boolean; label: string; disabled?: boolean }) {
  const call = useCrmApi(ws);
  const router = useRouter();
  const [on, setOn] = useState(done);
  const [busy, setBusy] = useState(false);
  async function toggle() {
    const next = !on;
    setOn(next); setBusy(true);
    try { await call(`tasks/${id}/complete`, "POST", { done: next }); router.refresh(); }
    catch (err) { setOn(!next); toast((err as Error).message || "Couldn't update the task.", { tone: "danger" }); }
    finally { setBusy(false); }
  }
  return (
    // @one/ui Checkbox: 44px touch hit area on narrow/coarse screens (design review M4: touch targets)
    <Checkbox checked={on} disabled={disabled || busy} onChange={toggle} aria-label={`${on ? "Reopen" : "Complete"}: ${label}`} className="shrink-0" />
  );
}
