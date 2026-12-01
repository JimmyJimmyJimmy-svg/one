"use client";
/** Email screens (client parts): business address banner, template editor, broadcast + sequence editors. */
import { useMemo, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Button, Checkbox, ConfirmDialog, Icon, Input, Modal, Textarea, toast } from "@one/ui";
import { EMAIL_BLOCK_TYPES, defaultEmailBlock, moveBlock, validateEmailBlocks, type EmailBlock, type EmailBlockType } from "../../domain/blocks.ts";
import { renderEmail } from "../../domain/render.ts";
import { fromMinutes, suppressReasonLabel, toMinutes } from "../lib/util.ts";
import { AiUnavailable, type AiState } from "../../shared/ai.tsx";
import { api, Choice, DateTimeField, ErrorList, NumberField, Row, ICON_TAP, TAP, TextField, useAction } from "./shared.tsx";

type Opt = { id: string; name: string };
const opts = (list: Opt[], empty?: string) => [...(empty !== undefined ? [{ value: "", label: empty }] : []), ...list.map((o) => ({ value: o.id, label: o.name }))];

/* ───────── business address (legal footer) ───────── */

/**
 * Compact notice shown only where sending happens (a broadcast, a sequence). One line until the owner chooses
 * to add the address; then an inline field + Save. The server still refuses to send without it.
 */
export function AddressBanner({ slug, canEdit }: { slug: string; canEdit: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [addr, setAddr] = useState("");
  const a = useAction();
  return (
    <div className="flex flex-col gap-2 rounded-[16px] bg-warning-soft py-3 pl-4 pr-3" role="status" data-testid="address-banner">
      <div className="flex items-center gap-3">
        <Icon name="triangle-alert" size={16} className="shrink-0 text-warning" />
        <p className="min-w-0 flex-1 text-sm text-fg">
          <span className="font-medium">Add your business address to send.</span>{" "}
          <span className="hidden text-muted @sm/main:inline">The law requires it at the bottom of every marketing email.</span>
        </p>
        {canEdit && !open ? <Button size="sm" variant="secondary" className="shrink-0" onClick={() => setOpen(true)}>Add address</Button> : null}
        {!canEdit ? <span className="shrink-0 text-xs text-muted">Ask an admin</span> : null}
      </div>
      {canEdit && open ? (
        <form className="flex flex-col gap-2 @sm/main:flex-row @sm/main:items-start" onSubmit={(e) => {
          e.preventDefault();
          void a.run("s", async () => {
            await api(slug, "settings", "PATCH", { postalAddress: addr });
            toast("Address saved.", { tone: "success" });
            router.refresh();
          });
        }}>
          <label htmlFor="biz-address" className="sr-only">Business address</label>
          <Input id="biz-address" className={`${TAP} min-w-0 flex-1`} value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="12 Main St, Toronto ON M5V 1A1, Canada" autoFocus />
          <Row className="flex-nowrap">
            <Button type="submit" className={TAP} loading={a.busy === "s"} disabled={!addr.trim()}>Save address</Button>
            <Button variant="ghost" className={TAP} onClick={() => setOpen(false)}>Cancel</Button>
          </Row>
        </form>
      ) : null}
      <ErrorList errors={a.errors} />
    </div>
  );
}

/* ───────── templates ───────── */

export function NewTemplateButton({ slug, baseHref, label = "New email" }: { slug: string; baseHref: string; label?: string }) {
  const router = useRouter();
  const a = useAction();
  return (
    <span className="inline-flex flex-col gap-2">
      <Button icon="plus" className={TAP} loading={a.busy === "n"} onClick={() => a.run("n", async () => {
        const r = await api<{ template: { id: string } }>(slug, "templates", "POST", { name: "Untitled email" });
        router.push(`${baseHref}/${r.template.id}`);
      })}>{label}</Button>
      <ErrorList errors={a.errors} />
    </span>
  );
}

const BLOCK_LABEL: Record<EmailBlockType, string> = { heading: "Headline", text: "Text", button: "Button", image: "Picture", divider: "Line" };

/**
 * One block card: the title row names the block once (for single-field blocks the title IS the field's label),
 * then the fields. Multi-field blocks keep their own field labels ("Button text", "Link", ...).
 */
function BlockCard({ b, i, onChange, tools }: { b: EmailBlock; i: number; onChange: (b: EmailBlock) => void; tools: ReactNode }) {
  const single = b.type === "heading" ? `b${i}-text` : b.type === "text" ? `b${i}-body` : null;
  const title = single
    ? <label htmlFor={single} className="text-sm font-medium text-fg">{BLOCK_LABEL[b.type]}</label>
    : <span className="text-sm font-medium text-fg">{BLOCK_LABEL[b.type]}</span>;
  let body: ReactNode;
  switch (b.type) {
    case "heading":
      body = <Input id={single!} className={TAP} value={b.text} maxLength={200} onChange={(e) => onChange({ ...b, text: e.target.value })} />;
      break;
    case "text":
      body = (
        <>
          <Textarea id={single!} rows={5} value={b.body} aria-describedby={`${single}-hint`} onChange={(e) => onChange({ ...b, body: e.target.value })} />
          <p id={`${single}-hint`} className="mt-1.5 text-xs text-muted">Leave a blank line to start a new paragraph.</p>
        </>
      );
      break;
    case "button":
      body = (
        <div className="grid gap-3 @md/main:grid-cols-2">
          <TextField id={`b${i}-label`} label="Button text" value={b.label} maxLength={40} onChange={(label) => onChange({ ...b, label })} />
          <TextField id={`b${i}-href`} label="Link" type="url" value={b.href} onChange={(href) => onChange({ ...b, href })} placeholder="https://" />
        </div>
      );
      break;
    case "image":
      body = (
        <div className="grid gap-3 @md/main:grid-cols-2">
          <TextField id={`b${i}-url`} label="Picture address" type="url" value={b.url} onChange={(url) => onChange({ ...b, url })} placeholder="https://" hint="A public web address of the picture." />
          <TextField id={`b${i}-alt`} label="Describe the picture" value={b.alt} maxLength={200} onChange={(alt) => onChange({ ...b, alt })} />
          <TextField id={`b${i}-link`} label="Link when clicked (optional)" type="url" value={b.href ?? ""} onChange={(href) => onChange(href ? { ...b, href } : { type: "image", url: b.url, alt: b.alt })} />
        </div>
      );
      break;
    case "divider":
      body = <p className="text-sm text-muted">A thin line between sections.</p>;
      break;
  }
  return (
    <li className="rounded-[16px] bg-subtle p-4" data-testid="email-block">
      <div className="mb-1 flex items-center justify-between gap-2">{title}<span className="-mr-2 flex">{tools}</span></div>
      {body}
    </li>
  );
}

export interface TemplateData { id: string; name: string; subject: string; preheader: string; blocks: EmailBlock[]; fromName: string | null }
/** What the real footer will say; the preview is rendered in the browser with the same renderer the sender uses. */
export interface PreviewFooter { businessName: string; postalAddress: string | null; unsubscribeUrl: string }

/** Same output as the server preview (templates/preview): half-edited blocks are left out, a placeholder fills a missing address. */
function renderPreviewHtml(subject: string, preheader: string, blocks: EmailBlock[], f: PreviewFooter): string {
  const render = (unsubscribeUrl: string) => renderEmail({
    subject: subject || "(no subject)", preheader,
    blocks: blocks.filter((b) => validateEmailBlocks([b]).length === 0),
    sender: { businessName: f.businessName.trim() || "Your business", postalAddress: f.postalAddress?.trim() || "[Your business address]" },
    unsubscribeUrl,
  }).html;
  try {
    return render(f.unsubscribeUrl);
  } catch {
    // The renderer insists on an https unsubscribe link; on a plain-http host the preview still shows (link is a stand-in).
    try {
      return render("https://example.com/unsubscribe");
    } catch {
      return `<p style="font:14px system-ui,sans-serif;color:#555;padding:24px">The preview is not available right now.</p>`;
    }
  }
}

export function TemplateEditor({ slug, template, aiEnabled, aiOff, listHref, defaultFromName, footer }: { slug: string; template: TemplateData; aiEnabled: boolean; aiOff: AiState; listHref: string; defaultFromName: string; footer: PreviewFooter }) {
  const router = useRouter();
  const [name, setName] = useState(template.name);
  const [subject, setSubject] = useState(template.subject);
  const [preheader, setPreheader] = useState(template.preheader);
  const [fromName, setFromName] = useState(template.fromName ?? "");
  const [blocks, setBlocks] = useState<EmailBlock[]>(template.blocks);
  const [addType, setAddType] = useState<EmailBlockType>("text");
  const [brief, setBrief] = useState("");
  const [ideas, setIdeas] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [dirty, setDirty] = useState(false);
  const a = useAction();

  // Rendered here (also during the server render), so the preview is filled on first paint and never waits on a request.
  const previewHtml = useMemo(() => renderPreviewHtml(subject, preheader, blocks, footer), [subject, preheader, blocks, footer]);
  const blockErrors = useMemo(() => validateEmailBlocks(blocks), [blocks]);

  const touch = <T,>(set: (v: T) => void) => (v: T) => { set(v); setDirty(true); };
  const setBlock = (i: number, b: EmailBlock) => { setBlocks((list) => list.map((x, j) => (j === i ? b : x))); setDirty(true); };
  const save = async () => {
    const r = await api<{ problems: string[] }>(slug, `templates/${template.id}`, "PATCH", { name, subject, preheader, fromName, blocks });
    setDirty(false);
    return r;
  };

  return (
    <div className="grid gap-6 @lg/main:grid-cols-2">
      <div className="flex min-w-0 flex-col gap-4">
        <TextField id="t-name" label="Name (only you see this)" value={name} onChange={touch(setName)} maxLength={120} />
        <TextField id="t-subject" label="Subject line" value={subject} onChange={touch(setSubject)} maxLength={200} placeholder="What's in it for the reader?" />
        {ideas.length ? (
          <div className="flex flex-wrap gap-2" aria-label="Subject ideas">
            {ideas.map((s) => <button key={s} type="button" className="min-h-8 rounded-full border border-control bg-surface px-3 text-left text-xs font-medium hover:bg-subtle max-lg:min-h-11" onClick={() => { setSubject(s); setDirty(true); }}>{s}</button>)}
          </div>
        ) : null}
        <TextField id="t-pre" label="Preview text (optional)" value={preheader} onChange={touch(setPreheader)} maxLength={200} hint="Shown after the subject in most inboxes." />
        <TextField id="t-from" label="Sender name (optional)" value={fromName} onChange={touch(setFromName)} maxLength={80} placeholder={defaultFromName} />

        <div className="flex flex-col gap-3">
          <h2 className="font-display text-xl font-medium text-fg">Content</h2>
          {blocks.length === 0 ? <p className="text-sm text-muted">Add a headline, some text and a button to start.</p> : null}
          <ol className="flex flex-col gap-3">
            {blocks.map((b, i) => (
              <BlockCard key={i} b={b} i={i} onChange={(nb) => setBlock(i, nb)} tools={<>
                <Button variant="ghost" size="sm" icon="arrow-up" aria-label="Move up" className={ICON_TAP} disabled={i === 0} onClick={() => { setBlocks(moveBlock(blocks, i, i - 1)); setDirty(true); }} />
                <Button variant="ghost" size="sm" icon="arrow-down" aria-label="Move down" className={ICON_TAP} disabled={i === blocks.length - 1} onClick={() => { setBlocks(moveBlock(blocks, i, i + 1)); setDirty(true); }} />
                <Button variant="ghost" size="sm" icon="trash-2" aria-label="Remove block" className={ICON_TAP} onClick={() => { setBlocks(blocks.filter((_, j) => j !== i)); setDirty(true); }} />
              </>} />
            ))}
          </ol>
          <div className="flex gap-2">
            <Choice id="t-add" className="min-w-0 flex-1 @sm/main:w-44 @sm/main:flex-none" value={addType} onChange={(v) => setAddType(v as EmailBlockType)} options={EMAIL_BLOCK_TYPES.map((t) => ({ value: t, label: BLOCK_LABEL[t] }))} />
            <Button variant="secondary" icon="plus" className={TAP} onClick={() => { setBlocks([...blocks, defaultEmailBlock(addType)]); setDirty(true); }}>Add block</Button>
          </div>
          <p className="text-xs text-muted">Your business address and an unsubscribe link are added at the bottom automatically.</p>
        </div>

        <div className="flex flex-col gap-3 rounded-lg bg-surface p-5 shadow-card">
          <h2 className="font-display text-xl font-medium text-fg">Draft with AI</h2>
          {aiEnabled ? (
            <>
              <TextField id="t-brief" label="What is this email about?" multiline rows={2} value={brief} onChange={setBrief} placeholder="Spring offer: 20% off tune-ups until April 30" />
              <div>
                <Button variant="secondary" icon="sparkles" className={TAP} loading={a.busy === "ai"} onClick={() => a.run("ai", async () => {
                  const d = await api<{ subjects: string[]; preheader: string; blocks: EmailBlock[] }>(slug, "templates/draft", "POST", { brief });
                  setSubject(d.subjects[0] ?? subject); setIdeas(d.subjects); setPreheader(d.preheader || preheader); setBlocks(d.blocks); setDirty(true);
                  toast("Draft ready. Check it and make it yours.", { tone: "success" });
                })}>Write a draft</Button>
              </div>
            </>
          ) : <AiUnavailable state={aiOff || "off"} what="Drafting emails with AI" slug={slug} />}
        </div>

        <Row>
          <Button variant="ghost" icon="copy" className={TAP} loading={a.busy === "dup"} onClick={() => a.run("dup", async () => {
            if (dirty) await save();
            const r = await api<{ template: { id: string } }>(slug, `templates/${template.id}/duplicate`, "POST");
            router.push(`${listHref}/${r.template.id}`);
          })}>Duplicate</Button>
          <Button variant="ghost" icon="trash-2" className={TAP} onClick={() => setConfirmDelete(true)}>Delete</Button>
        </Row>

        <ErrorList errors={a.errors} />
        {/* Action row after the content, never sticky, so it can't cover a field. The primary only lights up when there is something to save. */}
        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <Button variant={dirty ? "primary" : "secondary"} className={TAP} disabled={!dirty} loading={a.busy === "save"} onClick={() => a.run("save", async () => {
            const r = await save();
            toast(r.problems.length ? `Saved. Before sending: ${r.problems[0]}` : "Saved.", { tone: r.problems.length ? "warning" : "success" });
            router.refresh();
          })}>Save changes</Button>
          <Button variant="secondary" icon="send" className={TAP} loading={a.busy === "test"} onClick={() => a.run("test", async () => {
            if (dirty) await save();
            const r = await api<{ to: string }>(slug, `templates/${template.id}/test`, "POST", {});
            toast(`Test sent to ${r.to}.`, { tone: "success" });
          })}>Send test to me</Button>
          <span className="text-xs text-muted" aria-live="polite">{dirty ? "Unsaved changes" : "All changes saved"}</span>
        </div>
        <ConfirmDialog open={confirmDelete} onClose={() => setConfirmDelete(false)} tone="danger" title="Delete this email?" confirmLabel="Delete"
          onConfirm={async () => { setConfirmDelete(false); await a.run("del", async () => { await api(slug, `templates/${template.id}`, "DELETE"); router.push(listHref); router.refresh(); }); }} />
      </div>

      <div className="flex min-w-0 flex-col gap-3 @lg/main:sticky @lg/main:top-4 @lg/main:self-start">
        <h2 className="font-display text-xl font-medium text-fg">Preview</h2>
        <div className="rounded-lg bg-surface p-3 shadow-card">
          <p className="truncate px-1 pb-2 text-sm"><span className="font-medium text-fg">{subject || "(no subject)"}</span>{preheader ? <span className="text-muted"> · {preheader}</span> : null}</p>
          {previewHtml ? (
            <iframe title="Email preview" sandbox="" className="h-[560px] w-full rounded-md border-0 bg-white" srcDoc={previewHtml} />
          ) : (
            <p className="flex h-40 items-center justify-center rounded-md bg-surface px-4 text-center text-sm text-muted">The preview can't be shown yet. Check your business name in Settings.</p>
          )}
        </div>
        {!footer.postalAddress ? <p className="text-xs text-warning">Your business address is missing; add it before sending.</p> : null}
        {blockErrors.length ? <ul className="list-disc pl-5 text-xs text-muted" aria-label="Not shown in the preview yet">{blockErrors.slice(0, 5).map((e, i) => <li key={i}>{e}</li>)}</ul> : null}
      </div>
    </div>
  );
}

/* ───────── broadcasts ───────── */

export function NewBroadcastButton({ slug, baseHref, templates, segments }: { slug: string; baseHref: string; templates: Opt[]; segments: Opt[] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [templateId, setTemplateId] = useState(templates[0]?.id ?? "");
  const [segmentId, setSegmentId] = useState(segments[0]?.id ?? "");
  const a = useAction();
  return (
    <>
      <Button icon="plus" className={TAP} onClick={() => setOpen(true)}>New broadcast</Button>
      <Modal open={open} onClose={() => setOpen(false)} title="New broadcast"
        footer={<Row className="justify-end"><Button variant="secondary" className={TAP} onClick={() => setOpen(false)}>Cancel</Button>
          <Button className={TAP} loading={a.busy === "c"} onClick={() => a.run("c", async () => {
            const r = await api<{ broadcast: { id: string } }>(slug, "broadcasts", "POST", { name, templateId: templateId || null, segmentId: segmentId || null });
            setOpen(false);
            router.push(`${baseHref}/${r.broadcast.id}`);
          })}>Create</Button></Row>}>
        <div className="flex flex-col gap-4">
          <TextField id="nb-name" label="Name (only you see this)" value={name} onChange={setName} placeholder="e.g. March newsletter" />
          <Choice id="nb-tpl" label="Email to send" value={templateId} onChange={setTemplateId} options={opts(templates, templates.length ? undefined : "No emails yet: create one under Templates")} />
          <Choice id="nb-seg" label="Who gets it" value={segmentId} onChange={setSegmentId} options={opts(segments)} />
          <ErrorList errors={a.errors} />
        </div>
      </Modal>
    </>
  );
}

export interface BroadcastData { id: string; name: string; templateId: string | null; segmentId: string | null; campaignId: string | null; subjectOverride: string | null; status: string; scheduledAt: string | null }
type Estimate = { total: number; willSend: number; skipped: number; reasons?: Record<string, number>; crmChecked?: boolean };

/** One plain notice with what stops sending and a way to fix it. */
function Blocker({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[16px] bg-warning-soft py-3 pl-4 pr-3" role="status" data-testid="send-blocker">
      <Icon name="circle-alert" size={16} className="shrink-0 text-warning" />
      <p className="min-w-0 flex-1 basis-48 text-sm text-fg"><span className="font-medium">{title}</span>{children ? <> <span className="text-muted">{children}</span></> : null}</p>
      {action}
    </div>
  );
}

/** "It goes to 1 person; 3 will be skipped (2 no permission in CRM, 1 unsubscribed)." */
function sendSummary(e: Estimate | null): string {
  if (!e) return "This can't be undone.";
  if (e.willSend === 0) return `Nobody in this group can get it right now${e.skipped ? ` (${e.skipped} can't be emailed)` : ""}.`;
  const why = e.reasons && Object.keys(e.reasons).length
    ? Object.entries(e.reasons).map(([r, n]) => `${n} ${suppressReasonLabel(r).replace(/^(?!CRM)\w/, (c) => c.toLowerCase())}`).join(", ")
    : "no permission, unsubscribed or test-only";
  const recheck = e.crmChecked === false ? " Permission in CRM is checked again for each email as it goes out." : "";
  return `It goes to ${e.willSend} ${e.willSend === 1 ? "person" : "people"}${e.skipped ? `; ${e.skipped} will be skipped (${why})` : ""}.${recheck} This can't be undone.`;
}

export function BroadcastEditor(props: {
  slug: string; broadcast: BroadcastData; templates: Opt[]; segments: Opt[]; campaigns: Opt[]; canSend: boolean; listHref: string;
  estimate: Estimate | null; problems: string[]; addressMissing: boolean; audienceHref: string; templateHref: string | null;
}) {
  const { slug, broadcast: b, estimate } = props;
  const router = useRouter();
  const [name, setName] = useState(b.name);
  const [templateId, setTemplateId] = useState(b.templateId ?? "");
  const [segmentId, setSegmentId] = useState(b.segmentId ?? "");
  const [campaignId, setCampaignId] = useState(b.campaignId ?? "");
  const [subject, setSubject] = useState(b.subjectOverride ?? "");
  const [at, setAt] = useState("");
  const [confirm, setConfirm] = useState<"send" | "stop" | "delete" | null>(null);
  // The confirmation shows the count at the moment it opens, not the one from page load (W2 checker 6 J3b).
  const [fresh, setFresh] = useState<Estimate | null>(null);
  const a = useAction();
  const editable = b.status === "draft";
  const changed = name !== b.name || templateId !== (b.templateId ?? "") || segmentId !== (b.segmentId ?? "") || campaignId !== (b.campaignId ?? "") || subject !== (b.subjectOverride ?? "");
  const save = () => api(slug, `broadcasts/${b.id}`, "PATCH", { name, templateId: templateId || null, segmentId: segmentId || null, campaignId: campaignId || null, subjectOverride: subject });
  const done = (msg: string) => { toast(msg, { tone: "success" }); router.refresh(); };
  // Status changes (send, schedule, cancel, stop) reload the page: the status badge and results are drawn by the
  // server page around this editor, and a soft refresh left "Draft" on screen after "Send now" (W2 checker 2).
  // Never resolves, so the action stays busy (buttons disabled) until the new page replaces this one.
  const statusChanged = () => { window.location.reload(); return new Promise<never>(() => undefined); };

  // What the server would refuse (or send to nobody), from the saved broadcast. Server checks stay the authority.
  const contentBlocked = props.addressMissing || props.problems.length > 0;
  const nobody = !!estimate && estimate.willSend === 0;
  // One plain reason per control; the button stays on screen, disabled, with the reason tied to it (aria-describedby).
  const firstProblem = props.problems[0];
  const scheduleReason = changed ? "Save your changes first." : props.addressMissing ? "Add your business address first (see above)."
    : firstProblem ? (/^Choose /.test(firstProblem) ? firstProblem : `Fix the email first: ${firstProblem}`) : null;
  const sendReason = scheduleReason ?? (!estimate ? "Choose who gets it." : estimate.willSend === 0 ? "Nobody in this group can get email yet." : null);
  const canSendNow = editable && props.canSend && !sendReason;
  const canSchedule = editable && props.canSend && !scheduleReason;

  let blocker: ReactNode = null;
  if (editable) {
    if (props.addressMissing) blocker = <AddressBanner slug={slug} canEdit={props.canSend} />;
    else if (props.problems.length) {
      const p = props.problems[0]!;
      const onThisPage = /^Choose (an email|who gets it)/.test(p);
      blocker = (
        <Blocker title="Not ready to send." action={!onThisPage && props.templateHref ? <Button size="sm" variant="secondary" href={props.templateHref}>Edit the email</Button> : null}>
          {onThisPage ? `${p} Pick it below, then save.` : `In the email: ${p}`}
        </Blocker>
      );
    } else if (nobody) {
      blocker = (
        <Blocker title="Nobody would get this yet." action={<Button size="sm" variant="secondary" icon="user-plus" href={props.audienceHref}>Add people</Button>}>
          {estimate!.total === 0 ? "The group you picked has no one in it." : `${estimate!.skipped} ${estimate!.skipped === 1 ? "person is" : "people are"} in it, but can't be emailed (no permission or unsubscribed).`}
        </Blocker>
      );
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {blocker}
      {editable ? (
        <div className="grid gap-4 @md/main:grid-cols-2">
          <TextField id="b-name" label="Name (only you see this)" value={name} onChange={setName} />
          <Choice id="b-tpl" label="Email to send" value={templateId} onChange={setTemplateId} options={opts(props.templates, "Choose an email")} />
          <Choice id="b-seg" label="Who gets it" value={segmentId} onChange={setSegmentId} options={opts(props.segments, "Choose who gets it")} />
          <TextField id="b-subject" label="Different subject line (optional)" value={subject} onChange={setSubject} hint="Leave empty to use the email's subject." />
          {props.campaigns.length ? <Choice id="b-camp" label="Campaign (optional)" value={campaignId} onChange={setCampaignId} options={opts(props.campaigns, "None")} /> : null}
        </div>
      ) : null}
      <ErrorList errors={a.errors} />
      <Row>
        {editable ? (
          <>
            <Button variant="secondary" className={TAP} disabled={!changed} loading={a.busy === "save"} onClick={() => a.run("save", async () => { await save(); done("Saved."); })}>Save changes</Button>
            {!changed ? <span className="text-xs text-muted" aria-live="polite">All changes saved</span> : null}
          </>
        ) : null}
        {editable || b.status === "scheduled" ? (
          <Button variant="secondary" icon="send" className={TAP} loading={a.busy === "test"} onClick={() => a.run("test", async () => {
            if (editable && changed) await save();
            const r = await api<{ to: string }>(slug, `broadcasts/${b.id}/test`, "POST");
            toast(`Test sent to ${r.to}.`, { tone: "success" });
          })}>Send test to me</Button>
        ) : null}
        {b.status === "scheduled" && props.canSend ? <Button variant="secondary" className={TAP} loading={a.busy === "unsched"} onClick={() => a.run("unsched", async () => { await api(slug, `broadcasts/${b.id}/cancel`, "POST"); await statusChanged(); })}>Cancel schedule</Button> : null}
        {b.status === "sending" && props.canSend ? <Button variant="danger" className={TAP} onClick={() => setConfirm("stop")}>Stop sending</Button> : null}
        {editable || b.status === "cancelled" ? <Button variant="ghost" icon="trash-2" className={TAP} onClick={() => setConfirm("delete")}>Delete</Button> : null}
      </Row>
      {editable && props.canSend ? (
        <section className="flex flex-col gap-4 rounded-lg bg-surface p-5 shadow-card" aria-label="Send">
          <div className="flex flex-col gap-2 @sm/main:flex-row @sm/main:items-center @sm/main:gap-3">
            <Button icon="send" className={TAP} disabled={!canSendNow || !!a.busy} loading={a.busy === "send" || a.busy === "count"} aria-describedby={sendReason ? "b-send-reason" : undefined} onClick={() => a.run("count", async () => {
              const r = await api<{ estimate: Estimate | null }>(slug, `broadcasts/${b.id}/estimate`, "GET");
              setFresh(r.estimate); setConfirm("send");
            })}>Send now</Button>
            {sendReason ? <p id="b-send-reason" className="text-sm text-muted">{sendReason}</p>
              : <p className="text-sm text-muted">Goes to {estimate!.willSend} {estimate!.willSend === 1 ? "person" : "people"} right away.</p>}
          </div>
          <div className="flex flex-col gap-2 border-t border-border pt-4 @sm/main:flex-row @sm/main:items-end @sm/main:gap-3">
            <div className="min-w-0 flex-1">
              <DateTimeField id="b-at" label="Or send later" value={at} onChange={setAt} hint={scheduleReason ? undefined : "Pick a time at least a few minutes from now."} />
            </div>
            <Button variant="secondary" icon="calendar" className={TAP} loading={a.busy === "sched"} disabled={!canSchedule || !at}
              aria-describedby={scheduleReason ? "b-sched-reason" : undefined} onClick={() => a.run("sched", async () => {
                await api(slug, `broadcasts/${b.id}/send`, "POST", { at: new Date(at).toISOString() });
                await statusChanged();
              })}>Schedule</Button>
          </div>
          {scheduleReason ? <p id="b-sched-reason" className="-mt-2 text-sm text-muted">{scheduleReason}</p> : null}
        </section>
      ) : null}
      {editable && !props.canSend ? <p className="text-sm text-muted">An admin sends or schedules broadcasts. Save it and let them know it's ready.</p> : null}

      <ConfirmDialog open={confirm === "send"} onClose={() => setConfirm(null)} title="Send this email now?" confirmLabel="Send now"
        description={sendSummary(fresh ?? estimate)}
        onConfirm={async () => { setConfirm(null); await a.run("send", async () => { await api(slug, `broadcasts/${b.id}/send`, "POST", {}); await statusChanged(); }); }} />
      <ConfirmDialog open={confirm === "stop"} onClose={() => setConfirm(null)} tone="danger" title="Stop sending?" description="People who haven't received it yet won't get it." confirmLabel="Stop"
        onConfirm={async () => { setConfirm(null); await a.run("stop", async () => { await api(slug, `broadcasts/${b.id}/cancel`, "POST"); await statusChanged(); }); }} />
      <ConfirmDialog open={confirm === "delete"} onClose={() => setConfirm(null)} tone="danger" title="Delete this broadcast?" confirmLabel="Delete"
        onConfirm={async () => { setConfirm(null); await a.run("del", async () => { await api(slug, `broadcasts/${b.id}`, "DELETE"); router.push(props.listHref); router.refresh(); }); }} />
    </div>
  );
}

/* ───────── sequences ───────── */

export function NewSequenceButton({ slug, baseHref }: { slug: string; baseHref: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const a = useAction();
  return (
    <>
      <Button icon="plus" className={TAP} onClick={() => setOpen(true)}>New sequence</Button>
      <Modal open={open} onClose={() => setOpen(false)} title="New sequence"
        footer={<Row className="justify-end"><Button variant="secondary" className={TAP} onClick={() => setOpen(false)}>Cancel</Button>
          <Button className={TAP} loading={a.busy === "c"} onClick={() => a.run("c", async () => {
            const r = await api<{ sequence: { id: string } }>(slug, "sequences", "POST", { name });
            setOpen(false);
            router.push(`${baseHref}/${r.sequence.id}`);
          })}>Create</Button></Row>}>
        <div className="flex flex-col gap-4">
          <TextField id="ns-name" label="Name" value={name} onChange={setName} placeholder="e.g. Welcome new enquiries" />
          <ErrorList errors={a.errors} />
        </div>
      </Modal>
    </>
  );
}

type TriggerType = "form" | "segment_join" | "crm_stage" | "manual";

/** The wait, said in full: the first email counts from when someone starts, later ones from the email before. */
function waitText(i: number, days: number, hours: number): string {
  const parts = [days ? `${days} ${days === 1 ? "day" : "days"}` : "", hours ? `${hours} ${hours === 1 ? "hour" : "hours"}` : ""].filter(Boolean).join(" and ");
  if (!parts) return i === 0 ? "Goes out right away when someone starts." : "Goes out right after the email before it.";
  return i === 0 ? `Goes out ${parts} after someone starts.` : `Goes out ${parts} after the email before it.`;
}
interface StepDraft { id?: string; templateId: string; days: number; hours: number }

export interface SequenceData {
  id: string; name: string; status: string; campaignId: string | null; exitOn: string[];
  trigger: { type: TriggerType; formId?: string; segmentId?: string; stage?: string };
  steps: Array<{ id: string; delayMinutes: number; templateId: string }>;
}

export function SequenceEditor(props: { slug: string; sequence: SequenceData; templates: Opt[]; forms: Opt[]; listSegments: Opt[]; canSend: boolean; listHref: string; problems: string[]; addressMissing: boolean }) {
  const { slug, sequence: s } = props;
  const router = useRouter();
  const [name, setName] = useState(s.name);
  const [type, setType] = useState<TriggerType>(s.trigger.type);
  const [formId, setFormId] = useState(s.trigger.formId ?? props.forms[0]?.id ?? "");
  const [segmentId, setSegmentId] = useState(s.trigger.segmentId ?? props.listSegments[0]?.id ?? "");
  const [stage, setStage] = useState(s.trigger.stage ?? "");
  const [dealWon, setDealWon] = useState(s.exitOn.includes("deal_won"));
  const [steps, setSteps] = useState<StepDraft[]>(s.steps.map((p) => ({ id: p.id, templateId: p.templateId, ...fromMinutes(p.delayMinutes) })));
  const [emails, setEmails] = useState("");
  const [confirm, setConfirm] = useState(false);
  const a = useAction();
  const active = s.status === "active";
  const trigger = type === "form" ? { type, formId } : type === "segment_join" ? { type, segmentId } : type === "crm_stage" ? { type, stage } : { type };
  const save = () => api(slug, `sequences/${s.id}`, "PATCH", {
    name, trigger, exitOn: dealWon ? ["unsubscribed", "deal_won"] : ["unsubscribed"],
    steps: steps.map((p) => ({ id: p.id, templateId: p.templateId, delayMinutes: toMinutes(p.days, p.hours) })),
  });
  const setStep = (i: number, patch: Partial<StepDraft>) => setSteps((l) => l.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  const num = (v: string) => Math.max(0, Math.min(365, Math.floor(Number(v) || 0)));

  return (
    <div className="flex flex-col gap-5">
      {props.addressMissing && !active ? <AddressBanner slug={slug} canEdit={props.canSend} /> : null}
      <TextField id="s-name" label="Name" value={name} onChange={setName} />
      <div className="grid gap-4 @md/main:grid-cols-2">
        <Choice id="s-trigger" label="Starts when" value={type} onChange={(v) => setType(v as TriggerType)} options={[
          { value: "form", label: "Someone fills in a form" }, { value: "segment_join", label: "Someone is added to a list" },
          { value: "crm_stage", label: "A deal reaches a sales stage" }, { value: "manual", label: "I add people myself" },
        ]} />
        {type === "form" ? <Choice id="s-form" label="Form" value={formId} onChange={setFormId} options={opts(props.forms, props.forms.length ? undefined : "No forms yet: add one on your website")} /> : null}
        {type === "segment_join" ? <Choice id="s-seg" label="List" value={segmentId} onChange={setSegmentId} options={opts(props.listSegments, props.listSegments.length ? undefined : "No lists yet: create one under Audience")} /> : null}
        {type === "crm_stage" ? <TextField id="s-stage" label="Stage name" value={stage} onChange={setStage} placeholder="Proposal" /> : null}
      </div>

      <div className="flex flex-col gap-3">
        <h2 className="font-display text-xl font-medium text-fg">Emails</h2>
        {steps.length === 0 ? <p className="text-sm text-muted">Add the first email. It can go out right away or after a wait.</p> : null}
        <ol className="flex flex-col gap-3">
          {steps.map((p, i) => (
            <li key={p.id ?? `new-${i}`} className="flex flex-col gap-3 rounded-[16px] bg-subtle p-4" data-testid="sequence-step">
              <div className="-my-1 flex items-center justify-between gap-2">
                <span className="text-base font-semibold text-fg">Email {i + 1}</span>
                <Button variant="ghost" size="sm" icon="trash-2" aria-label={`Remove email ${i + 1}`} className={`${ICON_TAP} -mr-2`} onClick={() => setSteps(steps.filter((_, j) => j !== i))} />
              </div>
              <div className="grid grid-cols-2 gap-3 @md/main:grid-cols-[minmax(0,1fr)_7rem_7rem]">
                <div className="col-span-2 @md/main:col-span-1">
                  <Choice id={`st-${i}-tpl`} label="Email to send" value={p.templateId} onChange={(v) => setStep(i, { templateId: v })} options={opts(props.templates, "Choose an email")} />
                </div>
                <NumberField id={`st-${i}-d`} label="Days to wait" min={0} max={365} value={p.days} onChange={(v) => setStep(i, { days: num(v) })} />
                <NumberField id={`st-${i}-h`} label="Hours to wait" min={0} max={23} value={p.hours} onChange={(v) => setStep(i, { hours: Math.min(23, num(v)) })} />
              </div>
              <p className="text-xs text-muted">{waitText(i, p.days, p.hours)}</p>
            </li>
          ))}
        </ol>
        <div>
          <Button variant="secondary" icon="plus" className={TAP} disabled={!props.templates.length}
            onClick={() => setSteps([...steps, { templateId: props.templates[0]?.id ?? "", days: steps.length ? 2 : 0, hours: 0 }])}>Add email</Button>
          {!props.templates.length ? <p className="mt-1 text-xs text-muted">Create an email under Templates first.</p> : null}
        </div>
      </div>

      <div className="flex flex-col gap-2">
        <h2 className="font-display text-xl font-medium text-fg">Stops when</h2>
        <p className="text-sm text-muted">Someone unsubscribes (always).</p>
        {/* 44px tall row; the kit touch hit area keeps its vertical outset but not the 14px side outset, which poked past the column at 390 */}
        <Checkbox className="min-h-11 before:inset-x-0" checked={dealWon} onChange={(e) => setDealWon(e.target.checked)} label="They become a customer (a deal is won)" />
      </div>

      {props.problems.length && !active ? <p className="text-sm text-muted">To turn it on: {props.problems[0]}</p> : null}
      <ErrorList errors={a.errors} />
      <Row>
        <Button variant={active ? "primary" : "secondary"} className={TAP} loading={a.busy === "save"} onClick={() => a.run("save", async () => { await save(); toast("Saved.", { tone: "success" }); router.refresh(); })}>Save</Button>
        {props.canSend && !active ? <Button icon="send" className={TAP} loading={a.busy === "on"} onClick={() => a.run("on", async () => {
          await save();
          await api(slug, `sequences/${s.id}/activate`, "POST");
          toast("Sequence is on.", { tone: "success" });
          router.refresh();
        })}>Save and turn on</Button> : null}
        {active ? <Button variant="secondary" className={TAP} loading={a.busy === "off"} onClick={() => a.run("off", async () => { await api(slug, `sequences/${s.id}/pause`, "POST"); toast("Sequence is off."); router.refresh(); })}>Turn off</Button> : null}
        {!active ? <Button variant="ghost" icon="trash-2" className={TAP} onClick={() => setConfirm(true)}>Delete</Button> : null}
      </Row>
      {!props.canSend && !active ? <p className="text-sm text-muted">An admin turns sequences on.</p> : null}

      {active && props.canSend ? (
        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <TextField id="s-enroll" label="Add people now" value={emails} onChange={setEmails} multiline rows={2} hint="Emails of people already in your audience. Only subscribed people get the emails." />
          <div>
            <Button variant="secondary" icon="user-plus" className={TAP} loading={a.busy === "enr"} onClick={() => a.run("enr", async () => {
              const r = await api<{ added: number; alreadyIn: number }>(slug, `sequences/${s.id}/enroll`, "POST", { emails });
              toast(`${r.added} added${r.alreadyIn ? `, ${r.alreadyIn} already in it` : ""}.`, { tone: "success" });
              setEmails("");
              router.refresh();
            })}>Add people</Button>
          </div>
        </div>
      ) : null}
      <ConfirmDialog open={confirm} onClose={() => setConfirm(false)} tone="danger" title="Delete this sequence?" confirmLabel="Delete"
        onConfirm={async () => { setConfirm(false); await a.run("del", async () => { await api(slug, `sequences/${s.id}`, "DELETE"); router.push(props.listHref); router.refresh(); }); }} />
    </div>
  );
}
