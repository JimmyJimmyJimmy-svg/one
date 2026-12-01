"use client";
import { useActionState, useState } from "react";
import { Button, Field, Icon, Input } from "@one/ui";
import { createWorkspaceAction } from "@/app/actions";

const slugify = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);

export function OnboardingForm({ modules }: { modules: { id: string; name: string; description: string; icon: string }[] }) {
  const [state, action, pending] = useActionState(createWorkspaceAction, undefined);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [touched, setTouched] = useState(false);
  return (
    <form action={action} className="mt-6 space-y-5">
      <Field label="Business name" htmlFor="ws-name">
        <Input id="ws-name" name="name" required autoFocus value={name} onChange={(e) => { setName(e.target.value); if (!touched) setSlug(slugify(e.target.value)); }} />
      </Field>
      <Field label="Address" htmlFor="ws-slug" hint={`Your workspace link: /w/${slug || "your-business"}`}>
        <Input id="ws-slug" name="slug" value={slug} onChange={(e) => { setTouched(true); setSlug(slugify(e.target.value)); }} />
      </Field>
      <fieldset>
        <legend className="mb-2 font-medium">Apps</legend>
        <div className="space-y-2">
          {modules.map((m) => (
            <label key={m.id} className="flex cursor-pointer items-start gap-3 rounded-[16px] bg-subtle p-3 hover:bg-subtle/70">
              <input type="checkbox" name={`module_${m.id}`} defaultChecked className="mt-1 h-4 w-4 shrink-0 accent-[rgb(var(--one-accent))]" />
              <span className="mt-0.5 grid h-5 w-5 shrink-0 place-items-center text-muted"><Icon name={m.icon} size={18} /></span>
              <span className="min-w-0">
                <span className="block font-medium">{m.name}</span>
                <span className="block text-muted">{m.description}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {state?.error ? <p role="alert" className="text-danger">{state.error}</p> : null}
      <Button type="submit" className="w-full" loading={pending}>Create workspace</Button>
    </form>
  );
}
