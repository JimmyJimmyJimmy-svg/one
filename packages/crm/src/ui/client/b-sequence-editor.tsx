"use client";
import { Button, Card, controlClass, Field, Icon, Input, Select, Switch, toast } from "@one/ui";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { useCrmApi } from "../kit.tsx";
import { insertAtCaret, MergePicker } from "./b-merge.tsx";

type Channel = "email" | "sms" | "telegram" | "task";
interface Step { key: string; channel: Channel; days: number; hours: number; subject: string; body: string; templateId: string }
export interface SequenceInit {
  id: string | null; name: string; days: number[]; start: string; end: string; tz: string; dailyCap: number; stopOnReply: boolean; senderName: string;
  steps: { channel: Channel; delayMinutes: number; subject: string | null; body: string | null; templateId: string | null }[];
}
export interface TemplateOption { id: string; kind: string; name: string }

const CHANNELS = [
  { value: "email", label: "Email" }, { value: "sms", label: "Text message" }, { value: "telegram", label: "Telegram" }, { value: "task", label: "Task for me" },
];
const ICON: Record<Channel, string> = { email: "mail", sms: "smartphone", telegram: "send", task: "check-square" };
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const ZONES = ["UTC", "America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "America/Toronto", "America/Vancouver",
  "America/Sao_Paulo", "Europe/London", "Europe/Berlin", "Europe/Paris", "Asia/Dubai", "Asia/Kolkata", "Asia/Singapore", "Asia/Tokyo", "Australia/Sydney"];

let seq = 0;
const newKey = () => `s${++seq}`;

export function SequenceEditor({ ws, base, init, templates, stats, readOnly }: {
  ws: string; base: string; init: SequenceInit; templates: TemplateOption[]; stats: Record<number, { sent: number; bounced: number }>; readOnly: boolean;
}) {
  const call = useCrmApi(ws);
  const router = useRouter();
  const [name, setName] = useState(init.name);
  const [steps, setSteps] = useState<Step[]>(() => (init.steps.length ? init.steps : [{ channel: "email" as Channel, delayMinutes: 0, subject: "", body: "", templateId: null }]).map((s) => ({
    key: newKey(), channel: s.channel, days: Math.floor(s.delayMinutes / 1440), hours: Math.floor((s.delayMinutes % 1440) / 60),
    subject: s.subject ?? "", body: s.body ?? "", templateId: s.templateId ?? "",
  })));
  const [days, setDays] = useState<number[]>(init.days);
  const [start, setStart] = useState(init.start);
  const [end, setEnd] = useState(init.end);
  const [tz, setTz] = useState(init.tz);
  const [cap, setCap] = useState(String(init.dailyCap));
  const [stopOnReply, setStopOnReply] = useState(init.stopOnReply);
  const [sender, setSender] = useState(init.senderName);
  const [busy, setBusy] = useState(false);
  const bodies = useRef<Record<string, HTMLTextAreaElement | null>>({});

  const update = (key: string, patch: Partial<Step>) => setSteps((all) => all.map((s) => (s.key === key ? { ...s, ...patch } : s)));
  const move = (i: number, d: number) => setSteps((all) => { const a = [...all]; const [x] = a.splice(i, 1); a.splice(i + d, 0, x!); return a; });

  async function save() {
    setBusy(true);
    try {
      const body = {
        id: init.id ?? undefined, name, dailyCap: Number(cap) || 0, stopOnReply, senderName: sender.trim() || null,
        sendWindow: { days: [...days].sort(), start, end, tz },
        steps: steps.map((s) => ({
          channel: s.channel, delayMinutes: Math.max(0, Math.round(s.days)) * 1440 + Math.max(0, Math.round(s.hours)) * 60,
          subject: s.subject.trim() || null, body: s.templateId ? (s.body.trim() || null) : s.body, templateId: s.channel !== "task" && s.templateId ? s.templateId : null,
        })),
      };
      const r = await call<{ id: string }>("sequences", "POST", body);
      toast("Sequence saved", { tone: "success" });
      if (!init.id) router.push(`${base}/sequences/${r.id}`);
      else router.refresh();
    } catch (e) {
      toast((e as Error).message || "Couldn't save.", { tone: "danger" });
    } finally { setBusy(false); }
  }

  const zoneOptions = [{ value: "contact", label: "Contact's time zone" }, ...[...new Set([...ZONES, ...(tz !== "contact" ? [tz] : [])])].map((z) => ({ value: z, label: z.replace(/_/g, " ") }))];

  return (
    <div className="grid gap-4 @lg/main:grid-cols-[minmax(0,1fr)_300px]">
      <div className="flex min-w-0 flex-col gap-4">
        <Card>
          <Field label="Sequence name" htmlFor="seq-name">
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="New lead follow-up" disabled={readOnly} />
          </Field>
        </Card>
        <ol className="flex flex-col gap-3">
          {steps.map((s, i) => {
            const opts = templates.filter((t) => t.kind === s.channel);
            const st = stats[i];
            return (
              <li key={s.key}>
                <Card>
                  <fieldset disabled={readOnly} className="flex min-w-0 flex-col gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-subtle text-muted"><Icon name={ICON[s.channel]} size={16} /></span>
                      <span className="text-sm font-semibold text-fg">Step {i + 1}</span>
                      {st ? <span className="text-xs text-muted">{st.sent} sent{st.bounced ? ` · ${st.bounced} bounced` : ""}</span> : null}
                      {!readOnly ? (
                        <span className="ml-auto flex items-center gap-1">
                          <Button variant="ghost" size="sm" icon="arrow-up" aria-label="Move up" disabled={i === 0} onClick={() => move(i, -1)} />
                          <Button variant="ghost" size="sm" icon="arrow-down" aria-label="Move down" disabled={i === steps.length - 1} onClick={() => move(i, 1)} />
                          <Button variant="ghost" size="sm" icon="trash-2" aria-label="Remove step" disabled={steps.length === 1} onClick={() => setSteps((a) => a.filter((x) => x.key !== s.key))} />
                        </span>
                      ) : null}
                    </div>
                    <div className="grid gap-3 @sm/main:grid-cols-[minmax(0,1fr)_auto]">
                      <Field label="Channel">
                        <Select aria-label="Channel" value={s.channel} onChange={(e) => update(s.key, { channel: e.target.value as Channel, templateId: "" })} options={CHANNELS} />
                      </Field>
                      <div className="flex flex-col gap-1.5">
                        <span className="text-sm font-medium text-fg">{i === 0 ? "Wait after enrolling" : "Wait after previous step"}</span>
                        <div className="flex items-center gap-2 text-sm text-muted">
                          <input type="number" min={0} max={365} aria-label="Days" className={`${controlClass} h-10 max-lg:h-11 w-16`} value={s.days} onChange={(e) => update(s.key, { days: Number(e.target.value) })} /> days
                          <input type="number" min={0} max={23} aria-label="Hours" className={`${controlClass} h-10 max-lg:h-11 w-16`} value={s.hours} onChange={(e) => update(s.key, { hours: Number(e.target.value) })} /> hours
                        </div>
                      </div>
                    </div>
                    {s.channel !== "task" && opts.length ? (
                      <Field label="Template" hint={s.templateId ? "The template is used for anything you leave empty below." : undefined}>
                        <Select aria-label="Template" value={s.templateId} onChange={(e) => update(s.key, { templateId: e.target.value })}
                          options={[{ value: "", label: "Write a message" }, ...opts.map((t) => ({ value: t.id, label: t.name }))]} />
                      </Field>
                    ) : null}
                    {s.channel === "email" || s.channel === "task" ? (
                      <Field label={s.channel === "task" ? "Task" : "Subject"}>
                        <Input aria-label={s.channel === "task" ? "Task" : "Subject"} value={s.subject} onChange={(e) => update(s.key, { subject: e.target.value })} maxLength={300}
                          placeholder={s.channel === "task" ? "Call if no reply" : s.templateId ? "From template" : ""} />
                      </Field>
                    ) : null}
                    <div className="flex flex-col gap-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm font-medium text-fg">{s.channel === "task" ? "Notes" : "Message"}</span>
                        {!readOnly && s.channel !== "task" ? <MergePicker onPick={(t) => update(s.key, { body: insertAtCaret(bodies.current[s.key] ?? null, s.body, t) })} /> : null}
                      </div>
                      <textarea className={`${controlClass} min-h-[72px] py-2 leading-relaxed`} aria-label={s.channel === "task" ? "Notes" : "Message"} ref={(el) => { bodies.current[s.key] = el; }} rows={5} value={s.body}
                        onChange={(e) => update(s.key, { body: e.target.value })} placeholder={s.templateId ? "From template" : "Hi {{contact.first_name}},"} />
                    </div>
                  </fieldset>
                </Card>
              </li>
            );
          })}
        </ol>
        {!readOnly && steps.length < 20 ? (
          <div>
            <Button variant="secondary" icon="plus" onClick={() => setSteps((a) => [...a, { key: newKey(), channel: "email", days: 2, hours: 0, subject: "", body: "", templateId: "" }])}>Add step</Button>
          </div>
        ) : null}
      </div>
      <aside className="flex min-w-0 flex-col gap-4">
        <Card title="Sending">
          <fieldset disabled={readOnly} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-fg">Days</span>
              <div className="flex flex-wrap gap-1.5">
                {DAYS.map((d, i) => {
                  const n = i + 1, on = days.includes(n);
                  return (
                    <label key={d} className={`flex h-9 cursor-pointer items-center rounded-full border px-3 text-xs font-semibold max-lg:h-11 focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent ${on ? "border-transparent bg-accent-soft text-accent" : "border-control text-muted"}`}>
                      <input type="checkbox" className="sr-only" checked={on} onChange={() => setDays((x) => (on ? x.filter((y) => y !== n) : [...x, n]))} />{d}
                    </label>
                  );
                })}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3 @lg/main:grid-cols-1">
              <Field label="From"><Input type="time" aria-label="From" value={start} onChange={(e) => setStart(e.target.value)} /></Field>
              <Field label="Until"><Input type="time" aria-label="Until" value={end} onChange={(e) => setEnd(e.target.value)} /></Field>
            </div>
            <Field label="Time zone"><Select aria-label="Time zone" value={tz} onChange={(e) => setTz(e.target.value)} options={zoneOptions} /></Field>
            <Field label="Daily limit" hint="Most messages this sequence sends per day.">
              <Input type="number" aria-label="Daily limit" min={0} max={10000} value={cap} onChange={(e) => setCap(e.target.value)} />
            </Field>
            <Switch label="Stop when they reply" checked={stopOnReply} onChange={setStopOnReply} disabled={readOnly} />
            <Field label="Sender name" hint="Shown as the From name on emails.">
              <Input aria-label="Sender name" value={sender} onChange={(e) => setSender(e.target.value)} maxLength={100} placeholder="Your business name" />
            </Field>
          </fieldset>
        </Card>
        {!readOnly ? <Button variant="primary" size="md" loading={busy} onClick={save} disabled={!name.trim()}>Save sequence</Button> : null}
      </aside>
    </div>
  );
}
