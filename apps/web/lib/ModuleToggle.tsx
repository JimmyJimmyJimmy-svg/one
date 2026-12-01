"use client";
import { useTransition, useState } from "react";
import { Switch, ConfirmDialog, toast } from "@one/ui";
import { toggleModuleAction } from "@/app/actions";

/** App on/off. Turning off asks first (it hides the app for everyone); turning on is immediate. */
export function ModuleToggle({ slug, moduleId, name, active }: { slug: string; moduleId: string; name: string; active: boolean }) {
  const [on, setOn] = useState(active);
  const [asking, setAsking] = useState(false);
  const [pending, start] = useTransition();
  const apply = (v: boolean) => {
    setOn(v);
    start(async () => {
      const r = await toggleModuleAction(slug, moduleId, v);
      if (r?.error) { setOn(!v); toast(r.error, { tone: "danger" }); } else if (r?.ok) toast(r.ok, { tone: "success" });
    });
  };
  return (
    <>
      {/* No visible text: the row already shows the app name; the switch shows the state. The hidden
          label names the switch for screen readers, which read on/off from aria-checked. */}
      <label className="shrink-0">
        <span className="sr-only">{name}</span>
        <Switch checked={on} disabled={pending} onChange={(v) => (v ? apply(true) : setAsking(true))} />
      </label>
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        title={`Turn off ${name}?`}
        description={`${name} disappears for everyone in this workspace. Its data is kept. New leads, contacts and opt-outs meant for it are held and offered for review when you turn it back on.`}
        confirmLabel="Turn off"
        tone="danger"
        onConfirm={async () => { setAsking(false); apply(false); }}
      />
    </>
  );
}
