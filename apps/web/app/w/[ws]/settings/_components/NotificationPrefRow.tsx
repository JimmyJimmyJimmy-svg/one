"use client";
import { useState, useTransition } from "react";
import { Button, Switch, toast } from "@one/ui";
import { setNotificationEmailAction, resetNotificationPrefAction } from "@/app/settings-actions";

export function NotificationPrefRow({ slug, kind, label, app, email, custom }: { slug: string; kind: string; label: string; app: string; email: boolean; custom: boolean }) {
  const [on, setOn] = useState(email);
  const [pending, start] = useTransition();
  return (
    <li className="flex flex-col gap-3 py-3 @sm/main:flex-row @sm/main:items-center @sm/main:justify-between">
      <div className="min-w-0">
        <p className="break-words">{label}</p>
        <p className="text-xs text-faint">{app}{custom ? " · Changed by you" : ""}</p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2">
        <span className="text-xs text-muted">In app: always on</span>
        <Switch
          label={`Email ${on ? "on" : "off"}`}
          checked={on}
          disabled={pending}
          onChange={(v) => {
            setOn(v);
            start(async () => {
              const r = await setNotificationEmailAction(slug, kind, v);
              if (r?.error) { setOn(!v); toast(r.error, { tone: "danger" }); } else if (r?.ok) toast(r.ok, { tone: "success" });
            });
          }}
        />
        {custom ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={pending}
            aria-label={`Reset ${label} to default`}
            onClick={() =>
              start(async () => {
                const r = await resetNotificationPrefAction(slug, kind);
                if (r?.error) toast(r.error, { tone: "danger" }); else if (r?.ok) toast(r.ok, { tone: "success" });
              })
            }
          >
            Reset to default
          </Button>
        ) : null}
      </div>
    </li>
  );
}
