"use client";
/**
 * Sign-in connect (Google, QuickBooks, Xero, Wave): the "Sign in with <Name>" button, and a collapsed section for
 * the business's own app credentials. Both ask the server for the sign-in address and then leave the page.
 */
import { Button, Checkbox, Field, Icon, Input, Select, cn, toast } from "@one/ui";
import { useEffect, useId, useState, type FormEvent } from "react";
import { useIntApi } from "../kit.tsx";

export interface OAuthConnectProps {
  ws: string;
  provider: string;
  providerName: string;
  /** Catalogue says this provider also accepts the business's own app credentials. */
  ownApp: boolean;
  savedApps: { id: string; label: string; createdAt: string; refused?: boolean }[];
  /** QuickBooks: offer a test company. */
  sandboxOption: boolean;
  setupUrl?: string;
  /** Reconnecting an existing connection instead of adding one. */
  reconnectId?: string;
  /** Test servers only (ONE_INTEGRATIONS_MOCKS on): offer One's test host with made-up data. */
  testHost?: boolean;
}

const NOT_SET_UP = /not set up/i;

export function OAuthConnect({ ws, provider, providerName, ownApp, savedApps, sandboxOption, setupUrl, reconnectId, testHost }: OAuthConnectProps) {
  const call = useIntApi(ws);
  const sectionId = useId();
  const [sandbox, setSandbox] = useState(false);
  const [busy, setBusy] = useState<"main" | "own" | "test" | null>(null);
  const [open, setOpen] = useState(false);
  const [notSetUp, setNotSetUp] = useState<string | null>(null);
  const [ownError, setOwnError] = useState<string | null>(null);
  // Design B M6: saved app details can be seen by name and removed (wrong or old ones).
  const [apps, setApps] = useState(savedApps);
  const [removing, setRemoving] = useState(false);
  const [appChoice, setAppChoice] = useState<string>(savedApps[0]?.id ?? "new");

  async function removeApp(id: string) {
    setRemoving(true);
    try {
      await call(`connect/${provider}/apps/${id}`, "DELETE");
      const left = apps.filter((a) => a.id !== id);
      setApps(left);
      setAppChoice(left[0]?.id ?? "new");
      toast("App details removed.");
    } catch (err) {
      toast((err as Error).message || "Could not remove them. Try again.", { tone: "danger" });
    } finally {
      setRemoving(false);
    }
  }
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [callbackUrl, setCallbackUrl] = useState("");
  useEffect(() => setCallbackUrl(`${window.location.origin}/api/oauth/callback`), []);

  async function begin(extra: Record<string, unknown>, which: "main" | "own" | "test") {
    setBusy(which);
    try {
      const res = await call<{ url: string }>(`connect/${provider}/oauth`, "POST", {
        ...extra, ...(sandboxOption && sandbox ? { sandbox: true } : {}), ...(reconnectId ? { reconnectId } : {}),
      });
      window.location.assign(res.url);
      // Keep the button loading while the browser leaves the page.
    } catch (err) {
      const msg = (err as Error).message || "Sign-in could not start. Try again.";
      setBusy(null);
      if (which === "main" && NOT_SET_UP.test(msg) && ownApp) { setNotSetUp(msg); setOpen(true); return; }
      if (which === "own") { setOwnError(msg); return; }
      toast(msg, { tone: "danger" });
    }
  }

  function submitOwn(e: FormEvent) {
    e.preventDefault();
    setOwnError(null);
    if (appChoice !== "new") { void begin({ appConnectionId: appChoice }, "own"); return; }
    if (!clientId.trim() || !clientSecret.trim()) { setOwnError("Paste both the client ID and the client secret."); return; }
    const ownAppBody = { clientId: clientId.trim(), clientSecret: clientSecret.trim() };
    setClientSecret("");
    void begin({ ownApp: ownAppBody }, "own");
  }

  return (
    <div className="flex flex-col gap-4">
      {/* Chosen before signing in: it decides which QuickBooks address the sign-in goes to. */}
      {sandboxOption ? (
        <div className="flex min-h-11 items-center"><Checkbox checked={sandbox} onChange={(e) => setSandbox(e.target.checked)} label="This is a test (sandbox) company, not my real books" /></div>
      ) : null}
      <div>
        <Button size="md" icon="external-link" loading={busy === "main"} disabled={busy === "own"} onClick={() => void begin({}, "main")} className="w-full @sm/main:w-auto">
          Sign in with {providerName}
        </Button>
        <p className="mt-2 text-[13px] text-faint">You will go to {providerName} to approve access, then come straight back here.</p>
      </div>
      {testHost ? (
        <div className="flex flex-col items-start gap-2 rounded-[16px] bg-subtle py-3 pl-4 pr-3">
          <p className="text-[13px] text-muted">Test server: try the whole flow with made-up {providerName} data, without a {providerName} account.</p>
          <Button size="sm" variant="secondary" loading={busy === "test"} disabled={busy !== null && busy !== "test"} onClick={() => void begin({ mock: true }, "test")} className="w-full @sm/main:w-auto">
            Use the test host
          </Button>
        </div>
      ) : null}

      {notSetUp && !ownApp ? <p role="alert" className="text-[13px] font-medium text-danger">{notSetUp}</p> : null}

      {ownApp ? (
        <div className="border-t border-border pt-2">
          <button type="button" aria-expanded={open} aria-controls={sectionId} onClick={() => setOpen((o) => !o)}
            className="-ml-2 inline-flex min-h-11 items-center gap-1.5 rounded-full px-2 text-left text-[13px] font-semibold text-muted hover:bg-subtle hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">
            <Icon name={open ? "chevron-up" : "chevron-down"} size={14} />
            <span>Advanced: connect with your own {providerName} app</span>
          </button>
          <div id={sectionId} hidden={!open} className="mt-2 rounded-[16px] bg-subtle p-4">
            {notSetUp ? <p role="alert" className="mb-3 rounded-[12px] bg-warning-soft py-2.5 pl-4 pr-3 text-sm text-fg">{notSetUp}</p> : null}
            <p className="text-[13px] text-muted">
              For businesses that keep their own {providerName} app. Create an app in {providerName}&apos;s developer settings
              {setupUrl ? <> (<a href={setupUrl} target="_blank" rel="noopener noreferrer" className="rounded-sm font-semibold text-accent underline-offset-2 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">open them</a>)</> : null}
              , then paste its client ID and secret here.
            </p>
            <div className="mt-3 flex flex-col gap-1.5">
              <p className="text-[13px] font-semibold text-fg">Add this as the redirect address in your app</p>
              <code className="break-all rounded-[8px] bg-surface px-2.5 py-2 font-mono text-xs text-fg">{callbackUrl || " "}</code>
            </div>
            <form onSubmit={submitOwn} className="mt-4 flex flex-col gap-4" autoComplete="off" noValidate>
              {apps.length > 0 ? (
                <div className="flex flex-col gap-2">
                  <Field label="App to use" htmlFor="int-own-app-choice">
                    <Select id="int-own-app-choice" value={appChoice} onChange={(e) => setAppChoice(e.target.value)}
                      options={[...apps.map((a) => ({ value: a.id, label: a.label })), { value: "new", label: "Add new app details" }]} />
                  </Field>
                  {appChoice !== "new" ? (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
                      <span>Saved {new Date(apps.find((a) => a.id === appChoice)?.createdAt ?? Date.now()).toLocaleDateString("en", { day: "numeric", month: "short", year: "numeric" })}. To fix wrong details, remove them and add them again.</span>
                      <Button type="button" variant="ghost" size="sm" loading={removing} onClick={() => void removeApp(appChoice)}>Remove these app details</Button>
                    </div>
                  ) : null}
                </div>
              ) : null}
              <div className={cn("flex flex-col gap-4", appChoice !== "new" && "hidden")}>
                <Field label="Client ID" htmlFor="int-own-client-id">
                  <Input value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} />
                </Field>
                <Field label="Client secret" htmlFor="int-own-client-secret" hint="Stored encrypted. You will not see it again.">
                  <Input type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} autoComplete="off" data-1p-ignore data-lpignore="true" />
                </Field>
              </div>
              {ownError ? <p role="alert" className="text-[13px] font-medium text-danger">{ownError}</p> : null}
              <div>
                <Button type="submit" variant="secondary" loading={busy === "own"} disabled={busy === "main"} className="w-full @sm/main:w-auto">
                  Sign in using {appChoice === "new" ? "these details" : "this app"}
                </Button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}
