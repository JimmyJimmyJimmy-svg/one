"use client";
/**
 * Integrations catalogue (the one place for integrations, incl. the Telegram bot): search, category filter, one card per connector with what it brings in,
 * what it sends out, its status and the next action. Plain words only.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Badge, Button, Icon, Input, cn } from "@one/ui";
import { CATALOGUE, CATEGORIES, searchCatalogue, type Category, type CatalogueEntry } from "../catalogue.ts";
import { sentence } from "./format.ts";

export interface ConnectionStatusView {
  provider: string;
  status: "connected" | "needs_attention" | "paused" | "syncing";
  /** e.g. "Synced 5 minutes ago" or "Reconnect QuickBooks to continue". Plain words. */
  detail: string;
  href: string;
  /** Connected to the provider's test company: shown as a "Test data" badge (design B m2). */
  sandbox?: boolean;
}

export interface CatalogueProps {
  /** Base path of the integrations app, e.g. /w/acme/integrations */
  base: string;
  connections: ConnectionStatusView[];
  canManage: boolean;
  /** May connect or change the workspace Telegram bot (core.settings.manage, from telegram.status()). */
  canEditBot?: boolean;
  /** Show items that are not available yet (default true, greyed). */
  showComingSoon?: boolean;
}

export const CATEGORY_ICON: Record<Category, string> = {
  accounting: "calculator", email_calendar: "mail", payments: "credit-card", messaging: "message-square",
  marketing: "megaphone", data_files: "layers", developers: "code",
};

export function Catalogue({ base, connections, canManage, canEditBot = false, showComingSoon = true }: CatalogueProps) {
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<Category | null>(null);
  const byProvider = useMemo(() => new Map(connections.map((c) => [c.provider, c])), [connections]);
  const results = useMemo(() => searchCatalogue(q, cat).filter((e) => showComingSoon || e.availability !== "coming_soon"), [q, cat, showComingSoon]);
  // Counts are what can be used now; coming-soon tools are listed separately.
  const counts = useMemo(() => new Map(CATEGORIES.map((c) => [c.id, CATALOGUE.filter((e) => e.category === c.id && e.availability !== "coming_soon").length])), []);
  const connected = results.filter((e) => byProvider.has(e.id));
  const rest = results.filter((e) => !byProvider.has(e.id) && e.availability !== "coming_soon");
  const upcoming = results.filter((e) => !byProvider.has(e.id) && e.availability === "coming_soon");

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-3 @sm/main:flex-row @sm/main:items-center">
        <label className="relative w-full @sm/main:max-w-sm">
          <span className="sr-only">Search integrations</span>
          <span className="pointer-events-none absolute left-3.5 top-1/2 z-[1] -translate-y-1/2 text-faint"><Icon name="search" size={16} /></span>
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search, for example invoices or Gmail" className="!rounded-full pl-10" aria-label="Search integrations" />
        </label>
      </div>
      {/* Phones: one row that scrolls sideways, so cards start on the first screen; a fade + arrow shows there is more (design B m6). */}
      <ChipRow>
        <Chip active={cat === null} onClick={() => setCat(null)} label="All" count={CATALOGUE.filter((e) => e.availability !== "coming_soon").length} />
        {CATEGORIES.map((c) => <Chip key={c.id} active={cat === c.id} onClick={() => setCat(cat === c.id ? null : c.id)} label={c.label} count={counts.get(c.id) ?? 0} icon={CATEGORY_ICON[c.id]} />)}
      </ChipRow>

      {connected.length > 0 ? (
        <section aria-labelledby="int-connected" className="flex flex-col gap-3">
          <h2 id="int-connected" className="px-1 font-display text-xl font-medium text-fg">Connected</h2>
          <Grid>{connected.map((e) => <EntryCard key={e.id} e={e} conn={byProvider.get(e.id) ?? null} base={base} canManage={canManage} canEditBot={canEditBot} />)}</Grid>
        </section>
      ) : null}

      {rest.length > 0 || (connected.length === 0 && upcoming.length === 0) ? <section aria-labelledby="int-all" className="flex flex-col gap-3">
        {connected.length > 0 ? <h2 id="int-all" className="px-1 font-display text-xl font-medium text-fg">More integrations</h2> : <h2 id="int-all" className="sr-only">Integrations</h2>}
        {rest.length === 0 && connected.length === 0 && upcoming.length === 0 ? (
          <div className="flex flex-col items-center gap-2.5 rounded-lg bg-subtle px-6 py-14 text-center">
            <p className="font-display text-[19px] font-medium leading-6 text-fg">No integrations match "{q}"</p>
            <p className="max-w-[380px] text-sm text-muted">Try a different word, or bring the data in with a CSV or Excel file.</p>
            <div className="mt-2"><Button variant="secondary" size="sm" href={`${base}/import`}>Import a file</Button></div>
          </div>
        ) : (
          <Grid>{rest.map((e) => <EntryCard key={e.id} e={e} conn={null} base={base} canManage={canManage} canEditBot={canEditBot} />)}</Grid>
        )}
      </section> : null}

      {upcoming.length > 0 ? (
        <section aria-labelledby="int-soon" className="flex flex-col gap-3">
          <div className="px-1">
            <h2 id="int-soon" className="font-display text-xl font-medium text-fg">Coming soon</h2>
            <p className="mt-1 text-[13px] text-faint">Not available to connect yet. Until then, bring the same data in from a CSV or Excel file.</p>
          </div>
          <Grid>{upcoming.map((e) => <EntryCard key={e.id} e={e} conn={null} base={base} canManage={canManage} canEditBot={canEditBot} />)}</Grid>
        </section>
      ) : null}
    </div>
  );
}

function Grid({ children }: { children: ReactNode }) {
  return <ul className="grid grid-cols-1 gap-3 @sm/main:grid-cols-2 @lg/main:gap-4 @xl/main:grid-cols-3">{children}</ul>;
}

function ChipRow({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => setMore(el.scrollWidth - el.clientWidth - el.scrollLeft > 4);
    check();
    el.addEventListener("scroll", check, { passive: true });
    window.addEventListener("resize", check);
    return () => { el.removeEventListener("scroll", check); window.removeEventListener("resize", check); };
  }, []);
  return (
    <div className="relative w-max max-w-full">
      <div ref={ref} role="tablist" aria-label="Categories" className="flex max-w-full gap-1 overflow-x-auto rounded-full bg-surface p-1 shadow-card [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {children}
      </div>
      {more ? (
        <button type="button" aria-label="Show more categories" tabIndex={-1}
          onClick={() => ref.current?.scrollBy({ left: ref.current.clientWidth * 0.7, behavior: "smooth" })}
          className="absolute inset-y-0 right-0 flex w-14 items-center justify-end rounded-r-full bg-gradient-to-r from-transparent via-surface/90 to-surface pr-2 text-muted">
          <Icon name="chevron-right" size={18} />
        </button>
      ) : null}
    </div>
  );
}

function Chip({ active, onClick, label, count, icon }: { active: boolean; onClick: () => void; label: string; count: number; icon?: string }) {
  return (
    <button type="button" role="tab" aria-selected={active} onClick={onClick}
      className={cn("inline-flex h-9 shrink-0 items-center gap-2 whitespace-nowrap rounded-full px-3.5 text-sm font-semibold transition-colors duration-150 ease-one max-lg:h-11 motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent",
        active ? "bg-ink text-ink-fg hover:bg-ink" : "text-muted hover:bg-subtle hover:text-fg")}>
      {icon ? <Icon name={icon} size={14} /> : null}
      {label}
      {count > 0 ? <span className={cn("grid h-5 min-w-5 place-items-center rounded-full px-1.5 text-2xs font-semibold tabular-nums", active ? "bg-white/20 text-ink-fg" : "bg-subtle text-muted")}>{count}</span>
        : <span className={cn("grid h-5 place-items-center rounded-full px-1.5 text-2xs font-semibold", active ? "bg-white/20 text-ink-fg" : "bg-subtle text-faint")}>soon</span>}
    </button>
  );
}

/**
 * Fixed 40x40 mark slot. Shows the provider's logo only when entry.logo is set (owner-approved per provider);
 * otherwise our own neutral category icon. The provider's name is always in the card title, so the slot is decorative.
 */
export function ProviderMark({ e }: { e: Pick<CatalogueEntry, "category" | "logo"> }) {
  return (
    <div aria-hidden data-mark={e.logo ? "logo" : "category"} className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-[12px] bg-subtle text-muted">
      {e.logo ? <img src={e.logo} alt="" width={28} height={28} className="h-7 w-7 object-contain" /> : <Icon name={CATEGORY_ICON[e.category]} size={18} />}
    </div>
  );
}

function EntryCard({ e, conn, base, canManage, canEditBot }: { e: CatalogueEntry; conn: ConnectionStatusView | null; base: string; canManage: boolean; canEditBot: boolean }) {
  const soon = e.availability === "coming_soon";
  const action = (() => {
    if (conn) return <Button size="sm" variant="secondary" href={conn.href}>Manage</Button>;
    if (soon) return <Badge>Coming soon</Badge>;
    if (e.availability === "built_in") return <Badge tone="success">Ready</Badge>;
    // Telegram bot: who may connect it is core's settings permission (contract 1.3.8), not the connect permission.
    if (e.auth === "bot_token") return canEditBot ? <Button size="sm" variant="secondary" href={`${base}/connect/${e.id}`}>Connect</Button> : <span className="shrink-0 whitespace-nowrap text-xs text-muted">Ask an admin to connect</span>;
    if (e.id === "spreadsheet") return <Button size="sm" variant="secondary" href={`${base}/import`}>Import or export</Button>;
    // Check A M5: webhooks and Zapier/Make are set up on the Developers page, not through a connect screen.
    if (e.auth === "webhook_secret") return canManage ? <Button size="sm" variant="secondary" href={`${base}/developers`}>Set up</Button> : <span className="shrink-0 whitespace-nowrap text-xs text-muted">Ask an admin to set up</span>;
    if (!canManage) return <span className="shrink-0 whitespace-nowrap text-xs text-muted">Ask an admin to connect</span>;
    // Design B m1: one weight for every card action; the page has no single primary action.
    return <Button size="sm" variant="secondary" href={`${base}/connect/${e.id}`}>Connect</Button>;
  })();
  return (
    <li className={cn("flex flex-col rounded-lg bg-surface p-5 shadow-card", soon && "opacity-70")}>
      <div className="flex items-start gap-3">
        <ProviderMark e={e} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-fg">{e.name}</h3>
            {conn ? <StatusBadge status={conn.status} /> : null}
            {conn?.sandbox ? <Badge tone="warning">Test data</Badge> : null}
            {conn ? null : e.availability === "built_in" ? <Badge>Built in</Badge> : null}
          </div>
          <p className="mt-0.5 text-[13px] text-muted">{conn ? conn.detail : e.tagline}</p>
        </div>
      </div>
      <dl className="mt-4 flex flex-1 flex-col gap-2 text-[13px]">
        {e.bringsIn.length > 0 ? <Row icon="download" label="Brings in" items={e.bringsIn} /> : null}
        {e.sendsOut.length > 0 ? <Row icon="upload" label="Sends out" items={e.sendsOut} /> : null}
      </dl>
      {/* W6 U14 X-I2: every footer as tall as a button footer (pt-4 + border + h-8, h-11 below lg), so footer lines match. */}
      <div className="mt-4 flex min-h-[49px] max-lg:min-h-[61px] items-center justify-between gap-2 border-t border-border pt-4">
        <span className="min-w-0 text-2xs text-faint">{e.apps.length ? `Goes to ${e.apps.join(", ")}` : ""}</span>
        {action}
      </div>
    </li>
  );
}

function Row({ icon, label, items }: { icon: string; label: string; items: string[] }) {
  return (
    <div className="flex gap-2">
      <dt className="flex w-20 shrink-0 items-center gap-1 text-faint"><Icon name={icon} size={12} />{label}</dt>
      <dd className="min-w-0 text-fg">{sentence(items)}</dd>
    </div>
  );
}

function StatusBadge({ status }: { status: ConnectionStatusView["status"] }) {
  if (status === "connected") return <Badge tone="success">Connected</Badge>;
  if (status === "syncing") return <Badge tone="accent">Syncing</Badge>;
  if (status === "paused") return <Badge>Paused</Badge>;
  return <Badge tone="warning">Needs attention</Badge>;
}
