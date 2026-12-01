import Link from "next/link";
import { Icon } from "@one/ui";

/** Today's AI allowance is used up: agents still look "Active" otherwise while every AI request is refused. */
export function AllowanceNote({ ws }: { ws: string }) {
  return (
    <div role="status" data-testid="ai-used-up" className="flex items-start gap-3 rounded-[16px] bg-warning-soft py-3 pl-4 pr-3 text-sm">
      <Icon name="clock" size={18} className="mt-0.5 shrink-0 text-warning" />
      <p><span className="font-medium text-fg">Today&apos;s AI allowance is used up.</span> <span className="text-muted">AI teammates won&apos;t answer or run automations until it resets at 00:00 UTC.</span> <Link className="font-medium text-accent hover:underline" href={`/w/${ws}/settings/ai`}>AI usage</Link></p>
    </div>
  );
}
