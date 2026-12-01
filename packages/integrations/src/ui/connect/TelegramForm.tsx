"use client";
/**
 * Telegram bot token form (contract 1.3.8 telegram.setToken, through POST/DELETE telegram). Words kept from the old
 * Settings > Integrations card. The token is a password field, never prefilled, cleared on submit, never shown again.
 */
import { Button, Field, Input, toast } from "@one/ui";
import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import { ActionButton, useIntApi } from "../kit.tsx";

export function TelegramForm({ ws, connected }: { ws: string; connected: boolean }) {
  const call = useIntApi(ws);
  const router = useRouter();
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [navigating, startNav] = useTransition();

  async function submit(e: FormEvent) {
    e.preventDefault();
    const t = token.trim();
    if (!t) { setError("Paste the bot token to continue."); return; }
    setSaving(true); setError(null); setToken("");
    try {
      const r = await call<{ botUsername: string | null; warning?: string }>("telegram", "POST", { token: t });
      if (r.warning) toast(r.warning, { tone: "warning" }); // core's own full sentence (saved, replies not set up yet)
      else toast(r.botUsername ? `Connected as @${r.botUsername}.` : "Telegram is connected.", { tone: "success" });
      startNav(() => router.refresh());
    } catch (err) {
      setError((err as Error).message || "That did not work. Check the token and try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex w-full max-w-xl flex-col gap-4">
      <form onSubmit={submit} className="flex flex-col gap-4" autoComplete="off" noValidate>
        <Field label="Bot token" htmlFor="tg-token" hint="Create a bot with @BotFather in Telegram and paste the token it gives you. We never show it again.">
          <Input type="password" name="token" value={token} placeholder={connected ? "Paste a new token to replace it" : "123456:ABC-DEF…"}
            autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} data-1p-ignore data-lpignore="true"
            onChange={(e) => setToken(e.target.value)} />
        </Field>
        {error ? <p role="alert" className="text-[13px] font-medium text-danger">{error}</p> : null}
        <div className="flex flex-col gap-2 @sm/main:flex-row @sm/main:items-center @sm/main:gap-3">
          <Button type="submit" loading={saving || navigating} className="w-full @sm/main:w-auto">{connected ? "Replace token" : "Connect bot"}</Button>
          {connected ? (
            <ActionButton ws={ws} path="telegram" method="DELETE" variant="danger" size="md" success="Telegram is disconnected."
              confirm={{ title: "Disconnect Telegram?", description: "Your bot stops sending and receiving messages for One until you connect a bot again.", confirmLabel: "Disconnect", danger: true }}>
              Disconnect
            </ActionButton>
          ) : null}
        </div>
      </form>
    </div>
  );
}
