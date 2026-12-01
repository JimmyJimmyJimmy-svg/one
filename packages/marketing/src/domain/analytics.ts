/**
 * First-party analytics: cookieless visitor hash, UTM parsing, daily rollups and the metric values that
 * hypotheses are measured against. No IP or user agent is ever stored, only the daily-salted hash.
 */
import { createHash } from "node:crypto";

export type EventKind = "pageview" | "form_submit" | "email_open" | "email_click" | "unsubscribe";

export interface AnalyticsEvent {
  kind: EventKind;
  occurredAt: string;
  visitorHash?: string | null;
  siteId?: string | null;
  pageId?: string | null;
  campaignId?: string | null;
  sendId?: string | null;
  messageId?: string | null;
}

export type ScopeType = "site" | "page" | "campaign" | "send";

export interface DailyStat {
  day: string; // YYYY-MM-DD (UTC)
  scopeType: ScopeType;
  scopeId: string;
  visits: number;
  uniqueVisitors: number;
  submissions: number;
  /** Distinct messages opened (not raw open events: one person re-opening counts once). */
  opens: number;
  /** Distinct messages clicked. */
  clicks: number;
  unsubscribes: number;
  /** Messages delivered (for rates); filled from message rows, not events. */
  delivered: number;
}

export const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"] as const;
export type Utm = Partial<Record<(typeof UTM_KEYS)[number], string>>;

/** Daily-rotating cookieless visitor id. The salt is a server secret that changes every UTC day. */
export function visitorHash(dailySalt: string, ip: string, userAgent: string, siteId: string): string {
  return createHash("sha256").update(`${dailySalt}|${ip}|${userAgent}|${siteId}`).digest("hex").slice(0, 32);
}

/** Derive the salt for a day from a long-lived secret, so no salt table is needed. */
export function dailySalt(secret: string, at: Date): string {
  return createHash("sha256").update(`${secret}|${at.toISOString().slice(0, 10)}`).digest("hex");
}

/** UTM values from a URL or query string; values trimmed, lowercased and capped. */
export function parseUtm(urlOrQuery: unknown): Utm {
  if (typeof urlOrQuery !== "string" || urlOrQuery.length > 8000) return {};
  let params: URLSearchParams;
  try {
    // Absolute URL, site-relative path with a query, or a bare query string.
    params = /^[a-z][a-z0-9+.-]*:\/\//i.test(urlOrQuery)
      ? new URL(urlOrQuery).searchParams
      : new URLSearchParams((urlOrQuery.includes("?") ? urlOrQuery.slice(urlOrQuery.indexOf("?") + 1) : urlOrQuery).split("#")[0]);
  } catch {
    return {};
  }
  const out: Utm = {};
  for (const k of UTM_KEYS) {
    const v = params.get(k)?.trim().toLowerCase().slice(0, 120);
    if (v) out[k] = v;
  }
  return out;
}

/** Append UTM parameters to a link (keeps existing ones the author set explicitly). */
export function withUtm(href: string, utm: Utm): string {
  try {
    const url = new URL(href);
    for (const [k, v] of Object.entries(utm)) if (v && !url.searchParams.has(k)) url.searchParams.set(k, v);
    return url.toString();
  } catch {
    return href;
  }
}

/** Common bot user agents; their pageviews are not counted. */
export function isLikelyBot(userAgent: string | null | undefined): boolean {
  if (!userAgent) return true;
  return /bot|crawl|spider|slurp|preview|monitor|curl|wget|python-requests|headless|lighthouse/i.test(userAgent);
}

const dayOf = (iso: string): string | null => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : new Date(t).toISOString().slice(0, 10);
};

/**
 * Roll raw events into per-day, per-scope counts. One event contributes to every scope it names
 * (its page, site, campaign and send). Unique visitors are counted per day per scope; opens and clicks count
 * distinct messages per day per scope (events without a message id count individually). Events with an
 * unreadable timestamp are skipped. A message opened on two different days counts on each day; rates over a
 * period use distinct counts from the message rows when exactness matters (see metricValue note).
 */
export function rollup(events: AnalyticsEvent[], delivered: Array<{ day: string; sendId: string; campaignId?: string | null; count: number }> = []): DailyStat[] {
  const stats = new Map<string, DailyStat & { _v: Set<string>; _o: Set<string>; _c: Set<string> }>();
  const get = (day: string, scopeType: ScopeType, scopeId: string) => {
    const key = `${day}|${scopeType}|${scopeId}`;
    let s = stats.get(key);
    if (!s) {
      s = { day, scopeType, scopeId, visits: 0, uniqueVisitors: 0, submissions: 0, opens: 0, clicks: 0, unsubscribes: 0, delivered: 0, _v: new Set(), _o: new Set(), _c: new Set() };
      stats.set(key, s);
    }
    return s;
  };
  let anon = 0;
  for (const ev of events) {
    const day = dayOf(ev.occurredAt);
    if (!day) continue;
    const msgKey = ev.messageId ?? `anon:${anon++}`;
    const scopes: Array<[ScopeType, string | null | undefined]> = [
      ["site", ev.siteId], ["page", ev.pageId], ["campaign", ev.campaignId], ["send", ev.sendId],
    ];
    for (const [type, id] of scopes) {
      if (!id) continue;
      const s = get(day, type, id);
      switch (ev.kind) {
        case "pageview":
          s.visits++;
          if (ev.visitorHash) s._v.add(ev.visitorHash);
          break;
        case "form_submit": s.submissions++; break;
        case "email_open": s._o.add(msgKey); break;
        case "email_click": s._c.add(msgKey); break;
        case "unsubscribe": s.unsubscribes++; break;
      }
    }
  }
  for (const d of delivered) {
    get(d.day, "send", d.sendId).delivered += d.count;
    if (d.campaignId) get(d.day, "campaign", d.campaignId).delivered += d.count;
  }
  return [...stats.values()]
    .map(({ _v, _o, _c, ...s }) => ({ ...s, uniqueVisitors: _v.size, opens: _o.size, clicks: _c.size }))
    .sort((a, b) => a.day.localeCompare(b.day) || a.scopeType.localeCompare(b.scopeType) || a.scopeId.localeCompare(b.scopeId));
}

export type MetricKey =
  | "visits" | "unique_visitors" | "submissions" | "form_conversion_rate"
  | "email_open_rate" | "email_click_rate" | "unsubscribe_rate" | "leads" | "deals_won" | "custom";

export interface Totals {
  visits: number; uniqueVisitors: number; submissions: number; opens: number; clicks: number; unsubscribes: number; delivered: number;
}

/**
 * Totals over one scope type. The scope type is required: every event is rolled into each scope it names,
 * so summing across scope types would count the same visit or open several times.
 */
export function sumStats(stats: DailyStat[], filter: { scopeType: ScopeType; scopeIds?: string[]; from?: string; to?: string }): Totals {
  const t: Totals = { visits: 0, uniqueVisitors: 0, submissions: 0, opens: 0, clicks: 0, unsubscribes: 0, delivered: 0 };
  for (const s of stats) {
    if (s.scopeType !== filter.scopeType) continue;
    if (filter.scopeIds && !filter.scopeIds.includes(s.scopeId)) continue;
    if (filter.from && s.day < filter.from) continue;
    if (filter.to && s.day > filter.to) continue;
    t.visits += s.visits; t.uniqueVisitors += s.uniqueVisitors; t.submissions += s.submissions;
    t.opens += s.opens; t.clicks += s.clicks; t.unsubscribes += s.unsubscribes; t.delivered += s.delivered;
  }
  return t;
}

/** Percentage with 2 decimals, capped at 100 (a period's distinct-per-day counts can exceed deliveries). */
const pct = (num: number, den: number) => (den > 0 ? Math.min(100, Math.round((num / den) * 10_000) / 100) : null);

/**
 * Value of a metric over totals. Rates are percentages with 2 decimals, or null when the denominator is 0
 * (shown as "not enough data", never as 0%). Unique visitors summed over days over-count people who return
 * on another day; that is stated in the UI as "daily unique visitors".
 */
export function metricValue(key: MetricKey, t: Totals, external?: { leads?: number; dealsWon?: number; custom?: number }): number | null {
  switch (key) {
    case "visits": return t.visits;
    case "unique_visitors": return t.uniqueVisitors;
    case "submissions": return t.submissions;
    case "form_conversion_rate": return pct(t.submissions, t.uniqueVisitors || t.visits);
    case "email_open_rate": return pct(t.opens, t.delivered);
    case "email_click_rate": return pct(t.clicks, t.delivered);
    case "unsubscribe_rate": return pct(t.unsubscribes, t.delivered);
    case "leads": return external?.leads ?? t.submissions;
    case "deals_won": return external?.dealsWon ?? null;
    case "custom": return external?.custom ?? null;
  }
}

/** Metrics where a lower number is the goal. */
export const LOWER_IS_BETTER: ReadonlySet<MetricKey> = new Set(["unsubscribe_rate"]);
