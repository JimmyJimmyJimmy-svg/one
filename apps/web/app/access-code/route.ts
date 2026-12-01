import { createHmac, timingSafeEqual } from "node:crypto";
import { headers } from "next/headers";
import { rateLimit, clientIp, safeNext } from "@/lib/one";

export const dynamic = "force-dynamic";

/** Access-code form for the optional access gate (see middleware.ts). 404 when no code is configured. */
// Same value as middleware.ts digest(): HMAC(ONE_SECRET_KEY, "one-access:<version>:<code>").
const digest = (c: string) => createHmac("sha256", process.env.ONE_SECRET_KEY ?? "").update(`one-access:${process.env.ONE_ACCESS_VERSION ?? "1"}:${c}`).digest("hex");

function page(next: string, error?: string) {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Access code · One</title>
<style>body{font:14px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100dvh;background:#fafafa;color:#18181b}form{width:min(360px,calc(100% - 48px));background:#fff;border:1px solid #e4e4e7;border-radius:10px;padding:24px}h1{font-size:18px;margin:0 0 4px}p{margin:0 0 16px;color:#52525b}label{display:block;font-weight:500;margin-bottom:6px}input{box-sizing:border-box;width:100%;height:44px;border:1px solid #d4d4d8;border-radius:6px;padding:0 12px;font-size:16px}button{margin-top:14px;width:100%;height:44px;border:0;border-radius:6px;background:#18181b;color:#fff;font-size:14px;font-weight:500;cursor:pointer}.err{color:#b91c1c;margin:10px 0 0}</style></head>
<body><form method="post"><h1>Staging preview</h1><p>Enter the access code you were given.</p><label for="code">Access code</label><input id="code" name="code" type="password" autocomplete="current-password" required autofocus><input type="hidden" name="next" value="${esc(next)}">${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}<button type="submit">Continue</button></form></body></html>`,
    { status: error ? 401 : 200, headers: { "content-type": "text/html; charset=utf-8", "x-robots-tag": "noindex", "cache-control": "no-store" } },
  );
}

export async function GET(req: Request) {
  if (!process.env.ONE_ACCESS_CODE) return new Response("Not found", { status: 404 });
  return page(safeNext(new URL(req.url).searchParams.get("next")) ?? "/");
}

export async function POST(req: Request) {
  const code = process.env.ONE_ACCESS_CODE;
  if (!code) return new Response("Not found", { status: 404 });
  const form = await req.formData();
  const next = safeNext(String(form.get("next") ?? "")) ?? "/";
  const ip = (await headers()).get("cf-connecting-ip") ?? (await clientIp()) ?? "unknown"; // set by Cloudflare when it is in front
  if (!(await rateLimit(`access-code:${ip}`, 10, 600))) return page(next, "Too many tries. Wait a few minutes.");
  const a = Buffer.from(digest(String(form.get("code") ?? ""))), b = Buffer.from(digest(code));
  if (!timingSafeEqual(a, b)) return page(next, "That code is not right.");
  const res = new Response(null, { status: 303, headers: { location: next } });
  res.headers.append("set-cookie", `one_access=${digest(code)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 86400}`);
  return res;
}
