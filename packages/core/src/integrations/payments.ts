import "server-only";
import type { OneEvents, PaymentsProvider } from "@one/contract";
import { randomBytes } from "node:crypto";
import { sql } from "../db";
import { config } from "../env";
import { eventsFor } from "../services";

/**
 * Test payments adapter (no live charges). createPaymentLink stores a link; /pay/test/<id> lets anyone holding the
 * link complete or decline it, which publishes core.payment.updated to the workspace (the `module` field names the
 * module that created it). A real provider adapter replaces this later behind the same interface.
 */
/**
 * Test payments are deny-by-default on any production build: allowed only with
 * ONE_TEST_PAYMENTS=true (staging sets it) or on a dev server. Checked when a link is made, shown and settled.
 */
export function testPaymentsAllowed(): boolean {
  return process.env.ONE_TEST_PAYMENTS === "true" || process.env.NODE_ENV !== "production";
}

export function testPayments(workspaceId: string, moduleId: string): PaymentsProvider {
  return {
    async createPaymentLink({ amountCents, currency, description, reference, metadata }) {
      // Test links mark invoices paid without money moving: never on a production server unless explicitly allowed.
      if (!testPaymentsAllowed()) throw new Error("Online payments are not set up on this server yet.");
      if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error("amountCents must be a positive integer");
      if (!/^[A-Za-z]{3}$/.test(currency)) throw new Error("currency must be a 3-letter code");
      const id = `pl_test_${randomBytes(15).toString("base64url")}`;
      await sql()`insert into one.payment_links (id, workspace_id, module_id, reference, description, amount_cents, currency, metadata)
        values (${id}, ${workspaceId}, ${moduleId}, ${reference.slice(0, 200)}, ${description.slice(0, 500)}, ${amountCents}, ${currency.toUpperCase()},
          ${sql().json((metadata ?? {}) as never)})`;
      return { url: `${config.appUrl()}/pay/test/${id}`, providerRef: id, live: false };
    },
    async linkStatus(providerRef) {
      if (!/^pl_test_[A-Za-z0-9_-]{10,40}$/.test(providerRef)) return null;
      const [r] = await sql()<{ status: "open" | "succeeded" | "failed" | "refunded" }[]>`
        select status from one.payment_links where id = ${providerRef} and workspace_id = ${workspaceId} and module_id = ${moduleId}`;
      return r?.status ?? null;
    },
  };
}

export type PaymentLink = {
  id: string; workspace_id: string; module_id: string; reference: string; description: string; amount_cents: string;
  currency: string; metadata: Record<string, string>; status: "open" | "succeeded" | "failed" | "refunded"; workspace_name: string;
};

export async function paymentLink(id: string): Promise<PaymentLink | null> {
  if (!testPaymentsAllowed()) return null; // the /pay/test page 404s where test payments are off
  if (!/^pl_test_[A-Za-z0-9_-]{10,40}$/.test(id)) return null;
  const [r] = await sql()<PaymentLink[]>`select p.id, p.workspace_id, p.module_id, p.reference, p.description, p.amount_cents::text, p.currency,
      p.metadata, p.status, w.name as workspace_name
    from one.payment_links p join one.workspaces w on w.id = p.workspace_id where p.id = ${id}`;
  return r ?? null;
}

const ALLOWED: Record<string, PaymentLink["status"][]> = { succeeded: ["open", "failed"], failed: ["open"], refunded: ["succeeded"] };

/** Move a test link to a new status (atomic; no-op if the transition isn't allowed) and publish core.payment.updated. */
export async function settleTestPayment(id: string, status: "succeeded" | "failed" | "refunded"): Promise<{ ok: boolean; status?: string }> {
  if (!testPaymentsAllowed()) return { ok: false };
  const [r] = await sql()<{ workspace_id: string; module_id: string; reference: string; amount_cents: string; currency: string; metadata: Record<string, string> }[]>`
    update one.payment_links set status = ${status}, updated_at = now()
    where id = ${id} and status = any(${ALLOWED[status]!}) returning workspace_id, module_id, reference, amount_cents::text, currency, metadata`;
  if (!r) return { ok: false };
  const payload: OneEvents["core.payment.updated"] = {
    providerRef: id, reference: r.reference, module: r.module_id, status, amountCents: Number(r.amount_cents), currency: r.currency,
    metadata: Object.fromEntries(Object.entries(r.metadata ?? {}).map(([k, v]) => [k, String(v)])),
  };
  await eventsFor(r.workspace_id, "core", null).publish("core.payment.updated", payload);
  return { ok: true, status };
}
