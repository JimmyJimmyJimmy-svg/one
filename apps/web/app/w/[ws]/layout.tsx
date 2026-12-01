import type { Metadata } from "next";
import { cookies } from "next/headers";
import { requireActor, installedModules, hasPermission, workspaces, unreadNotificationCount, buildContext, backgroundLagSeconds, canSeeHealth } from "@/lib/one";
import type { CommandItem } from "@one/ui";
import { ShellFrame } from "@/lib/ShellFrame";
import { signOutAction } from "@/app/actions";
import { settingsNav } from "./settings/nav";

export async function generateMetadata({ params }: { params: Promise<{ ws: string }> }): Promise<Metadata> {
  const { ws } = await params;
  return { title: { default: ws, template: `%s · One` } };
}

export default async function WorkspaceLayout({ children, params }: { children: React.ReactNode; params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireActor(ws);
  const base = `/w/${ws}`;
  const can = (p?: string) => !p || hasPermission(actor.permissions, p);
  // An app whose every menu item needs a permission this person lacks is left out of their menu (a guest
  // saw Marketing/Operations and landed on "You don't have access"). Its pages still check access themselves.
  const active = installedModules().filter((m) => actor.workspace.activeModules.includes(m.id) && (m.nav.length === 0 || m.nav.some((n) => can(n.permission))));
  const modules = active.map((m) => ({ id: m.id, name: m.name, icon: m.icon, href: `${base}/${m.id}`, description: m.description }));
  const navs: Record<string, { title: string; items: { label: string; href: string; icon?: string; badge?: number; also?: string[] }[] }> = {
    home: { title: actor.workspace.name, items: [{ label: "Home", href: base, icon: "home" }, { label: "Notifications", href: `${base}/notifications`, icon: "bell" }, ...modules.map((m) => ({ label: m.name, href: m.href, icon: m.icon }))] },
    settings: { title: "Settings", items: settingsNav(base).filter((i) => can(i.permission)) },
  };
  // Module badge counts (contract v1 navBadges): one call per active module, in parallel, errors -> no badge. Each is a
  // tenant transaction (~4 DB round trips, ~0.4 s from the staging box), so the layout no longer waits for them (it
  // used to, up to a 400 ms cap, on every page): the promise goes to the client shell, which shows the badges when they
  // stream in with the same response. Capped at 400 ms as before: the quick tunnel buffers whole bodies, so a later cap
  // made tunnel pages slower (measured 06:55Z, +0.2 s on notifications/settings).
  const shellData = Promise.all([
    unreadNotificationCount(actor.workspace.id, actor.principal.id),
    workspaces.workspacesFor(actor.principal.id),
    backgroundLagSeconds(actor.workspace.id).catch(() => 0),
  ]);
  const badges: Promise<Record<string, Record<string, number>>> = Promise.all(active.map(async (m) => {
    if (!m.navBadges) return [m.id, {}] as const;
    try {
      const r = await Promise.race([m.navBadges(buildContext(actor, m.id)), new Promise<null>((res) => setTimeout(() => res(null), 400))]);
      return [m.id, Object.fromEntries(Object.entries(r ?? {}).filter(([, n]) => Number.isInteger(n) && n > 0))] as const;
    } catch { return [m.id, {}] as const; }
  })).then((e) => Object.fromEntries(e));
  active.forEach((m) => {
    navs[m.id] = { title: m.name, items: m.nav.filter((n) => can(n.permission)).map((n) => ({ label: n.label, href: n.path ? `${base}/${m.id}/${n.path}` : `${base}/${m.id}`, icon: n.icon, also: n.also?.map((a) => `${base}/${m.id}/${a.replace(/^\/+|\/+$/g, "")}`) })) };
  });
  const commands: CommandItem[] = [
    { id: "home", label: "Home", href: base, group: "Go to", icon: "home" },
    ...(canSeeHealth(actor) ? [{ id: "health", label: "Business health", href: `${base}/health`, group: "Go to", icon: "activity", keywords: "bottleneck output coordination leaks" }] : []),
    ...active.flatMap((m) => navs[m.id]!.items.map((i) => ({ id: `${m.id}:${i.href}`, label: i.label === m.name ? m.name : `${m.name}: ${i.label}`, href: i.href, group: m.name, icon: i.icon }))),
    ...navs.settings!.items.map((i) => ({ id: `settings:${i.href}`, label: `Settings: ${i.label}`, href: i.href, group: "Settings", icon: i.icon })),
  ];
  // Sidebar state saved by AppShell (cookie one_nav_collapsed): render it on the server so the page never shows the
  // wrong column first. No cookie -> undefined, AppShell falls back to its older localStorage value after mount.
  const navCookie = (await cookies()).get("one_nav_collapsed")?.value;
  const initialCollapsed = navCookie === undefined ? undefined : navCookie === "1";
  const [unread, list, lagSeconds] = await shellData; // started before the badges: one round trip for the shell, not three
  return (
    <ShellFrame
      workspace={{ slug: ws, name: actor.workspace.name }}
      workspaces={list.map((w) => ({ slug: w.slug, name: w.name }))}
      modules={modules}
      moduleIds={modules.map((m) => m.id)}
      navs={navs}
      badges={badges}
      user={{ name: actor.user.name, email: actor.user.email ?? "", avatarUrl: actor.user.avatarUrl }}
      unreadNotifications={unread}
      commands={commands}
      searchUrl={`/api/core/search/${ws}`}
      signOutAction={signOutAction}
      lagSeconds={lagSeconds}
      initialCollapsed={initialCollapsed}
      me={actor.principal.id}
      paneModules={active.filter((m) => m.sidePane).map((m) => ({ id: m.id, label: m.sidePane!.label, icon: m.sidePane!.icon }))}
    >
      {children}
    </ShellFrame>
  );
}
