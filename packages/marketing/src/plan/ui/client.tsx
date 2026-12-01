"use client";
/**
 * Interactive pieces of the plan area. Thin clients of the module API (moduleFetch); after a change they refresh the
 * server-rendered page. Errors show inline; no alert().
 */
import { useMemo, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { moduleFetch } from "@one/core/client";
import { Badge, Button, Checkbox, ConfirmDialog, Field, Icon, Input, Modal, Textarea, controlClass, cn, toast } from "@one/ui";
import { AiUnavailable } from "../../shared/ai.tsx";

export const TAP = "max-lg:min-h-11";

type Opt = { value: string; label: string };

function useApi(slug: string) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function call<T = unknown>(path: string, method: string, payload?: unknown): Promise<T | null> {
    setBusy(true);
    setError(null);
    try {
      const out = await moduleFetch<T>(slug, "marketing", path, { method, body: payload === undefined ? undefined : JSON.stringify(payload) });
      router.refresh();
      return out;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong. Try again.");
      return null;
    } finally {
      setBusy(false);
    }
  }
  return { call, busy, error, setError, router };
}

function ErrorLine({ error }: { error: string | null }) {
  return error ? <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-sm text-danger">{error}</p> : null;
}

/** Native select: 40px, 44px below lg, custom chevron (controlClass carries no height; matches kit Select). */
export function NativeSelect({ id, value, onChange, options, name, ...rest }: { id?: string; name?: string; value: string; onChange: (v: string) => void; options: Opt[]; "aria-label"?: string }) {
  return (
    <div className="relative">
      <select id={id} name={name} value={value} onChange={(e) => onChange(e.target.value)} className={cn(controlClass, "block h-10 cursor-pointer appearance-none pr-10 max-lg:h-11")} {...rest}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
      <Icon name="chevron-down" size={16} className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-faint" />
    </div>
  );
}

function FormModal({ open, onClose, title, onSubmit, busy, error, submitLabel, children }: { open: boolean; onClose: () => void; title: string; onSubmit: () => void; busy: boolean; error: string | null; submitLabel: string; children: ReactNode }) {
  const formId = useRef(`f${Math.random().toString(36).slice(2)}`).current;
  return (
    <Modal open={open} onClose={onClose} title={title}
      footer={<>
        <Button variant="secondary" className={TAP} onClick={onClose}>Cancel</Button>
        <Button type="submit" form={formId} className={TAP} loading={busy}>{submitLabel}</Button>
      </>}>
      <form id={formId} className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); onSubmit(); }} noValidate>
        {children}
        <ErrorLine error={error} />
      </form>
    </Modal>
  );
}

/** A value people paste elsewhere (tracking link), shown in full with a Copy button. */
export function CopyValue({ value, label, testId }: { value: string; label: string; testId?: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toast("Copied", { tone: "success" });
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast("Could not copy. Select the text and copy it yourself.", { tone: "danger" });
    }
  }
  return (
    <div className="flex min-w-0 flex-col gap-2 @sm/main:flex-row @sm/main:items-center">
      <span className="min-w-0 flex-1 select-all break-all rounded-md bg-subtle px-3 py-2.5 font-mono text-xs text-fg" data-testid={testId}>{value}</span>
      <Button variant="secondary" icon={copied ? "check" : "copy"} className="min-h-11" onClick={copy} aria-label={label}>{copied ? "Copied" : "Copy"}</Button>
    </div>
  );
}

/* ───────────── goals ───────────── */

export function GoalButton({ slug, planHref, goal, label = "Set a goal", variant = "primary" }: {
  slug: string; planHref: string; label?: string; variant?: "primary" | "secondary";
  goal?: { id: string; title: string; goal: string; periodStart: string | null; periodEnd: string | null; status: string };
}) {
  const api = useApi(slug);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState(goal?.title ?? "");
  const [text, setText] = useState(goal?.goal ?? "");
  const [start, setStart] = useState(goal?.periodStart ?? "");
  const [end, setEnd] = useState(goal?.periodEnd ?? "");
  async function save() {
    const payload = { title, goal: text, periodStart: start || null, periodEnd: end || null };
    if (goal) {
      if (await api.call(`plan/goals/${goal.id}`, "PATCH", payload)) setOpen(false);
      return;
    }
    const r = await api.call<{ id: string }>("plan/goals", "POST", payload);
    if (r) {
      setOpen(false);
      api.router.push(`${planHref}/${r.id}`);
    }
  }
  return (
    <>
      <Button variant={variant} icon={goal ? "pencil" : "target"} className={TAP} onClick={() => setOpen(true)}>{goal ? "Edit goal" : label}</Button>
      <FormModal open={open} onClose={() => setOpen(false)} title={goal ? "Edit goal" : "Set a goal"} onSubmit={save} busy={api.busy} error={api.error} submitLabel={goal ? "Save" : "Create goal"}>
        <Field label="Name" htmlFor="goal-title" hint="For example: More quote requests this quarter">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} className={TAP} maxLength={120} autoFocus />
        </Field>
        <Field label="What does success look like?" htmlFor="goal-text">
          <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={1000} />
        </Field>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="From (optional)" htmlFor="goal-start"><Input type="date" value={start} onChange={(e) => setStart(e.target.value)} className={TAP} /></Field>
          <Field label="To (optional)" htmlFor="goal-end"><Input type="date" value={end} onChange={(e) => setEnd(e.target.value)} className={TAP} /></Field>
        </div>
      </FormModal>
    </>
  );
}

export function ArchiveGoalButton({ slug, goalId, archived }: { slug: string; goalId: string; archived: boolean }) {
  const api = useApi(slug);
  return (
    <Button variant="ghost" icon="archive" className={TAP} loading={api.busy}
      onClick={async () => { if (await api.call(`plan/goals/${goalId}`, "PATCH", { status: archived ? "active" : "archived" })) toast(archived ? "Goal restored" : "Goal archived", { tone: "success" }); }}>
      {archived ? "Restore" : "Archive"}
    </Button>
  );
}

/* ───────────── tests (hypotheses) ───────────── */

export interface HypothesisOptions {
  metrics: { key: string; label: string; rate: boolean }[];
  scopes: { key: string; label: string }[];
  scopeItems: Record<string, Opt[]>;
}

type HypothesisDraft = { id?: string; statement: string; metricKey: string; scopeType: string; scopeIds: string[]; baseline: number | null; target: number | null };

export function HypothesisButton({ slug, goalId, options, existing, primary }: { slug: string; goalId: string; options: HypothesisOptions; existing?: HypothesisDraft; primary?: boolean }) {
  const api = useApi(slug);
  const [open, setOpen] = useState(false);
  const [statement, setStatement] = useState(existing?.statement ?? "");
  const [metricKey, setMetricKey] = useState(existing?.metricKey ?? "form_conversion_rate");
  const [scopeType, setScopeType] = useState(existing?.scopeType ?? "campaign");
  const [scopeIds, setScopeIds] = useState<string[]>(existing?.scopeIds ?? []);
  const [baseline, setBaseline] = useState(existing?.baseline == null ? "" : String(existing.baseline));
  const [target, setTarget] = useState(existing?.target == null ? "" : String(existing.target));
  const rate = options.metrics.find((m) => m.key === metricKey)?.rate ?? false;
  const items = options.scopeItems[scopeType] ?? [];
  async function save() {
    const payload = { strategyId: existing ? undefined : goalId, statement, metricKey, scopeType, scopeIds, baseline: baseline === "" ? null : baseline, target: target === "" ? null : target };
    const r = existing ? await api.call(`plan/hypotheses/${existing.id}`, "PATCH", payload) : await api.call("plan/hypotheses", "POST", payload);
    if (r) {
      setOpen(false);
      if (!existing) { setStatement(""); setBaseline(""); setTarget(""); setScopeIds([]); }
      toast(existing ? "Test saved" : "Test added", { tone: "success" });
    }
  }
  return (
    <>
      <Button variant={existing ? "ghost" : primary ? "primary" : "secondary"} size={existing ? "sm" : "md"} icon={existing ? "pencil" : "flask-conical"} className={TAP} onClick={() => setOpen(true)}>
        {existing ? "Edit" : "Add a test"}
      </Button>
      <FormModal open={open} onClose={() => setOpen(false)} title={existing ? "Edit test" : "Add a test"} onSubmit={save} busy={api.busy} error={api.error} submitLabel={existing ? "Save" : "Add test"}>
        <Field label="What do you expect to happen?" htmlFor="h-statement" hint="For example: A landing page with a quote form converts at least 5% of visitors">
          <Textarea value={statement} onChange={(e) => setStatement(e.target.value)} rows={2} maxLength={300} />
        </Field>
        <Field label="Number to watch" htmlFor="h-metric">
          <NativeSelect value={metricKey} onChange={setMetricKey} options={options.metrics.map((m) => ({ value: m.key, label: m.label }))} />
        </Field>
        {metricKey !== "custom" ? (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1.5 text-sm font-medium text-fg">Measure it on</legend>
            <NativeSelect aria-label="Measure it on" value={scopeType} onChange={(v) => { setScopeType(v); setScopeIds([]); }} options={options.scopes.map((s) => ({ value: s.key, label: s.label }))} />
            <div className="max-h-44 overflow-y-auto rounded-[12px] bg-subtle p-1">
              {items.length === 0 ? (
                <p className="px-2 py-2 text-xs text-muted">{scopeType === "campaign" ? "Nothing picked: the campaigns you link to this test are measured." : "Nothing here yet: everything of this kind will be measured."}</p>
              ) : items.map((it) => (
                <Checkbox key={it.value} className="flex min-h-11 w-full rounded-md px-2 hover:bg-surface lg:min-h-9 [&>span:last-child]:min-w-0" checked={scopeIds.includes(it.value)}
                  onChange={(e) => setScopeIds((ids) => (e.target.checked ? [...ids, it.value] : ids.filter((x) => x !== it.value)))}
                  label={<span className="block truncate">{it.label}</span>} />
              ))}
            </div>
            <p className="text-xs text-muted">{scopeIds.length ? `${scopeIds.length} picked.` : scopeType === "campaign" ? "Leave empty to measure the campaigns linked to this test." : "Leave empty to measure all of them."}</p>
          </fieldset>
        ) : null}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label={`Starting value${rate ? " (%)" : ""}`} htmlFor="h-baseline" hint="Optional">
            <Input inputMode="decimal" value={baseline} onChange={(e) => setBaseline(e.target.value)} className={TAP} />
          </Field>
          <Field label={`Target${rate ? " (%)" : ""}`} htmlFor="h-target">
            <Input inputMode="decimal" value={target} onChange={(e) => setTarget(e.target.value)} className={TAP} />
          </Field>
        </div>
      </FormModal>
    </>
  );
}

const SUGGESTION_TEXT: Record<string, string> = {
  validated: "Suggestion: it worked. The target was reached with enough data.",
  invalidated: "Suggestion: it did not work. Enough time and data, target not reached.",
  keep_running: "Suggestion: keep it running. Not enough data yet to be sure.",
};

export function HypothesisActions({ slug, h }: { slug: string; h: { id: string; status: string; metricKey: string; suggestion: string; current: number | null } }) {
  const api = useApi(slug);
  const [deciding, setDeciding] = useState(false);
  const [outcome, setOutcome] = useState<"validated" | "invalidated">(h.suggestion === "invalidated" ? "invalidated" : "validated");
  const [note, setNote] = useState("");
  const [valueOpen, setValueOpen] = useState(false);
  const [value, setValue] = useState(h.current == null ? "" : String(h.current));
  const canDecide = h.status === "running" || h.status === "paused";
  return (
    <div className="flex flex-wrap items-center gap-2">
      {h.status === "proposed" ? <Button size="sm" variant="secondary" icon="zap" className={TAP} loading={api.busy} onClick={() => api.call(`plan/hypotheses/${h.id}/start`, "POST")}>Start</Button> : null}
      {h.status === "running" ? <Button size="sm" variant="secondary" className={TAP} loading={api.busy} onClick={() => api.call(`plan/hypotheses/${h.id}/pause`, "POST")}>Pause</Button> : null}
      {h.status === "paused" ? <Button size="sm" variant="secondary" className={TAP} loading={api.busy} onClick={() => api.call(`plan/hypotheses/${h.id}/start`, "POST")}>Resume</Button> : null}
      {h.status === "validated" || h.status === "invalidated" ? <Button size="sm" variant="ghost" className={TAP} loading={api.busy} onClick={() => api.call(`plan/hypotheses/${h.id}/start`, "POST")}>Run again</Button> : null}
      {h.metricKey === "custom" && canDecide ? <Button size="sm" variant="ghost" className={TAP} onClick={() => setValueOpen(true)}>Update value</Button> : null}
      {canDecide ? (
        <>
          <Button size="sm" variant="secondary" icon="check" className={TAP} onClick={() => setDeciding(true)}>Decide</Button>
          {h.suggestion !== "keep_running" ? <Badge tone={h.suggestion === "validated" ? "success" : "warning"}>{h.suggestion === "validated" ? "Looks like it worked" : "Looks like it didn't work"}</Badge> : null}
        </>
      ) : null}
      {!deciding && api.error ? <ErrorLine error={api.error} /> : null}
      <FormModal open={deciding} onClose={() => setDeciding(false)} title="Decide this test" submitLabel="Save decision" busy={api.busy} error={api.error}
        onSubmit={async () => { if (await api.call(`plan/hypotheses/${h.id}/decide`, "POST", { outcome, note })) { setDeciding(false); toast("Decision saved", { tone: "success" }); } }}>
        <p className="text-sm text-muted">{SUGGESTION_TEXT[h.suggestion] ?? SUGGESTION_TEXT.keep_running} You decide.</p>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1.5 text-sm font-medium text-fg">Did it work?</legend>
          {(["validated", "invalidated"] as const).map((o) => (
            <label key={o} className="flex min-h-11 cursor-pointer items-center gap-2 pr-2 text-sm lg:min-h-9">
              <input type="radio" className="h-[18px] w-[18px] shrink-0 cursor-pointer accent-ink" name={`outcome-${h.id}`} checked={outcome === o} onChange={() => setOutcome(o)} />
              {o === "validated" ? "Yes, it worked" : "No, it didn't work"}
            </label>
          ))}
        </fieldset>
        <Field label="What did you learn?" htmlFor={`note-${h.id}`} hint="Required. A sentence is enough.">
          <Textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} maxLength={2000} />
        </Field>
      </FormModal>
      <FormModal open={valueOpen} onClose={() => setValueOpen(false)} title="Update the current value" submitLabel="Save" busy={api.busy} error={api.error}
        onSubmit={async () => { if (await api.call(`plan/hypotheses/${h.id}`, "PATCH", { current: value === "" ? null : value })) setValueOpen(false); }}>
        <Field label="Current value" htmlFor={`cur-${h.id}`}><Input inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} className={TAP} /></Field>
      </FormModal>
    </div>
  );
}

/* ───────────── campaigns ───────────── */

export interface CampaignOptions { goals: Opt[]; hypotheses: (Opt & { goalId: string })[]; channels: Opt[] }
type CampaignDraft = { id: string; name: string; strategyId: string | null; hypothesisId: string | null; startsAt: string | null; endsAt: string | null; channels: string[] };

export function CampaignButton({ slug, campaignsHref, options, existing, defaults, variant, label = "New campaign" }: {
  slug: string; campaignsHref: string; options: CampaignOptions; existing?: CampaignDraft; defaults?: { strategyId?: string; hypothesisId?: string }; variant?: "primary" | "secondary"; label?: string;
}) {
  const api = useApi(slug);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(existing?.name ?? "");
  const [goal, setGoal] = useState(existing?.strategyId ?? defaults?.strategyId ?? "");
  const [hyp, setHyp] = useState(existing?.hypothesisId ?? defaults?.hypothesisId ?? "");
  const [start, setStart] = useState(existing?.startsAt?.slice(0, 10) ?? "");
  const [end, setEnd] = useState(existing?.endsAt?.slice(0, 10) ?? "");
  const [channels, setChannels] = useState<string[]>(existing?.channels ?? []);
  const hyps = useMemo(() => options.hypotheses.filter((h) => !goal || h.goalId === goal), [options.hypotheses, goal]);
  async function save() {
    const payload = { name, strategyId: goal || null, hypothesisId: hyp || null, startsAt: start || null, endsAt: end || null, channels };
    if (existing) {
      if (await api.call(`campaigns/${existing.id}`, "PATCH", payload)) setOpen(false);
      return;
    }
    const r = await api.call<{ id: string }>("campaigns", "POST", payload);
    if (r) {
      setOpen(false);
      api.router.push(`${campaignsHref}/${r.id}`);
    }
  }
  return (
    <>
      <Button variant={variant ?? (existing ? "secondary" : "primary")} icon={existing ? "pencil" : "plus"} className={TAP} onClick={() => setOpen(true)}>{existing ? "Edit" : label}</Button>
      <FormModal open={open} onClose={() => setOpen(false)} title={existing ? "Edit campaign" : "New campaign"} onSubmit={save} busy={api.busy} error={api.error} submitLabel={existing ? "Save" : "Create campaign"}>
        <Field label="Name" htmlFor="c-name" hint="Links in your emails and pages get tagged with it, so results show up here.">
          <Input value={name} onChange={(e) => setName(e.target.value)} className={TAP} maxLength={120} autoFocus />
        </Field>
        <Field label="Goal" htmlFor="c-goal">
          <NativeSelect value={goal} onChange={(v) => { setGoal(v); if (v && hyp && !options.hypotheses.some((h) => h.value === hyp && h.goalId === v)) setHyp(""); }} options={[{ value: "", label: "No goal" }, ...options.goals]} />
        </Field>
        <Field label="Test it is for" htmlFor="c-hyp" hint="Optional. Its results count toward this test.">
          <NativeSelect value={hyp} onChange={setHyp} options={[{ value: "", label: "No test" }, ...hyps]} />
        </Field>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Starts (optional)" htmlFor="c-start"><Input type="date" value={start} onChange={(e) => setStart(e.target.value)} className={TAP} /></Field>
          <Field label="Ends (optional)" htmlFor="c-end"><Input type="date" value={end} onChange={(e) => setEnd(e.target.value)} className={TAP} /></Field>
        </div>
        <fieldset>
          <legend className="mb-1.5 text-sm font-medium text-fg">Channels</legend>
          <div className="flex flex-wrap gap-2">
            {options.channels.map((c) => (
              <Checkbox key={c.value} className="min-h-11 pr-2 lg:min-h-9" checked={channels.includes(c.value)}
                onChange={(e) => setChannels((cs) => (e.target.checked ? [...cs, c.value] : cs.filter((x) => x !== c.value)))} label={c.label} />
            ))}
          </div>
        </fieldset>
      </FormModal>
    </>
  );
}

/** `confirm`: state changes that stop a running campaign ask first. Running campaigns have no primary status action
 *  (Edit is the primary there; see pages.tsx). */
const STATUS_ACTIONS: Record<string, { to: string; label: string; primary?: boolean; confirm?: { title: string; text: string } }[]> = {
  draft: [{ to: "active", label: "Start campaign", primary: true }, { to: "archived", label: "Archive" }],
  active: [
    { to: "completed", label: "Mark finished", confirm: { title: "Mark this campaign finished?", text: "It stops counting as running. You can reopen it later." } },
    { to: "draft", label: "Back to draft", confirm: { title: "Move this campaign back to draft?", text: "It stops counting as running until you start it again." } },
  ],
  completed: [{ to: "active", label: "Reopen" }, { to: "archived", label: "Archive" }],
  archived: [{ to: "draft", label: "Restore" }],
};

export function CampaignStatusButtons({ slug, campaignId, status }: { slug: string; campaignId: string; status: string }) {
  const api = useApi(slug);
  const [asking, setAsking] = useState<string | null>(null);
  const actions = STATUS_ACTIONS[status] ?? [];
  const pending = actions.find((a) => a.to === asking);
  const DONE: Record<string, string> = { active: "Campaign started", completed: "Campaign finished", draft: "Campaign moved to draft", archived: "Campaign archived" };
  async function go(to: string) {
    if (await api.call(`campaigns/${campaignId}`, "PATCH", { status: to })) {
      setAsking(null);
      toast(DONE[to] ?? "Campaign updated", { tone: "success" });
    }
  }
  return (
    <>
      {actions.map((a) => (
        <Button key={a.to} variant={a.primary ? "primary" : "secondary"} className={TAP} loading={api.busy && !pending}
          onClick={() => (a.confirm ? setAsking(a.to) : void go(a.to))}>
          {a.label}
        </Button>
      ))}
      {pending?.confirm ? (
        <ConfirmDialog open onClose={() => { setAsking(null); api.setError(null); }} title={pending.confirm.title}
          description={<>{pending.confirm.text}{api.error ? <span className="mt-2 block text-danger">{api.error}</span> : null}</>}
          confirmLabel={pending.label} onConfirm={() => go(pending.to)} />
      ) : null}
      {api.error && !pending ? <ErrorLine error={api.error} /> : null}
    </>
  );
}

/* ───────────── creative ───────────── */

export interface AssetLite { id: string; kind: string; title: string; status: string; source: string; body: { headline: string; primary: string; cta: string; notes: string; imageUrl?: string; alt?: string } }

const KIND_OPTIONS: Opt[] = [
  { value: "copy", label: "Copy (headline and text)" },
  { value: "ad", label: "Ad" },
  { value: "email_snippet", label: "Email snippet" },
  { value: "image", label: "Image" },
];

export function AssetButton({ slug, campaignId, existing, primary }: { slug: string; campaignId: string; existing?: AssetLite; primary?: boolean }) {
  const api = useApi(slug);
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState(existing?.kind ?? "copy");
  const [title, setTitle] = useState(existing?.title ?? "");
  const [headline, setHeadline] = useState(existing?.body.headline ?? "");
  const [primaryText, setPrimaryText] = useState(existing?.body.primary ?? "");
  const [cta, setCta] = useState(existing?.body.cta ?? "");
  const [notes, setNotes] = useState(existing?.body.notes ?? "");
  const [alt, setAlt] = useState(existing?.body.alt ?? "");
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const isImage = kind === "image";

  async function save() {
    const body = { headline, primary: primaryText, cta, notes, alt };
    if (existing) {
      if (await api.call(`campaigns/${campaignId}/assets/${existing.id}`, "PATCH", { title, body })) setOpen(false);
      return;
    }
    if (isImage) {
      api.setError(null);
      if (!file) return api.setError("Choose an image to upload.");
      if (file.size > 4 * 1024 * 1024) return api.setError("Images can be at most 4 MB.");
      const fd = new FormData();
      fd.set("file", file);
      fd.set("title", title || file.name);
      fd.set("notes", notes);
      fd.set("alt", alt);
      setUploading(true);
      try {
        const res = await fetch(`/api/w/${encodeURIComponent(slug)}/marketing/campaigns/${campaignId}/assets/upload`, { method: "POST", body: fd });
        const out = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) return api.setError(out.error ?? "Upload failed. Try again.");
        setOpen(false);
        setFile(null);
        setTitle("");
        toast("Image saved", { tone: "success" });
        api.router.refresh();
      } finally {
        setUploading(false);
      }
      return;
    }
    if (await api.call(`campaigns/${campaignId}/assets`, "POST", { kind, title, body })) {
      setOpen(false);
      setTitle(""); setHeadline(""); setPrimaryText(""); setCta(""); setNotes("");
      toast("Creative saved", { tone: "success" });
    }
  }
  return (
    <>
      <Button variant={existing ? "ghost" : primary ? "primary" : "secondary"} size={existing ? "sm" : "md"} icon={existing ? "pencil" : "plus"} className={TAP} onClick={() => setOpen(true)}>
        {existing ? "Edit" : "Add creative"}
      </Button>
      <FormModal open={open} onClose={() => setOpen(false)} title={existing ? "Edit creative" : "Add creative"} onSubmit={save} busy={api.busy || uploading} error={api.error} submitLabel="Save">
        {!existing ? (
          <Field label="Type" htmlFor="a-kind"><NativeSelect value={kind} onChange={setKind} options={KIND_OPTIONS} /></Field>
        ) : null}
        <Field label="Name" htmlFor="a-title"><Input value={title} onChange={(e) => setTitle(e.target.value)} className={TAP} maxLength={120} /></Field>
        {isImage ? (
          <>
            {!existing ? (
              <Field label="Image file" htmlFor="a-file" hint="PNG, JPG, WebP or GIF, up to 4 MB.">
                <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="text-sm file:mr-3 file:min-h-11 file:rounded-md file:border file:border-border file:bg-surface file:px-3 file:text-sm lg:file:min-h-9"
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
              </Field>
            ) : null}
            <Field label="Describe the image" htmlFor="a-alt" hint="Read aloud to people who can't see it."><Input value={alt} onChange={(e) => setAlt(e.target.value)} className={TAP} maxLength={300} /></Field>
          </>
        ) : (
          <>
            <Field label="Headline" htmlFor="a-headline"><Input value={headline} onChange={(e) => setHeadline(e.target.value)} className={TAP} maxLength={200} /></Field>
            <Field label="Main text" htmlFor="a-primary"><Textarea value={primaryText} onChange={(e) => setPrimaryText(e.target.value)} rows={4} maxLength={3000} /></Field>
            <Field label="Button text" htmlFor="a-cta"><Input value={cta} onChange={(e) => setCta(e.target.value)} className={TAP} maxLength={80} /></Field>
          </>
        )}
        <Field label="Notes" htmlFor="a-notes" hint="Optional"><Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} maxLength={2000} /></Field>
      </FormModal>
    </>
  );
}

export function ApproveAssetButton({ slug, campaignId, assetId, status }: { slug: string; campaignId: string; assetId: string; status: string }) {
  const api = useApi(slug);
  return (
    <Button size="sm" variant={status === "approved" ? "ghost" : "secondary"} icon={status === "approved" ? undefined : "check"} className={TAP} loading={api.busy}
      onClick={() => api.call(`campaigns/${campaignId}/assets/${assetId}`, "PATCH", { status: status === "approved" ? "draft" : "approved" })}>
      {status === "approved" ? "Back to draft" : "Approve"}
    </Button>
  );
}

export function GenerateVariants({ slug, campaignId, copyOn, adsOn, aiOff = "off" }: { slug: string; campaignId: string; copyOn: boolean; adsOn: boolean; aiOff?: "off" | "limit" }) {
  const api = useApi(slug);
  const [open, setOpen] = useState(false);
  const [feature, setFeature] = useState(copyOn ? "marketing.ai_copy" : "marketing.ai_ad_variants");
  const [brief, setBrief] = useState("");
  if (!copyOn && !adsOn) {
    return <AiUnavailable state={aiOff} what="Generate variants" slug={slug} extra="You can always write creative yourself with Add creative." />;
  }
  const opts = [...(copyOn ? [{ value: "marketing.ai_copy", label: "Copy ideas" }] : []), ...(adsOn ? [{ value: "marketing.ai_ad_variants", label: "Ad versions" }] : [])];
  return (
    <>
      <Button variant="secondary" icon="sparkles" className={TAP} onClick={() => setOpen(true)}>Generate variants</Button>
      <FormModal open={open} onClose={() => setOpen(false)} title="Generate variants" submitLabel="Generate 3" busy={api.busy} error={api.error}
        onSubmit={async () => { const r = await api.call<{ assets: unknown[] }>(`campaigns/${campaignId}/assets/generate`, "POST", { feature, brief, count: 3 }); if (r) { setOpen(false); toast(`${r.assets.length} drafts added`, { tone: "success", description: "Review and edit them before using." }); } }}>
        <Field label="What kind" htmlFor="g-feature"><NativeSelect value={feature} onChange={setFeature} options={opts} /></Field>
        <Field label="What is it for?" htmlFor="g-brief" hint="Who it's for, what you offer, what they should do."><Textarea value={brief} onChange={(e) => setBrief(e.target.value)} rows={3} maxLength={2000} /></Field>
      </FormModal>
    </>
  );
}

/* ───────────── calendar ───────────── */

export interface CalItem { id: string; title: string; channel: string; status: string; notes: string; day: string; time: string; campaignId: string | null; campaignName: string | null; assetId: string | null; assetTitle: string | null }
export interface CalendarProps {
  slug: string; view: "month" | "week"; days: string[]; monthKey: string | null; today: string; items: CalItem[];
  campaigns: Opt[]; assets: (Opt & { campaignId: string | null })[]; canEdit: boolean;
}

const CHANNEL_STYLE: Record<string, { label: string; cls: string; dot: string }> = {
  email: { label: "Email", cls: "bg-accent-soft hover:bg-accent-soft/70", dot: "bg-accent" },
  web: { label: "Website", cls: "bg-success-soft hover:bg-success-soft/70", dot: "bg-success" },
  social: { label: "Social", cls: "bg-warning-soft hover:bg-warning-soft/70", dot: "bg-warning" },
  ads: { label: "Ads", cls: "bg-danger-soft hover:bg-danger-soft/70", dot: "bg-danger" },
  other: { label: "Other", cls: "bg-subtle hover:bg-subtle/70", dot: "bg-faint" },
};
const CHANNEL_OPTS: Opt[] = Object.entries(CHANNEL_STYLE).map(([value, s]) => ({ value, label: s.label }));
const STATUS_LABEL: Record<string, string> = { planned: "Planned", ready: "Ready", done: "Done", skipped: "Skipped" };
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

const dayLabel = (ymd: string, opts: Intl.DateTimeFormatOptions) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", ...opts });

function ItemChip({ item, onOpen, draggable }: { item: CalItem; onOpen: () => void; draggable: boolean }) {
  const s = CHANNEL_STYLE[item.channel] ?? CHANNEL_STYLE.other!;
  const closed = item.status === "done" || item.status === "skipped";
  return (
    <button type="button" onClick={onOpen} draggable={draggable && !closed}
      onDragStart={(e) => e.dataTransfer.setData("text/plain", item.id)}
      title={`${item.time} ${item.title}`}
      className={cn("flex h-7 w-full min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap rounded-full px-2.5 text-left text-xs text-fg max-lg:h-11", s.cls, closed && "opacity-60")}
      aria-label={`${item.title}, ${s.label}, ${item.time}, ${STATUS_LABEL[item.status]}`}>
      <span aria-hidden="true" className={cn("h-1.5 w-1.5 shrink-0 rounded-full", s.dot)} />
      <span className="shrink-0 tabular-nums text-muted">{item.time}</span>
      <span className={cn("min-w-0 flex-1 truncate", item.status === "done" && "line-through")}>{item.title}</span>
    </button>
  );
}

export function CalendarBoard(p: CalendarProps) {
  const api = useApi(p.slug);
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const byDay = useMemo(() => {
    const m = new Map<string, CalItem[]>();
    for (const it of p.items) m.set(it.day, [...(m.get(it.day) ?? []), it]);
    return m;
  }, [p.items]);
  const open = p.items.find((i) => i.id === openId) ?? null;
  const agendaDays = p.view === "week" ? p.days : p.days.filter((d) => byDay.has(d) && (!p.monthKey || d.startsWith(p.monthKey)));

  async function drop(day: string, id: string) {
    const it = p.items.find((i) => i.id === id);
    if (!it || it.day === day) return;
    if (await api.call(`calendar/${id}/move`, "POST", { date: day })) toast("Moved", { tone: "success" });
  }

  return (
    <div>
      {api.error && !openId && !adding ? <div className="mb-3"><ErrorLine error={api.error} /></div> : null}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted" aria-label="Channel colours">
          {Object.entries(CHANNEL_STYLE).map(([k, s]) => (
            <span key={k} className="flex items-center gap-1.5"><span className={cn("h-2 w-2 rounded-full", s.dot)} />{s.label}</span>
          ))}
        </div>
        {p.canEdit ? <AddItemTrigger onClick={() => setAdding(p.today)} /> : null}
      </div>

      {/* Grid from lg up (cells below ~1024px are too narrow for readable titles) */}
      <div className="hidden @lg/main:block">
        <div className="grid grid-cols-7 gap-px overflow-hidden rounded-lg bg-border shadow-card">
          {WEEKDAYS.map((w) => <div key={w} className="bg-surface px-3 py-2.5 text-2xs font-semibold text-faint">{w}</div>)}
          {p.days.map((d) => {
            const outside = p.monthKey && !d.startsWith(p.monthKey);
            const list = byDay.get(d) ?? [];
            return (
              <div key={d} data-day={d} className={cn("group flex flex-col gap-1 bg-surface p-2", p.view === "week" ? "min-h-64" : "min-h-28", outside && "bg-subtle")}
                onDragOver={(e) => { if (p.canEdit) e.preventDefault(); }}
                onDrop={(e) => { e.preventDefault(); const id = e.dataTransfer.getData("text/plain"); if (id) void drop(d, id); }}>
                <div className="flex items-center justify-between">
                  <span className={cn("flex h-6 min-w-6 items-center justify-center rounded-full px-1 text-xs tabular-nums", d === p.today ? "bg-ink font-semibold text-ink-fg" : outside ? "text-faint" : "text-muted")}>
                    {p.view === "week" ? dayLabel(d, { month: "short", day: "numeric" }) : Number(d.slice(8))}
                  </span>
                  {p.canEdit ? (
                    <button type="button" onClick={() => setAdding(d)} title="Add to this day"
                      className="group/add -my-2.5 -mr-1.5 flex h-11 w-11 items-center justify-center rounded-full text-muted hover:text-fg focus-visible:text-fg"
                      aria-label={`Add item on ${dayLabel(d, { month: "long", day: "numeric" })}`}>
                      <span className="flex h-7 w-7 items-center justify-center rounded-full bg-subtle group-hover/add:bg-border"><Icon name="plus" size={14} /></span>
                    </button>
                  ) : null}
                </div>
                {list.map((it) => <ItemChip key={it.id} item={it} onOpen={() => setOpenId(it.id)} draggable={p.canEdit} />)}
              </div>
            );
          })}
        </div>
      </div>

      {/* Agenda list on phones and tablets */}
      <div className="flex flex-col gap-3 @lg/main:hidden">
        {agendaDays.length === 0 ? <p className="rounded-lg bg-subtle px-6 py-14 text-center text-sm text-muted">Nothing planned this month.</p> : null}
        {agendaDays.map((d) => (
          <section key={d} className="rounded-lg bg-surface shadow-card" data-day={d}>
            <header className="flex items-center justify-between border-b border-border py-1.5 pl-4 pr-2">
              <h3 className={cn("text-sm font-medium", d === p.today ? "text-accent" : "text-fg")}>{dayLabel(d, { weekday: "short", month: "short", day: "numeric" })}</h3>
              {p.canEdit ? <Button size="sm" variant="ghost" icon="plus" className="max-lg:min-h-11 max-lg:min-w-11" onClick={() => setAdding(d)} aria-label={`Add item on ${dayLabel(d, { month: "long", day: "numeric" })}`} /> : null}
            </header>
            <div className="flex flex-col gap-1.5 p-3">
              {(byDay.get(d) ?? []).map((it) => <ItemChip key={it.id} item={it} onOpen={() => setOpenId(it.id)} draggable={false} />)}
              {(byDay.get(d) ?? []).length === 0 ? <p className="px-1 text-xs text-faint">Nothing planned</p> : null}
            </div>
          </section>
        ))}
      </div>

      {adding ? <ItemForm key={`add-${adding}`} {...p} api={api} day={adding} onClose={() => setAdding(null)} /> : null}
      {open ? <ItemForm key={open.id} {...p} api={api} item={open} day={open.day} onClose={() => { setOpenId(null); api.setError(null); }} /> : null}
    </div>
  );
}

function AddItemTrigger({ onClick }: { onClick: () => void }) {
  return <div><Button icon="plus" className={TAP} onClick={onClick} data-testid="calendar-add">Add to calendar</Button></div>;
}

function ItemForm(p: CalendarProps & { api: ReturnType<typeof useApi>; item?: CalItem; day: string; onClose: () => void }) {
  const { api, item } = p;
  const [title, setTitle] = useState(item?.title ?? "");
  const [channel, setChannel] = useState(item?.channel ?? "email");
  const [date, setDate] = useState(item?.day ?? p.day);
  const [time, setTime] = useState(item?.time ?? "09:00");
  const [campaignId, setCampaignId] = useState(item?.campaignId ?? "");
  const [assetId, setAssetId] = useState(item?.assetId ?? "");
  const [notes, setNotes] = useState(item?.notes ?? "");
  const [status, setStatus] = useState(item?.status ?? "planned");
  const [moveTo, setMoveTo] = useState(item?.day ?? p.day);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const closed = item ? item.status === "done" || item.status === "skipped" : false;
  const assets = p.assets.filter((a) => !campaignId || a.campaignId === campaignId);

  async function save() {
    const payload = { title, channel, date, time, campaignId: campaignId || null, assetId: assetId || null, notes, status };
    const r = item ? await api.call(`calendar/${item.id}`, "PATCH", payload) : await api.call("calendar", "POST", payload);
    if (r) { p.onClose(); toast(item ? "Saved" : "Added to the calendar", { tone: "success" }); }
  }
  async function setItemStatus(s: string) {
    if (item && (await api.call(`calendar/${item.id}`, "PATCH", { status: s }))) { p.onClose(); toast(s === "done" ? "Marked done" : s === "skipped" ? "Skipped" : "Reopened", { tone: "success" }); }
  }
  async function move() {
    if (item && (await api.call(`calendar/${item.id}/move`, "POST", { date: moveTo }))) { p.onClose(); toast("Moved", { tone: "success" }); }
  }

  return (
    <>
      <FormModal open onClose={p.onClose} title={item ? "Calendar item" : "Add to calendar"} onSubmit={save} busy={api.busy} error={api.error} submitLabel={item ? "Save" : "Add"}>
        {item && p.canEdit ? (
          <div className="flex flex-col gap-3 rounded-[16px] bg-subtle p-4">
            {!closed ? (
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-0 flex-1 basis-40">
                  <Field label="Move to" htmlFor={`move-${item.id}`}><Input type="date" value={moveTo} onChange={(e) => setMoveTo(e.target.value)} className={TAP} /></Field>
                </div>
                <Button variant="secondary" className={TAP} onClick={move} disabled={!moveTo || moveTo === item.day}>Move</Button>
              </div>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {!closed ? <Button variant="secondary" icon="check" className={TAP} onClick={() => setItemStatus("done")}>Mark done</Button> : <Button variant="secondary" className={TAP} onClick={() => setItemStatus("planned")}>Reopen</Button>}
              {!closed ? <Button variant="ghost" className={TAP} onClick={() => setItemStatus("skipped")}>Skip</Button> : null}
              <Button variant="ghost" icon="trash-2" className={TAP} onClick={() => setConfirmDelete(true)}>Delete</Button>
            </div>
          </div>
        ) : null}
        <Field label="Title" htmlFor="k-title"><Input value={title} onChange={(e) => setTitle(e.target.value)} className={TAP} maxLength={160} autoFocus={!item} /></Field>
        <Field label="Channel" htmlFor="k-channel"><NativeSelect value={channel} onChange={setChannel} options={CHANNEL_OPTS} /></Field>
        {!item ? (
          <div className="grid grid-cols-2 gap-4">
            <Field label="Date" htmlFor="k-date"><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={TAP} /></Field>
            <Field label="Time" htmlFor="k-time"><Input type="time" value={time} onChange={(e) => setTime(e.target.value)} className={TAP} /></Field>
          </div>
        ) : (
          <Field label="Time" htmlFor="k-time"><Input type="time" value={time} onChange={(e) => setTime(e.target.value)} className={TAP} /></Field>
        )}
        <Field label="Campaign" htmlFor="k-campaign"><NativeSelect value={campaignId} onChange={(v) => { setCampaignId(v); setAssetId(""); }} options={[{ value: "", label: "No campaign" }, ...p.campaigns]} /></Field>
        <Field label="Creative" htmlFor="k-asset"><NativeSelect value={assetId} onChange={setAssetId} options={[{ value: "", label: "None" }, ...assets]} /></Field>
        <Field label="Status" htmlFor="k-status"><NativeSelect value={status} onChange={setStatus} options={Object.entries(STATUS_LABEL).map(([value, label]) => ({ value, label }))} /></Field>
        <Field label="Notes" htmlFor="k-notes" hint="Optional"><Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} maxLength={2000} /></Field>
      </FormModal>
      {item ? (
        <ConfirmDialog open={confirmDelete} onClose={() => setConfirmDelete(false)} tone="danger" title="Delete this item?" description="It is removed from the calendar." confirmLabel="Delete"
          onConfirm={async () => { if (await api.call(`calendar/${item.id}`, "DELETE")) { setConfirmDelete(false); p.onClose(); toast("Deleted"); } }} />
      ) : null}
    </>
  );
}
