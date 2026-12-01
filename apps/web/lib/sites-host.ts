/**
 * Hosted marketing sites render only on ONE_SITES_HOST. The next.config redirects match
 * the literal path; this check runs in the page and API handlers on the decoded path, so an encoded segment
 * (/p/<ws>/marketing/%73/...) cannot render a hosted site on the app origin. Unset ONE_SITES_HOST = off (dev, staging).
 */
export function hostedSiteOnWrongHost(moduleId: string, firstSegment: string | undefined, host: string | null): boolean {
  const sites = (process.env.ONE_SITES_HOST || "").toLowerCase();
  if (!sites || moduleId !== "marketing" || firstSegment === undefined) return false;
  let seg = firstSegment;
  try { seg = decodeURIComponent(seg); } catch { /* keep raw */ }
  return seg.toLowerCase() === "s" && (host ?? "").toLowerCase() !== sites;
}
