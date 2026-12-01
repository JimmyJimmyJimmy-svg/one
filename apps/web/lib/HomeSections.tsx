import Link from "next/link";
import { Badge, Button, Icon } from "@one/ui";
import { attentionFor, canSeeHealth, healthSupported, workspaceHealthCached, type Actor } from "@/lib/one";

const KIND_ICON: Record<string, string> = {
  meeting: "calendar-days", task: "check-square", mention: "at-sign", message: "message-square",
  approval: "circle-check", invoice: "receipt", deal: "handshake",
};

/* Daylight: the card's large figure comes from the item's existing detail line ("$1,150.00 due", "Maya Kowalski ·
   Trailhead Gear"); nothing is added or reworded. An amount (or a short first part) is shown large, the rest small. */
const AMOUNT = /^([$€£¥]\s?[\d.,]+[KkMm]?|[\d.,]+\s?[A-Z]{3})(?:\s+(.+))?$/;
function splitDetail(detail: string | null | undefined): { big: string | null; rest: string | null; sep: string } {
  if (!detail) return { big: null, rest: null, sep: "" };
  const m = AMOUNT.exec(detail);
  if (m) return { big: m[1]!, rest: m[2] ?? null, sep: " " };
  const [first, ...more] = detail.split(" · ");
  if (first && first.length <= 28 && !/^[“"']/.test(first)) return { big: first, rest: more.length ? more.join(" · ") : null, sep: " · " };
  return { big: null, rest: detail, sep: "" };
}

/** The top 3 things that need this person now, ranked across apps (contract ATTENTION_RANKING v1). */
export async function NeedsAttention({ actor }: { actor: Actor }) {
  const { items, supported } = await attentionFor(actor);
  if (!supported) return null;
  return (
    <section aria-labelledby="attention-h" data-testid="home-attention" className="flex flex-col gap-3">
      <h2 id="attention-h" className="mx-1 font-sans text-sm font-semibold tracking-normal text-muted">Needs your attention</h2>
      {items.length === 0 ? (
        <div className="flex items-center gap-3 rounded-lg bg-surface px-5 py-4 text-sm text-muted shadow-card">
          <Icon name="circle-check" size={18} className="text-success" />
          Nothing needs you right now.
        </div>
      ) : (
        <ol className="grid items-start gap-3 @lg/main:grid-cols-3 @lg/main:gap-4">
          {items.map((i) => {
            const urgent = i.tier <= 2;
            const d = splitDetail(i.detail);
            return (
              <li key={`${i.module}:${i.id}`} data-tier={i.tier} className="flex min-w-0 flex-col gap-4 rounded-lg bg-surface p-5 shadow-card @lg/main:p-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex h-7 min-w-0 items-center gap-2 rounded-full bg-subtle pl-2.5 pr-3 text-xs font-medium text-muted">
                    <Icon name={i.appIcon || KIND_ICON[i.kind] || "circle-alert"} size={14} />
                    <span className="truncate">{i.appName}</span>
                  </span>
                  {i.when ? <Badge tone={urgent ? "danger" : "neutral"}>{i.when}</Badge> : null}
                </div>
                <h3 className="m-0 min-w-0 break-words font-display text-lg font-medium leading-[1.25] tracking-[-0.015em] text-fg @lg/main:text-[21px]">
                  <Link href={i.href} className="rounded-sm text-fg hover:text-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent">{i.title}</Link>
                </h3>
                {d.big || d.rest ? (
                  <p className="m-0 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
                    {d.big ? <span className="min-w-0 break-words font-display text-[26px] font-medium leading-none tracking-[-0.03em] tabular-nums text-fg @lg/main:text-[32px]">{d.big}</span> : null}
                    {d.big && d.rest ? <span className="sr-only">{d.sep}</span> : null}
                    {d.rest ? <span className="min-w-0 break-words text-sm text-muted">{d.rest}</span> : null}
                  </p>
                ) : null}
                <Button href={i.action.href ?? i.href} className="w-full">
                  {i.action.label}
                  <Icon name="arrow-right" size={16} />
                </Button>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

/* Status shown as text + icon on a tinted tile (not by colour alone). Words are the existing labels. */
const STATUS: Record<string, { label: string; tile: string; text: string; icon: string }> = {
  good: { label: "Healthy", tile: "bg-success-soft", text: "text-success", icon: "circle-check" },
  watch: { label: "Watch", tile: "bg-warning-soft", text: "text-warning", icon: "circle-alert" },
  problem: { label: "Worse", tile: "bg-danger-soft", text: "text-danger", icon: "triangle-alert" },
  quiet: { label: "No activity yet", tile: "bg-subtle", text: "text-muted", icon: "circle" },
};

/** "27 steps forward" -> ["27", "steps forward"]; "7 lost · 18 stalled" -> ["7 · 18", "lost · stalled"] (pair: the
 *  original wording is kept for screen readers, see ScoreValue); other text stays whole. Shared with the health page. */
export function splitValue(v: string): { fig: string; unit: string | null; pair: boolean } {
  const m = /^(\d[\d,.]*(?: of \d[\d,.]*)?) (\D+)$/.exec(v);
  if (m) return { fig: m[1]!, unit: m[2]!, pair: false };
  const p = /^(\d[\d,.]*) (\D+?) · (\d[\d,.]*) (\D+)$/.exec(v);
  if (p) return { fig: `${p[1]} · ${p[3]}`, unit: `${p[2]} · ${p[4]}`, pair: true };
  return { fig: v, unit: null, pair: false };
}

/** Score figure: display number + unit line below. A pair is shown as "7 · 18 / lost · stalled" and read as "7 lost · 18 stalled". */
export function ScoreValue({ v, size }: { v: string; size: string }) {
  const { fig, unit, pair } = splitValue(v);
  const big = `block break-words font-display font-medium leading-none tracking-[-0.03em] tabular-nums text-fg ${unit ? size : "text-lg leading-tight"}`;
  const small = "mt-2 block font-sans text-xs font-normal leading-[18px] tracking-normal text-muted";
  if (pair) {
    return (
      <>
        <span className="sr-only">{v}</span>
        <span aria-hidden className={big}>{fig}</span>
        <span aria-hidden className={small}>{unit}</span>
      </>
    );
  }
  return (
    <>
      <span className={big}>{fig}</span>
      {unit ? <span className={small}><span className="sr-only"> </span>{unit}</span> : null}
    </>
  );
}

/** "Deals are … (6 moves this week)." -> sentence + the count on its own line (design: was in brackets). */
function splitSentence(s: string): [string, string | null] {
  const m = /^(.*\S) \(([^()]+)\)\.$/.exec(s);
  return m ? [`${m[1]}.`, m[2]!] : [s, null];
}

const accentSoftLink =
  "inline-flex h-10 items-center justify-center gap-2 whitespace-nowrap rounded-full bg-accent-soft px-[18px] text-sm font-semibold text-accent " +
  "transition-[filter] duration-100 ease-one hover:brightness-95 max-lg:h-11 " +
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

function HealthHeader({ ws }: { ws: string }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
        <h2 id="home-health-h" className="m-0 font-display text-xl font-medium tracking-[-0.01em] text-fg">Business health</h2>
        <span className="text-xs text-faint">This week compared with your usual week</span>
      </div>
      {/* Phone/compact: Details sits top-right; wide: it is a button next to "See what is causing it". */}
      <Link href={`/w/${ws}/health`} className="-my-1 flex shrink-0 items-center gap-1 rounded-full px-2 py-1 text-xs font-semibold text-fg hover:bg-subtle max-lg:min-h-11 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent @lg/main:hidden">
        Details<Icon name="chevron-right" size={14} />
      </Link>
    </div>
  );
}

/** Admin-only summary card; the page has the detail. Cached per workspace (5 min). */
export function HealthSummaryCard({ actor, ws }: { actor: Actor; ws: string }) {
  if (!canSeeHealth(actor) || !healthSupported(actor.workspace)) return null;
  const h = workspaceHealthCached(actor.workspace);
  const shell = "rounded-lg bg-surface p-5 shadow-card @lg/main:p-7";
  const details = <Button href={`/w/${ws}/health`} variant="secondary" className="hidden @lg/main:inline-flex">Details</Button>;
  if (!h) {
    return (
      <section aria-labelledby="home-health-h" className={`${shell} flex flex-col gap-3`}>
        <HealthHeader ws={ws} />
        <p data-testid="home-health" className="text-sm text-muted">This week&apos;s numbers are being prepared. Open Details to see them now.</p>
        <div className="flex">{details}</div>
      </section>
    );
  }
  const [sentence, aside] = h.bottleneck ? splitSentence(h.bottleneck.sentence) : ["", null];
  return (
    <section aria-labelledby="home-health-h" className={shell}>
      <div data-testid="home-health" className="grid gap-5 @lg/main:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] @lg/main:gap-9">
        <div className="flex min-w-0 flex-col gap-3.5">
          <HealthHeader ws={ws} />
          {!h.enoughData ? (
            <p className="text-sm text-muted">Not enough activity yet to judge. Scores appear as work moves through your apps.</p>
          ) : h.bottleneck ? (
            <>
              <p className="mt-1.5 text-xs font-semibold text-danger">Biggest bottleneck right now</p>
              <p className="m-0 break-words font-display text-[22px] font-medium leading-[1.18] tracking-[-0.025em] text-fg @lg/main:text-[28px]">{sentence}</p>
              {aside ? <p className="text-sm text-muted">{aside}</p> : null}
            </>
          ) : (
            <p className="text-sm text-fg">No bottleneck right now: work is moving normally.</p>
          )}
          <div className="mt-auto flex flex-wrap gap-2 pt-2 empty:hidden">
            {h.enoughData && h.bottleneck ? (
              <Link href={`/w/${ws}/health#causing`} className={`${accentSoftLink} w-full @lg/main:w-auto`}>See what is causing it<Icon name="arrow-right" size={16} /></Link>
            ) : null}
            {details}
          </div>
        </div>
        <dl className="m-0 grid gap-3 @lg/main:grid-cols-3">
          {h.cards.map((c) => {
            const s = STATUS[c.status]!;
            return (
              <div key={c.key} className={`flex min-w-0 flex-col gap-2 rounded-[18px] p-[18px] ${s.tile}`} title={c.explain}>
                {/* Status word under the label in every tile (narrow tiles: same place whatever the word length). */}
                <dt className="flex flex-col items-start gap-1">
                  <span className="text-sm font-semibold text-fg">{c.label}</span>
                  <span className={`inline-flex items-center gap-1.5 text-2xs font-semibold ${s.text}`}>
                    <Icon name={s.icon} size={14} />
                    <span className="sr-only">: </span>{s.label}
                  </span>
                </dt>
                <dd className="m-0 mt-1">
                  <ScoreValue v={c.valueText} size="text-[22px] @lg/main:text-[30px]" />
                </dd>
              </div>
            );
          })}
        </dl>
      </div>
    </section>
  );
}
