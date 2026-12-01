"use client";
import { Button, Card, Checkbox, Input, Select, Switch, Textarea, toast } from "@one/ui";
import { AiUnavailable, type AiState } from "../ai-note.tsx";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useCrmApi } from "../kit.tsx";

/** Triggers an import or a sync can start (domain IMPORTABLE_TRIGGERS; client bundle keeps its own copy). */
const IMPORTABLE = new Set(["crm.contact.created", "crm.deal.created", "crm.deal.stage_changed", "crm.deal.won", "crm.deal.lost"]);
type Opt = { value: string; label: string };
interface Cond { field: string; op: string; value?: unknown }
interface Act { type: string; [k: string]: unknown }
export interface AutomationInit {
  id: string | null; name: string; enabled: boolean;
  trigger: { event?: string; filter?: Record<string, unknown>; includeImported?: boolean }; conditions: Cond[]; actions: Act[];
}

const FIELDS: Opt[] = [
  { value: "deal.amount", label: "Deal amount" }, { value: "deal.title", label: "Deal title" }, { value: "deal.pipeline_name", label: "Pipeline" },
  { value: "contact.lifecycle", label: "Contact stage" }, { value: "contact.source", label: "Contact source" }, { value: "contact.email", label: "Contact email" },
  { value: "company.industry", label: "Company industry" },
];
const OPS: Opt[] = [
  { value: "eq", label: "is" }, { value: "neq", label: "is not" }, { value: "gt", label: "more than" }, { value: "gte", label: "at least" },
  { value: "lt", label: "less than" }, { value: "lte", label: "at most" }, { value: "contains", label: "contains" },
  { value: "is_empty", label: "is empty" }, { value: "is_not_empty", label: "is not empty" },
];
const ACTIONS: Opt[] = [
  { value: "create_task", label: "Create a task" }, { value: "enroll_sequence", label: "Add contact to a sequence" }, { value: "move_stage", label: "Move the deal" },
  { value: "add_note", label: "Add a note" }, { value: "send_notification", label: "Notify the deal owner" }, { value: "update_field", label: "Set contact stage" },
  { value: "message_agent", label: "Message an agent" },
];
/** Merge fields the agent message can use (same {{...}} fields as email templates). */
const MESSAGE_FIELDS: Opt[] = [
  { value: "{{deal.title}}", label: "Deal title" }, { value: "{{deal.amount}}", label: "Deal amount" },
  { value: "{{contact.first_name}}", label: "Contact first name" }, { value: "{{contact.full_name}}", label: "Contact full name" },
  { value: "{{contact.email}}", label: "Contact email" }, { value: "{{company.name}}", label: "Company name" },
];
export type AgentOpt = { value: string; label: string; paused?: boolean };
const LIFECYCLE: Opt[] = [
  { value: "lead", label: "Lead" }, { value: "prospect", label: "Prospect" }, { value: "customer", label: "Customer" }, { value: "partner", label: "Partner" }, { value: "other", label: "Other" },
];
const blankAction = (type: string): Act => {
  switch (type) {
    case "create_task": return { type, subject: "", dueInDays: 1, assignTo: "deal_owner" };
    case "enroll_sequence": return { type, sequenceId: "" };
    case "move_stage": return { type, stageId: "" };
    case "add_note": return { type, body: "" };
    case "send_notification": return { type, to: "deal_owner", message: "" };
    case "update_field": return { type, field: "contact.lifecycle", value: "customer" };
    case "message_agent": return { type, agentId: "", message: "" };
    default: return { type };
  }
};

function Word({ children }: { children: ReactNode }) {
  return <span className="w-12 shrink-0 pt-2 text-sm font-semibold text-fg">{children}</span>;
}

export function AutomationBuilder({ ws, base, init, triggers, stages, sequences, agents, ai, readOnly }: {
  ws: string; base: string; init: AutomationInit; triggers: Opt[]; stages: Opt[]; sequences: Opt[];
  /** AI team members (no system agent). Paused ones are listed only when already chosen. */
  agents: AgentOpt[];
  /** Workspace AI gate: when not "on" the agent step stays available, with a note why it is skipped. */
  ai: AiState;
  readOnly: boolean;
}) {
  const call = useCrmApi(ws);
  const router = useRouter();
  const [name, setName] = useState(init.name);
  const [enabled, setEnabled] = useState(init.enabled);
  const [event, setEvent] = useState(init.trigger.event ?? triggers[0]?.value ?? "");
  const [toStage, setToStage] = useState(String(init.trigger.filter?.toStageId ?? ""));
  const [includeImported, setIncludeImported] = useState(!!init.trigger.includeImported);
  const importable = IMPORTABLE.has(event);
  const [conds, setConds] = useState<Cond[]>(init.conditions);
  const [acts, setActs] = useState<Act[]>(init.actions.length ? init.actions : [blankAction("create_task")]);
  const [busy, setBusy] = useState(false);

  const setCond = (i: number, p: Partial<Cond>) => setConds((a) => a.map((c, j) => (j === i ? { ...c, ...p } : c)));
  const setAct = (i: number, p: Partial<Act>) => setActs((a) => a.map((c, j) => (j === i ? { ...c, ...p } as Act : c)));
  const noValue = (op: string) => op === "is_empty" || op === "is_not_empty";
  const remove = (i: number) => <Button variant="ghost" size="sm" icon="x" aria-label="Remove action" disabled={acts.length === 1} onClick={() => setActs((x) => x.filter((_, j) => j !== i))} />;

  async function save() {
    setBusy(true);
    try {
      const trigger = { event, filter: event === "crm.deal.stage_changed" && toStage ? { toStageId: toStage } : undefined, includeImported: importable && includeImported };
      const conditions = conds.map((c) => (noValue(c.op) ? { field: c.field, op: c.op } : { field: c.field, op: c.op, value: c.value ?? "" }));
      const r = await call<{ id: string }>("automations", "POST", { id: init.id ?? undefined, name, enabled, trigger, conditions, actions: acts });
      toast("Automation saved", { tone: "success" });
      if (!init.id) router.push(`${base}/automations/${r.id}`);
      else router.refresh();
    } catch (e) {
      toast((e as Error).message || "Couldn't save.", { tone: "danger" });
    } finally { setBusy(false); }
  }

  const row = "flex min-w-0 flex-1 flex-wrap items-center gap-2 [&>*]:min-w-0";
  return (
    <Card>
      <fieldset disabled={readOnly} className="flex min-w-0 flex-col gap-5">
        <div className="flex flex-wrap items-end gap-4">
          <label className="flex min-w-0 flex-1 basis-60 flex-col gap-1.5">
            <span className="text-sm font-medium text-fg">Name</span>
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="Follow up on big deals" />
          </label>
          <div className="pb-2"><Switch label={enabled ? "On" : "Off"} checked={enabled} onChange={setEnabled} disabled={readOnly} /></div>
        </div>

        <div className="flex gap-2">
          <Word>When</Word>
          <div className={row}>
            <Select aria-label="Trigger" className="w-full @sm/main:w-64" value={event} onChange={(e) => setEvent(e.target.value)} options={triggers} />
            {event === "crm.deal.stage_changed" ? (
              <Select aria-label="Stage" className="w-full @sm/main:w-64" value={toStage} onChange={(e) => setToStage(e.target.value)} options={[{ value: "", label: "Any stage" }, ...stages]} />
            ) : null}
            {importable ? (
              <div className="flex w-full flex-col gap-1">
                <Checkbox label="Also run for imported records" checked={includeImported} disabled={readOnly} onChange={(e) => setIncludeImported(e.target.checked)} />
                <span className="text-xs text-muted">{includeImported
                  ? "Records brought in from a file or another app start this automation too. A large import can start it hundreds of times."
                  : "Records brought in from a file or another app don't start this automation."}</span>
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex gap-2">
          <Word>If</Word>
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            {conds.length === 0 ? <p className="pt-2 text-sm text-muted">Always</p> : null}
            {conds.map((c, i) => (
              <div key={i} className="flex min-w-0 flex-wrap items-center gap-2 rounded-[16px] bg-subtle p-2">
                {i > 0 ? <span className="w-full text-xs text-muted">and</span> : null}
                <Select aria-label="Field" className="w-full @sm/main:w-44" value={c.field} onChange={(e) => setCond(i, { field: e.target.value })} options={FIELDS} />
                <Select aria-label="Comparison" className="w-full @sm/main:w-36" value={c.op} onChange={(e) => setCond(i, { op: e.target.value })} options={OPS} />
                {!noValue(c.op) ? <Input aria-label="Value" className="w-full @sm/main:w-40" value={String(c.value ?? "")} onChange={(e) => setCond(i, { value: e.target.value })} /> : null}
                {!readOnly ? <Button variant="ghost" size="sm" icon="x" aria-label="Remove condition" onClick={() => setConds((a) => a.filter((_, j) => j !== i))} /> : null}
              </div>
            ))}
            {!readOnly && conds.length < 10 ? (
              <div><Button variant="secondary" size="sm" icon="plus" onClick={() => setConds((a) => [...a, { field: "deal.amount", op: "gte", value: "" }])}>Add condition</Button></div>
            ) : null}
          </div>
        </div>

        <div className="flex gap-2">
          <Word>Then</Word>
          <ol className="flex min-w-0 flex-1 flex-col gap-2">
            {acts.map((a, i) => {
              const known = ACTIONS.some((o) => o.value === a.type);
              return (
                <li key={i} className={`relative flex min-w-0 flex-wrap items-center gap-2 rounded-[16px] bg-subtle p-2 ${!readOnly && acts.length > 1 ? "@sm/main:pr-12" : ""}`}>
                  {/* One place for every step's remove button: top-right corner (mobile: on the step-number row). */}
                  {!readOnly && acts.length > 1 ? <span className="absolute right-1 top-1 @sm/main:top-2">{remove(i)}</span> : null}
                  <span className="flex min-h-9 w-5 items-center text-xs tabular-nums text-muted @sm/main:min-h-0">{i + 1}.</span>
                  {known ? (
                    <Select aria-label="Action" className="w-full @sm/main:w-56" value={a.type} onChange={(e) => setAct(i, blankAction(e.target.value))} options={ACTIONS} />
                  ) : <span className="text-sm text-muted">Other action (kept as is)</span>}
                  {a.type === "create_task" ? (<>
                    <Input aria-label="Task" className="w-full @sm/main:w-56" placeholder="Task, e.g. Send proposal" value={String(a.subject ?? "")} onChange={(e) => setAct(i, { subject: e.target.value })} />
                    <span className="flex items-center gap-2 text-sm text-muted">due in
                      <Input aria-label="Due in days" type="number" min={0} max={365} className="w-16" value={String(a.dueInDays ?? 0)} onChange={(e) => setAct(i, { dueInDays: Number(e.target.value) || 0 })} /> days for</span>
                    <Select aria-label="Assign to" className="w-full @sm/main:w-40" value={String(a.assignTo ?? "deal_owner")} onChange={(e) => setAct(i, { assignTo: e.target.value })}
                      options={[{ value: "deal_owner", label: "Deal owner" }, { value: "contact_owner", label: "Contact owner" }]} />
                  </>) : null}
                  {a.type === "enroll_sequence" ? (
                    <Select aria-label="Sequence" className="w-full @sm/main:w-56" value={String(a.sequenceId ?? "")} onChange={(e) => setAct(i, { sequenceId: e.target.value })} options={[{ value: "", label: "Choose a sequence" }, ...sequences]} />
                  ) : null}
                  {a.type === "move_stage" ? (
                    <Select aria-label="Move to stage" className="w-full @sm/main:w-56" value={String(a.stageId ?? "")} onChange={(e) => setAct(i, { stageId: e.target.value })} options={[{ value: "", label: "Choose a stage" }, ...stages]} />
                  ) : null}
                  {a.type === "add_note" ? (
                    <Input aria-label="Note" className="w-full @sm/main:flex-1" placeholder="Note text" value={String(a.body ?? "")} onChange={(e) => setAct(i, { body: e.target.value })} />
                  ) : null}
                  {a.type === "send_notification" ? (
                    <Input aria-label="Message" className="w-full @sm/main:flex-1" placeholder="Message" value={String(a.message ?? "")} onChange={(e) => setAct(i, { message: e.target.value, to: "deal_owner" })} />
                  ) : null}
                  {a.type === "message_agent" ? (<>
                    <AgentStep ws={ws} act={a} agents={agents} ai={ai} readOnly={readOnly} onChange={(p) => setAct(i, p)} />
                  </>) : null}
                  {a.type === "update_field" && a.field === "contact.lifecycle" ? (
                    <Select aria-label="Contact stage" className="w-full @sm/main:w-40" value={String(a.value ?? "customer")} onChange={(e) => setAct(i, { value: e.target.value })} options={LIFECYCLE} />
                  ) : null}
                </li>
              );
            })}
            {!readOnly && acts.length < 10 ? (
              <li><Button variant="secondary" size="sm" icon="plus" onClick={() => setActs((a) => [...a, blankAction("create_task")])}>Add action</Button></li>
            ) : null}
          </ol>
        </div>

        {!readOnly ? (
          <div className="flex justify-end border-t border-border pt-4">
            <Button variant="primary" size="md" loading={busy} onClick={save} disabled={!name.trim() || !event}>Save automation</Button>
          </div>
        ) : null}
      </fieldset>
    </Card>
  );
}

function AgentStep({ ws, act, agents, ai, readOnly, onChange }: {
  ws: string; act: Act; agents: AgentOpt[]; ai: AiState; readOnly: boolean; onChange: (p: Partial<Act>) => void;
}) {
  const chosen = String(act.agentId ?? "");
  const message = String(act.message ?? "");
  const picked = agents.find((x) => x.value === chosen);
  const removed = !!chosen && !picked;
  const opts = agents.filter((x) => !x.paused || x.value === chosen).map((x) => ({ value: x.value, label: x.paused ? `${x.label} (paused)` : x.label }));
  if (removed) opts.push({ value: chosen, label: "Removed agent" });
  const insert = (token: string) => onChange({ message: message && !/\s$/.test(message) ? `${message} ${token}` : `${message}${token}` });
  const link = "whitespace-nowrap font-medium text-accent underline-offset-2 hover:underline";
  const note = "rounded-[16px] bg-accent-soft py-3 pl-4 pr-3 text-sm text-fg";
  const none = agents.length === 0;
  return (
    <div className="flex w-full min-w-0 flex-col gap-2 @sm/main:pl-7">
      {none ? (
        <p className="text-sm text-muted">No agents yet. <Link className={link} href={`/w/${ws}/agents`}>Add one on the AI team page</Link></p>
      ) : (
        <div className="flex flex-col gap-1">
          <Select aria-label="Agent" className="w-full @sm/main:w-56" value={chosen} onChange={(e) => onChange({ agentId: e.target.value })}
            options={[{ value: "", label: "Choose an agent" }, ...opts]} />
          {!chosen && !readOnly ? <span className="text-xs text-muted">Choose who gets the message.</span> : null}
          {removed ? <span className="text-xs text-danger">This agent is no longer on your AI team. Choose another.</span> : null}
        </div>
      )}
      <Textarea aria-label="Message to the agent" rows={4} maxLength={4000} value={message} disabled={none} onChange={(e) => onChange({ message: e.target.value })}
        placeholder="e.g. {{deal.title}} just reached this stage. Check the notes and draft a follow-up for {{contact.first_name}}." />
      <div className="flex flex-col gap-2 @sm/main:flex-row @sm/main:items-center">
        {!readOnly ? (
          <Select aria-label="Insert a field" className="w-full @sm/main:w-56 @sm/main:shrink-0" value="" disabled={none} onChange={(e) => { if (e.target.value) insert(e.target.value); }}
            options={[{ value: "", label: "Insert a field…" }, ...MESSAGE_FIELDS]} />
        ) : null}
        <span className="text-xs text-muted">We attach the deal or contact that triggered this automation. The agent's reply appears in History below.</span>
      </div>
      {picked?.paused ? (
        <p role="note" className={note}>{picked.label} is paused. This step is skipped until it's resumed on the AI team page.</p>
      ) : null}
      {ai !== "on" ? (
        <div role="note" data-testid="agent-step-ai-off" className={note}>
          <AiUnavailable state={ai} what="Messaging an agent" ws={ws} className="flex flex-wrap items-center gap-x-1.5" />
          <span>Until then this step is skipped and the rest of the automation still runs.</span>
        </div>
      ) : null}
    </div>
  );
}

/** On/off switch in the automations list. */
export function AutomationToggle({ ws, id, enabled, disabled }: { ws: string; id: string; enabled: boolean; disabled?: boolean }) {
  const call = useCrmApi(ws);
  const router = useRouter();
  const [on, setOn] = useState(enabled);
  return (
    <Switch checked={on} disabled={disabled} label={on ? "On" : "Off"} onChange={async (next) => {
      setOn(next);
      try { await call(`automations/${id}/toggle`, "POST", { enabled: next }); router.refresh(); }
      catch (e) { setOn(!next); toast((e as Error).message || "Couldn't change it.", { tone: "danger" }); }
    }} />
  );
}

/** Long run-log text: three lines, then "Show all" only when something is actually hidden (measured, not guessed). */
export function ClampText({ text, className }: { text: string; className: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const [hidden, setHidden] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || open) return;
    const check = () => setHidden(el.scrollHeight > el.clientHeight + 1);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, text]);
  return (
    <div className="min-w-0">
      <p ref={ref} className={`whitespace-pre-wrap break-words ${open ? "" : "line-clamp-3"} ${className}`}>{text}</p>
      {hidden || open ? (
        <button type="button" className="mt-0.5 inline-flex min-h-6 items-center text-xs font-medium text-accent underline-offset-2 hover:underline" aria-expanded={open} onClick={() => setOpen((x) => !x)}>
          {open ? "Show less" : "Show all"}
        </button>
      ) : null}
    </div>
  );
}
