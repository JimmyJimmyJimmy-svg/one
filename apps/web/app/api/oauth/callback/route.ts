import { NextResponse } from "next/server";
import { completeOAuth, currentUser } from "@/lib/one";

/**
 * OAuth2 + PKCE callback for integrations (contract 1.3.0 Connections.beginOAuth). The state is single-use and must be
 * finished by the same signed-in person who started it; tokens go straight into the encrypted vault and the browser
 * returns to the integration page with ?connection=<id> or ?oauth_error=<plain words>.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const user = await currentUser();
  const { redirect } = await completeOAuth(url.searchParams, user?.id ?? null);
  // Behind a tunnel req.url has the internal host: build the redirect from the forwarded host.
  const host = req.headers.get("x-forwarded-host") ?? url.host;
  const proto = req.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
  return NextResponse.redirect(`${proto}://${host}${redirect}`, { status: 303, headers: { "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}
