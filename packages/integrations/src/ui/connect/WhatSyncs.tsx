"use client";
/** One row of "What syncs": on/off, how often, what wins when both sides changed, and its latest result. */
import { Badge, Button, Icon, Input, Select, Switch, toast } from "@one/ui";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { useId, useState, useTransition } from "react";
import type { StreamView } from "../../server/service.ts";
import { INTERVALS, streamBadge, useIntApi } from "../kit.tsx";
import { countsText } from "./wording.ts";
import { Ago } from "./bits.tsx";
import { attemptsText, problemParts, problemSummary } from "./wording.ts";
import { editedInOne, optionShown } from "../../names.ts";

const POLICIES = [
  { value: "keep_one", label: "Keep the value in One and ask me" },
  { value: "take_incoming", label: "Take the new value" },
];

export function WhatSyncsRow({ ws, connectionId, s, appName, canManage, connectionPaused, currenciesHref }: { ws: string; connectionId: string; s: StreamView; appName: string; canManage: boolean; connectionPaused: boolean; currenciesHref?: string }) {
  const call = useIntApi(ws);
  const router = useRouter();
  const [, startRefresh] = useTransition();
  const everyId = useId(), policyId = useId();
  const [enabled, setEnabled] = useState(s.enabled);
  const [interval, setEvery] = useState(String(s.intervalMinutes));
  const [policy, setPolicy] = useState<string>(s.conflictPolicy);
  const [saving, setSaving] = useState(false);
  const off = s.destination === null;
  // Design B M10: this person cannot see the data; the stream may well be on for the workspace, so no on/off status.
  const hidden = s.hiddenForMe;
  const problems = problemSummary(s);
  const st = streamBadge(s);
  const intervalOptions = INTERVALS.some((i) => i.value === s.intervalMinutes) ? INTERVALS : [...INTERVALS, { value: s.intervalMinutes, label: `Every ${s.intervalMinutes} minutes` }];

  async function save(patch: Record<string, unknown>, undo: () => void, done: string) {
    setSaving(true);
    try {
      await call(`connections/${connectionId}/streams/${s.id}`, "PATCH", patch);
      toast(done, { tone: "success" });
      startRefresh(() => router.refresh());
    } catch (err) {
      undo();
      toast((err as Error).message || "That change was not saved. Try again.", { tone: "danger" });
    } finally {
      setSaving(false);
    }
  }

  const c = s.counts;
  // Check B4 n19: same phrase as the run log ("1 new, 4 waiting"); rows tried again are not also "problems".
  const last = c.created || c.updated || c.errors ? countsText({ created: c.created, updated: c.updated, errors: c.errors, waiting: Math.min(c.errors, s.retryingCount) }) : "";

  return (
    <li className="flex flex-col gap-3 px-6 py-5 max-lg:px-5">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-56">
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-base font-semibold text-fg">
            {s.label}
            {s.destination ? <><Icon name="arrow-right" size={14} className="text-faint" /><span>{s.destination}</span></> : null}
          </p>
          {hidden ? (
            <p className="mt-1.5 flex items-center gap-1.5 text-[13px] text-muted"><Icon name="lock" size={12} />Hidden: you do not have access in {appName}</p>
          ) : off ? (
            <p className="mt-1.5 text-[13px] text-muted">Turn on the {appName} app to bring these in.</p>
          ) : (
            <p className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted">
              {enabled ? <Badge tone={connectionPaused ? "neutral" : st.tone}>{connectionPaused ? "Paused" : st.label}</Badge> : <Badge>Off</Badge>}
              <span>Last synced <Ago iso={s.lastSuccessAt} /></span>
              {last ? <span>Last run: {last}</span> : null}
            </p>
          )}
        </div>
        {canManage && !off ? (
          // Design B m3: the "On" / "Off" words are part of the tap target (the label activates the switch), 44 px tall.
          <label className="-my-1 inline-flex min-h-11 min-w-11 cursor-pointer select-none items-center gap-3 rounded-full px-1 text-sm font-semibold text-fg">
            <span className="sr-only">{s.label}: </span>
            <Switch checked={enabled} disabled={saving}
              onChange={(v) => { setEnabled(v); void save({ enabled: v }, () => setEnabled(!v), v ? `${s.label} will keep updating.` : `${s.label} stopped updating.`); }} />
            <span aria-hidden>{enabled ? "On" : "Off"}</span>
          </label>
        ) : null}
      </div>

      {s.waitingFor.length > 0 && enabled && !off ? (
        <p className="flex items-center gap-1.5 text-[13px] text-muted"><Icon name="clock" size={12} />Starts after: {s.waitingFor.join(", ")}</p>
      ) : null}

      {s.lastError ? (
        <div className="flex items-start gap-3 rounded-[16px] bg-danger-soft py-3 pl-4 pr-3 text-sm text-fg" role="status">
          <Icon name="circle-alert" size={16} className="mt-0.5 shrink-0 text-danger" />
          <p className="min-w-0">{s.lastError}</p>
        </div>
      ) : null}

      {canManage && !off && s.requiredOptions.length > 0 ? (
        <OptionsForm ws={ws} connectionId={connectionId} s={s} />
      ) : null}

      {canManage && !off ? (
        <div className="grid grid-cols-1 gap-3 @sm/main:grid-cols-2 @lg/main:gap-4">
          <label className="flex flex-col gap-1.5" htmlFor={everyId}>
            <span className="text-[13px] font-semibold text-fg">How often</span>
            <Select id={everyId} value={interval} disabled={!enabled || saving} options={intervalOptions.map((i) => ({ value: String(i.value), label: i.label }))}
              onChange={(e) => { const prev = interval, v = e.target.value; setEvery(v); void save({ intervalMinutes: Number(v) }, () => setEvery(prev), "Saved."); }} />
          </label>
          {editedInOne(s.recordRef) ? (
            <label className="flex flex-col gap-1.5" htmlFor={policyId}>
              <span className="text-[13px] font-semibold text-fg">When a record changed in both places</span>
              <Select id={policyId} value={policy} disabled={saving} options={POLICIES}
                onChange={(e) => { const prev = policy, v = e.target.value; setPolicy(v); void save({ conflictPolicy: v }, () => setPolicy(prev), "Saved."); }} />
            </label>
          ) : null}
        </div>
      ) : null}

      {problems && !hidden ? (
        // Design B M3: each row is named (number, who, amount), the reason follows, and counters only when useful.
        <details open className="group overflow-hidden rounded-[16px] bg-warning-soft">
          <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 py-3 pl-4 pr-3 text-sm text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent">
            <span className="min-w-0">
              <span className="block font-semibold">{problems.title}</span>
              <span className="block text-[13px] text-muted">{problems.detail}</span>
            </span>
            <Icon name="chevron-down" size={16} className="shrink-0 text-warning transition-transform group-open:rotate-180 motion-reduce:transition-none" />
          </summary>
          <ul className="mx-1.5 flex flex-col divide-y divide-border rounded-[12px] bg-surface text-[13px] [&:last-child]:mb-1.5">
            {s.failed.map((f, i) => (
              <ProblemRow key={`${f.key}-${i}`} record={f.record} message={f.message} currenciesHref={currenciesHref}
                note="Not brought in. Fix it at the source or in One, then choose Sync now." />
            ))}
            {s.retrying.map((f, i) => (
              <ProblemRow key={`r-${i}`} record={f.record} message={f.message} currenciesHref={currenciesHref}
                note={[attemptsText(f.attempts), "Tried again on the next sync."].filter(Boolean).join(". ")} />
            ))}
          </ul>
          {s.failedCount + s.retryingCount > s.failed.length + s.retrying.length ? (
            <p className="px-4 py-2.5 text-[13px] text-muted">
              Showing the first {(s.failed.length + s.retrying.length).toLocaleString("en")} of {(s.failedCount + s.retryingCount).toLocaleString("en")}.
            </p>
          ) : null}
        </details>
      ) : null}
    </li>
  );
}

function ProblemRow({ record, message, note, currenciesHref }: { record: string | null; message: string; note: string; currenciesHref?: string }) {
  return (
    <li className="flex flex-col gap-0.5 px-3.5 py-3">
      {record ? <p className="break-words font-semibold text-fg">{record}</p> : null}
      <p className="break-words text-fg">
        {problemParts(message).map((p, i) => "link" in p && currenciesHref
          ? <Link key={i} href={currenciesHref} className="rounded-sm font-semibold text-accent underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">{p.text}</Link>
          : <span key={i}>{p.text}</span>)}
      </p>
      <p className="text-muted">{note}</p>
    </li>
  );
}

/** Choices the destination app needs before it can take these records (for example which account invoices post to). */
function OptionsForm({ ws, connectionId, s }: { ws: string; connectionId: string; s: StreamView }) {
  const call = useIntApi(ws);
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const initial = Object.fromEntries(s.requiredOptions.map((o) => [o.key, s.options[o.key] == null ? "" : String(s.options[o.key])])) as Record<string, string>;
  // Design B M4: yes/no is sent as true/false, not as typed text.
  const payload = () => Object.fromEntries(s.requiredOptions.map((o) => [o.key, o.type === "boolean" ? (values[o.key] === "true" ? true : values[o.key] === "false" ? false : "") : (values[o.key] ?? "")]));
  const [values, setValues] = useState<Record<string, string>>(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shown = s.requiredOptions.filter((o) => optionShown(o.key, values));
  const missing = shown.filter((o) => o.required && !values[o.key]?.trim());
  const changed = s.requiredOptions.some((o) => (values[o.key] ?? "") !== (initial[o.key] ?? ""));
  const unset = s.requiredOptions.some((o) => o.required && optionShown(o.key, initial) && !initial[o.key]);

  async function save() {
    if (missing.length) { setError(`Choose ${missing.map((o) => o.label.toLowerCase()).join(" and ")} first.`); return; }
    setSaving(true); setError(null);
    try {
      await call(`connections/${connectionId}/streams/${s.id}`, "PATCH", { options: payload() });
      toast("Saved. These will come in on the next sync.", { tone: "success" });
      startRefresh(() => router.refresh());
    } catch (err) {
      setError((err as Error).message || "That was not saved. Try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={`flex flex-col gap-3 rounded-[16px] py-3 pl-4 pr-3 ${unset ? "bg-warning-soft" : "bg-subtle"}`}>
      <p className="text-sm font-semibold text-fg">{unset ? `Before ${s.label.toLowerCase()} can come in, choose:` : `Settings for ${s.label.toLowerCase()}`}</p>
      <div className="grid grid-cols-1 gap-3 @sm/main:grid-cols-2 @lg/main:gap-4">
        {shown.map((o) => (
          <OptionControl key={o.key} o={o} value={values[o.key] ?? ""} disabled={saving}
            onChange={(v) => setValues((x) => ({ ...x, [o.key]: v }))} />
        ))}
      </div>
      {error ? <p role="alert" className="text-[13px] font-medium text-danger">{error}</p> : null}
      <div>
        <Button size="sm" loading={saving || refreshing} disabled={!changed && !unset} onClick={() => void save()} className="w-full @sm/main:w-auto">Save</Button>
      </div>
    </div>
  );
}

type Opt = StreamView["requiredOptions"][number];

/** One choice: yes/no for a boolean, a list for a select, a picker of real records (for example accounts) for a
 * reference. Free text only for plain text fields. */
function OptionControl({ o, value, disabled, onChange }: { o: Opt; value: string; disabled: boolean; onChange: (v: string) => void }) {
  const id = useId();
  const label = <span className="text-[13px] font-semibold text-fg">{o.label}{o.required ? "" : " (optional)"}</span>;
  if (o.type === "boolean") {
    const pick = [{ value: "true", label: "Yes" }, { value: "false", label: "No" }];
    return (
      <fieldset className="flex flex-col gap-1.5">
        <legend className="mb-1.5">{label}</legend>
        <div role="radiogroup" className="inline-flex w-full rounded-full bg-surface p-[3px] shadow-card @sm/main:w-auto">
          {pick.map((p) => (
            <button key={p.value} type="button" role="radio" aria-checked={value === p.value} disabled={disabled}
              onClick={() => onChange(value === p.value && !o.required ? "" : p.value)}
              className={`inline-flex min-h-[34px] flex-1 items-center justify-center rounded-full px-4 text-sm font-semibold transition-colors max-lg:min-h-11 @sm/main:flex-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent ${value === p.value ? "bg-ink text-ink-fg" : "text-muted hover:bg-subtle hover:text-fg"}`}>
              {p.label}
            </button>
          ))}
        </div>
      </fieldset>
    );
  }
  const list = o.options ?? (o.type === "reference" ? o.choices : null);
  if (list) {
    const known = !value || list.some((x) => x.value === value);
    return (
      <label className="flex flex-col gap-1.5" htmlFor={id}>
        {label}
        <Select id={id} value={value} disabled={disabled}
          options={[{ value: "", label: o.required ? "Choose…" : "None" }, ...(known ? [] : [{ value, label: value }]), ...list]}
          onChange={(e) => onChange(e.target.value)} />
        {o.type === "reference" && list.length === 0 ? <span className="text-[13px] text-faint">Nothing to choose from yet. Add one in Operations first.</span> : null}
      </label>
    );
  }
  return (
    <label className="flex flex-col gap-1.5" htmlFor={id}>
      {label}
      <Input id={id} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}
