import type { NextConfig } from "next";
import path from "node:path";

const noindex = process.env.ONE_NOINDEX !== "false"; // preview default: never indexed (set ONE_NOINDEX=false in production)

// Per-module dev caches: ONE_DIST_DIR=.next-erp keeps parallel dev servers from sharing one .next.
// Only ".next" or ".next-<name>" is accepted; production builds always use the default.
const distDir = process.env.ONE_DIST_DIR ?? ".next";
if (!/^\.next(-[a-z0-9-]+)?$/.test(distDir)) throw new Error(`ONE_DIST_DIR must be ".next" or ".next-<name>", got "${distDir}"`);

// Dev-only module isolation: ONE_STUB_MODULES=crm,marketing replaces those packages with an empty stub so another
// module's work in progress can't break your dev server (and compiles are smaller). Refused outside `next dev`.
const MODULE_IDS = ["crm", "erp", "marketing", "messaging", "integrations"];
const stubbed = (process.env.ONE_STUB_MODULES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
for (const m of stubbed) if (!MODULE_IDS.includes(m)) throw new Error(`ONE_STUB_MODULES: unknown module "${m}"`);
if (stubbed.length && process.env.NODE_ENV === "production") throw new Error("ONE_STUB_MODULES is for next dev only");

const nextConfig: NextConfig = {
  devIndicators: false, // module screenshots stay representative
  distDir,
  transpilePackages: ["@one/contract", "@one/core", "@one/ui", "@one/crm", "@one/erp", "@one/marketing", "@one/messaging", "@one/integrations"],
  outputFileTracingRoot: path.join(__dirname, "../.."),
  poweredByHeader: false,
  // ONE_COMPRESS=false behind a proxy that compresses itself (some tunnels do): origin gzip buffers SSE until the window ends.
  compress: process.env.ONE_COMPRESS !== "false",
  images: { unoptimized: true }, // no image optimizer endpoint (it would fetch local paths; nothing uses next/image)
  typescript: { tsconfigPath: "tsconfig.json" },
  eslint: { ignoreDuringBuilds: true },
  webpack(config) {
    for (const m of stubbed) config.resolve.alias[`@one/${m}$`] = path.join(__dirname, "lib/stub-module.ts");
    // The stub set changes module resolution: key the persistent cache on it, or a cache built with another set is reused.
    if (config.cache && typeof config.cache === "object" && config.cache.type === "filesystem")
      config.cache.version = `${config.cache.version ?? ""}|stub:${stubbed.join(",") || "none"}`;
    // Opt-in for long local e2e runs on the shared box (watchdog kills dev servers over 3.5 GB): no in-memory build cache.
    if (process.env.ONE_DEV_LOWMEM === "1") config.cache = false;
    return config;
  },
  // User-built hosted sites must not share the app's origin, or a published page can pose as the One sign-in on the
  // real app domain. ONE_SITES_HOST (for example sites.example.com, served by the same deployment) serves only
  // hosted sites; the app host sends site URLs there, and the sites host sends everything
  // else back to the app. Session cookies are __Host- (host-only), so the sites host never sees them. Unset = off.
  async redirects() {
    const sites = process.env.ONE_SITES_HOST;
    const appUrl = process.env.ONE_APP_URL;
    if (!sites || !appUrl) return [];
    const appHost = new URL(appUrl).host;
    return [
      { source: "/p/:ws/marketing/s/:path*", has: [{ type: "host", value: appHost }], destination: `https://${sites}/p/:ws/marketing/s/:path*`, permanent: false },
      { source: "/api/public/:ws/marketing/s/:path*", has: [{ type: "host", value: appHost }], destination: `https://${sites}/api/public/:ws/marketing/s/:path*`, permanent: false },
      { source: "/:path((?!p/[^/]+/marketing/s/|api/public/[^/]+/marketing/s/|_next/|favicon|icon|robots\\.txt).*)", has: [{ type: "host", value: sites }], destination: `${appUrl.replace(/\/$/, "")}/:path`, permanent: false },
    ];
  },
  async headers() {
    const base = [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "X-Frame-Options", value: "DENY" },
      // HTTPS only from the first visit on; production is always served over HTTPS.
      ...(process.env.NODE_ENV === "production" ? [{ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" }] : []),
    ];
    if (noindex) base.push({ key: "X-Robots-Tag", value: "noindex, nofollow, noarchive" });
    return [{ source: "/:path*", headers: base }];
  },
};
export default nextConfig;
