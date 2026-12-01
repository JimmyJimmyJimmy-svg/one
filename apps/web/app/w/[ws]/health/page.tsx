import Link from "next/link";
import { Badge, Button, EmptyState, Icon, PageHeader } from "@one/ui";
import { canSeeHealth, requireActor, workspaceHealth } from "@/lib/one";
import { ScoreValue } from "@/lib/HomeSections";

export const metadata = { title: "Business health" };

// Status as text + icon on a tinted tile (not colour alone); the words are the existing labels.
const STATUS: Record<string, { label: string; tile: string; text: string; icon: string }> = {
  good: { label: "Healthy", tile: "bg-success-soft", text: "text-success", icon: "circle-check" },
  watch: { label: "Watch", tile: "bg-warning-soft", text: "text-warning", icon: "circle-alert" },
  problem: { label: "Worse", tile: "bg-danger-soft", text: "text-danger", icon: "triangle-alert" },
  quiet: { label: "No activity yet", tile: "bg-subtle", text: "text-muted", icon: "circle" },
};

/** "Deals are … (6 moves this week)." -> sentence + the count on its own line (design: was in brackets). */
function splitSentence(s: string): [string, string | null] {
  const m = /^(.*\S) \(([^()]+)\)\.$/.exec(s);
  return m ? [`${m[1]}.`, m[2]!] : [s, null];
}

const th = "h-10 whitespace-nowrap px-4 text-2xs font-semibold text-faint";
const td = "h-14 px-4";

// "+35%" / "−20%"; from double upwards "about 3× a usual week" reads faster than "+197%" (design W4-2 m2).
const trendText = (x: number) => (x >= 1 ? `about ${Math.round((1 + x) * 10) / 10}× a usual week` : `${x >= 0 ? "+" : "−"}${Math.abs(Math.round(x * 100))}% vs a usual week`);
const ago = (iso: string) => {
  const d = Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);
  return d <= 0 ? "today" : d === 1 ? "1 day" : `${d} days`;
};

/** Admin-only Business health (Output / Coordination / Leaks + the biggest bottleneck, drillable). */
export default async function HealthPage({ params, searchParams }: { params: Promise<{ ws: string }>; searchParams: Promise<{ fresh?: string }> }) {
  const { ws } = await params;
  const actor = await requireActor(ws);
  if (!canSeeHealth(actor)) {
    return (
      <div className="max-w-4xl">
        <PageHeader title="Business health" />
        <EmptyState icon="lock" title="Only admins can see business health" description="Ask a workspace admin if you need these numbers." />
      </div>
    );
  }
  const h = await workspaceHealth(actor.workspace, { fresh: (await searchParams).fresh === "1" });
  // "Lower is better" for the Coordination and Leaks trends.
  const better = (key: string, t: number) => (key === "output" ? t >= 0 : t <= 0);
  const quietWeek = h.byType.every((t) => t.output + t.coordination + t.lost + t.stalled === 0);
  // "Went in circles" first (KNOWN_UX W4-2 m4): presentation only, same rows.
  const byType = [...h.byType].sort((x, y) => y.coordination - x.coordination);
  const [sentence, aside] = h.enoughData && h.bottleneck ? splitSentence(h.bottleneck.sentence) : ["", null];
  // w-full + min-w-0: the shell wrapper is a flex column and mx-auto would size this to its content, so a wide table
  // pushed the whole page past the right edge at 390 (W6 K1). Now wide content scrolls inside its own box.
  return (
    <div className="mx-auto w-full min-w-0 max-w-[1120px]">
      <PageHeader
        title="Business health"
        description="How work moved this week compared with your usual week (the 4 weeks before)."
        actions={<Button href={`/w/${ws}/health?fresh=1`} variant="secondary" icon="refresh-cw" className="max-sm:!flex-none">Refresh</Button>}
      />

      {!h.sources.length && !h.failed.length ? (
        <EmptyState icon="activity" title="No activity to show yet" description="As deals, invoices, campaigns and tasks move through their stages in your apps, this page shows how work is flowing and where it gets stuck." />
      ) : (
        <div className="flex flex-col gap-6">
          <section aria-labelledby="bn-h" data-testid="health-bottleneck" className="flex min-w-0 flex-col gap-4 rounded-lg bg-surface p-5 shadow-card @lg/main:p-7">
            <h2 id="bn-h" className={`m-0 font-sans text-xs font-semibold tracking-normal ${h.enoughData && h.bottleneck ? "text-danger" : "text-muted"}`}>Biggest bottleneck right now</h2>
            <p className="-mt-2 break-words font-display text-[22px] font-medium leading-[1.18] tracking-[-0.025em] text-fg @lg/main:text-[30px]">
              {!h.enoughData ? "Not enough activity yet to judge. Scores appear as work moves through your apps." : h.bottleneck ? sentence : "None: work is moving normally."}
            </p>
            {aside ? <p className="-mt-1 text-sm text-muted">{aside}</p> : null}
            {h.bottleneck ? (
              <section id="causing" aria-labelledby="causing-h" data-testid="health-causing" className="flex scroll-mt-4 flex-col gap-3">
                <h3 id="causing-h" className="m-0 font-sans text-sm font-medium tracking-normal text-muted">What is causing it</h3>
                {h.drill.length === 0 ? (
                  <p className="text-sm text-muted">No single records stand out.</p>
                ) : (
                  <>
                  {/* Phone and compact main: one card per record instead of a sideways-scrolling table (design W4-2 m6). */}
                  <ul className="divide-y divide-border rounded-[16px] bg-surface ring-1 ring-border @md/main:hidden">
                    {h.drill.map((d) => (
                      <li key={`${d.recordType}/${d.recordId}`} className="px-4 py-3 text-sm">
                        {d.href ? <Link href={d.href} className="font-semibold text-fg hover:text-accent">{d.title}</Link> : <span className="font-semibold">{d.title}</span>}
                        {d.path ? <span className="mt-0.5 block text-muted">This week: {d.path}</span> : null}
                        <span className="mt-0.5 block text-muted">{d.typeLabel} · {d.state ?? "Closed"} · {d.owner ?? "Unassigned"}{d.since ? ` · ${ago(d.since)} there` : ""}</span>
                      </li>
                    ))}
                  </ul>
                  <div className="hidden overflow-x-auto rounded-[16px] ring-1 ring-border @md/main:block">
                    <table className="w-full text-sm">
                      <thead className="text-left">
                        <tr><th scope="col" className={th}>Record</th><th scope="col" className={th}>Type</th><th scope="col" className={th}>Now in</th><th scope="col" className={th}>Owner</th><th scope="col" className={th}>There for</th></tr>
                      </thead>
                      <tbody className="divide-y divide-border border-t border-border tabular-nums">
                        {h.drill.map((d) => (
                          <tr key={`${d.recordType}/${d.recordId}`}>
                            <td className={`${td} py-2`}>
                              {d.href ? <Link href={d.href} className="font-semibold text-fg hover:text-accent">{d.title}</Link> : <span className="font-semibold">{d.title}</span>}
                              {d.path ? <span className="mt-0.5 block text-xs text-muted">This week: {d.path}</span> : null}
                            </td>
                            <td className={`${td} text-fg`}>{d.typeLabel}</td>
                            <td className={td}>{d.state ? <Badge>{d.state}</Badge> : <span className="text-muted">Closed</span>}</td>
                            <td className={`${td} text-fg`}>{d.owner ?? <span className="text-muted">Unassigned</span>}</td>
                            <td className={`${td} text-muted`}>{d.since ? ago(d.since) : "—"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  </>
                )}
              </section>
            ) : null}
          </section>

          <div className="grid gap-4 @lg/main:grid-cols-3">
            {h.cards.map((c) => {
              const s = STATUS[c.status]!;
              return (
                <div key={c.key} data-testid={`health-${c.key}`} className="flex min-w-0 flex-col gap-3">
                  <div className={`flex flex-col gap-2 rounded-lg p-[18px] ${s.tile}`}>
                    {/* Status word + icon top-right in every tile (same place on all three). */}
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="m-0 min-w-0 font-sans text-sm font-semibold tracking-normal text-fg">{c.label}</h3>
                      <span className={`inline-flex shrink-0 items-center gap-1.5 text-2xs font-semibold ${s.text}`}><Icon name={s.icon} size={14} />{s.label}</span>
                    </div>
                    <p className="m-0">
                      <ScoreValue v={c.valueText} size="text-[26px] @lg/main:text-[28px]" />
                    </p>
                    <p className="m-0 text-xs">
                      {c.trend === null ? <span className="text-muted">No earlier weeks to compare yet</span> : (
                        <span className={`font-semibold ${better(c.key, c.trend) ? "text-success" : "text-danger"}`}>{trendText(c.trend)}</span>
                      )}
                    </p>
                  </div>
                  {/* The explanation is shown, not hover-only (KNOWN_UX W4-2 m5). */}
                  <p className="m-0 px-1 text-xs text-muted">{c.explain}</p>
                </div>
              );
            })}
          </div>

          <section aria-labelledby="bytype-h" className="overflow-hidden rounded-lg bg-surface shadow-card">
            <h2 id="bytype-h" className="m-0 px-4 pb-2 pt-5 font-display text-xl font-medium text-fg @lg/main:px-5">By record type this week</h2>
            {quietWeek ? (
              <div className="p-2"><EmptyState icon="activity" title="No activity to show yet" description="As deals, invoices, campaigns and tasks move through their stages in your apps, this page shows how work is flowing and where it gets stuck." /></div>
            ) : (
              <>
              {/* Phone and compact-narrow main: one card per record type (P-Health), the same figures and column words. */}
              <ul className="flex flex-col gap-2 px-3 pb-3 pt-1 @md/main:hidden">
                {byType.map((t) => (
                  <li key={t.recordType} className="rounded-[16px] px-4 py-3 ring-1 ring-border">
                    <p className="m-0 text-sm font-semibold text-fg">{t.label}</p>
                    <dl className="m-0 mt-2 grid grid-cols-4 gap-2 tabular-nums">
                      {([["Steps forward", t.output, false], ["Going in circles", t.coordination, t.coordination >= 10], ["Lost", t.lost, false], ["Stalled", t.stalled, false]] as const).map(([k, v, hot]) => (
                        <div key={k} className="flex min-w-0 flex-col-reverse">
                          <dt className="text-2xs text-muted">{k}</dt>
                          <dd className={`m-0 font-display text-xl font-medium leading-tight ${hot ? "text-danger" : "text-fg"}`}>{v}</dd>
                        </div>
                      ))}
                    </dl>
                  </li>
                ))}
              </ul>
              <div className="hidden overflow-x-auto @md/main:block">
                <table className="w-full text-sm">
                  <thead className="text-left">
                    <tr><th scope="col" className={`${th} max-sm:px-2.5`}>Records</th><th scope="col" className={`${th} text-right max-sm:px-2.5`}>Steps forward</th><th scope="col" aria-sort="descending" className={`${th} text-right text-fg max-sm:px-2.5`}><span className="inline-flex items-center gap-1">Going in circles<Icon name="arrow-down" size={12} /></span></th><th scope="col" className={`${th} text-right max-sm:px-2.5`}>Lost</th><th scope="col" className={`${th} text-right max-sm:px-2.5`}>Stalled</th></tr>
                  </thead>
                  <tbody className="divide-y divide-border border-t border-border tabular-nums">
                    {byType.map((t) => (
                      <tr key={t.recordType}>
                        <td className={`${td} font-medium max-sm:px-2.5`}>{t.label}</td>
                        <td className={`${td} text-right max-sm:px-2.5`}>{t.output}</td>
                        <td className={`${td} text-right max-sm:px-2.5 ${t.coordination >= 10 ? "font-semibold text-danger" : ""}`}>{t.coordination}</td>
                        <td className={`${td} text-right max-sm:px-2.5`}>{t.lost}</td>
                        <td className={`${td} text-right max-sm:px-2.5`}>{t.stalled}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              </>
            )}
          </section>

          <p className="px-1 text-xs text-muted">
            Updated {new Date(h.computedAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}.
            {h.missing.length ? ` ${h.missing.map((m) => m.name).join(", ")} ${h.missing.length === 1 ? "does" : "do"} not report here yet.` : ""}
            {h.failed.length ? ` Couldn't read ${h.failed.join(", ")} this time.` : ""}
          </p>
        </div>
      )}
    </div>
  );
}
