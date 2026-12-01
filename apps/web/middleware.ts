import { NextResponse, type NextRequest } from "next/server";
import { isExempt } from "./lib/gate/exempt";

/**
 * Optional access gate for preview servers (e.g. a staging server on a public URL). Active only when ONE_ACCESS_CODE
 * is set; hosts with their own deployment protection can leave it unset. A request passes with the code in a header
 * (x-one-access, or x-vercel-protection-bypass so the same test config works on either) or with the one_access cookie set by
 * /access-code. Routes that authenticate themselves (provider webhooks, inbound, cron, integrations hooks + test hosts)
 * are exempt: lib/gate/exempt.ts.
 */
export const ACCESS_COOKIE = "one_access";

// Cookie value = HMAC(ONE_SECRET_KEY, code + version): rotating the code or ONE_ACCESS_VERSION revokes all cookies.
async function digest(code: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(process.env.ONE_SECRET_KEY ?? ""), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const h = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`one-access:${process.env.ONE_ACCESS_VERSION ?? "1"}:${code}`));
  return Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, "0")).join("");
}
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function middleware(req: NextRequest) {
  const code = process.env.ONE_ACCESS_CODE;
  if (!code) return NextResponse.next();
  const path = req.nextUrl.pathname;
  if (isExempt(path)) return NextResponse.next();
  const want = await digest(code);
  const header = req.headers.get("x-one-access") ?? req.headers.get("x-vercel-protection-bypass");
  if (header && same(await digest(header), want)) {
    const res = NextResponse.next();
    if (req.headers.get("x-vercel-set-bypass-cookie")) res.cookies.set(ACCESS_COOKIE, want, { httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 30 * 86400 });
    return res;
  }
  const cookie = req.cookies.get(ACCESS_COOKIE)?.value;
  if (cookie && same(cookie, want)) return NextResponse.next();
  if (req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html")) {
    // Behind a reverse proxy req.url carries the internal host (e.g. 127.0.0.1:3190): use the forwarded public host.
    const fwd = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "";
    // Next derives nextUrl from the same header, so there is no safe fallback: a malformed host is a bad request.
    if (!/^[a-z0-9.-]+(:\d{1,5})?$/i.test(fwd)) return new NextResponse("Bad request", { status: 400 });
    const host = fwd;
    const proto = req.headers.get("x-forwarded-proto") === "http" ? "http" : "https";
    const to = new URL(`${proto}://${host}/access-code`);
    to.searchParams.set("next", path + req.nextUrl.search);
    return NextResponse.redirect(to, 303);
  }
  return new NextResponse("Access code required", { status: 401, headers: { "x-robots-tag": "noindex" } });
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico|fonts/).*)"] };
