"use client";
import { useActionState, useState } from "react";
import { Button, Field, Input } from "@one/ui";
import type { FormState } from "@/app/actions";

export function DeleteAccount({ action, email }: { action: (s: FormState, f: FormData) => Promise<FormState>; email: string }) {
  const [state, run, pending] = useActionState(action, undefined);
  const [typed, setTyped] = useState("");
  const match = typed.trim().toLowerCase() === email.toLowerCase();
  return (
    <form action={run} className="space-y-4">
      <Field label={`Type ${email} to confirm`} htmlFor="delete-confirm">
        <Input id="delete-confirm" name="confirm" type="email" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} required />
      </Field>
      {state?.error ? <p role="alert" className="text-danger">{state.error}</p> : null}
      <Button type="submit" variant="danger" loading={pending} disabled={!match}>Delete my account</Button>
    </form>
  );
}
