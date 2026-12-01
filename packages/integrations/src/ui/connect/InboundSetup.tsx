"use client";
/**
 * "Get updates instantly" (Stripe, Twilio): create an address the other tool calls when something changes.
 * Stripe is two steps: the address first (shown once), then the signing secret Stripe shows for it.
 */
import { Button, Field, Input, Modal } from "@one/ui";
import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import { SecretOnce, useIntApi } from "../kit.tsx";

export function InboundSetup({ ws, connectionId, provider, providerName }: { ws: string; connectionId: string; provider: "stripe" | "twilio"; providerName: string }) {
  const call = useIntApi(ws);
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [secretSaved, setSecretSaved] = useState(false);
  const [, startRefresh] = useTransition();

  async function create() {
    setError(null); setBusy(true);
    try {
      const res = await call<{ url: string }>(`connections/${connectionId}/inbound`, "POST", { scheme: provider });
      setUrl(res.url);
    } catch (err) {
      setError((err as Error).message || "That did not work. Try again.");
    } finally {
      setBusy(false);
    }
  }

  function close() {
    setOpen(false);
    if (url) { setUrl(null); setSecretSaved(false); startRefresh(() => router.refresh()); }
  }

  return (
    <>
      <Button size="sm" variant="secondary" icon="zap" onClick={() => setOpen(true)}>Get updates instantly</Button>
      <Modal open={open} onClose={close} title={`Instant updates from ${providerName}`} footer={url && (provider === "twilio" || secretSaved) ? <Button onClick={close}>Done</Button> : undefined}>
        {url ? (
          <div className="flex flex-col gap-4">
            <SecretOnce label="Your address" value={url} note="Copy it now. For your safety you will not see the full address again." />
            {provider === "stripe" ? (
              <>
                <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-sm text-fg">
                  <li>In Stripe, go to Developers, Webhooks, and add an endpoint with the address above. Choose the events for customers, invoices and payments.</li>
                  <li>Open the new endpoint, reveal its signing secret (it starts with whsec_) and paste it below.</li>
                </ol>
                {secretSaved ? (
                  <p className="text-sm text-fg" role="status">All set. Changes in Stripe now reach One as they happen.</p>
                ) : (
                  <StripeSecretForm ws={ws} connectionId={connectionId} onSaved={() => setSecretSaved(true)} />
                )}
              </>
            ) : (
              <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-sm text-fg">
                <li>In the Twilio console, open Phone Numbers, Active numbers, and choose your number.</li>
                <li>Under Messaging, set "A message comes in" to Webhook, paste the address above, and keep HTTP POST.</li>
                <li>Save. New texts now reach One as they happen.</li>
              </ol>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <p className="text-sm text-muted">
              {provider === "stripe"
                ? "One already checks Stripe for changes on a schedule. With this, Stripe tells One the moment something changes. We give you an address to add in Stripe, then you paste back the signing secret Stripe shows."
                : "One already checks Twilio for new texts on a schedule. With this, Twilio sends each text to One as it arrives. No extra secret is needed: Twilio signs each message with your Auth Token."}
            </p>
            {error ? <p role="alert" className="text-[13px] font-medium text-danger">{error}</p> : null}
            <div><Button loading={busy} onClick={() => void create()} className="max-sm:w-full">Create my address</Button></div>
          </div>
        )}
      </Modal>
    </>
  );
}

/** Stripe step 2: the signing secret for the address. Also used on the page while it is still missing. */
export function StripeSecretForm({ ws, connectionId, onSaved }: { ws: string; connectionId: string; onSaved?: () => void }) {
  const call = useIntApi(ws);
  const router = useRouter();
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, startRefresh] = useTransition();

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const value = secret.trim();
    if (!value) { setError("Paste the signing secret from Stripe. It starts with whsec_."); return; }
    setSecret("");
    setBusy(true);
    try {
      await call(`connections/${connectionId}/inbound`, "PATCH", { signingSecret: value });
      if (onSaved) onSaved(); else startRefresh(() => router.refresh());
    } catch (err) {
      setError((err as Error).message || "That was not saved. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="flex flex-col gap-3" autoComplete="off" noValidate>
      <Field label="Signing secret" htmlFor={`int-stripe-whsec-${onSaved ? "modal" : "page"}`} hint="Stored encrypted. You will not see it again.">
        <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="whsec_…" autoComplete="off" spellCheck={false} data-1p-ignore data-lpignore="true" />
      </Field>
      {error ? <p role="alert" className="text-[13px] font-medium text-danger">{error}</p> : null}
      <div><Button type="submit" loading={busy || refreshing} className={onSaved ? "max-sm:w-full" : "w-full @sm/main:w-auto"}>Save signing secret</Button></div>
    </form>
  );
}
