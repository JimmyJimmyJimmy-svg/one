/**
 * connect/telegram: the workspace's own Telegram bot as a catalogue card (owner 2026-11-29: one place for
 * integrations). Status and saving go through core (contract 1.3.8 telegram.status / setToken); core checks who may
 * change it. Words kept from the old Settings > Integrations card. Plain words only.
 */
import { Badge, Card, Icon, PageHeader } from "@one/ui";
import type { CatalogueEntry } from "../../catalogue.ts";
import type { IntPageProps } from "../props.ts";
import { TelegramForm } from "./TelegramForm.tsx";

export async function TelegramPage({ ctx, base, ws, entry }: IntPageProps & { entry: CatalogueEntry }) {
  const tg = await ctx.integrations.telegram.status();
  return (
    <div className="flex w-full flex-col gap-3.5 @lg/main:gap-6">
      <PageHeader title="Telegram" description="Send and receive Telegram messages through your own bot."
        breadcrumbs={[{ label: "Integrations", href: base }, { label: "Telegram" }]} />
      <Card>
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-2">
            {tg.connected ? <Badge tone="success">Connected</Badge> : <Badge>Not connected</Badge>}
            <p data-testid="telegram-status" className={tg.connected ? "text-sm text-fg" : "text-sm text-muted"}>
              {tg.connected ? (tg.botUsername ? `Connected as @${tg.botUsername}` : "Connected") : "No bot yet."}
            </p>
          </div>
          {tg.canEdit ? <TelegramForm ws={ws} connected={tg.connected} />
            : <p className="text-sm text-muted">Only people who can change settings can connect a bot.</p>}
        </div>
      </Card>
      {/* Check: the generic "changes nothing there" line is not true here (connecting moves the bot's messages to One). */}
      <Card>
        <h2 className="font-display text-xl font-medium text-fg">What comes into One</h2>
        <ul className="mt-3 flex flex-col gap-2 text-sm text-fg">
          {entry.bringsIn.map((b) => <li key={b} className="flex items-start gap-2"><Icon name="check" size={14} className="mt-1 shrink-0 text-success" />{b}</li>)}
        </ul>
        <h2 className="mt-6 font-display text-xl font-medium text-fg">What One can send</h2>
        <ul className="mt-3 flex flex-col gap-2 text-sm text-fg">
          {entry.sendsOut.map((b) => <li key={b} className="flex items-start gap-2"><Icon name="upload" size={14} className="mt-1 shrink-0 text-muted" />{b}</li>)}
        </ul>
        <p className="mt-3 text-[13px] text-faint">Connecting sends your bot&apos;s new messages to One. If the bot was sending them somewhere else, that stops, and messages it had not yet passed on are not brought in.</p>
        <p className="mt-2 text-[13px] text-faint">Disconnect any time from Integrations &gt; Telegram.</p>
      </Card>
    </div>
  );
}
