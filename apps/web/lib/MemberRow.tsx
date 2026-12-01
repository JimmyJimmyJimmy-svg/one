"use client";
import { useTransition } from "react";
import { Avatar, Badge, Button, Select, toast } from "@one/ui";
import { removeMemberAction, setRoleAction } from "@/app/actions";

export function MemberRow({ slug, m, roles, canManage, isSelf }: {
  slug: string;
  m: { id: string; name: string; email: string | null; kind: "user" | "agent"; roleId: string; system?: boolean };
  roles: { id: string; name: string }[];
  canManage: boolean;
  isSelf: boolean;
}) {
  const [pending, start] = useTransition();
  const run = (p: Promise<{ error?: string; ok?: string } | undefined>) => start(async () => { const r = await p; if (r?.error) toast(r.error, { tone: "danger" }); else if (r?.ok) toast(r.ok, { tone: "success" }); });
  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-3">
      <Avatar name={m.name} agent={m.kind === "agent"} />
      {/* Phone: name + email take the row and wrap; role + remove drop below. */}
      <div className="min-w-0 flex-1 basis-[calc(100%-3.5rem)] @sm/main:basis-0">
        <p className="break-words font-medium @sm/main:truncate">{m.name} {isSelf ? <span className="text-faint">(you)</span> : null} {m.kind === "agent" ? <Badge tone="accent">AI agent</Badge> : null}</p>
        <p className="break-words text-muted @sm/main:truncate">{m.kind === "agent" ? (m.system ? "Runs your automations" : "AI teammate") : m.email ?? "Email hidden for your role"}</p>
      </div>
      {canManage ? (
        <div className="flex items-center gap-2 ml-[3.25rem] @sm/main:ml-0">
          <Select aria-label={`Role for ${m.name}`} defaultValue={m.roleId} disabled={pending} options={roles.map((r) => ({ value: r.id, label: r.name }))}
            onChange={(e) => run(setRoleAction(slug, m.id, e.target.value))} />
          <Button variant="ghost" size="sm" icon="trash-2" className="max-lg:h-11 max-lg:w-11" aria-label={`Remove ${m.name}`} disabled={pending}
            onClick={() => { if (confirm(`Remove ${m.name} from the workspace?`)) run(removeMemberAction(slug, m.id)); }} />
        </div>
      ) : <Badge>{roles.find((r) => r.id === m.roleId)?.name ?? (m.roleId.charAt(0).toUpperCase() + m.roleId.slice(1))}</Badge>}
    </li>
  );
}
