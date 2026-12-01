"use client";
/** Sequence screen: "Message an agent" when someone starts the sequence (contract 1.2.1), plus what was sent. */
import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AI_ASK_LABEL, Badge, Button, Select, Textarea, aiAskHref, aiComingText, toast } from "@one/ui";
import { AGENT_MESSAGE_FIELDS, AGENT_MESSAGE_MAX } from "../../domain/agent.ts";
import { api, ErrorList, Row, TAP, useAction } from "./shared.tsx";

export type AgentOpt = { value: string; label: string; paused: boolean };

export function AgentActionPanel(props: {
  slug: string; sequenceId: string; agents: AgentOpt[]; action: { agentId: string; message: string } | null; /** Why agents can't be messaged now: "off" = plan without AI, "limit" = today's allowance used. */ aiOff: false | "off" | "limit"; canEdit: boolean;
}) {
  const { slug, sequenceId, agents, aiOff, canEdit } = props;
  const router = useRouter();
  const a = useAction();
  const [on, setOn] = useState(!!props.action);
  const [agentId, setAgentId] = useState(props.action?.agentId ?? "");
  const [message, setMessage] = useState(props.action?.message ?? "");
  const opts = agents.filter((x) => !x.paused || x.value === agentId).map((x) => ({ value: x.value, label: x.paused ? `${x.label} (paused)` : x.label }));
  const insert = (token: string) => setMessage((m) => (m && !/\s$/.test(m) ? `${m} ${token}` : `${m}${token}`));
  const save = () => a.run("save", async () => {
    await api(slug, `sequences/${sequenceId}/agent`, "PUT", { agentId, message });
    toast("Saved. The agent gets a message each time someone starts this sequence.", { tone: "success" });
    router.refresh();
  });
  const remove = () => a.run("remove", async () => {
    await api(slug, `sequences/${sequenceId}/agent`, "PUT", { action: null });
    setOn(false); setAgentId(""); setMessage("");
    toast("Removed. No agent is messaged any more.");
    router.refresh();
  });
  const chosen = agents.find((x) => x.value === props.action?.agentId);

  if (!canEdit) {
    return props.action ? (
      <p className="text-sm text-muted">When someone starts this sequence, {chosen?.label ?? "an agent"} gets a message about them.</p>
    ) : <p className="text-sm text-muted">No agent is messaged.</p>;
  }
  if (!on) {
    return (
      <div className="flex flex-col gap-2">
        <p className="text-sm text-muted">Hand each new person to someone on your AI team, e.g. to research them or draft a personal note.</p>
        <Row><Button variant="secondary" icon="plus" className={TAP} onClick={() => setOn(true)}>Message an agent</Button></Row>
        {aiOff ? <AiOffNote slug={slug} reason={aiOff} /> : null}
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid="agent-action">
      {agents.length === 0 ? (
        <p className="text-sm text-muted">No agents yet. <Link className="font-medium text-accent underline-offset-2 hover:underline" href={`/w/${slug}/agents`}>Add one on the AI team page</Link>.</p>
      ) : (
        <label className="flex flex-col gap-1 text-sm font-medium text-fg">
          Agent
          <Select aria-label="Agent" className={`w-full @sm/main:w-72 ${TAP}`} value={agentId} onChange={(e) => setAgentId(e.target.value)}
            options={[{ value: "", label: "Choose an agent" }, ...opts]} />
        </label>
      )}
      <label className="flex flex-col gap-1 text-sm font-medium text-fg">
        Message to the agent
        <Textarea aria-label="Message to the agent" rows={4} maxLength={AGENT_MESSAGE_MAX} value={message} onChange={(e) => setMessage(e.target.value)}
          placeholder="e.g. {{contact.name}} just signed up ({{trigger}}). Look them up and suggest a personal first email." />
      </label>
      <div className="flex flex-col gap-2 @sm/main:flex-row @sm/main:flex-wrap @sm/main:items-center">
        <Select aria-label="Insert a field" className={`w-full @sm/main:w-56 ${TAP}`} value="" onChange={(e) => { if (e.target.value) insert(e.target.value); }}
          options={[{ value: "", label: "Insert a field…" }, ...AGENT_MESSAGE_FIELDS]} />
        <span className="text-xs text-muted">The person is attached as a link. Answers show below.</span>
      </div>
      {aiOff ? <AiOffNote slug={slug} reason={aiOff} /> : null}
      <ErrorList errors={a.errors} />
      <Row>
        <Button variant="primary" className={TAP} loading={a.busy === "save"} disabled={!agentId || !message.trim() || !!a.busy} onClick={save}>Save agent message</Button>
        {props.action ? (
          <Button variant="ghost" className={TAP} loading={a.busy === "remove"} disabled={!!a.busy} onClick={remove}>Remove agent message</Button>
        ) : (
          <Button variant="ghost" className={TAP} disabled={!!a.busy} onClick={() => setOn(false)}>Cancel</Button>
        )}
      </Row>
    </div>
  );
}

function AiOffNote({ slug, reason }: { slug: string; reason: "off" | "limit" }) {
  if (reason === "limit") return (
    <p role="note" data-testid="agent-ai-off" className="rounded-[16px] bg-accent-soft py-3 pl-4 pr-3 text-sm text-fg">
      This workspace has used today's AI allowance, so agents aren't messaged until it turns back on at 00:00 UTC. The emails still go out.
    </p>
  );
  return (
    <p role="note" data-testid="agent-ai-off" className="rounded-[16px] bg-accent-soft py-3 pl-4 pr-3 text-sm text-fg">
      {aiComingText("Messaging an agent")} Until then no message is sent; the emails still go out.{" "}
      <Link className="inline-flex min-h-11 items-center font-medium text-accent underline-offset-2 hover:underline" href={aiAskHref(slug)}>{AI_ASK_LABEL}</Link>
    </p>
  );
}

export interface AgentMessageView {
  id: string; agentName: string; text: string; status: string; statusMessage: string | null; url: string | null; contactId: string | null; email: string | null;
  replyStatus: string | null; replyText: string | null; replyUrl: string | null; repliedAt: string | null; createdAt: string | null;
}

const REPLY: Record<string, { text: string; tone: "success" | "danger" | "warning" }> = {
  done: { text: "Replied", tone: "success" }, failed: { text: "Couldn't finish", tone: "danger" },
  waiting_confirmation: { text: "Waiting for a person to confirm", tone: "warning" },
};
const STALE_PENDING_MS = 10 * 60_000;

function sendBadge(m: AgentMessageView): { text: string; tone: "neutral" | "success" | "danger" | "warning" } {
  switch (m.status) {
    case "sent": return { text: "Sent", tone: "success" };
    case "pending": return m.createdAt && Date.now() - Date.parse(m.createdAt) > STALE_PENDING_MS ? { text: "Not confirmed as sent", tone: "warning" } : { text: "Sending…", tone: "neutral" };
    case "failed": return { text: m.statusMessage ?? "Couldn't send", tone: "danger" };
    default: return { text: m.statusMessage ?? m.status, tone: "neutral" };
  }
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC" }) + " UTC" : "");

export function AgentMessageList({ items, contactHref }: { items: AgentMessageView[]; contactHref: string }) {
  if (!items.length) return <p className="text-sm text-muted">No messages yet.</p>;
  return (
    <ul className="flex flex-col gap-2" data-testid="agent-messages">
      {items.map((m) => {
        const s = sendBadge(m);
        const r = m.replyStatus ? REPLY[m.replyStatus] : null;
        return (
          <li key={m.id} data-testid="agent-message" className="min-w-0 rounded-[16px] bg-subtle px-4 py-3 text-sm">
            <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="font-medium text-fg">To {m.agentName}</span>
              <Badge tone={s.tone}>{s.text}</Badge>
              {m.email && m.contactId ? <a className="min-w-0 max-w-full truncate text-xs text-muted hover:underline" href={`${contactHref}/${m.contactId}`}>{m.email}</a> : null}
              <span className="text-xs tabular-nums text-muted">{when(m.createdAt)}</span>
              {m.url ? <Link className="inline-flex items-center text-xs font-semibold text-accent underline-offset-2 hover:underline max-lg:min-h-11" href={m.url}>Open thread</Link> : null}
            </p>
            <p className="mt-1 whitespace-pre-wrap break-words text-muted">{m.text}</p>
            {r ? (
              <div data-testid="agent-reply" className="mt-2 border-l-2 border-border pl-3">
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <Badge tone={r.tone}>{r.text}</Badge>
                  {m.replyUrl ? <Link className="inline-flex items-center text-xs font-semibold text-accent underline-offset-2 hover:underline max-lg:min-h-11" href={m.replyUrl}>See the reply</Link> : null}
                  <span className="text-xs tabular-nums text-muted">{when(m.repliedAt)}</span>
                </p>
                {m.replyText ? <p className="mt-1 whitespace-pre-wrap break-words text-fg">{m.replyText}</p> : null}
              </div>
            ) : m.status === "sent" ? <p className="mt-1 text-xs text-muted">Waiting for the reply.</p> : null}
          </li>
        );
      })}
    </ul>
  );
}
