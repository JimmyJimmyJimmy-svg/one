import type { Metadata } from "next";
import Link from "next/link";
import { LoginForm } from "./LoginForm";

export const metadata: Metadata = { title: "Sign in" };

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string; error?: string; deleted?: string }> }) {
  const sp = await searchParams;
  return (
    <>
      <h1 className="font-display text-2xl font-medium text-fg">Sign in</h1>
      <p className="mt-1 text-muted">Welcome back.</p>
      {sp.deleted ? <p role="status" className="mt-4 rounded-[16px] bg-success-soft py-3 pl-4 pr-3 text-success">Your account was deleted.</p> : null}
      {sp.error ? <p className="mt-4 rounded-[16px] bg-danger-soft py-3 pl-4 pr-3 text-danger">{sp.error}</p> : null}
      <LoginForm next={sp.next ?? ""} />
      <p className="mt-4 text-[13px] leading-[1.5] text-muted">
        Signing in with an email link for the first time creates an account. By continuing you agree to the{" "}
        <Link className="font-medium text-accent underline-offset-2 hover:underline" href="/legal/terms">Terms</Link> and the{" "}
        <Link className="font-medium text-accent underline-offset-2 hover:underline" href="/legal/privacy">Privacy policy</Link>.
      </p>
      <p className="mt-6 text-muted">
        New here? <Link className="font-medium text-accent hover:underline" href={`/signup${sp.next ? `?next=${encodeURIComponent(sp.next)}` : ""}`}>Create an account</Link>
      </p>
    </>
  );
}
