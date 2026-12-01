"use client";
/**
 * Client parts of the Developers page: endpoint cards (on/off, test, new secret, remove), the add-address dialog,
 * the receiving-address form and a copyable code block. Secrets are shown only through SecretOnce.
 */
import { Badge, Button, Checkbox, Field, Icon, Input, Modal, Select, Switch, cn, toast } from "@one/ui";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";
import type { RecordFieldDefinition } from "@one/contract";
import type { EndpointView, InboundHookView } from "../../server/service.ts";
import { WEBHOOK_EVENTS } from "../../webhooks/events.ts";
import { ActionButton, SecretOnce, ago, useIntApi } from "../kit.tsx";
import { GroupedTypeSelect } from "./FilesClient.tsx";
import { deliveryStatus } from "./words.ts";
import { quickUrlProblem } from "../connect/wording.ts";

const EVENT_LABEL = new Map<string, string>([...WEBHOOK_EVENTS.map((e) => [e.type, e.label] as [string, string]), ["integrations.test", "Test event"]]);
const GROUPS = [...new Set(WEBHOOK_EVENTS.map((e) => e.group))];
const eventLabel = (t: string) => EVENT_LABEL.get(t) ?? "Other event";

/* ───────────── endpoint card ───────────── */

export function EndpointCard({ ws, endpoint: e }: { ws: string; endpoint: EndpointView }) {
  const call = useIntApi(ws);
  const router = useRouter();
  const [, startNav] = useTransition();
  const [enabled, setEnabled] = useState(e.enabled);
  const [toggling, setToggling] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);

  async function toggle(v: boolean) {
    setToggling(true); setEnabled(v);
    try {
      await call(`webhooks/${e.id}`, "PATCH", { enabled: v });
      toast(v ? "Turned on. Events will be sent again." : "Turned off. No events will be sent.", { tone: "success" });
      startNav(() => router.refresh());
    } catch (err) {
      setEnabled(!v);
      toast((err as Error).message || "That did not work. Try again.", { tone: "danger" });
    } finally {
      setToggling(false);
    }
  }

  return (
    <li className="flex flex-col gap-4 rounded-lg bg-surface p-6 shadow-card max-lg:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="break-all font-mono text-sm font-medium text-fg">{e.url}</p>
          {e.description ? <p className="mt-1 text-[13px] text-muted">{e.description}</p> : null}
          <p className="mt-0.5 text-[13px] text-faint">Added {ago(e.createdAt)}</p>
        </div>
        <div className="flex min-h-10 shrink-0 items-center">
          <Switch checked={enabled} disabled={toggling} onChange={(v) => void toggle(v)} label={enabled ? "On" : "Off"} />
        </div>
      </div>

      {!e.enabled && e.disabledReason ? (
        <p className="flex items-start gap-3 rounded-[16px] bg-warning-soft py-3 pl-4 pr-3 text-sm text-fg">
          <Icon name="triangle-alert" size={16} className="mt-0.5 shrink-0 text-warning" />
          <span>{e.disabledReason} Fix the address, then turn it back on.</span>
        </p>
      ) : e.enabled && e.failingSince ? (
        <p className="flex items-start gap-3 rounded-[16px] bg-warning-soft py-3 pl-4 pr-3 text-sm text-fg">
          <Icon name="triangle-alert" size={16} className="mt-0.5 shrink-0 text-warning" />
          <span>{`This address has not answered correctly since ${ago(e.failingSince)}. We keep trying; it is turned off if it still fails after 3 days.`}</span>
        </p>
      ) : null}

      <div>
        <p className="text-2xs font-semibold text-faint">Sends</p>
        <div className="mt-1.5 flex flex-wrap gap-1.5">{e.events.map((t) => <Badge key={t}>{eventLabel(t)}</Badge>)}</div>
      </div>

      <div>
        <p className="text-2xs font-semibold text-faint">Last deliveries</p>
        {e.recent.length === 0 ? <p className="mt-1 text-[13px] text-faint">Nothing sent yet.</p> : (
          <ul className="mt-1.5 flex flex-col divide-y divide-border rounded-[16px] bg-subtle px-1.5">
            {e.recent.slice(0, 5).map((d, i) => {
              const s = deliveryStatus(d.status);
              return (
                <li key={`${d.at}-${i}`} className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-2.5 py-2 text-[13px]">
                  <Badge tone={s.tone}>{s.label}</Badge>
                  <span className="min-w-0 flex-1 text-fg">{eventLabel(d.eventType)}</span>
                  <span className="text-muted">{d.code ? `Answered ${d.code}` : "No answer"}</span>
                  <span className="text-faint">{ago(d.at)}</span>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {secret ? <SecretOnce label="New signing secret" value={secret} note="Copy it now and update your tool. The old secret has stopped working. You will not see this again." /> : null}

      <div className="flex flex-col gap-2 border-t border-border pt-4 @sm/main:flex-row @sm/main:flex-wrap">
        <ActionButton ws={ws} path={`webhooks/${e.id}/test`} icon="send" size="md" disabled={!enabled}
          onDone={(r: { ok?: boolean; status?: number | null }) => {
            if (r?.ok) toast(`Test event delivered. Your tool answered ${r.status}.`, { tone: "success" });
            else if (r?.status) toast(`Your tool answered with an error (code ${r.status}).`, { tone: "danger", description: "Check that the address is right and that it accepts POST requests." });
            else toast("We could not reach this address.", { tone: "danger", description: "Check that the address is right and publicly reachable." });
          }}>
          Send test event
        </ActionButton>
        <ActionButton ws={ws} path={`webhooks/${e.id}/rotate`} icon="key" size="md" then="none"
          confirm={{ title: "Make a new signing secret?", description: "The current secret stops working at once. Events will fail the signature check until you put the new secret in your tool.", confirmLabel: "Make a new secret", danger: true }}
          onDone={(r: { secret?: string }) => { if (r?.secret) setSecret(r.secret); }}>
          New signing secret
        </ActionButton>
        <ActionButton ws={ws} path={`webhooks/${e.id}`} method="DELETE" icon="trash-2" size="md" variant="ghost" success="Address removed."
          confirm={{ title: "Remove this address?", description: "We stop sending events to it right away. This cannot be undone.", confirmLabel: "Remove", danger: true }}>
          Remove
        </ActionButton>
      </div>
    </li>
  );
}

/* ───────────── add an address ───────────── */

export function AddEndpointButton({ ws, count }: { ws: string; count: number }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button icon="plus" onClick={() => setOpen(true)} disabled={count >= 20}>Add an address</Button>
      {open ? <AddEndpointModal ws={ws} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function AddEndpointModal({ ws, onClose }: { ws: string; onClose: () => void }) {
  const call = useIntApi(ws);
  const router = useRouter();
  const [, startNav] = useTransition();
  const urlId = useId(), descId = useId(), eventsErrId = useId();
  const [url, setUrl] = useState("");
  const [description, setDescription] = useState("");
  const [events, setEvents] = useState<Set<string>>(new Set());
  const [error, setError] = useState<{ url?: string; events?: string; other?: string }>({});
  const [saving, setSaving] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);

  function close() {
    if (secret) startNav(() => router.refresh());
    onClose();
  }
  function flip(t: string, on: boolean) {
    setEvents((s) => { const n = new Set(s); if (on) n.add(t); else n.delete(t); return n; });
    setError((x) => ({ ...x, events: undefined }));
  }
  function flipGroup(g: string, on: boolean) {
    setEvents((s) => { const n = new Set(s); for (const e of WEBHOOK_EVENTS) if (e.group === g) { if (on) n.add(e.type); else n.delete(e.type); } return n; });
    setError((x) => ({ ...x, events: undefined }));
  }

  async function save() {
    const next: typeof error = {};
    const u = url.trim();
    // Design B m9: the message names the real cause (local address, missing https://, not a web address).
    const urlProblem = quickUrlProblem(u);
    if (urlProblem) next.url = urlProblem;
    if (events.size === 0) next.events = "Pick at least one event to send.";
    setError(next);
    if (next.url || next.events) {
      // Bring the first problem into view (the event list is below the fold of the dialog on most screens).
      requestAnimationFrame(() => {
        const el = document.getElementById(next.url ? urlId : eventsErrId);
        el?.scrollIntoView({ block: "center", behavior: "smooth" });
        if (next.url) (el as HTMLInputElement | null)?.focus();
      });
      return;
    }
    setSaving(true);
    try {
      const r = await call<{ id: string; secret: string }>("webhooks", "POST", { url: u, description: description.trim() || undefined, events: [...events] });
      setSecret(r.secret);
    } catch (e) {
      const msg = (e as Error).message || "That did not work. Try again.";
      if (/address|https|web/i.test(msg)) {
        setError({ url: msg });
        // Check A m11: bring the field back into view with its message.
        requestAnimationFrame(() => { const el = document.getElementById(urlId); el?.scrollIntoView({ block: "center" }); (el as HTMLInputElement | null)?.focus(); });
      } else setError({ other: msg });
    } finally {
      setSaving(false);
    }
  }

  if (secret) {
    return (
      <Modal open onClose={close} title="Address added" footer={<Button onClick={close}>Done</Button>}>
        <div className="flex flex-col gap-3">
          <p className="text-sm text-fg">Put this signing secret in your tool so it can check that events come from One.</p>
          <SecretOnce label="Signing secret" value={secret} />
        </div>
      </Modal>
    );
  }

  return (
    <Modal open onClose={close} title="Add an address" size="lg"
      footer={<><Button variant="ghost" onClick={close}>Cancel</Button><Button loading={saving} onClick={() => void save()}>Add address</Button></>}>
      <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <Field label="Web address (URL)" htmlFor={urlId} error={error.url} hint="Must start with https://">
          <Input id={urlId} type="url" inputMode="url" autoComplete="off" placeholder="https://hooks.example.com/one" value={url}
            onChange={(e) => { setUrl(e.target.value); setError((x) => ({ ...x, url: undefined })); }} />
        </Field>
        <Field label="Description (optional)" htmlFor={descId} hint="So you remember what it is for, for example Zapier: new deals.">
          <Input id={descId} value={description} maxLength={200} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        <fieldset className="flex flex-col gap-3">
          <legend className="text-sm font-semibold text-fg">Events to send</legend>
          {GROUPS.map((g) => {
            const list = WEBHOOK_EVENTS.filter((e) => e.group === g);
            const all = list.every((e) => events.has(e.type));
            return (
              <div key={g} className="rounded-[16px] bg-subtle px-4 py-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-sm font-semibold text-fg">{g}</p>
                  <Button type="button" variant="ghost" size="sm" onClick={() => flipGroup(g, !all)}>{all ? `Clear ${g}` : `Select all in ${g}`}</Button>
                </div>
                <div className="mt-2 grid grid-cols-1 gap-1 sm:grid-cols-2">
                  {list.map((e) => (
                    <div key={e.type} className="flex min-h-10 items-center">
                      <Checkbox checked={events.has(e.type)} onChange={(ev) => flip(e.type, ev.target.checked)} label={e.label} />
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
          {error.events ? <p id={eventsErrId} role="alert" className="text-[13px] font-medium text-danger">{error.events}</p> : null}
        </fieldset>
        {error.other ? <p role="alert" className="text-[13px] font-medium text-danger">{error.other}</p> : null}
        <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
      </form>
    </Modal>
  );
}

/* ───────────── receiving address ───────────── */

type Scheme = "one_hmac" | "svix" | "token_only";
const SCHEMES: { value: Scheme; label: string; hint: string }[] = [
  { value: "one_hmac", label: "Signed with a shared secret (One-Signature)", hint: "Your tool signs each request the same way we sign ours (see ‘How to check that a request came from One’ at the end of this page), with a secret you make up." },
  { value: "svix", label: "Svix / Resend", hint: "For services that sign with Svix, such as Resend. Paste the signing secret they show (it starts with whsec_)." },
  { value: "token_only", label: "No signature (only the private address)", hint: "For tools that cannot sign requests. Anyone who learns the address can send to it." },
];

export interface HookType { ref: string; label: string; app: string; fields: RecordFieldDefinition[]; importOptions?: RecordFieldDefinition[] }

const SCHEME_WORDS: Record<string, string> = { one_hmac: "Shared secret (One-Signature)", svix: "Svix / Resend", token_only: "No signature", stripe: "Stripe", twilio: "Twilio" };

/** Small example body for a record type: its required fields first, then others, up to 4. */
function exampleJson(t: HookType | undefined): string {
  if (!t) return "";
  const fields = [...t.fields.filter((f) => f.required), ...t.fields.filter((f) => !f.required)].slice(0, 4);
  const val = (f: RecordFieldDefinition): unknown => {
    switch (f.type) {
      case "email": return "ada@example.com";
      case "phone": return "+1 555 0100";
      case "url": return "https://example.com";
      case "number": return 3;
      case "money": return 120.5;
      case "boolean": return true;
      case "date": return "2026-01-31";
      case "datetime": return "2026-01-31T09:30:00Z";
      case "select": return f.options?.[0]?.value ?? "value";
      case "list": return ["first", "second"];
      default: return /name/i.test(f.key) ? (/company|account|organi/i.test(f.key + f.label) ? "Acme Ltd" : "Ada Lovelace") : `Example ${f.label.toLowerCase()}`;
    }
  };
  return JSON.stringify(Object.fromEntries(fields.map((f) => [f.key, val(f)])), null, 2);
}

export function InboundList({ ws, hooks }: { ws: string; hooks: InboundHookView[] }) {
  return (
    <ul className="flex flex-col divide-y divide-border rounded-lg bg-surface p-1.5 shadow-card">
      {hooks.map((h) => (
        <li key={h.id} className="flex min-h-14 flex-col gap-2 px-4 py-3 @sm/main:flex-row @sm/main:items-center @sm/main:gap-4">
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-fg">
              {`Receives ${h.recordLabel ? h.recordLabel.toLowerCase() : "records"}`}
              {!h.enabled ? <Badge>Off</Badge> : null}
            </p>
            <p className="mt-0.5 text-[13px] text-muted">
              {`${SCHEME_WORDS[h.scheme] ?? "Signed requests"} · last received ${ago(h.lastReceivedAt)} · created ${ago(h.createdAt)}`}
            </p>
            {h.rejectedCount > 0 ? (
              <p className="mt-1 flex items-center gap-1.5 text-[13px] font-medium text-warning"><Icon name="triangle-alert" size={14} />
                {`${h.rejectedCount.toLocaleString("en")} request${h.rejectedCount === 1 ? " was" : "s were"} refused because the signature did not match.`}</p>
            ) : null}
          </div>
          <div className="[&>*]:w-full @sm/main:[&>*]:w-auto">
            <ActionButton ws={ws} path={`hooks/${h.id}`} method="DELETE" icon="trash-2" size="md" variant="ghost" success="Receiving address removed."
              confirm={{ title: "Remove this receiving address?", description: "Anything still sending to it will be refused from now on. This cannot be undone.", confirmLabel: "Remove", danger: true }}>
              Remove
            </ActionButton>
          </div>
        </li>
      ))}
    </ul>
  );
}

export function InboundForm({ ws, types }: { ws: string; types: HookType[] }) {
  const call = useIntApi(ws);
  const router = useRouter();
  const [, startNav] = useTransition();
  const secretId = useId(), groupName = useId(), typeId = useId();
  const [recordRef, setRecordRef] = useState(types.length === 1 ? types[0]!.ref : "");
  const [scheme, setScheme] = useState<Scheme>("one_hmac");
  const [signingSecret, setSigningSecret] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const needsSecret = scheme !== "token_only";
  const [choices, setChoices] = useState<Record<string, string>>({});
  const chosen = types.find((t) => t.ref === recordRef);
  // Check A M2: list-level choices the app asks for (e.g. email permission), made once for this address.
  const listOptions = (chosen?.importOptions ?? []).filter((o) => o.options?.length);

  const example = exampleJson(chosen);

  async function create() {
    if (!recordRef) { setError("Choose what kind of records this address receives."); return; }
    const missing = listOptions.find((o) => o.required && !choices[o.key]);
    if (missing) { setError(`Choose ${missing.label.toLowerCase()} for this address.`); return; }
    const s = signingSecret.trim();
    if (needsSecret && s.length < 16) { setError(scheme === "svix" ? "Paste the signing secret from the service. It starts with whsec_." : "The secret must be at least 16 characters. Longer and random is safer."); return; }
    if (scheme === "svix" && !s.startsWith("whsec_")) { setError("A Svix or Resend signing secret starts with whsec_."); return; }
    setSaving(true); setError(null);
    try {
      const r = await call<{ url: string }>("hooks", "POST", { scheme, recordRef, options: Object.fromEntries(listOptions.filter((o) => choices[o.key]).map((o) => [o.key, choices[o.key]!])), ...(needsSecret ? { signingSecret: s } : {}) });
      setUrl(r.url); setSigningSecret("");
      startNav(() => router.refresh());
    } catch (e) {
      setError((e as Error).message || "That did not work. Try again.");
    } finally {
      setSaving(false);
    }
  }

  if (url) {
    return (
      <div className="flex flex-col gap-3">
        <SecretOnce label="Your receiving address" value={url} note="Copy it now and paste it into your tool. Keep it private. You will not see it again." />
        <p className="text-[13px] text-faint">Each request answers with how many records were added or updated, and any problems, so your tool can log them.</p>
        <div><Button variant="secondary" icon="plus" onClick={() => setUrl(null)}>Create another address</Button></div>
      </div>
    );
  }

  return (
    <form className="flex w-full flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void create(); }}>
      <div className="@sm/main:max-w-sm">
        <Field label="What does this address receive?" htmlFor={typeId}>
          <GroupedTypeSelect id={typeId} value={recordRef} onChange={(v) => { setRecordRef(v); setChoices({}); setError(null); }} types={types} placeholder="Choose a kind of record" />
        </Field>
      </div>
      {listOptions.map((o) => (
        <div key={o.key} className="@sm/main:max-w-sm">
          <Field label={o.label} htmlFor={`${typeId}-${o.key}`} hint="Applies to every record this address receives.">
            <Select id={`${typeId}-${o.key}`} value={choices[o.key] ?? ""}
              options={[{ value: "", label: o.required ? "Choose…" : "None" }, ...(o.options ?? [])]}
              onChange={(e) => { setChoices((c) => ({ ...c, [o.key]: e.target.value })); setError(null); }} />
          </Field>
        </div>
      ))}
      {example ? (
        <div className="flex flex-col gap-1">
          <CodeBlock label="Example of what your tool sends" code={example} />
          <p className="text-[13px] text-faint">Use the field names or the names you see in One. A list of up to 200 records in one request also works.</p>
        </div>
      ) : null}
      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1.5 text-[13px] font-semibold text-fg">How does your tool prove the request is real?</legend>
        {SCHEMES.map((s) => (
          <label key={s.value} className={cn("flex min-h-11 cursor-pointer items-start gap-3 rounded-[16px] py-3 pl-4 pr-3", scheme === s.value ? "bg-accent-soft shadow-[inset_0_0_0_1.5px_rgb(var(--one-accent))]" : "bg-subtle hover:bg-border/60")}>
            <input type="radio" name={groupName} value={s.value} checked={scheme === s.value} className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
              onChange={() => { setScheme(s.value); setError(null); }} />
            <span className="min-w-0">
              <span className="block text-sm font-semibold text-fg">{s.label}</span>
              <span className="mt-0.5 block text-[13px] text-muted">{s.hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {scheme === "token_only" ? (
        <p className="flex items-start gap-3 rounded-[16px] bg-warning-soft py-3 pl-4 pr-3 text-sm text-fg">
          <Icon name="triangle-alert" size={16} className="mt-0.5 shrink-0 text-warning" />
          <span>Without a signature, the address itself is the only protection. Use this only when your tool cannot sign, and never share the address.</span>
        </p>
      ) : (
        <Field label={scheme === "svix" ? "Signing secret from the service" : "Shared secret"} htmlFor={secretId}
          hint={scheme === "svix" ? "It starts with whsec_." : "At least 16 characters. Make up a long random one and put the same one in your tool."}>
          <Input id={secretId} type="password" autoComplete="off" spellCheck={false} value={signingSecret} className="w-full"
            onChange={(e) => { setSigningSecret(e.target.value); setError(null); }} />
        </Field>
      )}
      {error ? <p role="alert" className="text-[13px] font-medium text-danger">{error}</p> : null}
      <div className="flex justify-end [&>*]:w-full @sm/main:[&>*]:w-auto">
        <Button type="submit" icon="plus" loading={saving}>Create a receiving address</Button>
      </div>
    </form>
  );
}

/* ───────────── code block ───────────── */

export function CodeBlock({ label, code }: { label: string; code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="overflow-hidden rounded-[16px] bg-subtle">
      <div className="flex items-center justify-between gap-2 py-1.5 pl-4 pr-1.5">
        <span className="text-2xs font-semibold text-faint">{label}</span>
        <Button className="max-lg:min-h-11" type="button" size="sm" variant="ghost" icon={copied ? "check" : "copy"}
          onClick={async () => { try { await navigator.clipboard.writeText(code); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch { toast("Copy did not work. Select the text and copy it.", { tone: "danger" }); } }}>
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <pre className="mx-1.5 mb-1.5 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-[12px] bg-surface p-3.5 font-mono text-xs leading-relaxed text-fg @sm/main:whitespace-pre @sm/main:[overflow-wrap:normal]"><code>{code}</code></pre>
    </div>
  );
}
