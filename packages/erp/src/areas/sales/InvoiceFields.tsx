"use client";
/** Client pieces of the invoice editor: one customer chooser, due date, and the save bar that stays in reach. */
import { useState } from "react";
import { useFormStatus } from "react-dom";
import { Button, Field, Modal, controlClass, toast } from "@one/ui";
import { SelectControl } from "../../ui/LineEditor.tsx";
import { OpForm } from "../../ui/OpForm.tsx";

const NEW = "__new";
const field = `${controlClass} h-10 max-lg:h-11`;

/**
 * One chooser: pick a saved customer, or "+ New customer" which reveals name + email.
 * Submits partyId (empty for a new customer) and, for a new one, customerName / customerEmail.
 */
export function CustomerChooser({ customers, defaultValue }: { customers: { value: string; label: string }[]; defaultValue: string }) {
  const [value, setValue] = useState(defaultValue || (customers.length ? "" : NEW));
  const isNew = value === NEW;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <label htmlFor="partyId" className="text-[13px] font-semibold text-fg">Customer</label>
        <input type="hidden" name="partyId" value={isNew ? "" : value} />
        <SelectControl
          id="partyId"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          options={[...(customers.length ? [{ value: "", label: "Choose a customer" }] : []), ...customers, { value: NEW, label: "+ New customer" }]}
        />
      </div>
      {isNew ? (
        <div className="flex flex-col gap-3 rounded-[16px] bg-subtle p-4">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="customerName" className="text-[13px] font-semibold text-fg">Customer name</label>
            <input id="customerName" name="customerName" className={field} autoComplete="off" required autoFocus={customers.length > 0} />
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="customerEmail" className="text-[13px] font-semibold text-fg">Email <span className="font-normal text-faint">(optional)</span></label>
            <input id="customerEmail" name="customerEmail" type="email" className={field} placeholder="name@example.com" autoComplete="off" />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Due date: follows payment terms until the user picks a date (no empty date box). */
export function DueDateField({ defaultValue, suggested, termsDays }: { defaultValue: string; suggested: string; termsDays: number }) {
  const [custom, setCustom] = useState(Boolean(defaultValue));
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor="dueDate" className="text-[13px] font-semibold text-fg">Due date</label>
      {custom ? (
        <>
          <input id="dueDate" name="dueDate" type="date" className={field} defaultValue={defaultValue || suggested} />
          <button type="button" className="-ml-1 inline-flex min-h-11 items-center self-start px-1 text-xs text-accent hover:underline lg:min-h-6" onClick={() => setCustom(false)}>
            Use payment terms instead
          </button>
        </>
      ) : (
        <div className={`${controlClass} flex h-11 min-w-0 items-center justify-between gap-2 pr-0 lg:h-10`}>
          <span className="min-w-0 truncate text-fg">In {termsDays} days <span className="text-muted">(payment terms)</span></span>
          <button type="button" className="-my-px inline-flex h-11 shrink-0 items-center rounded-full px-3.5 font-semibold text-accent hover:underline lg:h-10" onClick={() => setCustom(true)}>
            Pick a date
          </button>
        </div>
      )}
    </div>
  );
}

/** Save row that sticks to the bottom of the screen while the form is in view. */
export function SaveBar({ label, cancelHref }: { label: string; cancelHref: string }) {
  const { pending } = useFormStatus();
  return (
    <div className="sticky bottom-0 z-10 flex items-center justify-end gap-2 bg-bg/90 py-3 backdrop-blur [&>*]:flex-1 @sm/main:[&>*]:flex-none">
      <Button href={cancelHref} variant="ghost">Cancel</Button>
      <Button type="submit" loading={pending}>{label}</Button>
    </div>
  );
}

/** Copies the customer link without showing the raw address on screen. */
export function CopyLinkButton({ href }: { href: string }) {
  return (
    <Button
      type="button"
      variant="secondary"
      icon="copy"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(href);
          toast("Link copied", { tone: "success" });
        } catch {
          toast("Couldn't copy. Open the customer view and copy the address from there.", { tone: "danger" });
        }
      }}
    >
      Copy link
    </Button>
  );
}

/** The one way to record a payment: a header button that opens a short form. Remount (key) closes it after saving. */
export function RecordPaymentDialog({ ws, invoiceId, owedLabel, defaultAmount, today, accounts, methods, otherCurrency }: {
  ws: string;
  invoiceId: string;
  owedLabel: string;
  defaultAmount: string;
  today: string;
  accounts: { value: string; label: string }[];
  methods: { value: string; label: string }[];
  otherCurrency: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button icon="banknote" onClick={() => setOpen(true)}>Record payment</Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Record a payment">
        <OpForm ws={ws} op="invoice.recordPayment" fields={{ id: invoiceId }} submitLabel="Record payment" footer="dialog" secondary={<Button type="button" variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>}>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Field label="Amount received" htmlFor="amount" hint={`${owedLabel} is owed.`}>
              <input id="amount" name="amount" inputMode="decimal" defaultValue={defaultAmount} className={field} />
            </Field>
            <Field label="Payment date" htmlFor="date">
              <input id="date" name="date" type="date" defaultValue={today} className={field} />
            </Field>
            <Field label="Paid into" htmlFor="accountId">
              <SelectControl name="accountId" options={accounts} />
            </Field>
            <Field label="How was it paid?" htmlFor="method">
              <SelectControl name="method" options={methods} />
            </Field>
            <div className="sm:col-span-2">
              <Field label="Reference" htmlFor="payReference" hint="Optional, e.g. the bank transfer reference.">
                <input id="payReference" name="reference" maxLength={200} className={field} />
              </Field>
            </div>
            {otherCurrency ? (
              <Field label="Exchange rate on the payment date" htmlFor="payFx" hint="Leave empty to use your saved rate.">
                <input id="payFx" name="fxRate" inputMode="decimal" className={field} />
              </Field>
            ) : null}
          </div>
        </OpForm>
      </Modal>
    </>
  );
}
