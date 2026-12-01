/**
 * connections/<id>: one connected tool. Health, actions (admins), what syncs, differences to review, recent activity,
 * and instant updates (Stripe, Twilio). Plain words only.
 */
import { Badge, Button, Card, NotFoundState, PageHeader } from "@one/ui";
import { CONNECTORS } from "../../connectors.ts";
import { connectionDetail, HttpError, P, type ConnectionDetail } from "../../server/service.ts";
import type { IntPageProps } from "../props.ts";
import { Ago, AutoRefresh } from "./bits.tsx";
import { ConnectionActions } from "./ConnectionActions.tsx";
import { InboundSetup, StripeSecretForm } from "./InboundSetup.tsx";
import { Callout, appOf, countsText, isId, outcomeText } from "./parts.tsx";
import { WhatSyncsRow } from "./WhatSyncs.tsx";
import { accountName, moneyKinds, rateStillNeeded } from "./wording.ts";

export async function ConnectionPage({ ctx, base, ws, rest }: IntPageProps) {
  const id = rest[0];
  let c: ConnectionDetail | null = null;
  if (isId(id)) {
    try { c = await connectionDetail(ctx, id); } catch (e) {
      if (!(e instanceof HttpError && (e.status === 404 || e.status === 400))) throw e;
    }
  }
  if (!c) {
    return (
      // Design B m12: one heading. W6 U14 K5: shared not-found card (full page, so its title is the h1).
      <NotFoundState title="This connection is no longer here"
        description="It may have been disconnected. You can connect the tool again from Integrations."
        action={<Button href={base}>Back to integrations</Button>} />
    );
  }

  const canManage = ctx.can(P.manage);
  const authKind = CONNECTORS[c.provider]?.authKind;
  const kind = authKind === "oauth2" || authKind === "api_key" || authKind === "basic" ? authKind : "other";
  const needsAttention = c.status === "needs_attention";
  const paused = c.status === "paused";
  const instant = c.provider === "stripe" || c.provider === "twilio";
  const account = accountName(c.account ?? (c.label !== c.providerName ? c.label : null), c.sandbox);
  const visible = c.streams.filter((s) => s.enabled && !s.hiddenForMe && s.destination !== null);
  // Design B M2: while nothing has come in yet, say so at the top and keep the page fresh.
  const firstImport = !paused && !needsAttention && visible.length > 0 && visible.every((s) => !s.lastSuccessAt && !s.lastError && s.status !== "needs_attention");
  // check B3 n10: keep the page fresh while the header still says something is coming in, so it never stops on
  // "Still importing some lists" after the last list finished.
  const working = firstImport || visible.some((s) => s.status === "running") || (!paused && !needsAttention && c.headline.tone === "accent");
  const money = c.currencyMismatch ? moneyKinds(c.streams) : null;
  const rateNeeded = c.currencyMismatch ? rateStillNeeded(c.streams) : null;
  const renamed = [...new Set(c.streams.filter((s) => s.recordRef === "erp.account").flatMap((s) => s.notes ?? []).filter((m) => /starting account/i.test(m)))];
  const currenciesHref = c.canAddRate ? `${base.replace(/\/integrations$/, "")}/erp/settings/currencies` : undefined;

  return (
    <div className="flex w-full flex-col gap-3.5 @lg/main:gap-6">
      {working ? <AutoRefresh seconds={15} /> : null}
      <div>
        <PageHeader title={c.providerName} breadcrumbs={[{ label: "Integrations", href: base }, { label: c.providerName }]}
          actions={canManage ? (
            <ConnectionActions ws={ws} base={base} id={c.id} provider={c.provider} providerName={c.providerName} authKind={kind}
              paused={paused} needsAttention={needsAttention} canReconnect={c.canReconnect} />
          ) : undefined} />
        <div className="-mt-1 flex flex-wrap items-center gap-x-3 gap-y-1.5 px-1 text-sm text-muted">
          <Badge tone={c.headline.tone}>{c.headline.text}</Badge>
          {c.sandbox ? <Badge tone="warning">Test data</Badge> : null}
          {account ? <span className="font-medium text-fg">{account}</span> : null}
          <span>Connected{c.createdByName ? ` by ${c.createdByName}` : ""} <Ago iso={c.createdAt} /></span>
        </div>
      </div>

      {needsAttention ? (
        <Callout tone="warning" title={`${c.providerName} stopped syncing`}>
          {c.statusReason ?? "Something needs fixing before syncing can continue."}
          {canManage && c.canReconnect ? " Reconnecting usually fixes this." : !canManage ? " Ask an admin to fix it." : ""}
        </Callout>
      ) : null}
      {firstImport ? (
        <Callout tone="info" title={c.runs.length === 0 ? "Nothing has come in yet" : "The first import is running"}>
          {c.runs.length === 0 ? "The first import starts within a few minutes of connecting. " : ""}
          Each list below fills in as it arrives. This page updates by itself.
        </Callout>
      ) : null}
      {paused ? <Callout tone="info" title="Paused">Nothing syncs until {canManage ? "you resume" : "an admin resumes"} it.</Callout> : null}

      {renamed.length ? (
        // erp 13:25Z n3 sentence: shown only when Operations renamed a starting account (its own update message).
        <Callout tone="info" title="Some starting accounts were renamed">
          Some of One&apos;s starting accounts now use the names from {c.providerName}, because they had the same code and nothing was recorded in them yet.
          <ul className="mt-2 list-disc pl-5">{renamed.slice(0, 5).map((m) => <li key={m}>{m}</li>)}</ul>
          {renamed.length > 5 ? <p className="mt-1">And {renamed.length - 5} more.</p> : null}
        </Callout>
      ) : null}
      {c.currencyMismatch && rateNeeded === false ? (
        <Callout tone="info" title={`${c.providerName} uses ${c.currencyMismatch.theirs}, this workspace uses ${c.currencyMismatch.ours}`}>
          {money ?? "Records"} in {c.currencyMismatch.theirs} come into Operations using your {c.currencyMismatch.theirs} exchange rate. Nothing is waiting for a rate.
        </Callout>
      ) : c.currencyMismatch ? (
        <Callout tone="warning" title={`${c.providerName} uses ${c.currencyMismatch.theirs}, this workspace uses ${c.currencyMismatch.ours}`}
          action={currenciesHref ? <Button size="sm" variant="secondary" href={currenciesHref}>Add an exchange rate</Button> : undefined}>
          {money ?? "Records"} in {c.currencyMismatch.theirs} come into Operations only once it has an exchange rate for {c.currencyMismatch.theirs}.
          {" "}Until then they wait and are tried again on the next syncs; once a rate is added they come in on the next sync.{c.canAddRate ? "" : ` Ask someone who manages finance settings to add a ${c.currencyMismatch.theirs} rate in Operations.`}
        </Callout>
      ) : null}

      {c.openConflicts > 0 ? (
        <Callout tone="info" title={`${c.openConflicts} difference${c.openConflicts === 1 ? "" : "s"} to review`}
          action={<Button size="sm" href={`${base}/review?connection=${c.id}`}>Review</Button>}>
          Some records hold a different value in One than in {c.providerName}. Choose which value to keep.
        </Callout>
      ) : null}

      <Card title="What syncs" description={`What comes in from ${c.providerName}, and where it goes in One. Nothing in ${c.providerName} is changed.`}>
        {c.streams.length === 0 ? (
          <p className="text-sm text-muted">Nothing from {c.providerName} is brought into One yet. The apps that would hold this data are not available in your workspace.</p>
        ) : (
          <ul className="-mx-6 -mb-6 flex flex-col divide-y divide-border border-t border-border max-lg:-mx-5 max-lg:-mb-5">
            {c.streams.map((s) => <WhatSyncsRow key={s.id} ws={ws} connectionId={c.id} s={s} appName={appOf(s.recordRef)} canManage={canManage} connectionPaused={paused} currenciesHref={currenciesHref} />)}
          </ul>
        )}
      </Card>

      {instant ? (
        <Card title="Instant updates" description={c.provider === "stripe" ? "Let Stripe tell One the moment a customer, invoice or payment changes." : "Let Twilio send each new text to One as it arrives."}
          actions={canManage && !c.inboundHook ? <InboundSetup ws={ws} connectionId={c.id} provider={c.provider as "stripe" | "twilio"} providerName={c.providerName} /> : undefined}>
          {c.inboundHook?.needsSecret ? (
            <div className="flex flex-col gap-3">
              <Callout tone="warning" title="One more step">
                Stripe&apos;s updates are turned away until you paste the endpoint&apos;s signing secret (it starts with whsec_). In Stripe, open Developers, Webhooks, choose the endpoint with your One address and reveal its signing secret.
              </Callout>
              {canManage ? <StripeSecretForm ws={ws} connectionId={c.id} /> : <p className="text-sm text-muted">Ask an admin to finish this.</p>}
            </div>
          ) : c.inboundHook ? (
            <div className="flex flex-col gap-1 text-sm">
              <p className="text-fg">On. Last update received <Ago iso={c.inboundHook.lastReceivedAt} />.</p>
              {c.inboundHook.rejectedCount > 0 ? (
                <p className="text-[13px] text-muted">{c.inboundHook.rejectedCount.toLocaleString("en")} request{c.inboundHook.rejectedCount === 1 ? " was" : "s were"} turned away because the signature did not match.{c.provider === "stripe" ? " Check the signing secret is the one for this endpoint." : ""}</p>
              ) : null}
            </div>
          ) : (
            <p className="text-sm text-muted">Off. One checks {c.providerName} for changes on the schedule above.{!canManage ? " An admin can turn this on." : ""}</p>
          )}
        </Card>
      ) : null}

      <Card title="Recent activity">
        {c.runs.length === 0 ? (
          <p className="text-sm text-muted">Nothing has run yet.{firstImport ? " The first import starts within a few minutes of connecting." : ""}</p>
        ) : (
          <ul className="-mx-6 -mb-6 flex flex-col divide-y divide-border border-t border-border max-lg:-mx-5 max-lg:-mb-5">
            {c.runs.map((r) => {
              const o = outcomeText(r.outcome);
              return (
                <li key={r.id} className="flex min-h-14 flex-col gap-1 px-6 py-3 max-lg:px-5 @sm/main:flex-row @sm/main:items-center @sm/main:justify-between @sm/main:gap-4">
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-fg">{r.streamLabel} <span className="font-normal text-muted">· {r.mode === "incremental" ? "Changes since last sync" : "Full import"}</span></p>
                    <p className="text-[13px] text-muted">Started <Ago iso={r.startedAt} /> · {countsText(r.counts)}</p>
                    {r.error ? <p className="mt-1 text-[13px] font-medium text-danger">{r.error}</p> : null}
                  </div>
                  <div className="shrink-0"><Badge tone={o.tone}>{o.label}</Badge></div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}
