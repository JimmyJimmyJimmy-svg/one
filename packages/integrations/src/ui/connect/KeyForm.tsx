"use client";
/**
 * Key form for providers that connect with a key (Stripe) or an account ID + token (Twilio).
 * Used for a new connection and for "Reconnect" on an existing one. Secret fields are password inputs, never
 * prefilled, and cleared after every submit.
 */
import { Button, Field, Input, toast } from "@one/ui";
import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import { useIntApi } from "../kit.tsx";

interface FieldDef { name: "apiKey" | "accountSid" | "authToken"; label: string; hint?: string; secret: boolean; placeholder?: string }

export const KEY_FIELDS: Record<string, FieldDef[]> = {
  stripe: [
    { name: "apiKey", label: "Stripe key", secret: true, placeholder: "rk_live_…",
      hint: "Starts with rk_ (restricted key) or sk_. A test key (sk_test_ or rk_test_) connects your test data only." },
  ],
  twilio: [
    { name: "accountSid", label: "Account SID", secret: false, placeholder: "AC…", hint: "On the front page of your Twilio console. It starts with AC." },
    { name: "authToken", label: "Auth Token", secret: true, hint: "Next to the Account SID. Click Show, then copy it." },
  ],
};

export interface KeyFormProps {
  ws: string;
  provider: string;
  providerName: string;
  base: string;
  /** Set to replace the key of this connection instead of creating a new one. */
  reconnectId?: string;
  onDone?: () => void;
}

export function KeyForm({ ws, provider, providerName, base, reconnectId, onDone }: KeyFormProps) {
  const call = useIntApi(ws);
  const router = useRouter();
  const fields = KEY_FIELDS[provider] ?? [];
  const empty = Object.fromEntries(fields.map((f) => [f.name, ""])) as Record<string, string>;
  const [values, setValues] = useState<Record<string, string>>(empty);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [navigating, startNav] = useTransition();

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (fields.some((f) => !values[f.name]?.trim())) { setError(`Fill in ${fields.length > 1 ? "both fields" : "the key"} to continue.`); return; }
    setSaving(true); setError(null);
    const body = { ...values };
    // Clear secrets from the form straight away; the request already has them.
    setValues((v) => ({ ...v, ...Object.fromEntries(fields.filter((f) => f.secret).map((f) => [f.name, ""])) }));
    try {
      const res = await call<{ id: string }>(reconnectId ? `connections/${reconnectId}/reconnect` : `connect/${provider}`, "POST", body);
      if (reconnectId) {
        toast(`${providerName} is reconnected.`, { tone: "success" });
        onDone?.();
        startNav(() => router.refresh());
      } else {
        toast(`${providerName} is connected. Bringing your data in now.`, { tone: "success" });
        startNav(() => router.push(`${base}/connections/${res.id}`));
      }
    } catch (err) {
      setError((err as Error).message || "That did not work. Check the details and try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex w-full max-w-xl flex-col gap-4" autoComplete="off" noValidate>
      {fields.map((f) => (
        <Field key={f.name} label={f.label} htmlFor={`int-${provider}-${f.name}${reconnectId ? "-re" : ""}`} hint={f.hint}>
          <Input type={f.secret ? "password" : "text"} name={f.name} value={values[f.name] ?? ""} placeholder={f.placeholder}
            autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} data-1p-ignore data-lpignore="true"
            onChange={(e) => setValues((v) => ({ ...v, [f.name]: e.target.value }))} />
        </Field>
      ))}
      {error ? <p role="alert" className="text-[13px] font-medium text-danger">{error}</p> : null}
      {/* In the Reconnect dialog (portal, outside main) layout follows the window; on the page it follows main. */}
      <div className={reconnectId ? "flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3" : "flex flex-col gap-2 @sm/main:flex-row @sm/main:items-center @sm/main:gap-3"}>
        <Button type="submit" loading={saving || navigating} className={reconnectId ? "max-sm:w-full" : "w-full @sm/main:w-auto"}>
          {reconnectId ? "Save and reconnect" : `Connect ${providerName}`}
        </Button>
        <p className="text-[13px] text-faint">We check it with {providerName} first. It is stored encrypted and never shown again.</p>
      </div>
    </form>
  );
}
