"use client";
import { Button, Card, controlClass, Field, Input, Markdown, Select, toast } from "@one/ui";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { useCrmApi } from "../kit.tsx";
import { insertAtCaret, MergePicker, preview } from "./b-merge.tsx";

export interface TemplateInit { id: string | null; kind: string; name: string; subject: string; body: string }

const KINDS = [
  { value: "email", label: "Email" },
  { value: "sms", label: "Text message" },
  { value: "telegram", label: "Telegram" },
  { value: "agreement", label: "Agreement" },
];

export function TemplateEditor({ ws, base, init, kinds, sender, workspace, readOnly }: {
  ws: string; base: string; init: TemplateInit; kinds: string[]; sender: string; workspace: string; readOnly: boolean;
}) {
  const call = useCrmApi(ws);
  const router = useRouter();
  const [kind, setKind] = useState(init.kind);
  const [name, setName] = useState(init.name);
  const [subject, setSubject] = useState(init.subject);
  const [body, setBody] = useState(init.body);
  const [busy, setBusy] = useState(false);
  const subjectRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const last = useRef<"subject" | "body">("body");

  function pick(token: string) {
    if (last.current === "subject" && kind === "email") setSubject((v) => insertAtCaret(subjectRef.current, v, token));
    else setBody((v) => insertAtCaret(bodyRef.current, v, token));
  }

  async function save() {
    setBusy(true);
    try {
      const t = await call<{ id: string }>("templates", "POST", { id: init.id ?? undefined, kind, name, subject: kind === "email" ? subject : undefined, body });
      toast("Template saved", { tone: "success" });
      if (!init.id) router.push(`${base}/templates/${t.id}`);
      else router.refresh();
    } catch (e) {
      toast((e as Error).message || "Couldn't save.", { tone: "danger" });
    } finally { setBusy(false); }
  }

  const rendered = preview(body, sender, workspace);
  return (
    <div className="grid gap-4 @lg/main:grid-cols-2">
      <Card>
        <div className="flex flex-col gap-4">
          <div className="grid gap-4 @sm/main:grid-cols-2">
            <Field label="Name" htmlFor="t-name">
              <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} disabled={readOnly} placeholder="Intro email" />
            </Field>
            <Field label="Type" htmlFor="t-kind" hint={init.id ? "The type can't change after saving." : undefined}>
              <Select value={kind} onChange={(e) => setKind(e.target.value)} disabled={readOnly || !!init.id}
                options={KINDS.filter((k) => kinds.includes(k.value) || k.value === init.kind)} />
            </Field>
          </div>
          {kind === "email" ? (
            <Field label="Subject" htmlFor="t-subject">
              <input id="t-subject" className={`${controlClass} h-10 max-lg:h-11`} ref={subjectRef} value={subject} onChange={(e) => setSubject(e.target.value)} onFocus={() => { last.current = "subject"; }} maxLength={300} disabled={readOnly} />
            </Field>
          ) : null}
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="t-body" className="text-sm font-medium text-fg">{kind === "agreement" ? "Document (Markdown)" : "Message"}</label>
              {!readOnly ? <MergePicker onPick={pick} /> : null}
            </div>
            <textarea id="t-body" ref={bodyRef} rows={kind === "agreement" ? 16 : 10} value={body} onChange={(e) => setBody(e.target.value)}
              onFocus={() => { last.current = "body"; }} disabled={readOnly} className={`${controlClass} min-h-[72px] py-2 font-mono text-[13px] leading-relaxed`} />
          </div>
          {!readOnly ? (
            <div className="flex justify-end">
              <Button variant="primary" size="md" loading={busy} onClick={save} disabled={!name.trim() || !body.trim()}>Save template</Button>
            </div>
          ) : null}
        </div>
      </Card>
      <Card title="Preview" description="Filled in with sample values.">
        {kind === "email" ? <p className="mb-3 break-words text-sm font-medium text-fg">{preview(subject, sender, workspace, true) || <span className="text-faint">No subject</span>}</p> : null}
        {kind === "agreement"
          ? <Markdown source={rendered} />
          : <p className="whitespace-pre-wrap break-words text-sm text-fg">{rendered || <span className="text-faint">Nothing written yet.</span>}</p>}
      </Card>
    </div>
  );
}
