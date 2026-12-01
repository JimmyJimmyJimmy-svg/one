/** Public pages (no sign-in, no shell): /p/<ws>/crm/unsubscribe/<token>, /p/<ws>/crm/sign/<token>. Plain HTML forms. */
import type { ModuleContext } from "@one/contract";
import { Icon, Markdown } from "@one/ui";
import type { ReactNode } from "react";
import { loadForSigning } from "../server/agreements.ts";
export interface PublicProps { ctx: ModuleContext; path: string[]; searchParams: Record<string, string | string[] | undefined> }

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const btn = "inline-flex h-11 items-center justify-center rounded-full border px-5 text-sm font-semibold transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const primary = `${btn} border-transparent bg-ink text-ink-fg hover:brightness-125 dark:hover:brightness-90`;
const secondary = `${btn} border-control bg-surface text-fg hover:bg-subtle`;
const input = "h-11 w-full rounded-md border border-control bg-surface px-3.5 text-base text-fg placeholder:text-faint focus-visible:border-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

function Shell({ children, wide }: { children: ReactNode; wide?: boolean }) {
  return (
    <main className="min-h-dvh bg-bg px-4 py-10 sm:py-16">
      <div className={`mx-auto w-full ${wide ? "max-w-3xl" : "max-w-[440px]"}`}>{children}</div>
    </main>
  );
}

function Notice({ icon, tone, title, children }: { icon: string; tone: "success" | "warning" | "danger" | "neutral"; title: string; children?: ReactNode }) {
  const color = { success: "text-success bg-success-soft", warning: "text-warning bg-warning-soft", danger: "text-danger bg-danger-soft", neutral: "text-muted bg-subtle" }[tone];
  return (
    <div className="rounded-lg bg-surface p-6 text-center shadow-card sm:p-8">
      <span className={`mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full ${color}`}><Icon name={icon} size={26} /></span>
      <h1 className="font-display text-[26px] font-medium leading-[31px] text-fg">{title}</h1>
      {children ? <div className="mt-2 text-sm text-muted">{children}</div> : null}
    </div>
  );
}

export async function PublicRouter(p: PublicProps) {
  const [kind, token] = p.path;
  if (kind === "unsubscribe" && token) return <Unsubscribe {...p} token={token} />;
  if (kind === "sign" && token) return <Sign {...p} token={token} />;
  return <Shell><Notice icon="circle-help" tone="neutral" title="Page not found">This link doesn't lead anywhere.</Notice></Shell>;
}

const CH: Record<string, string> = { email: "emails", sms: "text messages", telegram: "Telegram messages" };

async function Unsubscribe({ ctx, token, searchParams }: PublicProps & { token: string }) {
  const name = ctx.workspace.name;
  if (one(searchParams.done) === "unsubscribed") {
    return <Shell><Notice icon="circle-check" tone="success" title="You're unsubscribed">You won't get more of these messages from {name}. Sorry for the bother.</Notice></Shell>;
  }
  const v = ctx.tokens.verify<{ c: string; ch: string }>(token, "unsub");
  if (!v) return <Shell><Notice icon="circle-x" tone="danger" title="This link doesn't work">It may be incomplete or too old. Reply to the message and ask to be removed instead.</Notice></Shell>;
  const what = CH[v.ch] ?? CH.email;
  return (
    <Shell>
      <div className="rounded-lg bg-surface p-6 shadow-card sm:p-8">
        <h1 className="font-display text-[26px] font-medium leading-[31px] text-fg">Unsubscribe from {name}?</h1>
        <p className="mt-2 text-sm text-muted">You'll stop getting {what} from {name}. This takes effect right away.</p>
        <form method="post" action={`/api/public/${encodeURIComponent(ctx.workspace.slug)}/crm/unsubscribe/${encodeURIComponent(token)}`} className="mt-6">
          <button type="submit" className={`${primary} w-full`}>Unsubscribe</button>
        </form>
      </div>
    </Shell>
  );
}

async function Sign({ ctx, token, searchParams }: PublicProps & { token: string }) {
  const done = one(searchParams.done);
  if (done === "accepted") return <Shell><Notice icon="circle-check" tone="success" title="Signed. Thank you.">Your signature is recorded. The sender has been told, and you can close this page.</Notice></Shell>;
  if (done === "declined") return <Shell><Notice icon="circle-x" tone="neutral" title="You declined">The sender has been told. You can close this page.</Notice></Shell>;

  const view = await loadForSigning(ctx, token, true);
  if (!view) return <Shell><Notice icon="circle-x" tone="danger" title="This signing link doesn't work">It may be incomplete or no longer valid. Ask the sender for a new link.</Notice></Shell>;
  const { agreement: a, signer: s, business, expired, changed } = view;
  if (s.accepted_at) return <Shell><Notice icon="circle-check" tone="success" title="Already signed">You signed &ldquo;{a.title}&rdquo; on {new Date(s.accepted_at).toLocaleDateString("en-US", { dateStyle: "long" })}.</Notice></Shell>;
  if (s.declined_at) return <Shell><Notice icon="circle-x" tone="neutral" title="Already declined">You declined &ldquo;{a.title}&rdquo;. Ask {business} if you'd like to sign after all.</Notice></Shell>;
  if (a.status === "void") return <Shell><Notice icon="circle-x" tone="neutral" title="This agreement was withdrawn">{business} withdrew it. Ask them if you expected to sign something.</Notice></Shell>;
  if (changed) return <Shell><Notice icon="triangle-alert" tone="warning" title="The document changed">{business} edited it after sending this link. Ask them for the latest version.</Notice></Shell>;
  if (expired) return <Shell><Notice icon="clock" tone="warning" title="This link has expired">Ask {business} to send it again.</Notice></Shell>;

  const action = `/api/public/${encodeURIComponent(ctx.workspace.slug)}/crm/sign/${encodeURIComponent(token)}`;
  return (
    <Shell wide>
      <header className="mb-6">
        <p className="text-sm text-muted">{business} sent you this to review and sign</p>
        <h1 className="mt-1 break-words font-display text-2xl font-medium text-fg">{a.title}</h1>
      </header>
      <article className="rounded-lg bg-surface p-5 shadow-card sm:p-8">
        <Markdown source={a.body_md} className="break-words" />
      </article>
      <section className="mt-6 rounded-lg bg-surface p-5 shadow-card sm:p-8">
        <h2 className="font-display text-xl font-medium text-fg">Sign</h2>
        <p className="mt-1 text-sm text-muted">Signing as <span className="font-medium text-fg">{s.name}</span> ({s.email})</p>
        <form method="post" action={action} className="mt-5 flex flex-col gap-4">
          <input type="hidden" name="decision" value="accept" />
          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-fg">Type your full name</span>
            <input name="signature" required minLength={2} maxLength={200} autoComplete="name" className={`${input} font-serif italic`} placeholder={s.name} />
          </label>
          <label className="flex items-start gap-3 text-sm text-fg">
            <input type="checkbox" name="consent" required className="mt-0.5 h-5 w-5 shrink-0 accent-accent" />
            <span>I agree to sign electronically. My typed name is my signature.</span>
          </label>
          <button type="submit" className={`${primary} w-full sm:w-auto sm:self-start`}>Accept and sign</button>
        </form>
        <details className="mt-6 border-t border-border pt-4">
          <summary className="cursor-pointer text-sm text-muted hover:text-fg">I don't want to sign</summary>
          <form method="post" action={action} className="mt-4 flex flex-col gap-3">
            <input type="hidden" name="decision" value="decline" />
            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-fg">Reason (optional)</span>
              <textarea name="reason" rows={3} maxLength={1000} className={`${input} h-auto py-2`} />
            </label>
            <button type="submit" className={`${secondary} w-full sm:w-auto sm:self-start`}>Decline</button>
          </form>
        </details>
      </section>
      <p className="mt-6 text-center text-xs text-faint">Sent by {business}</p>
    </Shell>
  );
}
