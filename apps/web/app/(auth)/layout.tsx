import { LegalLinks } from "./LegalLinks";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-dvh items-center justify-center bg-bg px-4 py-12">
      <div className="w-full max-w-[440px]">
        <div className="mb-6 flex items-center justify-center gap-2 font-display text-lg font-medium text-fg">
          <span className="grid h-8 w-8 place-items-center rounded-md bg-ink text-ink-fg">1</span> One
        </div>
        <section className="rounded-lg bg-surface p-8 shadow-card max-sm:p-6">{children}</section>
        <LegalLinks />
      </div>
    </main>
  );
}
