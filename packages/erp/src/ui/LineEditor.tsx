"use client";
/**
 * The one line-item editor for invoices, credit notes, expenses and purchase orders.
 * Submits a hidden JSON field (default name "lines") of LineIn[] with unitPrice in minor units.
 * Totals shown here are a preview; the server recomputes them exactly.
 */
import { useMemo, useState } from "react";
import type { ChangeEventHandler } from "react";
import { Button, Checkbox, Icon, controlClass } from "@one/ui";
import { majorString, money } from "./fmt.ts";

export interface EditorItem {
  id: string;
  label: string;
  price: number; // minor units (sale or purchase price, per editor mode)
  taxRateId: string | null;
  accountId: string | null;
  description?: string;
}
export interface EditorOption {
  id: string;
  label: string;
}
export interface EditorTax extends EditorOption {
  percent: number;
}
export interface EditorLine {
  itemId?: string | null;
  description: string;
  quantity: number | string;
  unitPrice: number;
  taxRateId?: string | null;
  accountId?: string | null;
  discountBps?: number;
  timesheetEntryIds?: string[];
}

interface Row {
  key: number;
  itemId: string;
  description: string;
  quantity: string;
  price: string; // major units text
  taxRateId: string;
  accountId: string;
  timesheetEntryIds?: string[];
}

const EXP: Record<string, number> = { JPY: 0, KRW: 0, VND: 0, CLP: 0, ISK: 0, BHD: 3, KWD: 3, OMR: 3, JOD: 3, TND: 3 };

function toMinor(text: string, currency: string): number {
  const e = EXP[currency] ?? 2;
  const s = text.replace(/[\s,]/g, "");
  if (!s || !/^-?\d*(\.\d*)?$/.test(s)) return 0;
  return Math.round(Number(s) * 10 ** e);
}

export function LineEditor({
  name = "lines",
  initial,
  items,
  taxRates,
  accounts,
  currency,
  pricesIncludeTax,
  showAccount = true,
  descriptionLabel = "Description",
  accountToggle,
}: {
  name?: string;
  initial: EditorLine[];
  items: EditorItem[];
  taxRates: EditorTax[];
  accounts: EditorOption[];
  currency: string;
  pricesIncludeTax: boolean;
  showAccount?: boolean;
  descriptionLabel?: string;
  /** When set, the account column starts hidden behind a link with this text (e.g. "Choose accounts"). Values are kept either way. */
  accountToggle?: string;
}) {
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [seq, setSeq] = useState(initial.length + 1);
  const [rows, setRows] = useState<Row[]>(() =>
    (initial.length ? initial : [{ description: "", quantity: 1, unitPrice: 0 }]).map((l, i) => ({
      key: i,
      itemId: l.itemId ?? "",
      description: l.description,
      quantity: String(l.quantity),
      price: l.unitPrice ? majorString(l.unitPrice, currency) : "",
      taxRateId: l.taxRateId ?? "",
      accountId: l.accountId ?? "",
      timesheetEntryIds: l.timesheetEntryIds,
    })),
  );
  const [inclusive, setInclusive] = useState(pricesIncludeTax);
  const taxById = useMemo(() => new Map(taxRates.map((t) => [t.id, t.percent])), [taxRates]);

  const update = (key: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const pickItem = (key: number, itemId: string) => {
    const it = items.find((x) => x.id === itemId);
    update(key, it ? { itemId, description: it.description || it.label, price: majorString(it.price, currency), taxRateId: it.taxRateId ?? "", accountId: it.accountId ?? "" } : { itemId: "" });
  };
  const add = () => {
    setRows((rs) => [...rs, { key: seq, itemId: "", description: "", quantity: "1", price: "", taxRateId: rs[rs.length - 1]?.taxRateId ?? "", accountId: "" }]);
    setSeq(seq + 1);
  };
  // Removing the only line clears it instead.
  const remove = (key: number) =>
    setRows((rs) => (rs.length > 1 ? rs.filter((r) => r.key !== key) : rs.map((r) => ({ ...r, itemId: "", description: "", quantity: "1", price: "", accountId: "", timesheetEntryIds: undefined }))));

  const computed = rows.map((r) => {
    const amount = Math.round(toMinor(r.price, currency) * (Number(r.quantity) || 0));
    const p = (taxById.get(r.taxRateId) ?? 0) / 100;
    const net = inclusive ? Math.round(amount / (1 + p)) : amount;
    const tax = inclusive ? amount - net : Math.round(net * p);
    return { amount, net, tax };
  });
  const subtotal = computed.reduce((a, c) => a + c.net, 0);
  const taxTotal = computed.reduce((a, c) => a + c.tax, 0);

  const payload: EditorLine[] = rows
    .filter((r) => r.description.trim() || r.itemId || r.price)
    .map((r) => ({
      itemId: r.itemId || null,
      description: r.description,
      quantity: r.quantity || "1",
      unitPrice: toMinor(r.price, currency),
      taxRateId: r.taxRateId || null,
      accountId: r.accountId || null,
      ...(r.timesheetEntryIds?.length ? { timesheetEntryIds: r.timesheetEntryIds } : {}),
    }));

  // 44 px tall below lg (touch), 40 px on desktop (Daylight control height).
  const cls = `${controlClass} h-10 max-lg:h-11`;
  const accountsShown = showAccount && (!accountToggle || accountsOpen);
  // Wide main (>= 960 px, container query): one row per line, totals right-aligned. Narrower: stacked fields.
  const cols = [items.length ? "minmax(0,1.3fr)" : null, "minmax(0,2fr)", "4.5rem", "6.5rem", "minmax(0,1fr)", accountsShown ? "minmax(0,1.2fr)" : null, "6.5rem", "2.75rem"]
    .filter(Boolean)
    .join(" ");
  const lbl = (idx: number) => `mb-1.5 block text-2xs font-semibold text-faint ${idx > 0 ? "@lg/main:sr-only" : ""}`;
  return (
    <div className="flex flex-col gap-3">
      <input type="hidden" name={name} value={JSON.stringify(payload)} />
      <input type="hidden" name="pricesIncludeTax" value={inclusive ? "true" : "false"} />
      <ul className="flex flex-col gap-3 @lg/main:gap-2">
        {rows.map((r, idx) => (
          <li key={r.key} className="rounded-[16px] bg-subtle p-3 @lg/main:bg-transparent @lg/main:p-0">
            <div className="grid grid-cols-6 items-end gap-2 @lg/main:[grid-template-columns:var(--line-cols)]" style={{ ["--line-cols" as string]: cols }}>
              {items.length ? (
                <label className="col-span-6 @sm/main:col-span-3 @lg/main:col-span-1">
                  <span className={lbl(idx)}>Item</span>
                  <SelectControl aria-label={`Line ${idx + 1} item`} value={r.itemId} onChange={(e) => pickItem(r.key, e.target.value)}
                    options={[{ value: "", label: "No item" }, ...items.map((it) => ({ value: it.id, label: it.label }))]} />
                </label>
              ) : null}
              <label className={items.length ? "col-span-6 @sm/main:col-span-3 @lg/main:col-span-1" : "col-span-6 @lg/main:col-span-1"}>
                <span className={lbl(idx)}>{descriptionLabel}</span>
                <input aria-label={`Line ${idx + 1} description`} className={cls} value={r.description} onChange={(e) => update(r.key, { description: e.target.value })} />
              </label>
              <label className="col-span-2 @lg/main:col-span-1">
                <span className={lbl(idx)}>Qty</span>
                <input aria-label={`Line ${idx + 1} quantity`} inputMode="decimal" className={cls} value={r.quantity} onChange={(e) => update(r.key, { quantity: e.target.value })} />
              </label>
              <label className="col-span-4 @sm/main:col-span-2 @lg/main:col-span-1">
                <span className={lbl(idx)}>Price</span>
                <input aria-label={`Line ${idx + 1} price`} inputMode="decimal" className={cls} value={r.price} onChange={(e) => update(r.key, { price: e.target.value })} />
              </label>
              {/* Phone: Tax gets its own row so rate names ("No tax", "GST 5%") never clip against the chevron. */}
              <label className="col-span-6 @sm/main:col-span-2 @lg/main:col-span-1">
                <span className={lbl(idx)}>Tax</span>
                <SelectControl aria-label={`Line ${idx + 1} tax`} value={r.taxRateId} onChange={(e) => update(r.key, { taxRateId: e.target.value })}
                  options={[{ value: "", label: "No tax" }, ...taxRates.map((t) => ({ value: t.id, label: t.label }))]} />
              </label>
              {accountsShown ? (
                <label className="col-span-6 @lg/main:col-span-1">
                  <span className={lbl(idx)}>Account</span>
                  <SelectControl aria-label={`Line ${idx + 1} account`} value={r.accountId} onChange={(e) => update(r.key, { accountId: e.target.value })}
                    options={[{ value: "", label: "Usual account" }, ...accounts.map((a) => ({ value: a.id, label: a.label }))]} />
                </label>
              ) : null}
              <div className="col-span-6 flex items-center justify-between gap-2 @lg/main:contents">
                <span className="flex h-10 items-center text-sm font-medium tabular-nums text-fg @lg/main:justify-end">
                  <span className="mr-1 text-xs text-muted @lg/main:hidden">Amount</span>
                  {money(computed[idx]!.amount, currency)}
                </span>
                <button type="button" aria-label={`Remove line ${idx + 1}`} title="Remove line" onClick={() => remove(r.key)}
                  className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-muted hover:bg-danger-soft hover:text-danger lg:h-10 lg:w-10">
                  <Icon name="trash-2" size={18} />
                </button>
              </div>
            </div>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button type="button" variant="secondary" icon="plus" onClick={add}>
          Add line
        </Button>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {showAccount && accountToggle ? (
            <button type="button" className="-mx-1 inline-flex min-h-11 items-center px-1 text-sm text-accent hover:underline lg:min-h-9" aria-expanded={accountsOpen} onClick={() => setAccountsOpen((o) => !o)}>
              {accountsOpen ? "Hide accounts" : accountToggle}
            </button>
          ) : null}
          <Checkbox checked={inclusive} onChange={(e) => setInclusive(e.target.checked)} label="Prices include tax" className="min-h-11 text-muted lg:min-h-9" />
        </div>
      </div>
      <div className="ml-auto w-full max-w-xs text-sm">
        <div className="flex justify-between py-1 text-muted">
          <span>Subtotal</span>
          <span className="tabular-nums">{money(subtotal, currency)}</span>
        </div>
        <div className="flex justify-between py-1 text-muted">
          <span>Tax</span>
          <span className="tabular-nums">{money(taxTotal, currency)}</span>
        </div>
        <div className="mt-1 flex justify-between border-t border-fg pt-2.5 font-display text-lg text-fg">
          <span>Total</span>
          <span className="tabular-nums">{money(subtotal + taxTotal, currency)}</span>
        </div>
      </div>
      <p className="flex items-center gap-1 text-xs text-faint">
        <Icon name="info" size={12} /> Totals are checked again when you save.
      </p>
    </div>
  );
}

/** Native select styled like the design-system Select (Daylight: 40 px, chevron-down), 44 px tall below lg (touch). */
export function SelectControl({ options, className, ...rest }: {
  options: { value: string; label: string }[];
  value?: string;
  defaultValue?: string;
  onChange?: ChangeEventHandler<HTMLSelectElement>;
  name?: string;
  id?: string;
  className?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
}) {
  return (
    <div className={`relative ${className ?? ""}`}>
      <select className={`${controlClass} h-10 cursor-pointer appearance-none pr-10 max-lg:h-11`} {...rest}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <svg className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-faint" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
        <path d="m6 9 6 6 6-6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}
