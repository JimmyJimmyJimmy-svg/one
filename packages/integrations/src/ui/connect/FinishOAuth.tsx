"use client";
/** Return from sign-in: finish the connection once, show progress, then open the connection page. */
import { Button, Icon, Spinner } from "@one/ui";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { useIntApi } from "../kit.tsx";

/** Survives React strict-mode remounts and fast refresh in the same tab. */
const started = new Set<string>();

export function FinishOAuth({ ws, base, provider, providerName, connectionId, flags }: { ws: string; base: string; provider: string; providerName: string; connectionId: string; flags: string }) {
  const call = useIntApi(ws);
  const router = useRouter();
  const ran = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async () => {
    setError(null);
    try {
      const res = await call<{ id: string }>(`connect/${provider}/finish`, "POST", { connectionId, flags });
      router.replace(`${base}/connections/${res.id ?? connectionId}`);
    } catch (err) {
      started.delete(connectionId);
      ran.current = false;
      setError((err as Error).message || "We could not finish connecting. Try again.");
    }
  }, [call, provider, connectionId, flags, base, router]);

  useEffect(() => {
    if (ran.current || started.has(connectionId)) return;
    ran.current = true; started.add(connectionId);
    void run();
  }, [connectionId, run]);

  if (error) {
    return (
      <div className="flex flex-col items-start gap-3">
        <p className="flex items-start gap-2 text-sm text-fg" role="alert"><Icon name="circle-alert" size={16} className="mt-0.5 shrink-0 text-danger" />{error}</p>
        <div className="flex w-full flex-col gap-2 @sm/main:w-auto @sm/main:flex-row">
          <Button onClick={() => { ran.current = true; started.add(connectionId); void run(); }} className="w-full @sm/main:w-auto">Try again</Button>
          <Button variant="secondary" href={`${base}/connect/${provider}`} className="w-full @sm/main:w-auto">Start over</Button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-3" role="status" aria-live="polite">
      <Spinner />
      <div>
        <p className="text-sm font-semibold text-fg">Finishing the connection to {providerName}…</p>
        <p className="text-[13px] text-muted">Checking access and setting up what to bring in. This takes a few seconds.</p>
      </div>
    </div>
  );
}
