import Link from "next/link";
import { redirect } from "next/navigation";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as React from "react";
import { auth } from "@/lib/one";

/**
 * Terms of Service and Privacy policy belong to whoever runs this server, not to One. One ships no legal text.
 * The server operator supplies their own, per document, in one of two ways (see selfhost/one.env.example):
 *   - ONE_TERMS_URL / ONE_PRIVACY_URL: /legal/terms and /legal/privacy redirect to the operator's own pages;
 *   - ONE_LEGAL_DIR: a folder holding terms.md and privacy.md, shown here as plain text (a blank line starts a new
 *     paragraph; a line starting with "# " or "## " is a heading; no other formatting).
 * With neither set, the page says plainly that the operator has not published the document.
 * ONE_TERMS_VERSION (and optionally ONE_TERMS_DATE) label the current version; the version is stored with each
 * sign-up's consent, so change it when people must agree again.
 */
export type LegalDoc = "terms" | "privacy";

export const LEGAL_TITLES: Record<LegalDoc, string> = { terms: "Terms of Service", privacy: "Privacy policy" };
const URL_ENV: Record<LegalDoc, string> = { terms: "ONE_TERMS_URL", privacy: "ONE_PRIVACY_URL" };

type Block = { kind: "h2" | "h3" | "p"; text: string };

/** The operator's text for a document from ONE_LEGAL_DIR, as blocks; null when no file is configured or readable. */
function operatorText(doc: LegalDoc): Block[] | null {
  const dir = (process.env.ONE_LEGAL_DIR || "").trim();
  if (!dir) return null;
  let raw: string;
  try {
    raw = readFileSync(join(dir, `${doc}.md`), "utf8");
  } catch {
    return null;
  }
  const blocks: Block[] = [];
  for (const chunk of raw.replace(/\r\n/g, "\n").split(/\n\s*\n/)) {
    const text = chunk.trim();
    if (!text) continue;
    if (text.startsWith("## ")) blocks.push({ kind: "h3", text: text.slice(3).trim() });
    else if (text.startsWith("# ")) blocks.push({ kind: "h2", text: text.slice(2).trim() });
    else blocks.push({ kind: "p", text: text.replace(/\s*\n\s*/g, " ") });
  }
  return blocks.length ? blocks : null;
}

/** Server-rendered page for one legal document (redirects when the operator points to their own page). */
export function LegalDocument({ doc }: { doc: LegalDoc }) {
  const url = (process.env[URL_ENV[doc]] || "").trim();
  if (/^https?:\/\//i.test(url)) redirect(url);
  const blocks = operatorText(doc);
  const date = (process.env.ONE_TERMS_DATE || "").trim();
  return (
    <LegalPage title={LEGAL_TITLES[doc]} meta={blocks ? `Version ${auth.TERMS_VERSION}${date ? ` · Effective ${date}` : ""}` : null}>
      {blocks ? (
        blocks.map((b, i) =>
          b.kind === "p" ? <p key={i}>{b.text}</p>
          : b.kind === "h2" ? <h2 key={i} className="pt-6 font-display text-xl font-medium text-fg first:pt-0">{b.text}</h2>
          : <h3 key={i} className="pt-4 font-medium text-fg">{b.text}</h3>)
      ) : (
        <div data-testid="legal-placeholder" className="space-y-4">
          <p>The people who run this server have not published their {LEGAL_TITLES[doc].toLowerCase()} here yet.</p>
          <p className="text-muted">
            One is open-source software that anyone can run. Each server is run by its own operator, who is responsible for
            its terms and for how it handles your information. If you run this server, see the legal settings in
            selfhost/one.env.example.
          </p>
        </div>
      )}
    </LegalPage>
  );
}

export function LegalPage({ title, meta, children }: { title: string; meta: string | null; children: React.ReactNode }) {
  return (
    <main className="min-h-dvh bg-bg px-4 py-10 sm:py-14">
      <div className="mx-auto w-full max-w-[760px]">
        <header className="mb-8 flex flex-wrap items-center justify-between gap-3">
          <Link href="/" className="flex min-h-11 items-center gap-2 font-display text-lg font-medium text-fg">
            <span className="grid h-8 w-8 place-items-center rounded-md bg-ink text-ink-fg">1</span> One
          </Link>
          <nav aria-label="Legal" className="flex gap-1 text-sm">
            <Link className="inline-flex min-h-11 items-center rounded-full px-3 text-muted hover:bg-subtle hover:text-fg" href="/legal/terms">Terms</Link>
            <Link className="inline-flex min-h-11 items-center rounded-full px-3 text-muted hover:bg-subtle hover:text-fg" href="/legal/privacy">Privacy</Link>
          </nav>
        </header>
        <article className="rounded-lg bg-surface p-8 shadow-card max-sm:p-5">
          <h1 className="font-display text-3xl font-medium text-fg max-sm:text-2xl">{title}</h1>
          {meta ? <p className="mt-2 text-sm text-muted">{meta}</p> : null}
          <div className="mt-8 space-y-4 text-[15px] leading-[1.7] text-fg">{children}</div>
        </article>
      </div>
    </main>
  );
}
