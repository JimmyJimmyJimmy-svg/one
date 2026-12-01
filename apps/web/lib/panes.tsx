"use client";
import { lazy, Suspense, type ComponentType, type LazyExoticComponent } from "react";
import type { SidePaneProps } from "@one/contract";
import { SHELL_NOTIFICATIONS_PANE } from "@one/ui";
import { NotificationsPane } from "./NotificationsPane";

/**
 * Side panes (contract v1.2 ModuleManifest.sidePane): module id -> the default export of "@one/<id>/pane".
 * Static imports so the bundler can split them; a module listed here must export "./pane" in its package.json.
 * Loaded only when first opened.
 */
const MODULE_PANES: Record<string, LazyExoticComponent<ComponentType<SidePaneProps>>> = {
  messaging: lazy(() => import("@one/messaging/pane")),
};

export const CORE_NOTIFICATIONS_PANE = SHELL_NOTIFICATIONS_PANE;

export function hasPaneComponent(moduleId: string): boolean {
  return moduleId in MODULE_PANES;
}

export function PaneContent({ id, props, onUnread }: { id: string; props: SidePaneProps; onUnread?: (n: number) => void }) {
  if (id === CORE_NOTIFICATIONS_PANE) return <NotificationsPane {...props} onUnread={onUnread} />;
  const C = MODULE_PANES[id];
  if (!C) return null;
  return (
    <Suspense fallback={<div aria-busy="true" aria-label="Loading" className="h-full animate-pulse bg-subtle/40" />}>
      <C {...props} />
    </Suspense>
  );
}
