/**
 * Marketing card on the workspace Home (core C9 wall 2026-11-28 17:56Z, checker 9 MAJOR 6): three figures with
 * links, same shape as the CRM card. ONE statement (W3 speed rule), next to the workspace time zone.
 */
import type { ModulePageProps } from "@one/contract";
import { Icon } from "@one/ui";
import Link from "next/link";
import { PERM } from "./shared/types.ts";
import { timeZoneOf } from "./plan/service.ts";

export async function HomeWidget({ ctx }: ModulePageProps) {
  if (!ctx.can(PERM.view)) return null;
  const [tz, [r]] = await Promise.all([
    timeZoneOf(ctx),
    ctx.db.tx((sql) => sql<{ sent_7d: number; next_id: string | null; next_name: string | null; next_at: string | null; active_n: number; draft_n: number }>`select
      (select count(*)::int from one_marketing.messages where status in ('sent','delivered','bounced') and sent_at >= now() - interval '7 days') as sent_7d,
      n.id as next_id, n.name as next_name, to_char(n.scheduled_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as next_at,
      (select count(*)::int from one_marketing.campaigns where status = 'active') as active_n,
      (select count(*)::int from one_marketing.campaigns where status = 'draft') as draft_n
      from (select 1) one left join lateral (select id, name, scheduled_at from one_marketing.email_sends
        where status = 'scheduled' and scheduled_at is not null order by scheduled_at limit 1) n on true`),
  ]);
  const sent = r?.sent_7d ?? 0, active = r?.active_n ?? 0, draft = r?.draft_n ?? 0;
  const when = r?.next_at ? new Date(r.next_at).toLocaleString("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : null;
  const items = [
    { href: ctx.href("email"), icon: "mail", label: "Emails sent", value: String(sent), sub: "Last 7 days" },
    { href: r?.next_id ? ctx.href("email", "broadcasts", r.next_id) : ctx.href("email", "broadcasts"), icon: "calendar", label: "Next email",
      value: when ?? "None scheduled", sub: r?.next_name ?? "Schedule one in Email" },
    { href: ctx.href("campaigns"), icon: "send", label: "Campaigns running", value: String(active), sub: draft ? `${draft} in draft` : "None in draft" },
  ];
  return (
    <ul className="grid grid-cols-2 gap-x-4 gap-y-4" data-testid="marketing-home">
      {[items[0]!, items[2]!, items[1]!].map((i) => {
        // Daylight: two figures side by side, the next-email line under them (DOM order = visual order; same links).
        const next = i === items[1];
        return (
        <li key={i.label} className={next ? "col-span-2 min-w-0" : "min-w-0"}>
          <Link href={i.href} className="group flex min-h-11 min-w-0 flex-col gap-1 rounded-md focus-visible:outline-offset-2">
            <span className="flex min-w-0 items-start gap-1.5 text-[13px] leading-snug text-muted group-hover:text-fg"><Icon name={i.icon} size={14} className="mt-0.5 shrink-0" /><span className="min-w-0 break-words">{i.label}</span></span>
            <span className={next ? "block break-words text-sm font-semibold leading-snug tabular-nums text-fg" : "block break-words font-display text-[26px] font-medium leading-[30px] tracking-[-0.03em] tabular-nums text-fg"}>{i.value}</span>
            <span className="block break-words text-[13px] leading-snug text-faint">{i.sub}</span>
          </Link>
        </li>
        );
      })}
    </ul>
  );
}
