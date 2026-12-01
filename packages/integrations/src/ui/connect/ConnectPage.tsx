/**
 * connect/<provider>                 key form (Stripe, Twilio) or sign-in (Google, QuickBooks, Xero, Wave)
 * connect/telegram                  the workspace bot token (core keeps it; contract 1.3.8)
 * connect/<provider>/done/<flags>    return from sign-in: ?connection=<id> finishes, ?oauth_error=<text> explains
 * Plain words only; secrets are typed into password fields and never shown back.
 */
import { Button, Card, EmptyState, Icon, PageHeader } from "@one/ui";
import { redirect } from "next/navigation";
import { catalogueEntry } from "../../catalogue.ts";
import { CONNECTORS } from "../../connectors.ts";
import { P, listConnections, savedApps } from "../../server/service.ts";
import { isMockProvider, mocksEnabled } from "../../server/mockhost.ts";
import type { IntPageProps } from "../props.ts";
import { FinishOAuth } from "./FinishOAuth.tsx";
import { KeyForm } from "./KeyForm.tsx";
import { OAuthConnect } from "./OAuthConnect.tsx";
import { TelegramPage } from "./TelegramPage.tsx";
import { Callout, isId, sp } from "./parts.tsx";

export async function ConnectPage({ ctx, base, ws, rest, searchParams }: IntPageProps) {
  const [provider = "", sub, flagsRaw] = rest;
  const entry = provider ? catalogueEntry(provider) : undefined;
  const def = provider ? CONNECTORS[provider] : undefined;
  const name = entry?.name ?? "This integration";
  const crumbs = [{ label: "Integrations", href: base }, { label: entry ? `Connect ${entry.name}` : "Connect" }];

  // Webhooks and Zapier/Make live on the Developers page (check A M5): never show them as "coming soon".
  if (entry?.auth === "webhook_secret") redirect(`${base}/developers`);

  const whatComesIn = entry ? (
    <Card>
      <h2 className="font-display text-xl font-medium text-fg">What comes into One</h2>
      <ul className="mt-3 flex flex-col gap-2 text-sm text-fg">
        {entry.bringsIn.map((b) => <li key={b} className="flex items-start gap-2"><Icon name="check" size={14} className="mt-1 shrink-0 text-success" />{b}</li>)}
      </ul>
      {entry.sendsOut.length ? (
        <>
          <h2 className="mt-6 font-display text-xl font-medium text-fg">What One can send back</h2>
          <ul className="mt-3 flex flex-col gap-2 text-sm text-fg">
            {entry.sendsOut.map((b) => <li key={b} className="flex items-start gap-2"><Icon name="upload" size={14} className="mt-1 shrink-0 text-muted" />{b}</li>)}
          </ul>
          <p className="mt-3 text-[13px] text-faint">Only when you or your automations do it. Connecting alone changes nothing in {entry.name}, and nothing there is ever deleted.</p>
        </>
      ) : <p className="mt-4 text-[13px] text-faint">One only reads from {entry.name}. Nothing there is changed or deleted.</p>}
      <p className="mt-2 text-[13px] text-faint">You choose what keeps updating. Disconnect any time from Integrations &gt; {entry.name}.</p>
    </Card>
  ) : null;

  // Owner 2026-11-29: the Telegram bot is a normal card here (Settings > Integrations is gone).
  if (provider === "telegram" && entry) return <TelegramPage ctx={ctx} base={base} ws={ws} rest={rest} searchParams={searchParams} entry={entry} />;

  if (!entry || !def) {
    return (
      <div className="w-full">
        <PageHeader title={entry ? entry.name : "Not available yet"} breadcrumbs={crumbs} />
        <EmptyState icon="clock" title={`${name} is coming soon`}
          description="You cannot connect it yet. Until then you can bring the same data in from a CSV or Excel file exported from that tool."
          action={<div className="flex flex-col gap-2 @sm/main:flex-row"><Button href={`${base}/import`} icon="upload">Import a file</Button><Button variant="secondary" href={base}>Back to integrations</Button></div>} />
      </div>
    );
  }

  if (!ctx.can(P.manage)) {
    return (
      <div className="w-full">
        <PageHeader title={`Connect ${entry.name}`} breadcrumbs={crumbs} />
        <EmptyState icon="lock" title="An admin needs to connect this"
          description={`Connecting ${entry.name} gives One access to your business's account there, so only workspace admins can do it. Ask an admin to connect it from Integrations.`}
          action={<Button variant="secondary" href={base}>Back to integrations</Button>} />
      </div>
    );
  }


  if (sub === "done") {
    const err = sp(searchParams.oauth_error);
    const connectionId = sp(searchParams.connection);
    return (
      <div className="flex w-full flex-col gap-3.5 @lg/main:gap-6">
        <PageHeader title={`Connect ${entry.name}`} breadcrumbs={crumbs} />
        <Card>
          {err ? (
            <div className="flex flex-col items-start gap-3">
              <p className="text-base font-semibold text-fg">{entry.name} did not finish connecting</p>
              <p className="text-sm text-muted" role="alert">{err.slice(0, 300)}</p>
              <Button href={`${base}/connect/${provider}`} className="w-full @sm/main:w-auto">Try again</Button>
            </div>
          ) : isId(connectionId) ? (
            <FinishOAuth ws={ws} base={base} provider={provider} providerName={entry.name} connectionId={connectionId} flags={typeof flagsRaw === "string" && /^(live|sandbox|mock)(~[0-9a-f-]{36})?$/.test(flagsRaw) ? flagsRaw : "live"} />
          ) : (
            <div className="flex flex-col items-start gap-3">
              <p className="text-base font-semibold text-fg">The sign-in was interrupted</p>
              <p className="text-sm text-muted">We did not get an answer back from {entry.name}. Start again and approve access when {entry.name} asks.</p>
              <Button href={`${base}/connect/${provider}`} className="w-full @sm/main:w-auto">Try again</Button>
            </div>
          )}
        </Card>
      </div>
    );
  }

  const help = entry.connectHelp ? (
    <p className="text-sm text-muted">
      {entry.connectHelp}{" "}
      {entry.setupUrl && def.authKind !== "oauth2" ? (
        <a href={entry.setupUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 whitespace-nowrap rounded-sm font-semibold text-accent underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
          Where do I find this?<Icon name="external-link" size={12} />
        </a>
      ) : null}
    </p>
  ) : null;

  const reconnect = sp(searchParams.reconnect);
  const reconnectId = isId(reconnect) ? reconnect : undefined;
  const testHostConnection = reconnectId ? (await ctx.connections.get(reconnectId))?.meta.mock === true : false;
  const isOAuth = def.authKind === "oauth2";
  const apps = isOAuth && entry.ownAppCredentials ? await savedApps(ctx, provider) : [];
  // check B3 n17: the page says when this tool is already connected (connecting again adds a second account).
  const existing = reconnectId ? [] : (await listConnections(ctx).catch(() => [])).filter((c) => c.provider === provider && c.status !== "disconnected");

  return (
    <div className="flex w-full flex-col gap-3.5 @lg/main:gap-6">
      <PageHeader title={reconnectId ? `Reconnect ${entry.name}` : `Connect ${entry.name}`} description={entry.tagline} breadcrumbs={crumbs} />
      {existing.length ? (
        <Callout tone="info" title={existing.length === 1 ? `${entry.name} is already connected` : `${entry.name} is already connected ${existing.length} times`}>
          {existing.length === 1 && existing[0]!.account ? `Connected to ${existing[0]!.account}. ` : ""}
          To fix it, open the connection and choose Reconnect. Connect again here only to add a different {entry.name} account.{" "}
          <a href={`${base}/connections/${existing[0]!.id}`} className="rounded-sm font-semibold text-accent underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">Open the connection</a>
        </Callout>
      ) : null}
      <Card>
        <div className="flex flex-col gap-4">
          {help}
          {isOAuth ? (
            <OAuthConnect ws={ws} provider={provider} providerName={entry.name} ownApp={!!entry.ownAppCredentials} savedApps={apps}
              sandboxOption={provider === "quickbooks"} setupUrl={entry.setupUrl} reconnectId={reconnectId}
              testHost={mocksEnabled() && isMockProvider(provider) && (!reconnectId || testHostConnection)} />
          ) : (
            <KeyForm ws={ws} provider={provider} providerName={entry.name} base={base} />
          )}
        </div>
      </Card>
      {whatComesIn}
    </div>
  );
}
