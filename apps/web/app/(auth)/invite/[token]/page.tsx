import type { Metadata } from "next";
import Link from "next/link";
import { currentUser, workspaces } from "@/lib/one";
import { Button } from "@one/ui";
import { acceptInviteAction } from "@/app/actions";
import { ActionForm } from "@/lib/ActionForm";

export const metadata: Metadata = { title: "Join workspace" };

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const info = await workspaces.inviteInfo(token);
  if (!info) {
    return (
      <>
        <h1 className="font-display text-2xl font-medium text-fg">Invite not found</h1>
        <p className="mt-2 text-muted">This invite is invalid, already used, or expired. Ask for a new one.</p>
      </>
    );
  }
  const user = await currentUser();
  const next = `/invite/${token}`;
  return (
    <>
      <h1 className="font-display text-2xl font-medium text-fg">Join {info.ws_name}</h1>
      <p className="mt-2 text-muted">{info.inviter ?? "Someone"} invited {info.email} as {info.role_id}.</p>
      {user ? (
        <div className="mt-6 space-y-3">
          <p className="text-muted">Signed in as {user.email}.</p>
          <ActionForm action={acceptInviteAction.bind(null, token)} submitLabel="Accept and join" />
        </div>
      ) : (
        <div className="mt-6 space-y-3">
          <Button href={`/signup?next=${encodeURIComponent(next)}&email=${encodeURIComponent(info.email)}`} className="w-full">Create an account to join</Button>
          <p className="text-center text-muted">or <Link className="text-accent hover:underline" href={`/login?next=${encodeURIComponent(next)}`}>sign in</Link></p>
        </div>
      )}
    </>
  );
}
