import type { Metadata, Viewport } from "next";
import "./globals.css";

const noindex = process.env.ONE_NOINDEX !== "false";

export const metadata: Metadata = {
  title: { default: "One", template: "%s · One" },
  description: "Run sales, operations, marketing and team chat in one workspace.",
  robots: noindex ? { index: false, follow: false, nocache: true } : undefined,
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: [{ media: "(prefers-color-scheme: dark)", color: "#101214" }, { color: "#E9ECEF" }] };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <link rel="preload" href="/fonts/one-sans-var.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />
      </head>
      <body className="min-h-dvh font-sans text-sm">{children}</body>
    </html>
  );
}
