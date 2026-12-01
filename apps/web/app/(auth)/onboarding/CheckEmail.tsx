"use client";
import { useActionState, useState } from "react";
import { Button, Field, Input } from "@one/ui";
import { changeEmailAction, resendVerificationAction, signOutAction } from "@/app/actions";

export function CheckEmail({ email }: { email: string }) {
  const [resend, resendRun, resending] = useActionState(resendVerificationAction, undefined);
  const [change, changeRun, changing] = useActionState(changeEmailAction, undefined);
  const [editing, setEditing] = useState(false);
  return (
    <div className="mt-6 space-y-5">
      <form action={resendRun} className="space-y-3">
        {resend?.error ? <p role="alert" className="text-danger">{resend.error}</p> : null}
        {resend?.ok ? <p role="status" className="text-success">{resend.ok}</p> : null}
        <Button type="submit" variant="secondary" className="w-full" loading={resending}>Send the link again</Button>
      </form>
      {editing ? (
        <form action={changeRun} className="space-y-3">
          <Field label="Correct email" htmlFor="new-email">
            <Input id="new-email" name="email" type="email" autoComplete="email" defaultValue={email} required maxLength={254} />
          </Field>
          {change?.error ? <p role="alert" className="text-danger">{change.error}</p> : null}
          {change?.ok ? <p role="status" className="text-success">{change.ok}</p> : null}
          <Button type="submit" className="w-full" loading={changing}>Change email and send a new link</Button>
        </form>
      ) : (
        <button type="button" onClick={() => setEditing(true)} className="inline-flex min-h-11 w-full items-center justify-center rounded-full text-sm font-semibold text-accent underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
          Wrong address? Change it
        </button>
      )}
      <form action={signOutAction}>
        <button type="submit" className="inline-flex min-h-11 w-full items-center justify-center rounded-full text-sm text-muted underline-offset-2 hover:text-fg hover:underline">
          Sign out
        </button>
      </form>
    </div>
  );
}
