/**
 * Public email routes (no sign-in). Every link carries a signed token minted in server/engine.ts:
 *   publicPage "u/<token>"   unsubscribe page (scope "unsub"): one button, then "You're unsubscribed"
 *   publicApi  "u/<token>"   POST: the page's button (form) or RFC 8058 one-click (List-Unsubscribe=One-Click)
 *   publicApi  "o/<token>"   open pixel (scope "open"), always answers with a 1x1 gif
 *   publicApi  "c/<token>"   click redirect (scope "click"): only to an http(s) link stored on that message
 * Tokens are verified BEFORE ctx.elevate(); a bad token never touches the database.
 */
import type { CSSProperties, ReactNode } from "react";
import type { ModuleContext, Sql } from "@one/contract";
import { recordEvent } from "../shared/data.ts";
import { clientIp, flatBody, json } from "../shared/http.ts";
import { PIXEL_GIF, clickTarget, isOneClickBody } from "./lib/util.ts";
import { applyPersonConsent } from "./server/audience.ts";
import { apiHref, clickHref } from "./server/engine.ts";

type Params = Record<string, string | string[] | undefined>;

interface MsgLite { id: string; contact_id: string | null; send_id: string | null; campaign_id: string | null; links: string[]; opened_at: Date | null; first_click_at: Date | null }

const msgToken = (ctx: ModuleContext, token: string | undefined, scope: string): string | null => {
  if (!token || token.length > 2000) return null;
  const p = ctx.tokens.verify<{ m?: string; l?: number; test?: number }>(token, scope);
  return p && typeof p.m === "string" ? p.m : null;
};

async function loadMessage(sql: Sql, id: string): Promise<MsgLite | null> {
  const [m] = await sql<MsgLite>`select id, contact_id, send_id, campaign_id, links, opened_at, first_click_at from one_marketing.messages where id = ${id}`;
  return m ?? null;
}

/* ───────── unsubscribe ───────── */

const box: CSSProperties = { maxWidth: 460, margin: "64px auto", padding: "32px 24px", fontFamily: "system-ui, -apple-system, Segoe UI, sans-serif", color: "#1f2328", lineHeight: 1.5 };
const btn: CSSProperties = { minHeight: 44, padding: "10px 20px", fontSize: 16, fontWeight: 600, borderRadius: 8, border: 0, background: "#1f2328", color: "#fff", cursor: "pointer" };

function Shell({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <main style={box}>
      <meta name="robots" content="noindex" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <title>{title}</title>
      <h1 style={{ fontSize: 24, margin: "0 0 12px" }}>{title}</h1>
      {children}
    </main>
  );
}

/** Path-only form of an absolute public link: the page posts back to whichever host served it. */
const pathOf = (absolute: string) => { const u = new URL(absolute); return u.pathname + u.search; };

const mask = (email: string) => {
  const [user, domain] = email.split("@");
  if (!user || !domain) return email;
  return `${user.slice(0, 2)}${"•".repeat(Math.max(1, Math.min(6, user.length - 2)))}@${domain}`;
};

export async function unsubscribePage(ctx: ModuleContext, params: string[], sp: Params) {
  const [token, ...rest] = params;
  const raw = token && !rest.length ? ctx.tokens.verify<{ m?: string; test?: number }>(token, "unsub") : null;
  if (!raw) return <Shell title="This link has expired"><p>It may be old or incomplete. Use the unsubscribe link in a recent email, or reply to the email and ask.</p></Shell>;
  const biz = await ctx.business();
  if (raw.test) return <Shell title="This was a test email"><p>Nothing changed: test emails only show what the real link does.</p></Shell>;
  if (typeof raw.m !== "string") return <Shell title="This link has expired" />;
  const sys = await ctx.elevate("verified unsubscribe token");
  const info = await sys.db.tx(async (sql) => {
    const [r] = await sql<{ email: string; consent: string }>`
      select c.email, c.consent from one_marketing.messages m join one_marketing.contacts c on c.id = m.contact_id where m.id = ${raw.m}`;
    return r ?? null;
  });
  const done = info && info.consent !== "subscribed" && info.consent !== "pending";
  if (!info || done) {
    return (
      <Shell title="You're unsubscribed">
        <p>You won't get marketing emails from {biz.name} any more. It can take a few minutes for emails already on their way.</p>
      </Shell>
    );
  }
  return (
    <Shell title={`Unsubscribe from ${biz.name}?`}>
      <p style={{ margin: "0 0 20px" }}>We'll stop sending marketing emails to <strong>{mask(info.email)}</strong>.</p>
      <form method="post" action={pathOf(apiHref(ctx, "u", token!))}>
        <input type="hidden" name="confirm" value="1" />
        <button type="submit" style={btn}>Unsubscribe</button>
      </form>
    </Shell>
  );
}

/** Record the opt-out for the message's contact. Idempotent; returns false only for a bad token. */
async function unsubscribeByToken(ctx: ModuleContext, token: string | undefined, source: string): Promise<boolean> {
  const p = token && token.length <= 2000 ? ctx.tokens.verify<{ m?: string; test?: number }>(token, "unsub") : null;
  if (!p) return false;
  if (p.test || typeof p.m !== "string") return true;
  const messageId = p.m;
  const sys = await ctx.elevate("verified unsubscribe token");
  await sys.db.tx(async (sql) => {
    const m = await loadMessage(sql, messageId);
    if (!m?.contact_id) return; // erased contact: nothing left to unsubscribe
    await applyPersonConsent(sql, sys, m.contact_id, { type: "unsubscribe" }, { source, origin: "person", messageId: m.id, sendId: m.send_id, campaignId: m.campaign_id });
  });
  return true;
}

export async function unsubscribeApi(req: Request, ctx: ModuleContext, params: string[]): Promise<Response> {
  if (req.method !== "POST") return json({ error: "Use POST." }, 405);
  const [token, ...rest] = params;
  if (rest.length) return json({ error: "Not found" }, 404);
  if (!(await ctx.rateLimit(`u:${clientIp(req)}`, 30, 600))) return json({ error: "Too many requests. Try again in a few minutes." }, 429);
  const form = await flatBody(req);
  const oneClick = isOneClickBody(form);
  const ok = await unsubscribeByToken(ctx, token, oneClick ? "one_click" : "link");
  if (oneClick) return ok ? new Response("Unsubscribed", { status: 200, headers: { "content-type": "text/plain" } }) : json({ error: "This link has expired." }, 400);
  const page = pathOf(ctx.publicHref("u", token ?? "x"));
  return new Response(null, { status: 303, headers: { location: ok ? `${page}?done=1` : page, "cache-control": "no-store" } });
}

/* ───────── open + click tracking ───────── */

const gif = () => new Response(PIXEL_GIF, { status: 200, headers: { "content-type": "image/gif", "cache-control": "no-store, max-age=0", "content-length": String(PIXEL_GIF.length) } });

/** Count an open (or a click) once per message for analytics; counters keep the raw totals. */
async function engage(ctx: ModuleContext, messageId: string, kind: "open" | "click", linkIndex?: number): Promise<string | null> {
  const sys = await ctx.elevate(`verified email ${kind} token`);
  return sys.db.tx(async (sql) => {
    const m = await loadMessage(sql, messageId);
    if (!m) return null;
    const url = kind === "click" ? clickTarget(m.links, linkIndex) : null;
    if (kind === "click" && !url) return null;
    const firstOpen = !m.opened_at;
    const firstClick = kind === "click" && !m.first_click_at;
    if (kind === "open") {
      await sql`update one_marketing.messages set opened_at = coalesce(opened_at, now()), open_count = open_count + 1 where id = ${m.id}`;
    } else {
      // A click proves the email was opened even when images were blocked.
      await sql`update one_marketing.messages set opened_at = coalesce(opened_at, now()), first_click_at = coalesce(first_click_at, now()),
        click_count = click_count + 1 where id = ${m.id}`;
    }
    if (m.contact_id) await sql`update one_marketing.contacts set last_engaged_at = now() where id = ${m.contact_id}`;
    const base = { sendId: m.send_id, messageId: m.id, campaignId: m.campaign_id, contactId: m.contact_id };
    if (firstOpen) await recordEvent(sql, sys, { kind: "email_open", ...base });
    if (firstClick) await recordEvent(sql, sys, { kind: "email_click", ...base, path: url });
    if ((kind === "open" && firstOpen) || firstClick) {
      const [c] = m.contact_id ? await sql<{ email: string; crm_contact_id: string | null }>`select email, crm_contact_id from one_marketing.contacts where id = ${m.contact_id}` : [];
      if (c) await sys.events.publish("marketing.email.engaged", { kind, contactId: m.contact_id!, email: c.email, crmContactId: c.crm_contact_id, campaignId: m.campaign_id, url });
    }
    return url ?? "ok";
  });
}

/** Resolve a click target without counting it (rate-limited message). */
async function clickUrlOnly(ctx: ModuleContext, messageId: string, linkIndex?: number): Promise<string | null> {
  const sys = await ctx.elevate("verified email click token");
  return sys.db.tx(async (sql) => { const m = await loadMessage(sql, messageId); return m ? clickTarget(m.links, linkIndex) : null; });
}

export async function openPixel(req: Request, ctx: ModuleContext, params: string[]): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") return json({ error: "Use GET." }, 405);
  const id = params.length === 1 ? msgToken(ctx, params[0], "open") : null;
  if (id && req.method === "GET" && (await ctx.rateLimit(`o:${id}`, 50, 3600))) await engage(ctx, id, "open");
  return gif();
}

export async function clickRedirect(req: Request, ctx: ModuleContext, params: string[]): Promise<Response> {
  if (req.method !== "GET") return json({ error: "Use GET." }, 405);
  const token = params.length === 1 ? params[0] : undefined;
  // links in emails sent before the move point at /c/ on the app origin. With a sites host set, the app
  // origin only hands them over to the sites host (same token); it never redirects to the email's target itself.
  const sites = (process.env.ONE_SITES_HOST || "").trim().toLowerCase();
  if (sites && token && (req.headers.get("host") ?? "").toLowerCase() !== sites) {
    return new Response(null, { status: 302, headers: { location: clickHref(ctx, token), "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }
  const p = token && token.length <= 2000 ? ctx.tokens.verify<{ m?: string; l?: number }>(token, "click") : null;
  if (!p || typeof p.m !== "string") return new Response("This link has expired.", { status: 404, headers: { "content-type": "text/plain" } });
  // Per-address cap stops scripted hammering; a real reader never gets near it.
  if (!(await ctx.rateLimit(`c:${clientIp(req)}`, 60, 60))) return new Response("Too many requests. Try again in a minute.", { status: 429, headers: { "content-type": "text/plain", "retry-after": "60" } });
  // Per-message cap on counting: past it the link still works, it just stops adding to the stats.
  const count = await ctx.rateLimit(`cm:${p.m}`, 50, 3600);
  const url = count ? await engage(ctx, p.m, "click", p.l) : await clickUrlOnly(ctx, p.m, p.l);
  if (!url) return new Response("This link is no longer available.", { status: 404, headers: { "content-type": "text/plain" } });
  return new Response(null, { status: 302, headers: { location: url, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}
