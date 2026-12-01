import { notFound } from "next/navigation";
import { Badge, Card } from "@one/ui";
import { channels } from "@/lib/one";
import { PayButtons } from "./PayButtons";

export const dynamic = "force-dynamic";
export const metadata = { title: "Payment (test mode)", robots: { index: false, follow: false } };

const money = (cents: string, currency: string) => {
  try { return new Intl.NumberFormat("en", { style: "currency", currency }).format(Number(cents) / 100); }
  catch { return `${(Number(cents) / 100).toFixed(2)} ${currency}`; }
};

/** Hosted test payment page for links from ctx.integrations.payments.createPaymentLink (no real charge). */
export default async function TestPayPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const link = await channels.paymentLink(id);
  if (!link) notFound();
  const done = link.status !== "open";
  return (
    <main className="flex min-h-dvh items-center justify-center bg-bg px-4 py-12">
      <div className="w-full max-w-[440px] space-y-4">
        <p role="note" className="rounded-md bg-warning-soft px-3 py-2 text-sm text-warning">
          Test mode: no card is charged and no money moves.
        </p>
        <Card>
          <div className="space-y-4">
            <div>
              <p className="text-muted">{link.workspace_name}</p>
              <h1 className="mt-1 font-display text-2xl font-medium text-fg">{money(link.amount_cents, link.currency)}</h1>
              <p className="mt-1 break-words">{link.description}</p>
              <p className="mt-1 text-sm text-faint">Reference {link.reference}</p>
            </div>
            {done ? (
              <p role="status" className="flex items-center gap-2">
                Status: <Badge tone={link.status === "succeeded" ? "success" : link.status === "failed" ? "danger" : "neutral"}>{link.status === "succeeded" ? "Paid" : link.status === "failed" ? "Declined" : "Refunded"}</Badge>
              </p>
            ) : (
              <PayButtons id={link.id} />
            )}
          </div>
        </Card>
      </div>
    </main>
  );
}
