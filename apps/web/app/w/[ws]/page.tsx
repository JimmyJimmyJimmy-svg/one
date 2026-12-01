import { Suspense } from "react";
import Link from "next/link";
import { requireActor, installedModules, buildContext, hasPermission } from "@/lib/one";
import { EmptyState, Icon, Button } from "@one/ui";
import { NeedsAttention, HealthSummaryCard } from "@/lib/HomeSections";

export default async function WorkspaceHome({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireActor(ws);
  const active = installedModules().filter((m) => actor.workspace.activeModules.includes(m.id));
  const first = actor.user.name.split(" ")[0];
  const cardSkeleton = (k: number) => (
    <div key={k} aria-hidden className="flex flex-col gap-4 rounded-lg bg-surface p-5 shadow-card @lg/main:p-6">
      <div className="h-7 w-28 rounded-full bg-subtle animate-skeleton motion-reduce:animate-none" />
      <div className="h-5 w-11/12 rounded-full bg-subtle animate-skeleton motion-reduce:animate-none" />
      <div className="h-5 w-2/3 rounded-full bg-subtle animate-skeleton motion-reduce:animate-none" />
      <div className="h-8 w-1/2 rounded-full bg-subtle animate-skeleton motion-reduce:animate-none" />
      <div className="h-10 w-full rounded-full bg-subtle animate-skeleton motion-reduce:animate-none" />
    </div>
  );
  const wide = active.find((m) => m.id === "erp");
  const others = active.filter((m) => m !== wide);
  const side = wide ? others.slice(0, 2) : [];
  const rest = wide ? others.slice(2) : [];
  const card = (m: (typeof active)[number]) => {
    const Widget = m.homeWidget;
    return (
      <section key={m.id} data-home-app={m.id} className="flex min-w-0 flex-col gap-5 rounded-lg bg-surface p-5 shadow-card @lg/main:p-6">
        <Link href={`/w/${ws}/${m.id}`} className="group -m-1 flex items-start gap-3 rounded-[16px] p-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-subtle text-fg"><Icon name={m.icon} size={18} /></span>
          <span className="min-w-0 flex-1">
            <span className="block font-display text-xl font-medium leading-9 tracking-[-0.01em] text-fg group-hover:text-accent">{m.name}</span>
            <span className="block text-sm text-muted">{m.description}</span>
          </span>
          {Widget ? null : <span className="sr-only">Open</span>}
          <span aria-hidden className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-border text-fg transition-colors group-hover:bg-subtle"><Icon name="arrow-right" size={16} /></span>
        </Link>
        {Widget ? (
          <div>
            {/* Each app's card streams in on its own: the slowest app doesn't hold Home back. */}
            <Suspense fallback={
              <div aria-hidden className="flex flex-col gap-3">
                <div className="h-4 w-1/3 rounded-full bg-subtle animate-skeleton motion-reduce:animate-none" />
                <div className="h-8 w-1/2 rounded-full bg-subtle animate-skeleton motion-reduce:animate-none" />
                <div className="h-4 w-1/4 rounded-full bg-subtle animate-skeleton motion-reduce:animate-none" />
              </div>
            }>
              <TimedWidget id={m.id} W={Widget} ctx={buildContext(actor, m.id)} />
            </Suspense>
          </div>
        ) : null}
      </section>
    );
  };
  return (
    <div className="mx-auto flex w-full min-w-0 max-w-[1120px] flex-col gap-6">
      {/* Daylight: display greeting; the workspace name is in the sidebar header (SCREENS home). */}
      <header className="px-1 pb-2 pt-1 @lg/main:pb-5 @lg/main:pt-2">
        <h1 className="m-0 font-display text-[34px] font-medium leading-[38px] tracking-[-0.035em] text-fg @md/main:text-[44px] @md/main:leading-[48px] @lg/main:text-5xl">Welcome, {first}.</h1>
      </header>
      {/* The highest-salience element is what needs this person now (top 3 across apps). */}
      <Suspense fallback={
        <section className="flex flex-col gap-3">
          <p aria-hidden className="mx-1 text-sm font-semibold text-muted">Needs your attention</p>
          <div className="grid gap-3 @lg/main:grid-cols-3 @lg/main:gap-4">{[0, 1, 2].map(cardSkeleton)}</div>
        </section>
      }>
        <NeedsAttention actor={actor} />
      </Suspense>
      <div className="empty:hidden">
        <HealthSummaryCard actor={actor} ws={ws} />
      </div>
      {active.length === 0 ? (
        <EmptyState
          icon="layout-grid"
          title="No apps turned on yet"
          description="Pick the apps your business needs. You can turn them on and off any time."
          action={hasPermission(actor.permissions, "core.modules.manage") ? <Button href={`/w/${ws}/settings/apps`}>Choose apps</Button> : undefined}
        />
      ) : (
        // Phone / compact main (< 960): one column in app order. Wide main: Operations (most figures) takes two columns
        // with the other cards packed in columns (CRM, then Marketing right beneath it, beside
        // Operations; the rest under Operations), so no card leaves a hole. Content-height cards, no fixed heights.
        wide ? (
          <div data-home-apps="columns" className="grid items-start gap-4 @lg/main:grid-cols-3 @lg/main:grid-rows-[auto_1fr]">
            <div className="flex min-w-0 flex-col gap-4 @lg/main:col-span-2 @lg/main:col-start-1 @lg/main:row-start-1">{card(wide)}</div>
            <div className="flex min-w-0 flex-col gap-4 @lg/main:col-start-3 @lg/main:row-span-2 @lg/main:row-start-1">{side.map(card)}</div>
            {rest.length ? <div className="grid min-w-0 items-start gap-4 @lg/main:col-span-2 @lg/main:col-start-1 @lg/main:row-start-2 @lg/main:grid-cols-2">{rest.map(card)}</div> : null}
          </div>
        ) : (
          <div data-home-apps="grid" className="grid items-start gap-4 @lg/main:grid-cols-2 @xl/main:grid-cols-3">{active.map(card)}</div>
        )
      )}
    </div>
  );
}

/** Renders a module's home widget; with ONE_TIMING set, logs how long it took (staging is ~100 ms per DB round trip). */
async function TimedWidget({ id, W, ctx }: { id: string; W: NonNullable<ReturnType<typeof installedModules>[number]["homeWidget"]>; ctx: ReturnType<typeof buildContext> }) {
  if (!process.env.ONE_TIMING) return <W ctx={ctx} path={[]} searchParams={{}} />;
  const t0 = Date.now();
  const el = await (W as unknown as (p: object) => Promise<React.ReactNode>)({ ctx, path: [], searchParams: {} });
  console.log(`[timing] homeWidget ${id} ${Date.now() - t0}ms`);
  return <>{el}</>;
}
