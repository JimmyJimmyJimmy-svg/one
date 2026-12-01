"use client";
/** CSV import: pick file -> preview with column mapping -> run -> result (+ error file). */
import { Badge, Button, Card, Field, Select, toast } from "@one/ui";
import { useRouter } from "next/navigation";
import { useState, type ChangeEvent } from "react";
import { useCrmApi } from "../kit.tsx";

type Entity = "contact" | "company";
interface Preview {
  header: string[];
  mapping: (string | null)[];
  counts: Record<string, number>;
  sample: { op: string; data: Record<string, unknown> }[];
  errors: { row: number; message: string; field?: string }[];
  dryRun: boolean;
  errorCsv?: string | null;
}

const FIELD_LABEL: Record<string, string> = {
  first_name: "First name", last_name: "Last name", full_name: "Full name", email: "Email", phone: "Phone", title: "Job title",
  company_name: "Company", company_domain: "Company website", timezone: "Time zone", lifecycle: "Stage", telegram_username: "Telegram",
  notes: "Notes", name: "Name", domain: "Website", industry: "Industry", size_band: "Size", website: "Website URL", description: "Description",
};
const OP_LABEL: Record<string, string> = { create: "New", update: "Update", skip: "Skip" };
const COUNT_LABEL: Record<string, string> = { created: "new", updated: "updated", skipped: "skipped", errors: "with errors" };

export function ImportWizard({ ws, fields, contactsHref, companiesHref }: { ws: string; fields: Record<Entity, string[]>; contactsHref: string; companiesHref: string }) {
  const call = useCrmApi(ws);
  const router = useRouter();
  const [entity, setEntity] = useState<Entity>("contact");
  const [csv, setCsv] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [mapping, setMapping] = useState<(string | null)[]>([]);
  const [result, setResult] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);

  async function check(text: string, ent: Entity, map?: (string | null)[]) {
    setBusy(true);
    try {
      const p = await call<Preview>("import", "POST", { entity: ent, csv: text, dryRun: true, mapping: map });
      setPreview(p); setMapping(p.mapping);
    } catch (err) { toast((err as Error).message || "The file can't be read.", { tone: "danger" }); setPreview(null); }
    finally { setBusy(false); }
  }
  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    if (!f) return;
    if (f.size > 4_000_000) { toast("That file is too large (4 MB max).", { tone: "danger" }); return; }
    const text = await f.text();
    setCsv(text); setFileName(f.name); setResult(null);
    await check(text, entity);
  }
  async function run() {
    if (!csv) return;
    setBusy(true);
    try {
      const r = await call<Preview>("import", "POST", { entity, csv, dryRun: false, mapping });
      setResult(r); setPreview(null);
      toast("Import finished", { tone: "success" });
      router.refresh();
    } catch (err) { toast((err as Error).message || "Import failed.", { tone: "danger" }); }
    finally { setBusy(false); }
  }
  function downloadErrors() {
    if (!result?.errorCsv) return;
    const url = URL.createObjectURL(new Blob([result.errorCsv], { type: "text/csv" }));
    const a = document.createElement("a"); a.href = url; a.download = "import-errors.csv"; a.click(); URL.revokeObjectURL(url);
  }
  function reset() { setCsv(null); setFileName(""); setPreview(null); setResult(null); }

  const counts = (c: Record<string, number>) => (
    <div className="flex flex-wrap gap-2">
      {Object.entries(c).filter(([, n]) => typeof n === "number").map(([k, n]) => <Badge key={k} tone={k.startsWith("error") ? (n ? "danger" : "neutral") : k === "created" ? "success" : "neutral"}>{n} {COUNT_LABEL[k] ?? k}</Badge>)}
    </div>
  );
  const options = [{ value: "", label: "Don't import" }, ...fields[entity].map((f) => ({ value: f, label: FIELD_LABEL[f] ?? f }))];
  const shownFields = preview ? Array.from(new Set(preview.sample.flatMap((s) => Object.keys(s.data ?? {}).filter((k) => k !== "row" && s.data[k] != null && s.data[k] !== "")))).slice(0, 5) : [];

  if (result) {
    return (
      <Card title="Import finished">
        <div className="flex flex-col gap-4">
          {counts(result.counts)}
          {result.errors.length ? <p className="text-sm text-muted">{result.errors.length} row{result.errors.length === 1 ? "" : "s"} couldn't be imported. Download them, fix and import again.</p> : null}
          <div className="flex flex-wrap gap-2">
            {result.errorCsv ? <Button variant="secondary" size="sm" icon="download" onClick={downloadErrors}>Download rows with errors</Button> : null}
            <Button variant="secondary" size="sm" href={entity === "contact" ? contactsHref : companiesHref}>See {entity === "contact" ? "contacts" : "companies"}</Button>
            <Button variant="ghost" size="sm" onClick={reset}>Import another file</Button>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <Card title="1. Choose a file" description="A CSV file with a header row. Up to 5,000 rows.">
        <div className="flex flex-col gap-4 @sm/main:flex-row @sm/main:items-end">
          <div className="@sm/main:w-48">
            <Field label="What's in it" htmlFor="import-entity">
              <Select value={entity} disabled={busy} onChange={(e) => { const v = e.target.value as Entity; setEntity(v); if (csv) void check(csv, v); }}
                options={[{ value: "contact", label: "Contacts" }, { value: "company", label: "Companies" }]} />
            </Field>
          </div>
          <div className="min-w-0 flex-1">
            <Field label="File" htmlFor="import-file">
              <input type="file" accept=".csv,text/csv" onChange={onFile} disabled={busy}
                className="block h-10 w-full min-w-0 text-sm leading-10 text-muted max-lg:h-11 max-lg:leading-[44px] file:mr-3 file:h-10 file:cursor-pointer file:rounded-full file:border file:border-solid file:border-control file:bg-surface file:px-[18px] file:text-sm file:font-semibold file:text-fg hover:file:bg-subtle max-lg:file:h-11" />
            </Field>
          </div>
        </div>
        {busy && !preview ? <p className="mt-3 text-sm text-muted">Reading {fileName}…</p> : null}
      </Card>

      {preview ? (
        <>
          <Card title="2. Match columns" description="We guessed where each column goes. Change any that look wrong.">
            <div className="flex flex-col gap-4">
              <ul className="grid gap-3 @sm/main:grid-cols-2">
                {preview.header.map((h, i) => (
                  <li key={`${h}-${i}`} className="flex min-w-0 flex-col gap-1">
                    <span className="truncate text-sm font-medium text-fg" title={h}>{h || `Column ${i + 1}`}</span>
                    <Select aria-label={`Field for ${h}`} value={mapping[i] ?? ""} disabled={busy}
                      onChange={(e) => setMapping((m) => m.map((x, j) => (j === i ? e.target.value || null : x)))} options={options} />
                  </li>
                ))}
              </ul>
              <div><Button variant="secondary" size="sm" icon="refresh-cw" loading={busy} onClick={() => csv && check(csv, entity, mapping)}>Update preview</Button></div>
            </div>
          </Card>
          <Card title="3. Check and import">
            <div className="flex flex-col gap-4">
              {counts(preview.counts)}
              {preview.sample.length ? (
                <div className="overflow-x-auto rounded-[16px] border border-border">
                  <table className="w-full min-w-max text-left text-sm">
                    <thead className="bg-subtle text-xs text-muted">
                      <tr><th className="px-3 py-2 font-medium" />{shownFields.map((f) => <th key={f} className="px-3 py-2 font-medium">{FIELD_LABEL[f.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)] ?? f}</th>)}</tr>
                    </thead>
                    <tbody>
                      {preview.sample.map((s, i) => (
                        <tr key={i} className="border-t border-border">
                          <td className="px-3 py-2"><Badge tone={s.op === "create" ? "success" : "neutral"}>{OP_LABEL[s.op] ?? s.op}</Badge></td>
                          {shownFields.map((f) => <td key={f} className="max-w-[220px] truncate px-3 py-2 text-fg">{String(s.data?.[f] ?? "")}</td>)}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
              {preview.errors.length ? (
                <div className="flex flex-col gap-1">
                  <p className="text-sm font-medium text-danger">{preview.errors.length} row{preview.errors.length === 1 ? "" : "s"} will be skipped</p>
                  <ul className="flex flex-col gap-0.5 text-xs text-muted">
                    {preview.errors.slice(0, 8).map((e, i) => <li key={i}>Row {e.row}: {e.message}</li>)}
                  </ul>
                </div>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button variant="primary" icon="upload" loading={busy} onClick={run}>Import</Button>
                <Button variant="ghost" onClick={reset} disabled={busy}>Cancel</Button>
              </div>
            </div>
          </Card>
        </>
      ) : null}
    </div>
  );
}
