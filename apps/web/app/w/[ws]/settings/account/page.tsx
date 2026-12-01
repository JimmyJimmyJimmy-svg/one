import Link from "next/link";
import { requireActor, admin } from "@/lib/one";
import { Card, Field, Input, PageHeader } from "@one/ui";
import { ActionForm } from "@/lib/ActionForm";
import { updateNameAction, changePasswordAction } from "@/app/settings-actions";
import { deleteAccountAction } from "@/app/actions";
import { DeleteAccount } from "./DeleteAccount";

export const metadata = { title: "Your account" };

// A plain link (a file download, not a page): same look as the secondary Button.
const DL = "inline-flex h-10 items-center justify-center rounded-full border border-control bg-surface px-[18px] text-sm font-semibold text-fg " +
  "hover:bg-subtle focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent max-lg:h-11";
const names = (l: { name: string }[]) => l.map((w) => w.name).join(", ");

export default async function Account({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireActor(ws);
  const [me, plan] = await Promise.all([admin.accountInfo(actor.user.id), admin.deletionPlan(actor.user.id)]);
  const isOwner = actor.roleId === "owner";
  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title="Your account" description="Your name and how you sign in. These apply to every workspace you're in." />
      <Card title="Profile">
        <ActionForm action={updateNameAction.bind(null, ws)} submitLabel="Save name">
          <Field label="Your name" htmlFor="account-name"><Input name="name" defaultValue={me.name} required maxLength={100} autoComplete="name" /></Field>
          <Field label="Email" htmlFor="account-email" hint="Your email can't be changed yet."><Input value={me.email ?? ""} readOnly disabled /></Field>
        </ActionForm>
      </Card>
      <Card
        title={me.hasPassword ? "Change password" : "Set a password"}
        description={me.hasPassword ? "Changing it signs you out on your other devices." : "You sign in with email links. Add a password to sign in without checking your inbox."}
      >
        {me.hasPassword || me.emailVerified ? (
          <ActionForm action={changePasswordAction.bind(null, ws)} submitLabel={me.hasPassword ? "Change password" : "Set password"} resetOnSuccess>
            {me.hasPassword ? (
              <Field label="Current password" htmlFor="current-password"><Input name="current" type="password" required autoComplete="current-password" /></Field>
            ) : null}
            <Field label="New password" htmlFor="new-password" hint="At least 8 characters."><Input name="password" type="password" required minLength={8} maxLength={200} autoComplete="new-password" /></Field>
            <Field label="Confirm new password" htmlFor="confirm-password"><Input name="confirm" type="password" required minLength={8} maxLength={200} autoComplete="new-password" /></Field>
          </ActionForm>
        ) : (
          <p className="text-muted">Confirm your email first: sign out, then sign in with an email link. After that you can set a password here.</p>
        )}
      </Card>
      <Card title="Your data" description="Download a copy as a JSON file.">
        <div className="flex flex-wrap gap-3">
          <a className={DL} href={`/w/${ws}/settings/account/export?what=me`} download>Download my data</a>
          {isOwner ? (
            <a className={DL} href={`/w/${ws}/settings/account/export?what=workspace`} download>Download workspace data</a>
          ) : null}
        </div>
        <p className="mt-3 text-[13px] leading-[1.5] text-muted">
          {isOwner
            ? "Your data: your profile and the workspaces you're in. Workspace data: members, roles, settings, a list of every record with its text, file details and the activity log."
            : "Your profile and the workspaces you're in. A workspace owner can download the workspace's data."}
        </p>
      </Card>
      <Card title="Delete account" description="This can't be undone.">
        {plan.blockedBy.length ? (
          <p className="text-fg">
            You&rsquo;re the only owner of {names(plan.blockedBy)}, which has other members. Make someone else an owner on the{" "}
            <Link className="font-medium text-accent hover:underline" href={`/w/${plan.blockedBy[0]!.slug}/settings/members`}>Members page</Link>, or remove
            the other members, then come back here.
          </p>
        ) : (
          <div className="space-y-4">
            <ul className="ml-5 list-disc space-y-1 text-fg">
              <li>You&rsquo;ll be signed out everywhere and can&rsquo;t sign in to this account again.</li>
              {plan.deletes.length ? <li>Deleted with all their data, because nobody else is in them: <span className="font-medium">{names(plan.deletes)}</span>.</li> : null}
              {plan.leaves.length ? <li>You&rsquo;ll leave {names(plan.leaves)}. What you added there stays with that workspace.</li> : null}
            </ul>
            <p className="text-muted">Download your data first if you want a copy.</p>
            <DeleteAccount action={deleteAccountAction.bind(null, ws)} email={me.email ?? ""} />
          </div>
        )}
      </Card>
      <p className="text-[13px] text-muted">
        <Link className="inline-flex min-h-11 items-center hover:text-fg hover:underline" href="/legal/terms">Terms</Link>
        <span aria-hidden="true" className="px-2">·</span>
        <Link className="inline-flex min-h-11 items-center hover:text-fg hover:underline" href="/legal/privacy">Privacy</Link>
      </p>
    </div>
  );
}
