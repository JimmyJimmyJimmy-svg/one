"use client";
import { useActionState, useState } from "react";
import { Button, Field, Input } from "@one/ui";
import { magicLinkAction, signInAction } from "@/app/actions";

export function LoginForm({ next }: { next: string }) {
  const [mode, setMode] = useState<"password" | "magic">("password");
  const [pwState, pwAction, pwPending] = useActionState(signInAction, undefined);
  const [mlState, mlAction, mlPending] = useActionState(magicLinkAction, undefined);
  const state = mode === "password" ? pwState : mlState;
  return (
    <div className="mt-6">
      <form action={mode === "password" ? pwAction : mlAction} className="space-y-4">
        <input type="hidden" name="next" value={next} />
        <Field label="Email" htmlFor="email">
          <Input id="email" name="email" type="email" autoComplete="email" required autoFocus />
        </Field>
        {mode === "password" ? (
          <Field label="Password" htmlFor="password">
            <Input id="password" name="password" type="password" autoComplete="current-password" required />
          </Field>
        ) : null}
        {state?.error ? <p role="alert" className="text-danger">{state.error}</p> : null}
        {state?.ok ? <p role="status" className="text-success">{state.ok}</p> : null}
        <Button type="submit" className="w-full" loading={mode === "password" ? pwPending : mlPending}>
          {mode === "password" ? "Sign in" : "Email me a sign-in link"}
        </Button>
      </form>
      <button type="button" onClick={() => setMode(mode === "password" ? "magic" : "password")} className="mt-3 inline-flex min-h-10 w-full items-center justify-center rounded-full text-sm font-semibold text-accent underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent max-lg:min-h-11">
        {mode === "password" ? "Sign in with an email link instead" : "Use a password instead"}
      </button>
    </div>
  );
}
