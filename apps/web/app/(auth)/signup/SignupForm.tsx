"use client";
import Link from "next/link";
import { useActionState } from "react";
import { Button, Field, Input } from "@one/ui";
import { signUpAction } from "@/app/actions";

export function SignupForm({ next, email }: { next: string; email: string }) {
  const [state, action, pending] = useActionState(signUpAction, undefined);
  return (
    <form action={action} className="mt-6 space-y-4">
      <input type="hidden" name="next" value={next} />
      {/* Left empty by people (hidden from view and from screen readers); simple bots fill it. */}
      <div aria-hidden="true" className="absolute -left-[9999px] h-px w-px overflow-hidden">
        <label htmlFor="website">Website</label>
        <input id="website" name="website" type="text" tabIndex={-1} autoComplete="off" defaultValue="" />
      </div>
      <Field label="Your name" htmlFor="name">
        <Input id="name" name="name" autoComplete="name" required autoFocus maxLength={100} />
      </Field>
      <Field label="Work email" htmlFor="email">
        <Input id="email" name="email" type="email" autoComplete="email" defaultValue={email} required maxLength={254} />
      </Field>
      <Field label="Password" htmlFor="password" hint="At least 8 characters.">
        <Input id="password" name="password" type="password" autoComplete="new-password" minLength={8} maxLength={200} required />
      </Field>
      {state?.error ? <p role="alert" className="text-danger">{state.error}</p> : null}
      <Button type="submit" className="w-full" loading={pending}>Create account</Button>
      <p className="text-[13px] leading-[1.5] text-muted">
        By creating an account you agree to the{" "}
        <Link className="font-medium text-accent underline-offset-2 hover:underline" href="/legal/terms" target="_blank">Terms</Link> and the{" "}
        <Link className="font-medium text-accent underline-offset-2 hover:underline" href="/legal/privacy" target="_blank">Privacy policy</Link>.
      </p>
    </form>
  );
}
