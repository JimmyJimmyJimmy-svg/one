import Link from "next/link";

/** Terms + Privacy links under the sign-in card. */
export function LegalLinks() {
  return (
    <nav aria-label="Legal" className="mt-4 flex justify-center gap-2 text-[13px] text-muted">
      <Link className="inline-flex min-h-11 items-center px-2 hover:text-fg hover:underline" href="/legal/terms">Terms</Link>
      <span aria-hidden="true" className="inline-flex items-center">·</span>
      <Link className="inline-flex min-h-11 items-center px-2 hover:text-fg hover:underline" href="/legal/privacy">Privacy</Link>
    </nav>
  );
}
