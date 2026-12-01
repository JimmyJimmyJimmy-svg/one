"use client";
/**
 * Forms that run an ERP op through the single server action. Shared by every area: change it additively.
 *   <OpForm ws={slug} op="invoice.create" submitLabel="Save draft"> ...fields... </OpForm>
 *   <OpButton ws={slug} op="invoice.issue" fields={{ id }} label="Issue" confirm="Issue this invoice?" />
 * On success: navigates to the op's redirect, else refreshes the page; shows a toast with the op's message.
 */
import { useActionState, useRef, useState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import { useRouter } from "next/navigation";
import { Button, toast, ConfirmDialog, Icon } from "@one/ui";
import { runOp, type OpState } from "../actions.ts";

const INITIAL: OpState = { ok: false, seq: 0 };

/**
 * Runs the op and handles the result inside the action itself (toast, then redirect or refresh), not in an effect:
 * if a live refresh removes this button's card while the op is in flight (approve queues), the component unmounts and
 * an effect would never run, so the user got no confirmation. The action's continuation runs regardless of mount.
 */
function useOpAction(opts: { successMessage?: string; onSuccess?: () => void }) {
  const router = useRouter();
  const optsRef = useRef(opts);
  optsRef.current = opts;
  return useActionState(async (prev: OpState, formData: FormData) => {
    const state = await runOp(prev, formData);
    if (state.ok) {
      const msg = state.message ?? optsRef.current.successMessage;
      if (msg) toast(msg, { tone: "success" });
      optsRef.current.onSuccess?.();
      if (state.redirect) router.push(state.redirect);
      else router.refresh();
    } else if (state.error) {
      toast(state.error, { tone: "danger" });
    }
    return state;
  }, INITIAL);
}

function Submit({ label, variant, icon, size }: { label: string; variant?: "primary" | "secondary" | "ghost" | "danger"; icon?: string; size?: "sm" | "md" }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" variant={variant ?? "primary"} loading={pending} icon={icon} size={size}>
      {label}
    </Button>
  );
}

export interface OpFormProps {
  ws: string;
  op: string;
  children?: ReactNode;
  submitLabel?: string;
  submitVariant?: "primary" | "secondary" | "ghost" | "danger";
  /** Extra hidden fields. */
  fields?: Record<string, string | number | boolean | null | undefined>;
  successMessage?: string;
  /** App-relative URL to open after success when the op returns no redirect. */
  redirectTo?: string;
  /** Reset inputs after success (inline "add" forms). */
  resetOnSuccess?: boolean;
  /** Extra buttons next to submit. */
  secondary?: ReactNode;
  className?: string;
  /** Dialog footer: Cancel (secondary) then primary, right-aligned; stacked primary-on-top on phone sheets. */
  footer?: "dialog";
  /** Render without the default submit row (children provide their own <button type="submit">). */
  bare?: boolean;
  encType?: "multipart/form-data";
}

export function OpForm({ ws, op, children, submitLabel = "Save", submitVariant, fields, successMessage, redirectTo, resetOnSuccess, secondary, className, bare, footer }: OpFormProps) {
  const formRef = useRef<HTMLFormElement>(null);
  const [state, action] = useOpAction({ successMessage, onSuccess: resetOnSuccess ? () => formRef.current?.reset() : undefined });
  return (
    <form ref={formRef} action={action} className={className ?? "flex flex-col gap-4"}>
      <input type="hidden" name="__ws" value={ws} />
      <input type="hidden" name="__op" value={op} />
      {redirectTo ? <input type="hidden" name="__redirect" value={redirectTo} /> : null}
      {Object.entries(fields ?? {}).map(([k, v]) => (v === null || v === undefined ? null : <input key={k} type="hidden" name={k} value={String(v)} />))}
      {children}
      {state.error && !state.ok ? (
        <p role="alert" className="flex items-start gap-3 rounded-[16px] bg-danger-soft py-3 pl-4 pr-3 text-sm text-danger">
          <Icon name="circle-alert" size={16} className="mt-[3px] shrink-0" />
          <span>{state.error}</span>
        </p>
      ) : null}
      {bare ? null : footer === "dialog" ? (
        // Inside a Modal (portalled outside main): viewport variants, like the Modal footer.
        <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:justify-end">
          {secondary}
          <Submit label={submitLabel} variant={submitVariant} />
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Submit label={submitLabel} variant={submitVariant} />
          {secondary}
        </div>
      )}
    </form>
  );
}

export interface OpButtonProps {
  ws: string;
  op: string;
  label: string;
  fields?: Record<string, string | number | boolean | null | undefined>;
  variant?: "primary" | "secondary" | "ghost" | "danger";
  icon?: string;
  size?: "sm" | "md";
  /** Ask before running (destructive or irreversible ops). */
  confirm?: string;
  confirmLabel?: string;
  /** Destructive confirm (void, delete, discard...): the dialog's confirm button is danger-red while the trigger keeps its own variant. */
  danger?: boolean;
  successMessage?: string;
}

/** One-click op (Issue, Approve, Void...). With `confirm`, asks first in a dialog. */
export function OpButton({ ws, op, label, fields, variant = "secondary", icon, size = "md", confirm, confirmLabel, danger, successMessage }: OpButtonProps) {
  const [, action] = useOpAction({ successMessage });
  const [asking, setAsking] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  return (
    <form ref={formRef} action={action} className="inline-flex">
      <input type="hidden" name="__ws" value={ws} />
      <input type="hidden" name="__op" value={op} />
      {Object.entries(fields ?? {}).map(([k, v]) => (v === null || v === undefined ? null : <input key={k} type="hidden" name={k} value={String(v)} />))}
      {confirm ? (
        <>
          <Button type="button" variant={variant} icon={icon} size={size} onClick={() => setAsking(true)}>
            {label}
          </Button>
          <ConfirmDialog
            open={asking}
            title={label}
            description={confirm}
            confirmLabel={confirmLabel ?? label}
            tone={danger || variant === "danger" ? "danger" : "primary"}
            onClose={() => setAsking(false)}
            onConfirm={() => {
              setAsking(false);
              formRef.current?.requestSubmit();
            }}
          />
        </>
      ) : (
        <Submit label={label} variant={variant} icon={icon} size={size} />
      )}
    </form>
  );
}
