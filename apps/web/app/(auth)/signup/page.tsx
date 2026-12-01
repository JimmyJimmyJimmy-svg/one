import type { Metadata } from "next";
import Link from "next/link";
import { SignupForm } from "./SignupForm";

export const metadata: Metadata = { title: "Create your account" };

export default async function SignupPage({ searchParams }: { searchParams: Promise<{ next?: string; email?: string }> }) {
  const sp = await searchParams;
  return (
    <>
      <h1 className="font-display text-2xl font-medium text-fg">Create your account</h1>
      <p className="mt-1 text-muted">Free for your whole team. No card needed.</p>
      <SignupForm next={sp.next ?? ""} email={sp.email ?? ""} />
      <p className="mt-6 text-muted">
        Already have an account? <Link className="font-medium text-accent hover:underline" href={`/login${sp.next ? `?next=${encodeURIComponent(sp.next)}` : ""}`}>Sign in</Link>
      </p>
    </>
  );
}
