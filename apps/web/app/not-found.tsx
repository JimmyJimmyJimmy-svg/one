import { Button, Icon } from "@one/ui";

export const metadata = { title: "Not found" };

// Daylight State-Not-found: centred surface card, 64 px subtle icon circle, display <h1>, primary "Go to Home".
export default function NotFound() {
  return (
    <main className="mx-auto w-full max-w-[640px] px-4 py-16 sm:py-24">
      <div className="flex flex-col items-center gap-3 rounded-lg bg-surface px-6 py-16 text-center shadow-card sm:py-20">
        <span className="grid h-16 w-16 place-items-center rounded-full bg-subtle text-muted"><Icon name="search" size={26} /></span>
        <h1 className="font-display text-2xl font-medium tracking-[-0.025em] text-fg sm:text-3xl">We couldn&apos;t find that page</h1>
        <p className="max-w-[460px] text-base text-muted">The link may be old or incomplete.</p>
        <div className="mt-2 flex flex-wrap justify-center gap-2">
          <Button href="/" icon="home">Go to Home</Button>
        </div>
      </div>
    </main>
  );
}
