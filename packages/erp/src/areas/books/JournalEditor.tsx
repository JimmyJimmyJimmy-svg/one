"use client";
/** Multi-line debit/credit editor for manual journal entries. Posts a hidden JSON "lines" field; shows the running difference. */
import { useMemo, useState } from "react";
import { Button, controlClass } from "@one/ui";
import { money } from "../../ui/fmt.ts";

// Wide grid with and without the remove-line slot (full class strings so Tailwind keeps both).
const wideCols = "@md/main:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.5fr)_2.75rem]";
const wideColsNoX = "@md/main:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.5fr)]";

interface Row { key: number; accountId: string; debit: string; credit: string; memo: string }

function toMinor(s: string): number {
  const v = Number(s.replace(/[\s,]/g, ""));
  return Number.isFinite(v) ? Math.round(v * 100) : 0;
}

export function JournalEditor({ accounts, currency, initialRows = 2 }: { accounts: { value: string; label: string }[]; currency: string; initialRows?: number }) {
  const [rows, setRows] = useState<Row[]>(() => Array.from({ length: initialRows }, (_, k) => ({ key: k, accountId: "", debit: "", credit: "", memo: "" })));
  const [seq, setSeq] = useState(initialRows);
  const set = (key: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const totals = useMemo(() => {
    let d = 0, c = 0;
    for (const r of rows) { d += toMinor(r.debit); c += toMinor(r.credit); }
    return { d, c, diff: d - c };
  }, [rows]);
  const removable = rows.length > 2;
  const payload = JSON.stringify(rows.filter((r) => r.accountId || r.debit || r.credit).map((r) => ({ accountId: r.accountId, debit: r.debit, credit: r.credit, memo: r.memo })));
  return (
    <div className="flex flex-col gap-3">
      <input type="hidden" name="lines" value={payload} />
      <div className={`hidden gap-2 px-0.5 text-xs text-muted @md/main:grid ${removable ? wideCols : wideColsNoX}`}>
        <span>Account</span><span className="text-right">Debit</span><span className="text-right">Credit</span><span>Note</span>{removable ? <span /> : null}
      </div>
      {rows.map((r, k) => (
        <div key={r.key} className={`grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_2.75rem] items-center gap-2 rounded-[16px] bg-subtle p-3 @md/main:rounded-none @md/main:bg-transparent @md/main:p-0 ${removable ? wideCols : wideColsNoX}`}>
          <div className="relative col-span-3 @md/main:col-span-1">
            <select aria-label={`Line ${k + 1} account`} className={`${controlClass} h-10 w-full cursor-pointer appearance-none pr-10 max-lg:h-11`} value={r.accountId} onChange={(e) => set(r.key, { accountId: e.target.value })}>
              <option value="">Pick an account</option>
              {accounts.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
            </select>
            <svg className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-faint" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="m6 9 6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </div>
          <input aria-label={`Line ${k + 1} debit`} inputMode="decimal" placeholder="Debit" className={`${controlClass} h-10 text-right max-lg:h-11`} value={r.debit} onChange={(e) => set(r.key, { debit: e.target.value, credit: e.target.value ? "" : r.credit })} />
          <input aria-label={`Line ${k + 1} credit`} inputMode="decimal" placeholder="Credit" className={`${controlClass} col-span-2 h-10 text-right max-lg:h-11 @md/main:col-span-1`} value={r.credit} onChange={(e) => set(r.key, { credit: e.target.value, debit: e.target.value ? "" : r.debit })} />
          <input aria-label={`Line ${k + 1} note`} placeholder="Note (optional)" className={`${controlClass} h-10 max-lg:h-11 @md/main:col-span-1 ${removable ? "col-span-2" : "col-span-3"}`} value={r.memo} onChange={(e) => set(r.key, { memo: e.target.value })} />
          {/* E11: an entry needs two lines, so no × then; above two, a bordered 44 px circle shows the hit area. X-E4: with no ×
              its slot is dropped too, so the note runs to the card edge. */}
          {removable ? (
            <div className="flex justify-end">
              <Button type="button" variant="secondary" icon="x" aria-label={`Remove line ${k + 1}`} onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))} />
            </div>
          ) : null}
        </div>
      ))}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button type="button" variant="secondary" icon="plus" onClick={() => { setRows((rs) => [...rs, { key: seq, accountId: "", debit: "", credit: "", memo: "" }]); setSeq(seq + 1); }}>
          Add line
        </Button>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums">
          <span>Debits {money(totals.d, currency)}</span>
          <span>Credits {money(totals.c, currency)}</span>
          <span role="status" className={totals.diff === 0 && totals.d > 0 ? "text-success" : "text-warning"}>
            {totals.diff === 0 ? (totals.d > 0 ? "Balanced" : "Enter amounts") : `Out by ${money(Math.abs(totals.diff), currency)}`}
          </span>
        </div>
      </div>
    </div>
  );
}
