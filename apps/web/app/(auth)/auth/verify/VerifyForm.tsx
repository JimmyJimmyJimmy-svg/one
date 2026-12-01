"use client";
import { useActionState } from "react";
import { Button, Field, Input } from "@one/ui";
import { verifyEmailAction } from "@/app/actions";

export function VerifyForm({ token, needsPassword }: { token: string; needsPassword: boolean }) {
  const [state, action, pending] = useActionState(verifyEmailAction.bind(null, token), undefined);
  return (
    <form action={action} className="mt-6 space-y-4">
      {needsPassword ? (
        <Field label="Password" htmlFor="password">
          <Input id="password" name="password" type="password" autoComplete="current-password" required autoFocus />
        </Field>
      ) : null}
      {state?.error ? <p role="alert" className="text-danger">{state.error}</p> : null}
      <Button type="submit" className="w-full" loading={pending}>Confirm email</Button>
    </form>
  );
}
