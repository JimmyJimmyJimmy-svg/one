"use client";
import { usePathname } from "next/navigation";
import { Suspense, use, useEffect, useState } from "react";
import { AppShell, type AppShellProps, type ShellNavItem } from "@one/ui";
import { lagStatus, useBackgroundLag } from "./CatchingUp";
import { CORE_NOTIFICATIONS_PANE, PaneContent, hasPaneComponent } from "./panes";

type NavGroup = { title: string; items: (Omit<ShellNavItem, "active"> & { also?: string[] })[] };
type Badges = Record<string, Record<string, number>>; // module id -> nav path ("" = module home) -> count

/** Reads the streamed badge promise without suspending the shell; the last value stays until a new one arrives. */
function BadgeSink({ p, onValue }: { p: Promise<Badges>; onValue: (b: Badges) => void }) {
  const v = use(p);
  useEffect(() => onValue(v), [v, onValue]);
  return null;
}

/** Chooses the context nav from the URL so the server layout can stay static per workspace. */
export function ShellFrame(props: Omit<AppShellProps, "nav" | "navTitle" | "currentModuleId"> & { navs: Record<string, NavGroup>; moduleIds: string[]; badges?: Promise<Badges>; lagSeconds?: number; initialCollapsed?: boolean; me: string; paneModules: { id: string; label: string; icon: string }[] }) {
  const pathname = usePathname() ?? "";
  const base = `/w/${props.workspace.slug}`;
  const seg = pathname.slice(base.length).split("/").filter(Boolean)[0] ?? "";
  const currentModuleId = props.moduleIds.includes(seg) ? seg : null;
  const key = currentModuleId ?? (seg === "settings" ? "settings" : "home");
  const [badges, setBadges] = useState<Badges>({});
  const raw = props.navs[key] ?? props.navs.home!;
  // Badges: a module's own pages get navBadges[path]; its entry in the workspace nav gets navBadges[""].
  const badgeFor = (href: string) => {
    if (key === "home") { const id = props.moduleIds.find((m) => href === `${base}/${m}`); return id ? badges[id]?.[""] : undefined; }
    const b = badges[key]; if (!b) return undefined;
    const mb = `${base}/${key}`;
    return href === mb ? b[""] : href.startsWith(mb + "/") ? b[href.slice(mb.length + 1)] : undefined;
  };
  const group = { ...raw, items: raw.items.map((i) => { const n = badgeFor(i.href); return n ? { ...i, badge: n } : i; }) };
  // "You are here": most specific match wins (one marker). `also` prefixes (contract 1.3.7) compete by length too, so
  // e.g. People (also "companies") beats the module home on /crm/companies. A page no entry claims falls back to the
  // shortest prefix (module home / General), as before.
  const under = (h: string) => pathname === h || pathname.startsWith(h + "/");
  let best: string | null = null; let bestLen = -1;
  for (const i of group.items) {
    const len = Math.max(under(i.href) ? i.href.length : -1, ...(i.also ?? []).map((a) => (under(a) ? a.length : -1)));
    if (len > bestLen) { best = i.href; bestLen = len; }
  }
  const nav = group.items.map(({ also: _a, ...i }) => ({ ...i, active: i.href === best }));
  const { navs: _n, moduleIds: _m, badges: badgesP, lagSeconds, me, paneModules, unreadNotifications, ...rest } = props;
  const lag = useBackgroundLag(props.workspace.slug, lagSeconds);
  // Unread count: the server value on each render, lowered at once when the notifications panel marks items read.
  const [unread, setUnread] = useState(unreadNotifications);
  useEffect(() => setUnread(unreadNotifications), [unreadNotifications]);
  const panes = [
    { id: CORE_NOTIFICATIONS_PANE, label: "Notifications", icon: "bell" },
    ...paneModules.filter((p) => hasPaneComponent(p.id)),
  ];
  const renderPane = (id: string, { close, layout }: { close: () => void; layout: "side" | "sheet" }) => (
    <PaneContent
      id={id}
      onUnread={setUnread}
      props={{ ws: props.workspace.slug, me, close, layout, fullHref: id === CORE_NOTIFICATIONS_PANE ? `${base}/notifications` : `${base}/${id}` }}
    />
  );
  return <>
    {badgesP ? <Suspense fallback={null}><BadgeSink p={badgesP} onValue={setBadges} /></Suspense> : null}
    <AppShell {...rest} teamLink={{ href: `${base}/agents`, label: "AI team", icon: "bot" }} unreadNotifications={unread} currentModuleId={currentModuleId} navTitle={group.title} nav={nav} status={lagStatus(lag)} panes={panes} renderPane={renderPane} />
  </>;
}
