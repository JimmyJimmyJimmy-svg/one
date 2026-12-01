/**
 * review[?connection=<id>]: differences between One and a connected tool, grouped by record. For each field the
 * person keeps One's value or takes the new one. Values stack on phones.
 */
import { Button, Card, EmptyState, PageHeader } from "@one/ui";
import Link from "next/link";
import { connectionDetail, listConflicts, listConnections, P, type ConflictView } from "../../server/service.ts";
import { ActionButton } from "../kit.tsx";
import type { IntPageProps } from "../props.ts";
import { Ago, Value } from "./bits.tsx";
import { isId, sp } from "./parts.tsx";
import { reviewTitle } from "./wording.ts";

export async function ReviewPage({ ctx, base, ws, searchParams }: IntPageProps) {
  const filter = sp(searchParams.connection);
  const connectionId = isId(filter) ? filter : undefined;
  const [conflicts, connections] = await Promise.all([listConflicts(ctx, connectionId ? { connectionId } : {}), listConnections(ctx)]);
  const canManage = ctx.can(P.manage);

  const groups = new Map<string, ConflictView[]>();
  for (const c of conflicts) {
    const k = `${c.recordRef}:${c.recordId}`;
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }
  const source = connectionId ? conflicts[0]?.source : undefined;
  // Design B m5: the suggested (filled) button follows the list's own rule for changes made in both places.
  const policy = new Map<string, "keep_one" | "take_incoming">();
  for (const cid of new Set(conflicts.map((c) => c.connectionId).filter((x): x is string => !!x))) {
    try { for (const s of (await connectionDetail(ctx, cid)).streams) if (s.recordRef) policy.set(`${cid}:${s.recordRef}`, s.conflictPolicy); } catch { /* gone: default below */ }
  }
  const policyOf = (c: ConflictView) => (c.connectionId ? policy.get(`${c.connectionId}:${c.recordRef}`) : undefined) ?? "keep_one";
  const toolName = (src: string) => src.replace(/\s*\(.*\)$/, "");

  return (
    <div className="flex w-full flex-col gap-3.5 @lg/main:gap-6">
      <PageHeader title="Needs review" breadcrumbs={[{ label: "Integrations", href: base }, { label: "Needs review" }]}
        description="When a record holds a different value in One than in a connected tool, choose which value to keep." />

      {connectionId ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[16px] bg-subtle py-2 pl-4 pr-2 text-sm">
          <span className="text-muted">Showing differences from {source ?? "one connection"} only.</span>
          <Button size="sm" variant="ghost" href={`${base}/review`}>Show all</Button>
        </div>
      ) : null}

      {conflicts.length === 0 && connections.length === 0 ? (
        <EmptyState icon="link" title="Nothing connected yet"
          description="Once you connect a tool, any record that changed in both places shows up here for you to settle."
          action={<Button href={base}>Connect a tool</Button>} />
      ) : conflicts.length === 0 ? (
        <EmptyState icon="circle-check" title="Nothing to review"
          description="Your connected tools agree with One. Any differences will be listed here for you to settle."
          action={<Button variant="secondary" href={base}>See connected tools</Button>} />
      ) : (
        <>
          <p className="text-sm text-muted">{conflicts.length} difference{conflicts.length === 1 ? "" : "s"} in {groups.size} record{groups.size === 1 ? "" : "s"}.{!canManage ? " Only an admin can choose which value to keep." : ""}</p>
          {[...groups.entries()].map(([key, items]) => {
            const first = items[0]!;
            const title = reviewTitle(items);
            return (
              <Card key={key}>
                <div className="flex flex-col gap-4">
                  <div>
                    <h2 className="font-display text-xl font-medium text-fg">
                      {first.recordHref ? (
                        <Link href={first.recordHref} className="rounded-sm text-fg underline-offset-2 hover:text-accent hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">{title}</Link>
                      ) : title}
                      {title !== first.recordLabel && !title.startsWith(`${first.recordLabel} `) ? <span className="ml-2 align-middle font-sans text-2xs font-semibold tracking-normal text-faint">{first.recordLabel}</span> : null}
                    </h2>
                    <p className="mt-1 text-[13px] text-faint">From {first.source} · <Ago iso={first.createdAt} /></p>
                  </div>
                  <ul className="flex flex-col gap-4">
                    {items.map((c) => {
                      const from = toolName(c.source);
                      const keep = <ActionButton key="k" ws={ws} path={`conflicts/${c.id}`} body={{ choice: "keep_one" }} variant={policyOf(c) === "keep_one" ? "primary" : "secondary"} size="md" success="Kept the value in One.">Keep the value in One</ActionButton>;
                      const take = <ActionButton key="t" ws={ws} path={`conflicts/${c.id}`} body={{ choice: "take_incoming" }} variant={policyOf(c) === "take_incoming" ? "primary" : "secondary"} size="md" success={`Updated with the value from ${from}.`}>Use the value from {from}</ActionButton>;
                      return (
                      <li key={c.id} className="flex flex-col gap-2.5 border-t border-border pt-4 first:border-t-0 first:pt-0">
                        <p className="text-sm font-semibold text-fg">{c.fieldLabel}</p>
                        <div className="grid grid-cols-1 gap-2 @sm/main:grid-cols-2">
                          <div className="min-w-0 rounded-[16px] bg-subtle px-4 py-3">
                            <p className="text-2xs font-semibold text-faint">In One</p>
                            <p className="mt-0.5 break-words text-sm text-fg"><Value v={c.one} /></p>
                          </div>
                          <div className="min-w-0 rounded-[16px] bg-accent-soft px-4 py-3">
                            <p className="text-2xs font-semibold text-muted">From {c.source}</p>
                            <p className="mt-0.5 break-words text-sm text-fg"><Value v={c.incoming} /></p>
                          </div>
                        </div>
                        {canManage ? (
                          <div className="flex flex-col gap-2 @sm/main:flex-row @sm/main:justify-end">
                            {/* The suggested choice sits last (rightmost on wide screens, bottom on phones). */}
                            {policyOf(c) === "keep_one" ? [take, keep] : [keep, take]}
                          </div>
                        ) : null}
                      </li>
                      );
                    })}
                  </ul>
                </div>
              </Card>
            );
          })}
        </>
      )}
    </div>
  );
}
