import { redirect } from "next/navigation";
import { requireActor } from "@/lib/one";

/**
 * Settings > Integrations was merged into the Integrations app: one place for every
 * connection, Telegram included (catalogue card, contract 1.3.8 TelegramProvider.status/setToken). The address keeps
 * working: catalogue when the app is on, Settings > Apps (to turn it on) when it is off.
 */
export default async function SettingsIntegrationsMoved({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireActor(ws);
  redirect(actor.workspace.activeModules.includes("integrations") ? `/w/${ws}/integrations` : `/w/${ws}/settings/apps`);
}
