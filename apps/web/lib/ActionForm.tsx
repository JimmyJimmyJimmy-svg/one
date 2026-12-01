"use client";
import { useActionState, useEffect, useRef } from "react";
import { Button, toast } from "@one/ui";
import type { FormState } from "@/app/actions";

/** A form bound to a server action returning FormState; shows errors inline and success as a toast. */
export function ActionForm({ action, children, submitLabel, className, resetOnSuccess, inlineSuccess, variant = "primary" }: {
  action: (s: FormState, f: FormData) => Promise<FormState>;
  children?: React.ReactNode;
  submitLabel: string;
  className?: string;
  resetOnSuccess?: boolean;
  /** Keep the success message visible (e.g. one-time tokens). */
  inlineSuccess?: boolean;
  variant?: "primary" | "secondary" | "danger";
}) {
  const [state, run, pending] = useActionState(action, undefined);
  const ref = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (state?.ok) {
      if (!inlineSuccess) toast(state.ok, { tone: "success" });
      if (resetOnSuccess) ref.current?.reset();
    }
  }, [state, inlineSuccess, resetOnSuccess]);
  return (
    <form ref={ref} action={run} className={className ?? "space-y-4"}>
      {children}
      {state?.error ? <p role="alert" className="text-danger">{state.error}</p> : null}
      {inlineSuccess && state?.ok ? <p role="status" className="break-all rounded-md bg-success-soft px-3 py-2 text-success">{state.ok}</p> : null}
      <Button type="submit" variant={variant} loading={pending}>{submitLabel}</Button>
    </form>
  );
}
