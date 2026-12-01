import type { Metadata } from "next";
import { ActionForm } from "@/lib/ActionForm";
import { consumeMagicLinkAction } from "@/app/actions";
import { auth } from "@/lib/one";

export const metadata: Metadata = { title: "Sign in" };

export default async function MagicLink({ searchParams }: { searchParams: Promise<{ token?: string; next?: string }> }) {
  const sp = await searchParams;
  // Show whose account this link signs in to, so a link mailed by someone else can't quietly sign you in to theirs.
  const email = await auth.magicLinkEmail(sp.token ?? "");
  return (
    <>
      <h1 className="font-display text-2xl font-medium text-fg">Sign in to One</h1>
      <p className="mt-1 text-muted">{email ? <>Continue to sign in as <span className="font-medium text-fg">{email}</span> on this device. If that is not your email, close this page.</> : "This sign-in link is invalid or has expired."}</p>
      <div className="mt-6">
        <ActionForm action={consumeMagicLinkAction.bind(null, sp.token ?? "", sp.next ?? "/")} submitLabel="Continue" />
      </div>
    </>
  );
}
