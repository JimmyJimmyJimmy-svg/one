"use client";
/**
 * One import, three steps on one page: 1 match columns, 2 check, 3 import. Every change is saved on the server
 * (PATCH files/imports/<id>) and the returned preview replaces the local one.
 */
import type { RecordFieldDefinition, RecordFieldValue } from "@one/contract";
import { Button, Field, Icon, Input, Modal, Select, Switch, cn, toast } from "@one/ui";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition, type ReactNode } from "react";
import type { ImportSession } from "../../server/service.ts";
import { showValue, useIntApi } from "../kit.tsx";
import { DownloadLink } from "./FilesClient.tsx";
import { countsOf, plural } from "./words.ts";
import { optionShown } from "../../names.ts";
import { targetLabel } from "../../tabular/mapping.ts";

type Mode = "create_or_update" | "create_only" | "update_only";
interface TypeInfo { label: string; pluralLabel: string; fields: RecordFieldDefinition[]; importOptions: RecordFieldDefinition[] }
type Line = { row: number; message: string; fix?: boolean };
type Saved = { row: number; name: string; status: "created" | "updated" };
interface Result { counts: Record<string, number>; errorFileUrl: string | null; canUndo: boolean; problems?: Line[]; saved?: Saved[] }
interface RunResponse { counts: Record<string, number>; problems: Line[]; errorFileUrl: string | null; canUndo?: boolean; saved?: Saved[] }
type Initial = ImportSession & { result: Result | null };

const MODES: { value: Mode; label: string }[] = [
  { value: "create_or_update", label: "Add new and update existing" },
  { value: "create_only", label: "Only add new" },
  { value: "update_only", label: "Only update existing" },
];

export function ImportFlow({ ws, base, type, initial }: { ws: string; base: string; type: TypeInfo; initial: Initial }) {
  const call = useIntApi(ws);
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const [session, setSession] = useState<ImportSession>(initial);
  const [result, setResult] = useState<Result | null>(initial.result);
  const [check, setCheck] = useState<RunResponse | null>(null);
  const [mode, setMode] = useState<Mode>("create_or_update");
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState<"check" | "import" | null>(null);
  const ids = { sheet: useId(), mode: useId() };

  const writable = type.fields.filter((f) => !f.readOnly);
  const fieldOf = (key: string | null | undefined) => (key ? type.fields.find((f) => f.key === key) : undefined);
  const p = session.preview;
  const mappedCount = Object.values(session.mapping).filter(Boolean).length;
  const hasDates = Object.values(session.mapping).some((k) => { const t = fieldOf(k)?.type; return t === "date" || t === "datetime"; });
  const copies = p.copies ?? 0;
  const toImport = Math.max(0, session.totalRows - p.invalidRows - copies);
  const issues = p.issues ?? [];
  const blocked = p.missingRequired.length > 0 || p.missingOptions.length > 0 || mappedCount === 0;

  async function save(patch: { sheet?: string; mapping?: Record<string, string | null>; dayFirst?: boolean; options?: Record<string, RecordFieldValue> }) {
    setSaving(true);
    try {
      const next = await call<ImportSession>(`files/imports/${session.id}`, "PATCH", patch);
      setSession(next);
      setCheck(null);
    } catch (e) {
      toast((e as Error).message || "That change was not saved. Try again.", { tone: "danger" });
    } finally {
      setSaving(false);
    }
  }

  function mapColumn(col: string, field: string) {
    const next: Record<string, string | null> = {};
    for (const c of session.header) next[c] = session.mapping[c] ?? null;
    if (field) for (const c of session.header) if (next[c] === field) next[c] = null; // a field takes one column
    next[col] = field || null;
    void save({ mapping: next });
  }

  async function run(dryRun: boolean) {
    setRunning(dryRun ? "check" : "import");
    try {
      const res = await call<RunResponse>(`files/imports/${session.id}/run`, "POST", { dryRun, mode });
      if (dryRun) setCheck(res);
      else {
        setResult({ counts: res.counts, errorFileUrl: res.errorFileUrl, canUndo: res.canUndo === true, problems: res.problems, ...(res.saved ? { saved: res.saved } : {}) });
        setSession((s) => ({ ...s, status: "done" }));
        toast("Import finished.", { tone: "success" });
      }
    } catch (e) {
      toast((e as Error).message || "Something went wrong. Try again.", { tone: "danger" });
    } finally {
      setRunning(null);
    }
  }

  const step = result ? 3 : check ? 2 : 1;

  /* ───────────── already ran / running ───────────── */
  if (session.status === "running" && !result) {
    return (
      <div className="flex flex-col gap-4">
        <Steps step={3} />
        <Panel>
          <p className="text-sm text-fg">This import is still running.</p>
          <p className="mt-1 text-[13px] text-muted">Large files can take a minute. Check again shortly.</p>
          <div className="mt-4"><Button variant="secondary" icon="refresh-cw" loading={refreshing} onClick={() => startRefresh(() => router.refresh())}>Check again</Button></div>
        </Panel>
      </div>
    );
  }
  if (result) return <Steps step={3} after={<ResultView ws={ws} base={base} id={session.id} status={session.status} result={result} type={type} />} />;

  /* ───────────── steps 1 and 2 ───────────── */
  return (
    <div className="flex flex-col gap-3.5 @lg/main:gap-6">
      <Steps step={step} />

      <Panel title="Match columns" description={`Tell us where each column of your file goes. We matched what we could; check the choices before you import.`}
        aside={saving ? <span className="flex items-center gap-1.5 text-[13px] text-muted"><Icon name="loader" size={14} className="animate-spin" />Saving</span> : null}>
        <div className="flex flex-col gap-4">
          {session.sheets.length > 1 ? (
            <div className="@sm/main:max-w-xs">
              <Field label="Sheet to import" htmlFor={ids.sheet}>
                <Select id={ids.sheet} value={session.sheet ?? ""} disabled={saving} onChange={(e) => void save({ sheet: e.target.value })}
                  options={session.sheets.map((s) => ({ value: s, label: s }))} />
              </Field>
            </div>
          ) : null}

          <div className="rounded-[16px] bg-subtle p-1.5">
            <div className="hidden grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.2fr)] gap-3 px-3.5 pb-2 pt-1.5 text-2xs font-semibold text-faint @sm/main:grid">
              <span>Column in your file</span><span>Example from your file</span><span>Goes to</span>
            </div>
            <ul className="divide-y divide-border rounded-[12px] bg-surface">
              {session.header.map((col, i) => (
                <MappingRow key={`${col}-${i}`} col={col} index={i} field={session.mapping[col] ?? null} session={session} writable={writable}
                  fieldOf={fieldOf} disabled={saving} onChange={(v) => mapColumn(col, v)} />
              ))}
            </ul>
          </div>

          {hasDates ? (
            <div className="rounded-[16px] bg-subtle py-3 pl-4 pr-3">
              <Switch checked={session.dayFirst} disabled={saving} onChange={(v) => void save({ dayFirst: v })} label="Dates are day first (31/12/2025)" />
              <p className="mt-1 text-[13px] text-muted">{session.dayFirst ? "A date like 03/04/2025 is read as 3 April 2025." : "A date like 03/04/2025 is read as March 4, 2025."}</p>
            </div>
          ) : null}

          {type.importOptions.length > 0 ? (
            <div className="flex flex-col gap-3 border-t border-border pt-4">
              <p className="text-base font-semibold text-fg">Settings for every row</p>
              <div className="grid grid-cols-1 gap-4 @sm/main:grid-cols-2">
                {type.importOptions.filter((d) => optionShown(d.key, session.options)).map((d) => (
                  <OptionField key={d.key} def={d} value={session.options[d.key]} disabled={saving}
                    onChange={(v) => void save({ options: { ...session.options, [d.key]: v } })} />
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </Panel>

      <Panel title="Check" description="This is how the first rows will be saved.">
        <div className="flex flex-col gap-4">
          <dl className="grid grid-cols-3 gap-2 @lg/main:gap-3">
            <Stat label="Rows in the file" value={session.totalRows} />
            <Stat label="Rows with problems" value={p.invalidRows} tone={p.invalidRows ? "warning" : undefined} />
            <Stat label="Will be imported" value={toImport} />
          </dl>

          {p.missingRequired.length ? (
            <Callout tone="danger">Choose a column for {listWords(p.missingRequired)}. Every {type.label.toLowerCase()} needs {p.missingRequired.length === 1 ? "it" : "them"}.</Callout>
          ) : null}
          {p.missingOptions.length ? <Callout tone="danger">Choose {listWords(p.missingOptions)} above before importing.</Callout> : null}
          {mappedCount === 0 ? <Callout tone="danger">Match at least one column to a field.</Callout> : null}
          {mappedCount > 0 && !p.missingRequired.length ? (p.warnings ?? []).map((w) => <Callout key={w} tone="warning">{w}</Callout>) : null}
          {p.invalidRows > 0 && !blocked ? (
            <Callout tone="warning">{plural(p.invalidRows, "row")} {p.invalidRows === 1 ? "has" : "have"} a problem and will be skipped. After the import you can download them, fix them and import them again.</Callout>
          ) : null}
          {copies > 0 && !blocked ? (
            <p className="text-[13px] text-muted">{`${plural(copies, "line")} ${copies === 1 ? "repeats" : "repeat"} an earlier line exactly and will not be added twice.`}</p>
          ) : null}

          {mappedCount > 0 && p.sample.length > 0 ? (
            <ul className="flex flex-col gap-2">
              {p.sample.slice(0, 5).map((s) => {
                const shown = Object.entries(s.fields).filter(([k]) => fieldOf(k));
                return (
                  <li key={s.row} className={cn("rounded-[16px] px-4 py-3", s.errors.length ? "bg-warning-soft" : "bg-subtle")}>
                    <p className="text-2xs font-semibold text-muted">Line {s.row} in your file</p>
                    {shown.length ? (
                      <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1 text-sm @sm/main:grid-cols-2">
                        {shown.map(([k, v]) => (
                          <div key={k} className="flex min-w-0 gap-2">
                            <dt className="shrink-0 text-muted">{fieldOf(k)?.label}:</dt>
                            <dd className="min-w-0 break-words text-fg">{display(fieldOf(k), v, s.fields)}</dd>
                          </div>
                        ))}
                      </dl>
                    ) : <p className="mt-1 text-sm text-muted">Nothing to save on this line.</p>}
                    {s.errors.length ? (
                      <p className="mt-2 flex items-start gap-1.5 text-[13px] font-medium text-fg"><Icon name="triangle-alert" size={14} className="mt-0.5 shrink-0 text-warning" />{s.errors.join(" ")}</p>
                    ) : null}
                    {s.notes?.length ? <p className="mt-2 text-[13px] text-muted">{s.notes.join(" ")}</p> : null}
                  </li>
                );
              })}
            </ul>
          ) : null}

          {mappedCount > 0 && !blocked && issues.some((i) => i.row > (p.sample[4]?.row ?? 0)) ? (
            <div>
              <p className="text-base font-semibold text-fg">Lines to look at</p>
              <ProblemList problems={issues} skipped="Will be skipped" />
            </div>
          ) : null}

          {check ? <CheckResult res={check} type={type} /> : null}
        </div>
      </Panel>

      <Panel title="Import">
        <div className="flex flex-col gap-4">
          <div className="@sm/main:max-w-xs">
            <Field label="When a record already exists in One" htmlFor={ids.mode} hint="We find existing records by fields like email address or number.">
              <Select id={ids.mode} value={mode} onChange={(e) => { setMode(e.target.value as Mode); setCheck(null); }} options={MODES} />
            </Field>
          </div>
          <div className="flex flex-col-reverse gap-2 @sm/main:flex-row @sm/main:justify-end">
            <Button variant="secondary" icon="list-checks" loading={running === "check"} disabled={blocked || saving || running !== null} onClick={() => void run(true)}>Check file</Button>
            <Button icon="upload" loading={running === "import"} disabled={blocked || saving || running !== null || toImport === 0} onClick={() => void run(false)}>
              {p.invalidRows ? `Import ${plural(toImport, "row")}, skip ${p.invalidRows.toLocaleString("en")}` : `Import ${plural(toImport, "row")}`}
            </Button>
          </div>
          {blocked ? <p className="text-left text-[13px] text-muted @sm/main:text-right">Fix the items marked above to continue.</p> : null}
        </div>
      </Panel>
    </div>
  );
}

const ZERO_DECIMAL = new Set(["JPY", "KRW", "VND", "CLP", "ISK", "XAF", "XOF"]);
/** Preview value as people read it: money is stored in cents, so show it as an amount. */
function display(def: RecordFieldDefinition | undefined, v: RecordFieldValue | undefined, row: Record<string, RecordFieldValue>): string {
  if (def?.type === "money" && typeof v === "number") {
    const cur = typeof row.currency === "string" ? row.currency.toUpperCase() : "";
    const exp = ZERO_DECIMAL.has(cur) ? 0 : 2;
    return `${(v / 10 ** exp).toLocaleString("en", { minimumFractionDigits: exp, maximumFractionDigits: exp })}${cur ? ` ${cur}` : ""}`;
  }
  return showValue(v);
}

function listWords(items: string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function MappingRow({ col, index, field, session, writable, fieldOf, disabled, onChange }: {
  col: string; index: number; field: string | null; session: ImportSession; writable: RecordFieldDefinition[];
  fieldOf: (k: string | null | undefined) => RecordFieldDefinition | undefined; disabled: boolean; onChange: (v: string) => void;
}) {
  const id = useId();
  const guess = session.preview.guesses.find((g) => g.column === col);
  const auto = !!field && guess?.field === field && guess.confidence !== "none";
  // A full name is split into first and last name before the check, so its example is the name it became.
  const sampleOf = (fields: Record<string, RecordFieldValue>) => field === "full_name" && fields.full_name === undefined
    ? [fields.first_name, fields.last_name].filter((v) => typeof v === "string" && v).join(" ") : fields[field ?? ""];
  const samples = field ? session.preview.sample.slice(0, 2).map((s) => sampleOf(s.fields)).filter((v) => v !== undefined && v !== null && v !== "") : [];
  const options = [{ value: "", label: "Don't import" }, ...writable.map((f) => { const l = targetLabel(f, writable); return { value: f.key, label: f.required ? `${l} (required)` : l }; })];
  return (
    <li className="grid min-h-14 grid-cols-1 gap-2 px-3.5 py-3 @sm/main:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.2fr)] @sm/main:items-center @sm/main:gap-3">
      <div className="min-w-0">
        <p className="break-words text-sm font-semibold text-fg">{col || `Column ${index + 1} (no name)`}</p>
        {auto ? <p className="mt-0.5 flex items-center gap-1 text-[13px] font-medium text-success"><Icon name="check" size={12} />Matched automatically</p> : null}
      </div>
      <div className="min-w-0 text-sm text-muted">
        <span className="text-[13px] text-faint @sm/main:hidden">Example: </span>
        {samples.length ? samples.map((v) => display(fieldOf(field), v, {})).join(" · ") : <span className="text-faint">{field ? "(empty in the first rows)" : "Not imported"}</span>}
      </div>
      <div className="min-w-0">
        <label htmlFor={id} className="sr-only">{`Where "${col || `column ${index + 1}`}" goes`}</label>
        <Select id={id} value={field ?? ""} disabled={disabled} onChange={(e) => onChange(e.target.value)} options={options} />
      </div>
    </li>
  );
}

function OptionField({ def, value, disabled, onChange }: { def: RecordFieldDefinition; value: RecordFieldValue | undefined; disabled: boolean; onChange: (v: RecordFieldValue) => void }) {
  const id = useId();
  const label = def.required ? `${def.label} (required)` : def.label;
  if (def.type === "boolean") {
    return <div className="flex items-center"><Switch checked={value === true} disabled={disabled} onChange={(v) => onChange(v)} label={label} /></div>;
  }
  if (def.options?.length) {
    return (
      <Field label={label} htmlFor={id}>
        <Select id={id} value={typeof value === "string" ? value : ""} disabled={disabled} onChange={(e) => onChange(e.target.value || null)}
          options={[{ value: "", label: "Choose one" }, ...def.options]} />
      </Field>
    );
  }
  return (
    <Field label={label} htmlFor={id}>
      <Input id={id} defaultValue={value === null || value === undefined ? "" : String(value)} disabled={disabled}
        type={def.type === "number" ? "number" : def.type === "date" ? "date" : "text"}
        onBlur={(e) => { const v = e.target.value.trim(); if (v !== String(value ?? "")) onChange(def.type === "number" && v ? Number(v) : v || null); }} />
    </Field>
  );
}

/** "Alice Martin, Bob Li and 3 more". */
function namesLine(saved: Saved[] | undefined, status: Saved["status"], total: number): string | null {
  const names = (saved ?? []).filter((x) => x.status === status).map((x) => x.name);
  if (!names.length) return null;
  const shown = names.slice(0, 3);
  const more = total - shown.length;
  return more > 0 ? `${shown.join(", ")} and ${more.toLocaleString("en")} more` : shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}` : shown[0]!;
}

function CheckResult({ res, type }: { res: RunResponse; type: TypeInfo }) {
  const c = countsOf(res.counts);
  const one = type.label.toLowerCase(), many = type.pluralLabel.toLowerCase();
  const added = namesLine(res.saved, "created", c.created), updated = namesLine(res.saved, "updated", c.updated);
  const parts = [
    `${plural(c.created, one, many)} would be added${added ? ` (${added})` : ""}`,
    `${c.updated.toLocaleString("en")} would be updated${updated ? ` (${updated})` : ""}`,
    `${c.unchanged.toLocaleString("en")} would stay the same`,
  ];
  return (
    <div className="rounded-[16px] bg-accent-soft py-3 pl-4 pr-3" role="status">
      <p className="text-sm font-semibold text-fg">Check finished. Nothing was saved.</p>
      <p className="mt-1 text-sm text-fg">{`If you import now: ${parts.join(", ")}.`}{c.problems ? ` ${plural(c.problems, "row")} ${c.problems === 1 ? "has a problem" : "have problems"} and would be skipped.` : " No problems found."}</p>
      <ProblemList problems={res.problems} skipped="Would be skipped" />
    </div>
  );
}

/**
 * Lines with a message. Skipped lines and notes on saved lines are listed apart, so the skipped list has exactly as
 * many lines as the "with problems" count (check A m6: "2" above a list of 3).
 */
function ProblemList({ problems, skipped }: { problems?: Line[]; skipped: string }) {
  if (!problems?.length) return null;
  const fix = problems.filter((x) => x.fix), notes = problems.filter((x) => !x.fix);
  const group = (title: string | null, lines: Line[], warn: boolean) => lines.length ? (
    <div className="mt-2">
      {title ? <p className="text-[13px] font-semibold text-fg">{title}</p> : null}
      <ul className="mt-1 flex flex-col gap-1 text-[13px] text-muted">
        {lines.slice(0, 10).map((x, i) => (
          <li key={`${x.row}-${i}`} className="flex items-start gap-1.5">
            {warn ? <Icon name="triangle-alert" size={12} className="mt-0.5 shrink-0 text-warning" /> : null}
            <span><span className="font-semibold text-fg">Line {x.row}:</span> {x.message}</span>
          </li>
        ))}
        {lines.length > 10 ? <li>{`And ${(lines.length - 10).toLocaleString("en")} more.`}</li> : null}
      </ul>
    </div>
  ) : null;
  const both = fix.length > 0 && notes.length > 0;
  return (
    <>
      {group(both || fix.length ? `${skipped} (${fix.length.toLocaleString("en")})` : null, fix, true)}
      {group(both ? "Notes" : null, notes, false)}
    </>
  );
}

function ResultView({ ws, base, id, status, result, type }: { ws: string; base: string; id: string; status: string; result: Result; type: TypeInfo }) {
  const c = countsOf(result.counts);
  const headline = status === "undone" ? "This import was undone." : status === "failed" ? "This import did not finish." : "Import finished.";
  const detail = status === "undone" ? `The ${type.pluralLabel.toLowerCase()} it added were removed, except any changed since.`
    : status === "failed" ? "It stopped part of the way. Some rows may have been saved. Upload the file again to finish."
    : `Your ${type.pluralLabel.toLowerCase()} are in One.`;
  return (
    <Panel>
      <div className="flex flex-col gap-4">
        <div>
          <p className="flex items-center gap-2 text-base font-semibold text-fg">
            <Icon name={status === "failed" ? "circle-alert" : status === "undone" ? "undo-2" : "circle-check"} size={16}
              className={status === "failed" ? "text-danger" : status === "undone" ? "text-muted" : "text-success"} />
            {headline}
          </p>
          <p className="mt-1 text-sm text-muted">{detail}</p>
        </div>
        <dl className="grid grid-cols-2 gap-2 @sm/main:grid-cols-4 @lg/main:gap-3">
          <Stat label="Added" value={c.created} />
          <Stat label="Updated" value={c.updated} />
          <Stat label="Unchanged" value={c.unchanged} />
          <Stat label="With problems" value={c.problems} tone={c.problems ? "warning" : undefined} />
        </dl>
        {namesLine(result.saved, "created", c.created) ? <p className="text-sm text-fg">{`Added: ${namesLine(result.saved, "created", c.created)}.`}</p> : null}
        {namesLine(result.saved, "updated", c.updated) ? <p className="text-sm text-fg">{`Updated: ${namesLine(result.saved, "updated", c.updated)}.`}</p> : null}
        <ProblemList problems={result.problems} skipped="Skipped" />
        <div className="flex flex-col gap-2 @sm/main:flex-row @sm/main:flex-wrap @sm/main:items-center">
          {/* check A n10: no download when nothing has a problem (a file can exist for lines saved with a note) */}
          {result.errorFileUrl && c.problems > 0 ? (
            <DownloadLink href={result.errorFileUrl} variant="secondary">Download the rows with problems</DownloadLink>
          ) : null}
          {result.canUndo && status === "done" ? <UndoImport ws={ws} id={id} pluralLabel={type.pluralLabel} /> : null}
          <Button variant="ghost" icon="arrow-left" href={`${base}/import`}>Import another file</Button>
        </div>
        {result.errorFileUrl && c.problems > 0 ? <p className="text-[13px] text-faint">The problems file has the rows that were not saved, with a Problem column. Fix them and import that file again.</p> : null}
      </div>
    </Panel>
  );
}

/** Undo with a confirm that starts on Cancel, like Disconnect (design B2 n4: Enter must not undo at once). */
function UndoImport({ ws, id, pluralLabel }: { ws: string; id: string; pluralLabel: string }) {
  const call = useIntApi(ws);
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  async function undo() {
    setBusy(true);
    try {
      const r = await call<{ removed?: number; kept?: { count: number }[] }>(`files/imports/${id}/undo`, "POST", {});
      const kept = (r?.kept ?? []).reduce((s, k) => s + (k.count || 0), 0);
      toast(`Removed ${plural(r?.removed ?? 0, "record")}.${kept ? ` Kept ${plural(kept, "record")} changed since the import.` : ""}`, { tone: "success" });
      setOpen(false);
      startRefresh(() => router.refresh());
    } catch (e) {
      toast((e as Error).message || "Something went wrong. Try again.", { tone: "danger" });
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button variant="secondary" icon="undo-2" loading={busy || refreshing} onClick={() => setOpen(true)}>Undo this import</Button>
      <Modal open={open} onClose={() => { if (!busy) setOpen(false); }} title="Undo this import?" size="sm"
        footer={<>
          <Button variant="secondary" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
          <Button variant="danger" loading={busy} onClick={() => void undo()}>Undo import</Button>
        </>}>
        <p className="text-sm text-muted">{`This removes the ${pluralLabel.toLowerCase()} this import added. Records that someone changed after the import are kept. Records it updated keep their new values.`}</p>
      </Modal>
    </>
  );
}

function Steps({ step, after }: { step: number; after?: ReactNode }) {
  const steps = ["Match columns", "Check", "Import"];
  return (
    <div className="flex flex-col gap-3.5 @lg/main:gap-6">
      <ol aria-label="Steps" className="flex items-center gap-2">
        {steps.map((s, i) => {
          const n = i + 1, done = n < step, here = n === step;
          return (
            <li key={s} aria-current={here ? "step" : undefined} className={cn("flex items-center gap-1.5 @sm/main:gap-2", n < steps.length ? "flex-1" : "flex-none")}>
              <span className={cn("flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[13px] font-semibold tabular-nums",
                done ? "bg-accent-soft text-accent" : here ? "bg-ink text-ink-fg" : "bg-surface text-faint shadow-card")}>
                {done ? <Icon name="check" size={12} /> : n}
              </span>
              <span className={cn("shrink-0 whitespace-nowrap text-[13px] font-semibold @sm/main:text-sm", here ? "text-fg" : "text-muted")}>{s}</span>
              {n < steps.length ? <span aria-hidden className="h-px min-w-2 flex-1 bg-border" /> : null}
            </li>
          );
        })}
      </ol>
      {after}
    </div>
  );
}

function Panel({ title, description, aside, children }: { title?: string; description?: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-[18px] rounded-lg bg-surface p-6 shadow-card max-lg:p-5">
      {title ? (
        <header className="flex items-start justify-between gap-4">
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2 className="font-display text-xl font-medium text-fg">{title}</h2>
            {description ? <p className="text-[13px] leading-[1.5] text-faint">{description}</p> : null}
          </div>
          {aside}
        </header>
      ) : null}
      <div className="min-w-0">{children}</div>
    </section>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone?: "warning" }) {
  return (
    <div className="rounded-[16px] bg-subtle px-4 py-3">
      <dt className="text-[13px] text-muted">{label}</dt>
      <dd className={cn("mt-1 font-display text-[22px] font-medium leading-[26px] tracking-[-0.03em] tabular-nums @lg/main:text-[28px] @lg/main:leading-[30px]", tone === "warning" && value ? "text-warning" : "text-fg")}>{value.toLocaleString("en")}</dd>
    </div>
  );
}

function Callout({ tone, children }: { tone: "danger" | "warning"; children: ReactNode }) {
  return (
    <p role={tone === "danger" ? "alert" : undefined} className={cn("flex items-start gap-3 rounded-[16px] py-3 pl-4 pr-3 text-sm text-fg",
      tone === "danger" ? "bg-danger-soft" : "bg-warning-soft")}>
      <Icon name={tone === "danger" ? "circle-alert" : "triangle-alert"} size={16} className={cn("mt-0.5 shrink-0", tone === "danger" ? "text-danger" : "text-warning")} />
      <span>{children}</span>
    </p>
  );
}

