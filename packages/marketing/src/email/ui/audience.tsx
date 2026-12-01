"use client";
/** Audience screens (client parts): add contact, import, contact actions, segments + rule builder. */
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, ConfirmDialog, Modal, cn, controlClass, toast } from "@one/ui";
import { CONSENT_CHOICES, buildRule, flattenRule, type ConsentChoice, type FlatRule } from "../lib/util.ts";
import { api, Choice, ErrorList, FIELD_BOX, RadioCards, Row, ICON_TAP, TAP, TextField, useAction } from "./shared.tsx";

type Op = FlatRule["conditions"][number]["op"];

export function AddContactButton({ slug }: { slug: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [tags, setTags] = useState("");
  const [consent, setConsent] = useState<ConsentChoice | "">("");
  const a = useAction();
  const save = () => a.run("save", async () => {
    const r = await api<{ contact: { id: string }; created: boolean }>(slug, "contacts", "POST", { email, name, tags, consent });
    toast(r.created ? "Contact added." : "Contact updated.", { tone: "success" });
    setOpen(false);
    setEmail(""); setName(""); setTags(""); setConsent("");
    router.refresh();
  });
  return (
    <>
      <Button icon="user-plus" className={TAP} onClick={() => setOpen(true)}>Add contact</Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Add a contact"
        footer={<Row className="justify-end"><Button variant="secondary" className={TAP} onClick={() => setOpen(false)}>Cancel</Button><Button className={TAP} loading={a.busy === "save"} onClick={save}>Add contact</Button></Row>}>
        <div className="flex flex-col gap-4">
          <TextField id="c-email" label="Email" type="email" value={email} onChange={setEmail} />
          <TextField id="c-name" label="Name (optional)" value={name} onChange={setName} />
          <TextField id="c-tags" label="Tags (optional)" value={tags} onChange={setTags} hint="Separate with commas, e.g. customer, newsletter" />
          <RadioCards name="c-consent" legend="Did they agree to get emails?" value={consent} onChange={setConsent} options={CONSENT_CHOICES} />
          <ErrorList errors={a.errors} />
        </div>
      </Modal>
    </>
  );
}

export function ImportForm({ slug, backHref }: { slug: string; backHref: string }) {
  const router = useRouter();
  const [csv, setCsv] = useState("");
  const [tags, setTags] = useState("");
  const [consent, setConsent] = useState<ConsentChoice | "">("");
  const [result, setResult] = useState<{ created: number; updated: number; notResubscribed: number; errorCount: number; errors: Array<{ line: number; message: string }> } | null>(null);
  const a = useAction();
  return (
    <div className="flex max-w-2xl flex-col gap-4">
      <TextField id="imp-csv" label="Contacts" multiline rows={10} value={csv} onChange={setCsv}
        placeholder={"email, name, tags\nana@example.com, Ana Ruiz, customer\nbo@example.com, Bo Chen"}
        hint="Paste from a spreadsheet: one person per line, as email, name, tags. A header line is fine. Up to 5,000 at a time." />
      <TextField id="imp-tags" label="Add these tags to everyone (optional)" value={tags} onChange={setTags} />
      <RadioCards name="imp-consent" legend="Did these people agree to get emails?" value={consent} onChange={setConsent} options={CONSENT_CHOICES} />
      <p className="text-xs text-muted">People who unsubscribed before stay unsubscribed.</p>
      <ErrorList errors={a.errors} />
      {result ? (
        <div role="status" className="rounded-[16px] bg-subtle py-3 pl-4 pr-3 text-sm">
          <p className="font-medium text-fg">{result.created} added, {result.updated} updated{result.notResubscribed ? `, ${result.notResubscribed} not subscribed (unsubscribed before, or no permission in CRM)` : ""}.</p>
          {result.errorCount ? (
            <ul className="mt-1 list-disc pl-5 text-muted">
              {result.errors.slice(0, 10).map((e) => <li key={e.line}>Line {e.line}: {e.message}</li>)}
              {result.errorCount > 10 ? <li>and {result.errorCount - 10} more lines skipped</li> : null}
            </ul>
          ) : null}
        </div>
      ) : null}
      <Row>
        <Button className={TAP} icon="upload" loading={a.busy === "imp"} onClick={() => a.run("imp", async () => {
          const r = await api(slug, "contacts/import", "POST", { csv, tags, consent });
          setResult(r);
          toast("Import finished.", { tone: "success" });
          router.refresh();
        })}>Import contacts</Button>
        <Button variant="ghost" className={TAP} href={backHref}>Back to audience</Button>
      </Row>
    </div>
  );
}

export function ContactActions({ slug, id, name, tags, canUnsubscribe, listHref }: { slug: string; id: string; name: string; tags: string[]; canUnsubscribe: boolean; listHref: string }) {
  const router = useRouter();
  const [n, setN] = useState(name);
  const [t, setT] = useState(tags.join(", "));
  const [confirm, setConfirm] = useState<"unsub" | "delete" | null>(null);
  const a = useAction();
  return (
    <div className="flex flex-col gap-4 rounded-lg bg-surface p-5 shadow-card @lg/main:p-6">
      <div className="grid gap-4 @md/main:grid-cols-2">
        <TextField id="ct-name" label="Name" value={n} onChange={setN} />
        <TextField id="ct-tags" label="Tags" value={t} onChange={setT} hint="Separate with commas." />
      </div>
      <ErrorList errors={a.errors} />
      <Row>
        <Button className={TAP} loading={a.busy === "save"} onClick={() => a.run("save", async () => {
          await api(slug, `contacts/${id}`, "PATCH", { name: n, tags: t });
          toast("Saved.", { tone: "success" });
          router.refresh();
        })}>Save</Button>
        {canUnsubscribe ? <Button variant="secondary" className={TAP} onClick={() => setConfirm("unsub")}>Unsubscribe</Button> : null}
        <Button variant="ghost" className={TAP} icon="trash-2" onClick={() => setConfirm("delete")}>Delete</Button>
      </Row>
      <ConfirmDialog open={confirm === "unsub"} onClose={() => setConfirm(null)} title="Stop emailing this person?"
        description="They won't get marketing emails any more and leave any sequence they're in." confirmLabel="Unsubscribe"
        onConfirm={async () => { setConfirm(null); await a.run("unsub", async () => { await api(slug, `contacts/${id}/unsubscribe`, "POST"); toast("Unsubscribed.", { tone: "success" }); router.refresh(); }); }} />
      <ConfirmDialog open={confirm === "delete"} onClose={() => setConfirm(null)} tone="danger" title="Delete this contact?"
        description="Their details are erased. Email counts stay in your reports without the address." confirmLabel="Delete"
        onConfirm={async () => { setConfirm(null); await a.run("del", async () => { await api(slug, `contacts/${id}`, "DELETE"); toast("Contact deleted."); router.push(listHref); router.refresh(); }); }} />
    </div>
  );
}

/* ───────── segments ───────── */

const FIELDS = [
  { value: "consent", label: "Email permission" }, { value: "tags", label: "Tags" }, { value: "email", label: "Email" }, { value: "name", label: "Name" },
  { value: "created_at", label: "Added" }, { value: "last_engaged_at", label: "Last opened or clicked" }, { value: "attrs.customer", label: "Is a customer" }, { value: "attrs.stage", label: "Sales stage" },
];
const OPS: Record<string, Array<{ value: Op; label: string }>> = {
  consent: [{ value: "eq", label: "is" }, { value: "neq", label: "is not" }],
  tags: [{ value: "has_tag", label: "has tag" }, { value: "lacks_tag", label: "doesn't have tag" }],
  email: [{ value: "contains", label: "contains" }, { value: "not_contains", label: "doesn't contain" }, { value: "eq", label: "is" }],
  name: [{ value: "contains", label: "contains" }, { value: "exists", label: "is filled in" }, { value: "not_exists", label: "is empty" }],
  created_at: [{ value: "within_days", label: "in the last ... days" }, { value: "older_than_days", label: "more than ... days ago" }],
  last_engaged_at: [{ value: "within_days", label: "in the last ... days" }, { value: "older_than_days", label: "more than ... days ago" }, { value: "not_exists", label: "never" }],
  "attrs.customer": [{ value: "eq", label: "is" }],
  "attrs.stage": [{ value: "eq", label: "is" }, { value: "neq", label: "is not" }],
};
const CONSENTS = [
  { value: "subscribed", label: "Subscribed" }, { value: "pending", label: "No consent yet" }, { value: "unsubscribed", label: "Unsubscribed" },
  { value: "bounced", label: "Bounced" }, { value: "complained", label: "Marked as spam" },
];
const noValue = (op: string) => op === "exists" || op === "not_exists";

export function RuleBuilder({ value, onChange }: { value: FlatRule; onChange: (v: FlatRule) => void }) {
  const set = (i: number, patch: Partial<FlatRule["conditions"][number]>) =>
    onChange({ ...value, conditions: value.conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  return (
    <div className="flex flex-col gap-3 @container/rule">
      <Choice id="rule-match" label="People who match" value={value.match} onChange={(v) => onChange({ ...value, match: v as "all" | "any" })}
        options={[{ value: "all", label: "all of these" }, { value: "any", label: "any of these" }]} />
      {value.conditions.map((c, i) => {
        const ops = OPS[c.field] ?? [{ value: "eq" as Op, label: "is" }, { value: "contains" as Op, label: "contains" }];
        return (
          <div key={i} className="grid gap-2 rounded-[16px] bg-subtle p-2.5 @[560px]/rule:grid-cols-[1fr_1fr_1fr_auto]">
            <Choice id={`rf-${i}`} value={c.field} options={FIELDS}
              onChange={(f) => set(i, { field: f, op: (OPS[f] ?? [{ value: "eq" }])[0]!.value as Op, value: f === "consent" ? "subscribed" : f === "attrs.customer" ? "true" : "" })} />
            <Choice id={`ro-${i}`} value={c.op} options={ops} onChange={(o) => set(i, { op: o as Op })} />
            {noValue(c.op) ? <span /> : c.field === "consent" ? (
              <Choice id={`rv-${i}`} value={String(c.value ?? "")} options={CONSENTS} onChange={(v) => set(i, { value: v })} />
            ) : c.field === "attrs.customer" ? (
              <Choice id={`rv-${i}`} value={String(c.value ?? "true")} options={[{ value: "true", label: "yes" }, { value: "false", label: "no" }]} onChange={(v) => set(i, { value: v })} />
            ) : (
              <input aria-label="Value" className={cn(controlClass, FIELD_BOX)} value={String(c.value ?? "")}
                inputMode={c.op.endsWith("_days") ? "numeric" : undefined} onChange={(e) => set(i, { value: e.target.value })} />
            )}
            <Button variant="ghost" icon="x" aria-label="Remove condition" className={ICON_TAP} onClick={() => onChange({ ...value, conditions: value.conditions.filter((_, j) => j !== i) })} />
          </div>
        );
      })}
      <div>
        <Button variant="secondary" icon="plus" className={TAP} onClick={() => onChange({ ...value, conditions: [...value.conditions, { field: "tags", op: "has_tag", value: "" }] })}>Add condition</Button>
      </div>
    </div>
  );
}

export function NewSegmentButton({ slug, baseHref }: { slug: string; baseHref: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"static" | "rule" | "">("");
  const [rule, setRule] = useState<FlatRule>({ match: "all", conditions: [{ field: "consent", op: "eq", value: "subscribed" }, { field: "tags", op: "has_tag", value: "" }] });
  const a = useAction();
  return (
    <>
      <Button icon="plus" className={TAP} onClick={() => setOpen(true)}>New segment</Button>
      <Modal open={open} onClose={() => setOpen(false)} title="New segment" size="lg"
        footer={<Row className="justify-end"><Button variant="secondary" className={TAP} onClick={() => setOpen(false)}>Cancel</Button>
          <Button className={TAP} loading={a.busy === "c"} onClick={() => a.run("c", async () => {
            const r = await api<{ segment: { id: string } }>(slug, "segments", "POST", { name, kind, rule: kind === "rule" ? buildRule(rule) : undefined });
            setOpen(false);
            router.push(`${baseHref}/${r.segment.id}`);
          })}>Create segment</Button></Row>}>
        <div className="flex flex-col gap-4">
          <TextField id="sg-name" label="Name" value={name} onChange={setName} placeholder="e.g. Newsletter readers" />
          <RadioCards name="sg-kind" legend="How do people get in?" value={kind} onChange={setKind} options={[
            { value: "rule", label: "Automatically, by a rule", hint: "Updates on its own, e.g. everyone tagged 'vip'." },
            { value: "static", label: "I add them myself", hint: "A fixed list. Adding someone can start a sequence." },
          ]} />
          {kind === "rule" ? <RuleBuilder value={rule} onChange={setRule} /> : null}
          <ErrorList errors={a.errors} />
        </div>
      </Modal>
    </>
  );
}

export function SegmentEditor({ slug, id, name, kind, rule, system, listHref }: { slug: string; id: string; name: string; kind: "static" | "rule"; rule: unknown; system: boolean; listHref: string }) {
  const router = useRouter();
  const [n, setN] = useState(name);
  const [flat, setFlat] = useState<FlatRule>(() => flattenRule(rule));
  const [emails, setEmails] = useState("");
  const [preview, setPreview] = useState<{ count: number; subscribed: number } | null>(null);
  const [confirm, setConfirm] = useState(false);
  const a = useAction();
  return (
    <div className="flex flex-col gap-4">
      <TextField id="se-name" label="Name" value={n} onChange={setN} />
      {kind === "rule" && !system ? (
        <>
          <RuleBuilder value={flat} onChange={(v) => { setFlat(v); setPreview(null); }} />
          {preview ? <p role="status" className="text-sm text-muted">{preview.count} people match, {preview.subscribed} of them subscribed.</p> : null}
        </>
      ) : null}
      <ErrorList errors={a.errors} />
      <Row>
        <Button className={TAP} loading={a.busy === "save"} onClick={() => a.run("save", async () => {
          await api(slug, `segments/${id}`, "PATCH", kind === "rule" && !system ? { name: n, rule: buildRule(flat) } : { name: n });
          toast("Segment saved.", { tone: "success" });
          router.refresh();
        })}>Save</Button>
        {kind === "rule" && !system ? <Button variant="secondary" className={TAP} loading={a.busy === "prev"} onClick={() => a.run("prev", async () => setPreview(await api(slug, "segments/preview", "POST", { rule: buildRule(flat) })))}>Count matches</Button> : null}
        {!system ? <Button variant="ghost" icon="trash-2" className={TAP} onClick={() => setConfirm(true)}>Delete</Button> : null}
      </Row>
      {kind === "static" ? (
        <div className="flex flex-col gap-2 border-t border-border pt-4">
          <TextField id="se-add" label="Add people by email" value={emails} onChange={setEmails} multiline rows={2} hint="They must already be in your audience. Separate with commas or new lines." />
          <div>
            <Button variant="secondary" icon="user-plus" className={TAP} loading={a.busy === "add"} onClick={() => a.run("add", async () => {
              const r = await api<{ added: number; notFound: string[] }>(slug, `segments/${id}/members`, "POST", { emails });
              toast(`${r.added} added${r.notFound.length ? `; not in your audience: ${r.notFound.slice(0, 3).join(", ")}` : ""}.`, { tone: r.notFound.length ? "warning" : "success" });
              setEmails("");
              router.refresh();
            })}>Add to segment</Button>
          </div>
        </div>
      ) : null}
      <ConfirmDialog open={confirm} onClose={() => setConfirm(false)} tone="danger" title="Delete this segment?" description="The people stay in your audience." confirmLabel="Delete"
        onConfirm={async () => { setConfirm(false); await a.run("del", async () => { await api(slug, `segments/${id}`, "DELETE"); router.push(listHref); router.refresh(); }); }} />
    </div>
  );
}

export function RemoveMemberButton({ slug, segmentId, contactId }: { slug: string; segmentId: string; contactId: string }) {
  const router = useRouter();
  const a = useAction();
  return (
    <Button variant="ghost" size="sm" icon="x" aria-label="Remove from segment" className={ICON_TAP} loading={a.busy === "r"}
      onClick={() => a.run("r", async () => { await api(slug, `segments/${segmentId}/members/${contactId}`, "DELETE"); router.refresh(); })} />
  );
}
