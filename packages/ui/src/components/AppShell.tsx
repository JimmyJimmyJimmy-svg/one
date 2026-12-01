"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { AppShellProps, ShellModule, ShellNavItem } from "../types";
import { Avatar } from "./Avatar";
import { cn } from "./cn";
import { CommandPalette, openCommandPalette } from "./CommandPalette";
import { Icon } from "./Icon";
import { Toaster } from "./Toast";
import { useFocusTrap } from "./useFocusTrap";

const COLLAPSE_KEY = "one:nav-collapsed";
/** Pane id for core's notifications panel (contract v1.2 side-pane slot). The bell opens it when the app provides it. */
export const SHELL_NOTIFICATIONS_PANE = "core:notifications";
/** Cookie read by the server layout so the first render already shows the saved sidebar state. */
const NAV_COLLAPSED_COOKIE = "one_nav_collapsed"; // also read in apps/web/app/w/[ws]/layout.tsx

function saveCollapsed(collapsed: boolean) {
  try {
    document.cookie = `${NAV_COLLAPSED_COOKIE}=${collapsed ? "1" : "0"}; path=/; max-age=31536000; samesite=lax`;
    localStorage.setItem(COLLAPSE_KEY, collapsed ? "1" : "0");
  } catch {
    /* storage unavailable */
  }
}

/* ───────── helpers ───────── */

/** AI team item (owner: bold accent colour): accent + semibold text and icon, no box, so it never outweighs the
 *  current page; when it is the current page it gets the same marker as any page. */
const teamItem = (active: boolean) =>
  // Checker 9 MAJOR 3: bold accent text outweighed the real "you are here" marker. The accent now lives on the icon
  // only (parent 14:28Z: "accent text/icon"); the label reads like every other item; current = the shared marker.
  // Daylight (W6): AI team = teal semibold text, never filled unless it IS the current page (then the ink marker).
  active ? currentItem : "font-semibold text-accent hover:bg-subtle [&>svg]:text-accent";
/** Current page in the sidebar / phone menu (Daylight W6): the one strong "you are here" marker, an ink pill. */
const currentItem = "bg-ink font-semibold text-ink-fg hover:bg-ink [&>svg]:text-ink-fg";

function matches(pathname: string, href: string): boolean {
  const h = href.split(/[?#]/)[0] ?? href;
  return pathname === h || pathname.startsWith(h.endsWith("/") ? h : `${h}/`);
}

/**
 * Explicit `active` flags win; otherwise the longest href that prefixes the path. A root item (its href prefixes
 * every other item's, e.g. a module home or workspace Home) only matches its own page exactly.
 */
function activeNavHref(items: ShellNavItem[], pathname: string): string | null {
  if (items.some((i) => i.active !== undefined)) return items.find((i) => i.active)?.href ?? null;
  const isRoot = (h: string) => items.length > 1 && items.every((o) => o.href === h || matches(o.href, h));
  let best: string | null = null;
  for (const i of items) {
    const ok = isRoot(i.href) ? pathname.replace(/\/$/, "") === i.href.replace(/\/$/, "") : matches(pathname, i.href);
    if (ok && (!best || i.href.length > best.length)) best = i.href;
  }
  return best;
}

function activeModuleId(modules: ShellModule[], current: string | null, pathname: string): string | null {
  if (current !== null) return current;
  let best: ShellModule | null = null;
  for (const m of modules) if (matches(pathname, m.href) && (!best || m.href.length > best.href.length)) best = m;
  return best?.id ?? null;
}

function useDismiss(ref: RefObject<HTMLElement | null>, open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [ref, open, close]);
}

function useShortcutLabel() {
  const [mac, setMac] = useState(true);
  useEffect(() => setMac(/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)), []);
  return mac ? "⌘K" : "Ctrl K";
}

function countLabel(n: number) {
  return n > 99 ? "99+" : String(n);
}

function SignOutForm({ action, children, className }: { action: AppShellProps["signOutAction"]; children: ReactNode; className?: string }) {
  return typeof action === "string" ? (
    <form action={action} method="post" className={className}>
      {children}
    </form>
  ) : (
    <form action={action} className={className}>
      {children}
    </form>
  );
}

function WorkspaceMark({ name, size = "md" }: { name: string; size?: "sm" | "md" }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex shrink-0 items-center justify-center rounded-full bg-accent font-display text-accent-fg",
        size === "md" ? "h-7 w-7 text-sm" : "h-6 w-6 text-2xs",
      )}
    >
      {(name.trim()[0] ?? "?").toUpperCase()}
    </span>
  );
}

type Tip = { label: string; top: number } | null;

/* ───────── desktop sidebar rows (same slots expanded and collapsed) ───────── */

type TipFn = (el: HTMLElement | null, label?: string) => void;

/**
 * One sidebar row. Expanded: icon + label. Collapsed: the same icon in the same slot (same height, same order), label
 * as tooltip + accessible name. `sub` rows are an app's pages (h-8), other rows h-9.
 */
function SideItem({
  collapsed,
  href,
  onClick,
  icon,
  label,
  text,
  current,
  inside,
  accentIcon,
  expanded,
  opener,
  bell,
  count = 0,
  sub,
  slot,
  testId,
  onTip,
}: {
  collapsed: boolean;
  href?: string;
  onClick?: () => void;
  icon: string;
  /** Accessible name (and tooltip when collapsed). */
  label: string;
  /** Visible text when expanded (default: label). */
  text?: string;
  current?: boolean;
  /** The current page is inside this item (open app / settings section). */
  inside?: boolean;
  accentIcon?: boolean;
  expanded?: boolean;
  opener?: boolean;
  bell?: boolean;
  count?: number;
  sub?: boolean;
  slot: string;
  testId?: string;
  onTip: TipFn;
}) {
  const cls = cn(
    "relative flex shrink-0 items-center rounded-full transition-colors",
    sub ? "h-[34px]" : "h-10",
    collapsed ? "w-10 justify-center text-sm" : sub ? "w-full gap-3 pl-[43px] pr-2.5 text-left text-[13.5px]" : "w-full gap-3 pl-3.5 pr-2.5 text-left text-sm",
    current ? currentItem : expanded ? "bg-subtle font-semibold text-fg" : inside ? "font-semibold text-fg hover:bg-subtle"
      : accentIcon ? "font-semibold text-accent hover:bg-subtle" : "font-medium text-muted hover:bg-subtle hover:text-fg",
  );
  const iconCls = current ? "text-ink-fg" : accentIcon ? "text-accent" : "";
  const tipProps = collapsed
    ? {
        onMouseEnter: (e: React.MouseEvent<HTMLElement>) => onTip(e.currentTarget, label),
        onMouseLeave: () => onTip(null),
        onFocus: (e: React.FocusEvent<HTMLElement>) => onTip(e.currentTarget, label),
        onBlur: () => onTip(null),
      }
    : {};
  const body = (
    <>
      {icon === "dot" ? (
        <span aria-hidden="true" className={cn("flex h-4 w-4 shrink-0 items-center justify-center", sub && !collapsed && "hidden", iconCls)}><span className="h-1.5 w-1.5 rounded-full bg-current" /></span>
      ) : (
        // Expanded app pages show text only, aligned under the app label (Daylight); collapsed keeps the icon.
        <Icon name={icon} size={sub ? 15 : 17} className={cn("shrink-0", sub && !collapsed && "hidden", iconCls)} />
      )}
      {!collapsed ? <span className="min-w-0 flex-1 truncate">{text ?? label}</span> : null}
      {count > 0 ? (
        collapsed ? (
          bell ? <UnreadDot count={count} dot /> : <span aria-hidden="true" className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-accent" />
        ) : bell ? (
          <span className="ml-auto grid h-5 min-w-5 place-items-center rounded-full bg-danger px-1.5 text-2xs font-semibold tabular-nums text-danger-fg">{countLabel(count)}</span>
        ) : (
          <span className={cn("ml-auto grid h-5 min-w-5 place-items-center rounded-full px-1.5 text-2xs font-semibold tabular-nums", current ? "bg-ink-fg text-ink" : "bg-ink text-ink-fg")}>{countLabel(count)}</span>
        )
      ) : null}
    </>
  );
  const named = collapsed || text !== undefined ? label : undefined;
  return href ? (
    <Link href={href} aria-label={named} aria-current={current ? "page" : undefined} data-nav-slot={slot} data-testid={testId} className={cls} {...tipProps}>
      {body}
    </Link>
  ) : (
    <button type="button" onClick={onClick} aria-label={named} aria-expanded={expanded} data-pane-opener={opener ? "" : undefined}
      data-notif-bell={bell ? "" : undefined} data-nav-slot={slot} data-testid={testId} className={cls} {...tipProps}>
      {body}
    </button>
  );
}

/** Section heading row: label when expanded, a divider of the same height when collapsed. */
function SectionHead({ collapsed, label }: { collapsed: boolean; label: string }) {
  return collapsed ? (
    <div aria-hidden="true" className="flex h-9 w-10 items-center justify-center"><span className="h-px w-6 bg-border" /></div>
  ) : (
    <div className="flex h-9 items-end px-3.5 pb-1.5 text-2xs font-semibold text-faint">{label}</div>
  );
}

function WorkspaceMenuItems({ workspace, workspaces, base }: Pick<AppShellProps, "workspace" | "workspaces"> & { base: string }) {
  return (
    <>
      <div className="px-3 pb-1.5 pt-1.5 text-2xs font-semibold text-faint">Workspaces</div>
      {workspaces.map((w) => (
        <Link key={w.slug} role="menuitem" href={`/w/${w.slug}`} className="flex h-10 items-center gap-3 rounded-md px-3 text-sm font-medium text-fg hover:bg-subtle focus-visible:outline-offset-[-2px]">
          <WorkspaceMark name={w.name} size="sm" />
          <span className="min-w-0 flex-1 truncate">{w.name}</span>
          {w.slug === workspace.slug ? <Icon name="check" size={14} className="text-accent" /> : null}
        </Link>
      ))}
      <div className="my-1 h-px bg-border" />
      <Link role="menuitem" href={`${base}/settings`} className="flex h-10 items-center gap-3 rounded-md px-3 text-sm font-medium text-muted hover:bg-subtle hover:text-fg focus-visible:outline-offset-[-2px]">
        <Icon name="settings" size={15} />
        Workspace settings
      </Link>
    </>
  );
}

/** Unread marker: a count pill on the phone bar; `dot` = a 10 px dot on the rail (the count is in the accessible name). */
function UnreadDot({ count, ring = "ring-bg", dot }: { count: number; ring?: string; dot?: boolean }) {
  if (count <= 0) return null;
  if (dot) return <span aria-hidden="true" className="absolute right-1.5 top-1.5 h-2.5 w-2.5 rounded-full bg-danger ring-2 ring-surface" />;
  return (
    <span
      className={cn(
        "absolute -right-[3px] -top-[3px] grid h-[18px] min-w-[18px] place-items-center rounded-full bg-danger px-1 text-[11px] font-semibold leading-none tabular-nums text-danger-fg ring-2",
        ring,
      )}
    >
      {count > 9 ? "9+" : count}
    </span>
  );
}

/* ───────── shell ───────── */

export function AppShell({
  workspace,
  workspaces,
  modules,
  currentModuleId,
  navTitle,
  nav,
  user,
  unreadNotifications,
  commands,
  searchUrl,
  signOutAction,
  status,
  initialCollapsed,
  panes,
  renderPane,
  teamLink,
  children,
}: AppShellProps & {
  /** Optional system status (e.g. background work running late). Shown in the shell chrome, never over page content. */
  status?: { label: string; detail: string } | null;
  /** Saved sidebar state from the server (cookie). Undefined = unknown; the client reads localStorage after mount. */
  initialCollapsed?: boolean;
  /**
   * Side panes the shell can open over any page (contract v1.2). Include SHELL_NOTIFICATIONS_PANE to make the bell
   * open notifications in a panel; other ids are module panes (opener next to the app in the sidebar, rail, phone bar).
   */
  panes?: { id: string; label: string; icon: string }[];
  /** Renders pane `id`. Required for `panes` to do anything. */
  renderPane?: (id: string, args: { close: () => void; layout: "side" | "sheet" }) => ReactNode;
  /** Highlighted top-level item under Home (the AI team page), in the accent colour on every layout. */
  teamLink?: { href: string; label: string; icon: string } | null;
}) {
  const realPath = usePathname() ?? "";
  const base = `/w/${workspace.slug}`;
  // Navigation feedback within one frame (budget: visible response <= 100 ms): a click on any
  // link inside this workspace marks its target as the current page at once (menu highlight, drawer closes) and shows a
  // thin progress bar until the new page arrives. Capture phase, so it runs before next/link's own click handler.
  const [pendingPath, setPendingPath] = useState<string | null>(null);
  useEffect(() => setPendingPath(null), [realPath]);
  useEffect(() => {
    if (!pendingPath) return;
    const t = window.setTimeout(() => setPendingPath(null), 15_000); // navigation abandoned or failed: drop the hint
    return () => window.clearTimeout(t);
  }, [pendingPath]);
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || (a.target && a.target !== "_self") || a.hasAttribute("download")) return;
      const u = new URL(a.href, window.location.href);
      if (u.origin !== window.location.origin || u.pathname === window.location.pathname) return;
      if (u.pathname !== base && !u.pathname.startsWith(`${base}/`)) return;
      setPendingPath(u.pathname);
    };
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [base]);
  const pathname = pendingPath ?? realPath;
  const shortcut = useShortcutLabel();
  const toggleKey = shortcut.startsWith("⌘") ? "⌘\\" : "Ctrl \\";

  const [collapsed, setCollapsed] = useState(initialCollapsed ?? false);
  const [drawer, setDrawer] = useState(false);
  const [wsMenu, setWsMenu] = useState(false);
  const [userMenu, setUserMenu] = useState(false);
  const [tip, setTip] = useState<Tip>(null);
  const [statusOpen, setStatusOpen] = useState(false);

  const wsRef = useRef<HTMLDivElement>(null);
  const userRef = useRef<HTMLDivElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  // W6 U14 K2: on short windows the sidebar list scrolls; fades (and a hairline) show there is more above / below.
  const [navMore, setNavMore] = useState({ up: false, down: false });
  const measureNav = useCallback(() => {
    const n = navRef.current;
    if (!n) return;
    const up = n.scrollTop > 1;
    const down = n.scrollTop + n.clientHeight < n.scrollHeight - 1;
    setNavMore((m) => (m.up === up && m.down === down ? m : { up, down }));
  }, []);

  // ── Side pane (contract v1.2): one open at a time; stays open across page navigation (the shell does not remount).
  const [pane, setPane] = useState<string | null>(null);
  const [wide, setWide] = useState(true);
  const paneRef = useRef<HTMLDivElement>(null);
  const closePane = useCallback(() => setPane(null), []);
  const togglePane = (id: string) => {
    setDrawer(false);
    setPane((p) => (p === id ? null : id));
  };
  const notifPane = !!renderPane && (panes ?? []).some((p) => p.id === SHELL_NOTIFICATIONS_PANE);
  const modulePanes = renderPane ? (panes ?? []).filter((p) => p.id !== SHELL_NOTIFICATIONS_PANE) : [];
  const paneFor = (moduleId: string) => modulePanes.find((p) => p.id === moduleId);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)");
    const on = () => setWide(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  // Notifications (and any pane on a phone) is modal: focus trapped, outside click closes. A module pane on desktop
  // (chat: "talk while you work") is a column beside the page: the page stays usable and navigation keeps it open.
  const modalPane = pane !== null && (!wide || pane === SHELL_NOTIFICATIONS_PANE);
  useFocusTrap(paneRef, modalPane, closePane);
  // Outside click closes a modal pane; clicks on an opener (it toggles) or inside dialogs/menus the pane opened do not.
  useEffect(() => {
    if (!pane || !modalPane) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element | null;
      if (!t || paneRef.current?.contains(t) || t.closest?.('[data-pane-opener],[role="dialog"],[role="menu"],[role="listbox"]')) return;
      setPane(null);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [pane, modalPane]);

  // On desktop, notifications open as a popover anchored to the bell (beside it, arrow pointing at
  // it), not a panel docked on the far right. Position from the visible bell; re-measured on resize / sidebar toggle.
  const notifPopover = wide && pane === SHELL_NOTIFICATIONS_PANE;
  const [pop, setPop] = useState<{ left: number; top?: number; bottom?: number; arrowY: number | null; maxH: number } | null>(null);
  useLayoutEffect(() => {
    if (!notifPopover) return setPop(null);
    const place = () => {
      const bells = [...document.querySelectorAll<HTMLElement>("[data-notif-bell]")];
      const bell = bells.find((b) => b.getBoundingClientRect().width > 0);
      const vw = window.innerWidth, vh = window.innerHeight, W = Math.min(400, vw - 24), gap = 12;
      const maxH = Math.min(560, vh - 24);
      if (!bell) return setPop({ left: Math.max(12, vw - W - 12), top: 12, arrowY: null, maxH });
      const r = bell.getBoundingClientRect();
      const cy = r.top + r.height / 2;
      const left = Math.min(r.right + gap, vw - W - 12);
      // Bell in the lower half (sidebar footer): grow upward from just below the bell; else grow downward.
      if (cy > vh / 2) {
        const bottom = Math.max(12, vh - r.bottom - 8);
        setPop({ left, bottom, arrowY: vh - bottom - cy, maxH });
      } else {
        const top = Math.max(12, r.top - 8);
        setPop({ left, top, arrowY: cy - top, maxH });
      }
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [notifPopover, collapsed]);

  const closeWs = useCallback(() => setWsMenu(false), []);
  const closeUser = useCallback(() => setUserMenu(false), []);
  useDismiss(wsRef, wsMenu, closeWs);
  useDismiss(userRef, userMenu, closeUser);
  useFocusTrap(drawerRef, drawer, () => setDrawer(false));
  // Opening the mobile menu: bring the current page's item clear of the bottom fade (W5 design check m11, 2026-11-29).
  useEffect(() => {
    if (!drawer) return;
    const items = drawerRef.current?.querySelectorAll<HTMLElement>('[aria-current="page"]');
    const el = items && items.length ? items[items.length - 1] : null;
    const box = el?.closest<HTMLElement>(".overflow-y-auto");
    if (!el || !box) return;
    const fade = 40; // fade height + a little air
    const overflow = el.getBoundingClientRect().bottom - (box.getBoundingClientRect().bottom - fade);
    if (overflow > 0) box.scrollTop += overflow;
  }, [drawer]);

  // The server renders the saved state from the cookie (no flash). Without a cookie (older sessions), fall back to
  // the earlier localStorage value once and copy it into the cookie.
  useEffect(() => {
    if (initialCollapsed !== undefined) return;
    try {
      const saved = localStorage.getItem(COLLAPSE_KEY) === "1";
      setCollapsed(saved);
      saveCollapsed(saved);
    } catch {
      /* storage unavailable */
    }
  }, [initialCollapsed]);

  const toggleCollapsed = useCallback(() => {
    setCollapsed((c) => {
      const next = !c;
      saveCollapsed(next);
      return next;
    });
  }, []);

  // Cmd/Ctrl+\ toggles the side panel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "\\") {
        e.preventDefault();
        toggleCollapsed();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleCollapsed]);

  // Close transient UI on navigation.
  useEffect(() => {
    setDrawer(false);
    setWsMenu(false);
    setUserMenu(false);
    setTip(null);
  }, [pathname]);

  // Re-measure when the list or the window changes; bring the current page's row into view if it sits under the fade.
  useLayoutEffect(() => {
    const n = navRef.current;
    if (!n) return;
    const cur = n.querySelectorAll<HTMLElement>('[aria-current="page"]');
    const el = cur.length ? cur[cur.length - 1] : null;
    if (el) {
      const r = el.getBoundingClientRect(), box = n.getBoundingClientRect();
      const below = r.bottom - (box.bottom - 48); // 48 = bottom fade
      if (below > 0) n.scrollTop += below;
      else if (r.top < box.top) n.scrollTop -= box.top - r.top + 8;
    }
    measureNav();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measureNav);
    ro.observe(n);
    for (const c of n.children) ro.observe(c);
    return () => ro.disconnect();
  }, [measureNav, collapsed, pathname]);

  const activeModule = activeModuleId(modules, currentModuleId, pathname);
  const activeHref = activeNavHref(nav, pathname);
  const homeActive = pathname === base || pathname === `${base}/`;
  const settingsActive = matches(pathname, `${base}/settings`);
  const teamActive = !!teamLink && matches(pathname, teamLink.href);
  const notificationsActive = matches(pathname, `${base}/notifications`);
  const notifLabel = unreadNotifications > 0 ? `Notifications (${unreadNotifications} unread)` : "Notifications";

  const openSearch = () => {
    setDrawer(false);
    openCommandPalette();
  };

  // The drawer already lists Home, every app and Notifications/Settings. The workspace-level page section (the one
  // that contains Home) would only repeat them, so drop those; app and settings sections keep every page.
  const strip = (h: string) => h.replace(/\/$/, "");
  const workspaceSection = nav.some((i) => strip(i.href) === base);
  const drawerNav = !workspaceSection
    ? nav
    : nav.filter((i) => {
        const h = strip(i.href);
        return h !== base && h !== `${base}/notifications` && h !== `${base}/settings` && !modules.some((m) => m.href === h);
      });

  /** Rail tooltip (collapsed only). */
  const tipAt: TipFn = (el, label) => {
    if (!el || !label || !collapsed) return setTip(null);
    const r = el.getBoundingClientRect();
    setTip({ label, top: r.top + r.height / 2 });
  };

  /** The open app's pages (or the workspace section's pages) as sidebar rows; collapsed = the same rows, icons only. */
  const subList = (c: boolean) => (
    <ul className="flex flex-col gap-0.5">
      {drawerNav.map((item) => (
        <li key={item.href}>
          <SideItem collapsed={c} href={item.href} icon={item.icon ?? "dot"} label={item.label} current={item.href === activeHref} count={item.badge ?? 0}
            sub slot={`page:${item.href}`} onTip={tipAt} />
        </li>
      ))}
    </ul>
  );

  const navList = (dense: boolean) => (
    <ul className="flex flex-col gap-px">
      {drawerNav.map((item) => {
        const on = item.href === activeHref;
        return (
          <li key={item.href}>
            <Link
              href={item.href}
              aria-current={on ? "page" : undefined}
              className={cn(
                "flex items-center rounded-full transition-colors",
                dense ? "h-[34px] gap-3 px-3.5 text-[13.5px]" : "h-12 gap-3.5 px-4 text-[15px]",
                on ? currentItem : "font-medium text-muted hover:bg-subtle hover:text-fg",
              )}
            >
              {item.icon ? <Icon name={item.icon} size={dense ? 16 : 19} className={on ? "text-ink-fg" : undefined} /> : null}
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.badge ? (
                <span className={cn("grid h-5 min-w-5 place-items-center rounded-full px-1.5 text-2xs font-semibold tabular-nums", on ? "bg-ink-fg text-ink" : "bg-ink text-ink-fg")}>{countLabel(item.badge)}</span>
              ) : null}
            </Link>
          </li>
        );
      })}
    </ul>
  );

  return (
    <div className="flex h-dvh overflow-hidden bg-bg text-fg">
      <a
        href="#one-main"
        className="sr-only z-[90] rounded-md bg-surface px-3 py-2 text-sm shadow-pop focus:not-sr-only focus:fixed focus:left-3 focus:top-3"
      >
        Skip to content
      </a>

      {/* ── Desktop sidebar: exactly one column. Expanded and collapsed show the SAME rows in
          the SAME order at the SAME heights (collapsed = icons only), so no item moves when the sidebar is hidden or
          shown; the hide/show control is the first thing at the top in both states. Gate: tests/shell-nav-stable.spec.ts. ── */}
      {/* Daylight (W6): the sidebar floats as a card in a 256 px column (rail: 80 px column, 68 px card). Top padding is
          kept small so the hide/show control stays within 20 px of the top (tests/shell-nav-stable.spec.ts). */}
      <aside
        aria-label={collapsed ? "Apps" : "Sidebar"}
        data-testid={collapsed ? "shell-rail" : "shell-sidebar"}
        data-collapsed={collapsed ? "" : undefined}
        className={cn("relative z-30 hidden h-dvh shrink-0 pb-3 pl-3 pt-2 lg:flex", collapsed ? "w-20" : "w-[272px]")}
      >
      {/* The aside stays a direct child of the shell root (tests/shell-nav-columns.spec.ts); the card is this div. */}
      <div className={cn("flex h-full min-w-0 flex-1 flex-col rounded-lg bg-surface px-3 pb-3 pt-2 shadow-card", collapsed && "items-center")}>
        <div className={cn("flex h-11 w-full shrink-0 items-center gap-1", collapsed && "justify-center")}>
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-label={collapsed ? "Show sidebar" : "Hide sidebar"}
            title={`${collapsed ? "Show" : "Hide"} sidebar (${toggleKey})`}
            data-nav-slot="toggle"
            onMouseEnter={collapsed ? (e) => tipAt(e.currentTarget, `Show sidebar (${toggleKey})`) : undefined}
            onMouseLeave={() => setTip(null)}
            // First in the DOM (keyboard path + slot order unchanged); drawn right of the workspace switcher when expanded.
            className="order-last flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-faint hover:bg-subtle hover:text-fg"
          >
            <Icon name={collapsed ? "panel-left-open" : "panel-left-close"} size={18} />
          </button>
          {!collapsed ? (
            <div ref={wsRef} className="relative min-w-0 flex-1">
              <button
                type="button"
                aria-label={`Workspace: ${workspace.name}. Switch workspace`}
                aria-haspopup="menu"
                aria-expanded={wsMenu}
                onClick={() => setWsMenu((o) => !o)}
                title={workspace.name}
                className="flex h-11 w-full min-w-0 items-center gap-2.5 rounded-full bg-subtle pl-2 pr-2 text-left hover:bg-border/60"
              >
                <WorkspaceMark name={workspace.name} />
                <span className="min-w-0 flex-1 truncate text-sm font-semibold text-fg">{workspace.name}</span>
                {/* U14 K14: 6 px before the chevron (was 10) so a typical name ("Northwind Studio") fits untruncated. */}
                <Icon name="chevrons-up-down" size={14} className="-ml-1 shrink-0 text-faint" />
              </button>
              {wsMenu ? (
                <div role="menu" className="absolute left-0 top-full z-50 mt-1.5 w-[296px] rounded-lg bg-surface p-2 shadow-pop animate-fade-in">
                  <WorkspaceMenuItems workspace={workspace} workspaces={workspaces} base={base} />
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className={cn("flex h-[54px] w-full shrink-0 items-center pb-1.5 pt-1", collapsed && "justify-center")}>
          {collapsed ? (
            <SideItem collapsed onClick={openSearch} icon="search" label={`Search (${shortcut})`} slot="search" onTip={tipAt} />
          ) : (
            <button
              type="button"
              onClick={openSearch}
              data-nav-slot="search"
              className="flex h-10 w-full items-center gap-3 rounded-full border border-border pl-3.5 pr-3 text-sm text-faint transition-colors hover:border-control hover:text-muted"
            >
              <Icon name="search" size={16} />
              <span className="flex-1 text-left">Search…</span>
              <kbd className="rounded-[6px] bg-subtle px-[7px] py-0.5 font-sans text-2xs font-semibold text-muted">{shortcut}</kbd>
            </button>
          )}
        </div>

        <div className="relative flex min-h-0 w-full flex-1 flex-col">
        <nav ref={navRef} aria-label={collapsed ? "Pages" : "Apps"} className={cn("relative min-h-0 w-full flex-1 overflow-y-auto overflow-x-hidden pb-4 [scrollbar-width:thin]", collapsed && "flex flex-col items-center")}
          onScroll={() => { setTip(null); measureNav(); }}>
          <SideItem collapsed={collapsed} href={base} icon="home" label="Home" current={homeActive} slot="home" onTip={tipAt} />
          {teamLink ? (
            <SideItem collapsed={collapsed} href={teamLink.href} icon={teamLink.icon} label={teamLink.label} current={teamActive} accentIcon slot="team" testId="nav-ai-team" onTip={tipAt} />
          ) : null}

          {modules.length > 0 ? (
            <>
              <SectionHead collapsed={collapsed} label="Apps" />
              <ul className="flex w-full flex-col gap-0.5">
                {modules.map((m) => {
                  const on = m.id === activeModule;
                  return (
                    <li key={m.id} className={cn(collapsed && "flex flex-col items-center")}>
                      <SideItem collapsed={collapsed} href={m.href} icon={m.icon} label={m.name} current={on && !activeHref} inside={on} slot={`app:${m.id}`} onTip={tipAt} />
                      {on && drawerNav.length > 0 ? (
                        // Collapsed: the app's pages sit on a tinted block so they read as part of the app above (design W4-1 M2).
                        <div className={cn("mb-1 mt-0.5", collapsed ? "w-10 rounded-[20px] bg-subtle/80" : "")}>{subList(collapsed)}</div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </>
          ) : null}

          {!activeModule && drawerNav.length > 0 ? (
            <>
              <SectionHead collapsed={collapsed} label={navTitle} />
              {subList(collapsed)}
            </>
          ) : null}
        </nav>
        {navMore.up ? <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-6 bg-gradient-to-b from-surface to-transparent" /> : null}
        {navMore.down ? (
          <div aria-hidden="true" data-nav-more="" className="pointer-events-none absolute inset-x-0 bottom-0 h-12 border-b border-border bg-gradient-to-t from-surface via-surface/80 to-transparent" />
        ) : null}
        </div>

        {status ? (
          collapsed ? (
            <div className="flex shrink-0 justify-center pb-1">
              <div role="status" aria-label={`${status.label} ${status.detail}`} title={`${status.label} ${status.detail}`} data-testid="shell-status-rail"
                className="flex h-10 w-10 items-center justify-center rounded-full bg-warning-soft text-warning">
                <Icon name="clock" size={15} />
              </div>
            </div>
          ) : (
            <div role="status" data-testid="shell-status" className="mb-2 w-full shrink-0 rounded-[14px] bg-warning-soft px-3 py-2.5 text-[13px] leading-[18px] text-fg">
              <span className="flex items-center gap-1.5 font-semibold"><Icon name="clock" size={15} className="text-warning" />{status.label}</span>
              <span className="mt-0.5 block text-muted">{status.detail}</span>
            </div>
          )
        ) : null}

        <div className={cn("flex w-full shrink-0 flex-col gap-0.5 pt-2", collapsed && "items-center")}>
          {modulePanes.map((p) => (
            <SideItem key={p.id} collapsed={collapsed} onClick={() => togglePane(p.id)} icon="panel-right-open" label={`Open ${p.label} in a panel`}
              text={`${p.label} panel`} expanded={pane === p.id} opener slot={`pane:${p.id}`} onTip={tipAt} />
          ))}
          {notifPane ? (
            <SideItem collapsed={collapsed} onClick={() => togglePane(SHELL_NOTIFICATIONS_PANE)} icon="bell" label={notifLabel} text="Notifications"
              current={notificationsActive} expanded={pane === SHELL_NOTIFICATIONS_PANE} opener bell count={unreadNotifications} slot="notifications" onTip={tipAt} />
          ) : (
            <SideItem collapsed={collapsed} href={`${base}/notifications`} icon="bell" label={notifLabel} text="Notifications"
              current={notificationsActive} bell count={unreadNotifications} slot="notifications" onTip={tipAt} />
          )}
          {/* A settings sub-page is the marked item; this link then only shows its section is open. */}
          <SideItem collapsed={collapsed} href={`${base}/settings`} icon="settings" label="Settings" current={settingsActive && !activeHref} inside={settingsActive && !!activeHref}
            slot="settings" onTip={tipAt} />
          <div ref={userRef} className="relative mt-1">
            <button
              type="button"
              aria-label={`Account: ${user.name}`}
              aria-haspopup="menu"
              aria-expanded={userMenu}
              onClick={() => setUserMenu((o) => !o)}
              data-nav-slot="account"
              className={cn("flex h-12 min-w-0 items-center gap-2.5 rounded-full text-left hover:bg-subtle", collapsed ? "w-11 justify-center" : "w-full px-2")}
            >
              <Avatar name={user.name} src={user.avatarUrl} size="md" />
              {!collapsed ? <span className="min-w-0 flex-1 truncate text-sm font-medium text-fg">{user.name}</span> : null}
            </button>
            {userMenu ? (
              <div role="menu" className={cn("absolute z-50 w-[296px] rounded-lg bg-surface p-2 shadow-pop animate-fade-in", collapsed ? "bottom-0 left-full ml-3" : "bottom-full left-0 mb-1.5")}>
                <div className="flex items-center gap-2.5 px-3 py-2">
                  <Avatar name={user.name} src={user.avatarUrl} size="md" />
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-fg">{user.name}</div>
                    <div className="truncate text-xs text-muted">{user.email}</div>
                  </div>
                </div>
                <div className="my-1 h-px bg-border" />
                {/* Collapsed: the workspace name is hidden, so switching lives here. */}
                {collapsed ? (
                  <>
                    <WorkspaceMenuItems workspace={workspace} workspaces={workspaces} base={base} />
                    <div className="my-1 h-px bg-border" />
                  </>
                ) : null}
                <SignOutForm action={signOutAction}>
                  <button type="submit" role="menuitem" className="flex h-10 w-full items-center gap-3 rounded-md px-3 text-left text-sm font-medium text-muted hover:bg-subtle hover:text-fg focus-visible:outline-offset-[-2px]">
                    <Icon name="log-out" size={15} />
                    Sign out
                  </button>
                </SignOutForm>
              </div>
            ) : null}
          </div>
        </div>

        {collapsed && tip ? (
          <div
            role="tooltip"
            style={{ top: tip.top }}
            className="pointer-events-none fixed left-[88px] z-[60] flex h-8 -translate-y-1/2 items-center whitespace-nowrap rounded-[10px] bg-ink px-3 text-[13px] font-semibold text-ink-fg shadow-pop"
          >
            {tip.label}
          </div>
        ) : null}
      </div>
      </aside>

      {/* ── Main column ── */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Mobile top bar */}
        <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center gap-1.5 bg-bg px-3 lg:hidden">
          <button
            type="button"
            onClick={() => setDrawer(true)}
            aria-label="Open menu"
            aria-expanded={drawer}
            aria-controls="one-drawer"
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-surface text-fg shadow-card hover:bg-subtle"
          >
            <Icon name="menu" size={19} />
          </button>
          <div className="min-w-0 flex-1 truncate px-1 font-display text-[17px] text-fg">{navTitle}</div>
          {status ? (
            <div className="relative shrink-0">
              <button type="button" onClick={() => setStatusOpen((o) => !o)} aria-expanded={statusOpen} data-testid="shell-status-chip"
                aria-label={`${status.label} ${status.detail}`}
                className="flex h-11 min-w-11 items-center justify-center gap-1 rounded-full bg-warning-soft px-3 text-[13px] font-semibold text-warning">
                <Icon name="clock" size={15} /><span className="hidden sm:inline">{status.label}</span>
              </button>
              {statusOpen ? (
                <div role="status" className="absolute right-0 top-12 z-30 w-64 rounded-[14px] bg-warning-soft px-3 py-2.5 text-[13px] leading-[18px] text-fg shadow-pop">
                  {status.detail}
                </div>
              ) : null}
            </div>
          ) : null}
          <button
            type="button"
            onClick={openSearch}
            aria-label="Search"
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-surface text-fg shadow-card hover:bg-subtle"
          >
            <Icon name="search" size={18} />
          </button>
          {modulePanes.map((p) => (
            <button
              key={p.id}
              type="button"
              data-pane-opener=""
              onClick={() => togglePane(p.id)}
              aria-label={`Open ${p.label}`}
              aria-expanded={pane === p.id}
              className="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-surface text-fg shadow-card hover:bg-subtle"
            >
              <Icon name={p.icon} size={18} />
            </button>
          ))}
          {notifPane ? (
            <button
              type="button"
              data-pane-opener=""
              onClick={() => togglePane(SHELL_NOTIFICATIONS_PANE)}
              aria-label={notifLabel}
              aria-expanded={pane === SHELL_NOTIFICATIONS_PANE}
              className="relative grid h-11 w-11 shrink-0 place-items-center rounded-full bg-surface text-fg shadow-card hover:bg-subtle"
            >
              <Icon name="bell" size={18} />
              <UnreadDot count={unreadNotifications} />
            </button>
          ) : (
            <Link
              href={`${base}/notifications`}
              aria-label={notifLabel}
              className="relative grid h-11 w-11 shrink-0 place-items-center rounded-full bg-surface text-fg shadow-card hover:bg-subtle"
            >
              <Icon name="bell" size={18} />
              <UnreadDot count={unreadNotifications} />
            </Link>
          )}
        </header>

        {pendingPath ? (
          <div role="progressbar" aria-label="Loading page" data-testid="nav-pending" className="pointer-events-none fixed inset-x-0 top-0 z-[70] h-0.5 overflow-hidden bg-accent/20">
            <div className="h-full w-1/3 animate-[one-nav-progress_1.1s_ease-in-out_infinite] rounded-full bg-accent" />
          </div>
        ) : null}
        <main id="one-main" tabIndex={-1} aria-busy={pendingPath ? true : undefined} className="@container/main min-h-0 min-w-0 flex-1 overflow-y-auto focus:outline-none">
          {/* Daylight compact main: a container cannot query itself, so the padding lives on this wrapper. Compact (< 960 px
              main) = the phone card layout, whatever the window width. Boards (Kanban) drop the max width. */}
          <div className={cn("mx-auto flex w-full max-w-[744px] flex-col gap-3.5 px-3 pb-10 pt-3 @sm/main:max-w-[768px] @sm/main:px-6 @sm/main:pt-7 @lg/main:gap-6 @lg/main:px-12 @lg/main:pb-16 @lg/main:pt-10 has-[[data-kanban-card]]:max-w-none has-[[data-chat-frame]]:max-w-none",
            // U14 K13 (ref Shell-rail): with the rail, wide content uses the room the sidebar gave back (1240 vs 1120).
            collapsed ? "@lg/main:max-w-[1336px]" : "@lg/main:max-w-[1216px]")}>{children}</div>
        </main>
      </div>

      {/* ── Side pane (contract v1.2). Desktop module pane: a column beside the page. Notifications on desktop: a popover anchored to the bell (W4), was an
          overlay on the right. Phone: a full-screen sheet. ── */}
      {pane && renderPane ? (
        <div
          ref={paneRef}
          role={modalPane ? "dialog" : "complementary"}
          aria-modal={modalPane ? true : undefined}
          aria-label={pane === SHELL_NOTIFICATIONS_PANE ? "Notifications" : (paneFor(pane)?.label ?? "Panel")}
          data-testid="shell-pane"
          onKeyDown={modalPane ? undefined : (e) => { if (e.key === "Escape") { e.stopPropagation(); closePane(); } }}
          data-popover={notifPopover ? "" : undefined}
          style={notifPopover && pop ? { left: pop.left, top: pop.top, bottom: pop.bottom } : notifPopover ? { visibility: "hidden" } : undefined}
          className={
            !wide
              ? "fixed inset-x-0 bottom-0 top-12 z-[65] flex flex-col overflow-hidden rounded-t-xl bg-surface pb-[env(safe-area-inset-bottom)] shadow-pop animate-fade-in"
              : notifPopover
                ? "fixed z-[55] w-[400px] max-w-[calc(100vw-24px)] animate-fade-in"
                : modalPane
                  ? "fixed inset-y-2 right-2 z-[55] flex w-[420px] max-w-[92vw] flex-col overflow-hidden rounded-xl bg-surface shadow-pop animate-fade-in"
                  : "relative z-10 flex h-dvh w-[380px] shrink-0 flex-col p-3 pl-0 pt-2 animate-fade-in"
          }
        >
          {notifPopover ? (
            <>
              {pop?.arrowY != null ? (
                <span aria-hidden="true" data-testid="popover-arrow" style={pop.bottom !== undefined ? { bottom: pop.arrowY - 6 } : { top: pop.arrowY - 6 }}
                  className="absolute -left-[7px] z-10 h-3.5 w-3.5 rotate-45 bg-surface dark:shadow-[-1px_1px_0_0_rgb(var(--one-border))]" />
              ) : null}
              <div style={{ maxHeight: pop?.maxH ?? 560 }} className="flex flex-col overflow-hidden rounded-xl bg-surface pb-2.5 pt-2 shadow-pop">
                {renderPane(pane, { close: closePane, layout: "side" })}
              </div>
            </>
          ) : wide && !modalPane ? (
            // Desktop module pane (chat): a floating card in a 380 px column beside the page.
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg bg-surface p-3 shadow-card">
              {renderPane(pane, { close: closePane, layout: "side" })}
            </div>
          ) : (
            <>
              {!wide ? <span aria-hidden="true" className="mx-auto mb-1 mt-2 h-1 w-9 shrink-0 rounded-full bg-border" /> : null}
              {renderPane(pane, { close: closePane, layout: wide ? "side" : "sheet" })}
            </>
          )}
        </div>
      ) : null}
      {pane && renderPane && !wide ? <div aria-hidden="true" className="fixed inset-0 z-[64] bg-scrim/40 animate-fade-in" /> : null}

      {/* ── Mobile drawer ── */}
      {drawer ? (
        <div className="fixed inset-0 z-[60] lg:hidden">
          <div className="absolute inset-0 bg-scrim/40 animate-fade-in" onClick={() => setDrawer(false)} aria-hidden="true" />
          <div
            ref={drawerRef}
            id="one-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="Menu"
            // A tap on the page you are already on changes no path, so the pathname effect never closes the menu.
            onClickCapture={(e) => { const a = (e.target as HTMLElement).closest("a[href]"); if (a && a.getAttribute("href") === pathname) setDrawer(false); }}
            className="absolute inset-y-2 left-2 flex w-[316px] max-w-[calc(100vw-16px)] flex-col rounded-xl bg-surface p-3 shadow-pop animate-fade-in"
          >
            <MobileWorkspaceSwitcher workspace={workspace} workspaces={workspaces} onClose={() => setDrawer(false)} />

            <div className="relative min-h-0 flex-1 overflow-y-auto pb-6">
              <button
                type="button"
                onClick={openSearch}
                className="mb-2 mt-2 flex h-12 w-full items-center gap-3.5 rounded-full border border-border px-4 text-[15px] text-faint"
              >
                <Icon name="search" size={19} />
                Search…
              </button>

              <Link
                href={base}
                aria-current={homeActive ? "page" : undefined}
                className={cn(
                  "flex h-12 items-center gap-3.5 rounded-full px-4 text-[15px]",
                  homeActive ? currentItem : "font-medium text-muted hover:bg-subtle hover:text-fg",
                )}
              >
                <Icon name="home" size={19} />
                Home
              </Link>
              {teamLink ? (
                <Link
                  href={teamLink.href}
                  aria-current={teamActive ? "page" : undefined}
                  data-testid="nav-ai-team"
                  className={cn(
                    "mt-0.5 flex h-12 items-center gap-3.5 rounded-full px-4 text-[15px] transition-colors",
                    teamItem(teamActive),
                  )}
                >
                  <Icon name={teamLink.icon} size={19} />
                  {teamLink.label}
                </Link>
              ) : null}

              {modules.length > 0 ? (
                <>
                  <div className="px-4 pb-1.5 pt-4 text-2xs font-semibold text-faint">Apps</div>
                  <ul className="flex flex-col gap-0.5">
                    {modules.map((m) => {
                      const on = m.id === activeModule;
                      return (
                        <li key={m.id}>
                          <Link
                            href={m.href}
                            aria-current={on ? "page" : undefined}
                            className={cn(
                              "flex h-12 items-center gap-3.5 rounded-full px-4 text-[15px]",
                              // One strong marker per page: the app is ink only when it IS the page; else bold text.
                              on ? (activeHref ? "font-semibold text-fg hover:bg-subtle" : currentItem) : "font-medium text-muted hover:bg-subtle hover:text-fg",
                            )}
                          >
                            <Icon name={m.icon} size={19} className={on && !activeHref ? "text-ink-fg" : undefined} />
                            <span className="min-w-0 flex-1 truncate">{m.name}</span>
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                </>
              ) : null}

              {drawerNav.length > 0 ? (
                <>
                  <div className="px-4 pb-1.5 pt-4 text-2xs font-semibold text-faint">{navTitle}</div>
                  {navList(false)}
                </>
              ) : null}
              {/* Fade at the bottom edge: more items scroll under the footer. */}
              <div aria-hidden="true" className="pointer-events-none sticky -bottom-6 -mb-6 mt-2 h-8 bg-gradient-to-t from-surface to-transparent" />
            </div>

            <div className="flex shrink-0 flex-col gap-0.5 pt-2 pb-[env(safe-area-inset-bottom)]">
              <Link href={`${base}/notifications`} className="flex h-12 items-center gap-3.5 rounded-full px-4 text-[15px] font-medium text-muted hover:bg-subtle hover:text-fg">
                <Icon name="bell" size={19} />
                <span className="flex-1">Notifications</span>
                {unreadNotifications > 0 ? (
                  <span className="grid h-5 min-w-5 place-items-center rounded-full bg-danger px-1.5 text-2xs font-semibold tabular-nums text-danger-fg">{countLabel(unreadNotifications)}</span>
                ) : null}
              </Link>
              <Link href={`${base}/settings`} className="flex h-12 items-center gap-3.5 rounded-full px-4 text-[15px] font-medium text-muted hover:bg-subtle hover:text-fg">
                <Icon name="settings" size={19} />
                Settings
              </Link>
              <div className="mt-1 flex items-center gap-2.5 rounded-full bg-subtle py-1.5 pl-2 pr-1">
                <Avatar name={user.name} src={user.avatarUrl} size="md" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-fg">{user.name}</div>
                  <div className="truncate text-xs text-muted">{user.email}</div>
                </div>
                <SignOutForm action={signOutAction}>
                  <button
                    type="submit"
                    aria-label="Sign out"
                    title="Sign out"
                    className="flex h-11 w-11 items-center justify-center rounded-full text-muted hover:bg-surface hover:text-fg"
                  >
                    <Icon name="log-out" size={18} />
                  </button>
                </SignOutForm>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      <CommandPalette commands={commands} searchUrl={searchUrl} />
      <Toaster />
    </div>
  );
}

function MobileWorkspaceSwitcher({
  workspace,
  workspaces,
  onClose,
}: Pick<AppShellProps, "workspace" | "workspaces"> & { onClose: () => void }) {
  const [open, setOpen] = useState(false);
  const others = workspaces.filter((w) => w.slug !== workspace.slug);
  return (
    <div className="shrink-0 pb-1">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          disabled={others.length === 0}
          className="flex h-12 min-w-0 flex-1 items-center gap-2.5 rounded-full bg-subtle pl-2 pr-3 text-left hover:bg-border/60 disabled:hover:bg-subtle"
        >
          <WorkspaceMark name={workspace.name} />
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-fg">{workspace.name}</span>
          {others.length > 0 ? <Icon name="chevrons-up-down" size={14} className="text-faint" /> : null}
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close menu"
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-muted hover:bg-subtle hover:text-fg"
        >
          <Icon name="x" size={20} />
        </button>
      </div>
      {open ? (
        <ul className="mt-1 flex flex-col gap-px">
          {others.map((w) => (
            <li key={w.slug}>
              <Link href={`/w/${w.slug}`} className="flex h-12 items-center gap-3 rounded-full px-4 text-[15px] font-medium text-fg hover:bg-subtle">
                <WorkspaceMark name={w.name} size="sm" />
                <span className="truncate">{w.name}</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
