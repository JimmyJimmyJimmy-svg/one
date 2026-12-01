import type { MetadataRoute } from "next";

export default function robots(): MetadataRoute.Robots {
  if (process.env.ONE_NOINDEX !== "false") return { rules: [{ userAgent: "*", disallow: "/" }] };
  return { rules: [{ userAgent: "*", allow: "/", disallow: ["/w/", "/api/"] }] };
}
