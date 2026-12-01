import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { headers } from "next/headers";
import { hostedSiteOnWrongHost } from "@/lib/sites-host";
import { getModule, publicModuleContext } from "@/lib/one";

type Params = { ws: string; module: string; path?: string[] };
type Search = Record<string, string | string[] | undefined>;
/** Decoded path segments, or null for a malformed escape (-> 404, not 500). */
const decodePath = (path?: string[]) => { try { return (path ?? []).map(decodeURIComponent); } catch { return null; } };

/** Module-supplied <title>/<meta> (contract v1 publicPageMetadata), server-rendered for crawlers and link previews. */
export async function generateMetadata({ params, searchParams }: { params: Promise<Params>; searchParams: Promise<Search> }): Promise<Metadata> {
  const p = await params;
  const mod = getModule(p.module);
  if (!mod?.publicPage || !mod.publicPageMetadata) return {};
  const ctx = await publicModuleContext(p.ws, mod.id);
  if (!ctx) return {};
  const path = decodePath(p.path);
  if (!path) return {};
  const m = await mod.publicPageMetadata({ ctx, path, searchParams: await searchParams }).catch(() => null);
  if (!m) return {};
  const noindex = process.env.ONE_NOINDEX !== "false"; // same switch as the root layout: staging is never indexed
  const out: Metadata = {};
  if (m.title) out.title = { absolute: m.title };
  if (m.description) out.description = m.description;
  if (m.canonical) out.alternates = { canonical: m.canonical };
  if (m.title || m.description || m.ogImage) out.openGraph = { ...(m.title ? { title: m.title } : {}), ...(m.description ? { description: m.description } : {}), ...(m.ogImage ? { images: [m.ogImage] } : {}) };
  if (noindex) out.robots = { index: false, follow: false, nocache: true };
  else if (m.robots) out.robots = m.robots;
  return out;
}

/** Public module pages (no sign-in, no app shell): invoices to pay, unsubscribe, lead forms, hosted sites. */
export default async function PublicPage({ params, searchParams }: { params: Promise<Params>; searchParams: Promise<Search> }) {
  const p = await params;
  const mod = getModule(p.module);
  if (!mod?.publicPage) notFound();
  const ctx = await publicModuleContext(p.ws, mod.id);
  if (!ctx) notFound();
  const path = decodePath(p.path);
  if (!path) notFound();
  if (hostedSiteOnWrongHost(mod.id, path[0], (await headers()).get("host"))) notFound();
  return <>{await mod.publicPage({ ctx, path, searchParams: await searchParams })}</>;
}
