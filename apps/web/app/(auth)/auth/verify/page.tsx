import type { Metadata } from "next";
import { auth, currentUser } from "@/lib/one";
import { VerifyForm } from "./VerifyForm";

export const metadata: Metadata = { title: "Confirm your email", robots: { index: false } };

export default async function VerifyEmail({ searchParams }: { searchParams: Promise<{ token?: string }> }) {
  const sp = await searchParams;
  if (!(await auth.verificationTokenUsable(sp.token ?? ""))) {
    return (
      <>
        <h1 className="font-display text-2xl font-medium text-fg">Confirm your email</h1>
        <p role="alert" className="mt-3 text-danger">This link is invalid, already used, or expired.</p>
        <p className="mt-2 text-muted">Sign in and ask for a new link from the &ldquo;Check your email&rdquo; page.</p>
        <p className="mt-6"><a href="/login" className="inline-flex min-h-11 items-center font-medium text-accent underline-offset-4 hover:underline">Go to sign in</a></p>
      </>
    );
  }
  const signedIn = await currentUser();
  // Signed in as someone else: treat as signed out for this link (the password proves it is your account).
  const user = signedIn && sp.token && (await auth.verificationTokenIsFor(sp.token, signedIn.id)) ? signedIn : null;
  return (
    <>
      <h1 className="font-display text-2xl font-medium text-fg">Confirm your email</h1>
      <p className="mt-1 text-muted">
        {user ? `Signed in as ${user.email}. Confirm to finish setting up your account.` : "Enter the password you chose when you signed up to confirm this account."}
      </p>
      <VerifyForm token={sp.token ?? ""} needsPassword={!user} />
      <p className="mt-6 text-[13px] leading-[1.5] text-muted">Didn&rsquo;t create a One account? You can close this page. Nothing happens unless the account is confirmed.</p>
    </>
  );
}
