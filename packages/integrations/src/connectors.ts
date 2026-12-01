/**
 * T1 connector registry: how each provider authenticates (vault secret keys, OAuth endpoints, allowed hosts), which
 * client to use, which record kinds it streams and where each kind lands in One by default.
 * Default destinations (agreed with CRM, Marketing and ERP): people and companies -> crm.*,
 * subscriber lists -> marketing.contact, accounting -> erp.* (import order follows ERP's dependsOn).
 */
import type { ConnectionAuthKind, ConnectionSummary, OAuthBeginInput, RecordFieldValue, RecordRef } from "@one/contract";
import type { ClientFactory, NeutralKind, ProviderAuth } from "./providers/types.ts";
import { stripeClientFactory } from "./providers/stripe/client.ts";
import { twilioClientFactory } from "./providers/twilio/client.ts";
import { googleClientFactory } from "./providers/google/client.ts";
import { createQuickBooksClient, QBO_PRODUCTION_BASE, QBO_SANDBOX_BASE } from "./providers/quickbooks/client.ts";
import { createXeroClient } from "./providers/xero/client.ts";
import { createWaveClient } from "./providers/wave/client.ts";

/** defaultOptions: import options preset when the stream is created, kept only if the destination declares them. */
export interface StreamDefault {
  kind: NeutralKind; recordRef: RecordRef | null; label: string; defaultOptions?: Record<string, RecordFieldValue>;
  /** OAuth scopes only this stream needs. Asked for only while the stream has a destination (check A2 N2: never ask
   * for data One does not bring in). */
  scopes?: string[];
}

/** Scopes to ask for: the connector's base scopes + those of streams that have a destination. */
export const streamScopes = (base: string[], streams: readonly StreamDefault[]) =>
  [...new Set([...base, ...streams.filter((x) => x.recordRef).flatMap((x) => x.scopes ?? [])])];

// Calendar events and Gmail land as meetings and emails on the contacts among their people (crm.activity,
// shaped by sync/activity.ts). Gmail is metadata only (subject, people, time; a preview only if Google returns one).
const GOOGLE_STREAMS: StreamDefault[] = [
  { kind: "contact", recordRef: "crm.contact", label: "Contacts", scopes: ["https://www.googleapis.com/auth/contacts.readonly"] },
  { kind: "event", recordRef: "crm.activity", label: "Calendar meetings", scopes: ["https://www.googleapis.com/auth/calendar.readonly"] },
  { kind: "message", recordRef: "crm.activity", label: "Emails", scopes: ["https://www.googleapis.com/auth/gmail.metadata"] },
];
/** Streams of a connector that bring something in (catalogue promises follow these). */
export const GOOGLE_LIVE_KINDS = GOOGLE_STREAMS.filter((x) => x.recordRef).map((x) => x.kind);

export interface ConnectorDef {
  provider: string;
  authKind: ConnectionAuthKind;
  factory: ClientFactory;
  /** Names of vault secret keys the connect form collects (api_key / basic) or the token exchange stores (oauth2). */
  secretKeys: string[];
  allowedHosts: string[];
  /** Streams in import order (references before the records that use them). */
  streams: StreamDefault[];
  oauth?: Omit<OAuthBeginInput, "label" | "app" | "returnTo" | "connectionId" | "provider" | "allowedHosts">;
  /** ProviderAuth with vault placeholders; core substitutes them inside ctx.connections.fetch (header values only). */
  auth(conn: Pick<ConnectionSummary, "meta">): ProviderAuth;
  /** Base URL override from connection meta (QuickBooks sandbox companies live on another host). */
  baseUrl?(conn: Pick<ConnectionSummary, "meta">): string | undefined;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const S = (k: string) => `{{secret.${k}}}`;

export const CONNECTORS: Record<string, ConnectorDef> = {
  stripe: {
    provider: "stripe", authKind: "api_key", factory: stripeClientFactory, secretKeys: ["api_key"], allowedHosts: ["api.stripe.com"],
    streams: [
      { kind: "product", recordRef: "erp.item", label: "Products" },
      { kind: "customer", recordRef: "erp.customer", label: "Customers" },
      { kind: "invoice", recordRef: "erp.invoice", label: "Invoices" },
      { kind: "payment", recordRef: "erp.payment", label: "Payments" },
      { kind: "subscription", recordRef: null, label: "Subscriptions" },
    ],
    auth: (c) => ({ kind: "api_key", apiKey: S("api_key"), ...(str(c.meta.connected_account) ? { accountId: str(c.meta.connected_account) } : {}) }),
  },
  twilio: {
    provider: "twilio", authKind: "basic", factory: twilioClientFactory, secretKeys: ["account_sid", "auth_token"], allowedHosts: ["api.twilio.com"],
    streams: [{ kind: "message", recordRef: null, label: "Text messages" }, { kind: "call", recordRef: null, label: "Calls" }],
    // The Account SID is not secret (it is in every URL); meta.account_sid lets the client build paths.
    auth: (c) => ({ kind: "basic", username: str(c.meta.account_sid) ?? S("account_sid"), password: S("auth_token") }),
  },
  google: {
    provider: "google", authKind: "oauth2", factory: googleClientFactory, secretKeys: ["access_token", "refresh_token"],
    allowedHosts: ["people.googleapis.com", "www.googleapis.com", "gmail.googleapis.com"],
    streams: GOOGLE_STREAMS,
    oauth: {
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth", tokenUrl: "https://oauth2.googleapis.com/token", tokenAuth: "body",
      scopes: streamScopes(["openid", "email"], GOOGLE_STREAMS),
      extraParams: { access_type: "offline", prompt: "consent" }, // no include_granted_scopes: a token carries only what this connection asks (check A3 n18)
    },
    auth: () => ({ kind: "oauth2", accessToken: S("access_token") }),
  },
  quickbooks: {
    provider: "quickbooks", authKind: "oauth2", factory: createQuickBooksClient, secretKeys: ["access_token", "refresh_token"],
    allowedHosts: ["quickbooks.api.intuit.com", "sandbox-quickbooks.api.intuit.com"],
    streams: [
      { kind: "account", recordRef: "erp.account", label: "Chart of accounts" },
      { kind: "tax_rate", recordRef: "erp.tax_rate", label: "Tax rates" },
      { kind: "customer", recordRef: "erp.customer", label: "Customers" },
      { kind: "vendor", recordRef: "erp.supplier", label: "Vendors" },
      { kind: "product", recordRef: "erp.item", label: "Products and services" },
      { kind: "invoice", recordRef: "erp.invoice", label: "Invoices" },
      { kind: "bill", recordRef: "erp.bill", label: "Bills" },
      { kind: "payment", recordRef: "erp.payment", label: "Payments" },
    ],
    oauth: {
      authorizeUrl: "https://appcenter.intuit.com/connect/oauth2", tokenUrl: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer", tokenAuth: "basic",
      scopes: ["com.intuit.quickbooks.accounting"], keepCallbackParams: ["realmId"],
    },
    auth: (c) => ({ kind: "oauth2", accessToken: S("access_token"), ...(str(c.meta.realmId) ? { realmId: str(c.meta.realmId) } : {}) }),
    baseUrl: (c) => (c.meta.sandbox === true ? QBO_SANDBOX_BASE : QBO_PRODUCTION_BASE),
  },
  xero: {
    provider: "xero", authKind: "oauth2", factory: createXeroClient, secretKeys: ["access_token", "refresh_token"], allowedHosts: ["api.xero.com"],
    streams: [
      { kind: "account", recordRef: "erp.account", label: "Chart of accounts" },
      { kind: "tax_rate", recordRef: "erp.tax_rate", label: "Tax rates" },
      { kind: "customer", recordRef: "erp.customer", label: "Customers" },
      { kind: "vendor", recordRef: "erp.supplier", label: "Suppliers" },
      { kind: "product", recordRef: "erp.item", label: "Products and services (items)" },
      { kind: "invoice", recordRef: "erp.invoice", label: "Invoices" },
      { kind: "bill", recordRef: "erp.bill", label: "Bills" },
      { kind: "payment", recordRef: "erp.payment", label: "Payments" },
    ],
    oauth: {
      authorizeUrl: "https://login.xero.com/identity/connect/authorize", tokenUrl: "https://identity.xero.com/connect/token", tokenAuth: "basic",
      scopes: ["openid", "profile", "email", "offline_access", "accounting.contacts.read", "accounting.transactions.read", "accounting.settings.read"],
    },
    // tenantId is chosen after the redirect (GET https://api.xero.com/connections) and stored in meta.
    auth: (c) => ({ kind: "oauth2", accessToken: S("access_token"), ...(str(c.meta.tenantId) ? { tenantId: str(c.meta.tenantId) } : {}) }),
  },
  wave: {
    provider: "wave", authKind: "oauth2", factory: createWaveClient, secretKeys: ["access_token", "refresh_token"], allowedHosts: ["gql.waveapps.com"],
    streams: [
      { kind: "account", recordRef: "erp.account", label: "Chart of accounts" },
      { kind: "tax_rate", recordRef: "erp.tax_rate", label: "Sales taxes" },
      { kind: "customer", recordRef: "erp.customer", label: "Customers" },
      { kind: "product", recordRef: "erp.item", label: "Products and services" },
      // Wave has no payment stream: without this, invoices paid in Wave would stay open in One.
      { kind: "invoice", recordRef: "erp.invoice", label: "Invoices", defaultOptions: { paid_documents: "mark_paid" } },
    ],
    oauth: {
      authorizeUrl: "https://api.waveapps.com/oauth2/authorize/", tokenUrl: "https://api.waveapps.com/oauth2/token/", tokenAuth: "body",
      scopes: ["business:read", "customer:read", "product:read", "invoice:read", "account:read", "sales_tax:read"],
    },
    auth: (c) => ({ kind: "oauth2", accessToken: S("access_token"), ...(str(c.meta.businessId) ? { businessId: str(c.meta.businessId) } : {}) }),
  },
};

/**
 * Wrap core's ctx.connections.fetch as the HttpFn provider clients expect. Clients that compute Basic auth
 * themselves (Twilio) base64-encode placeholder text; this turns that back into core's {{basic(k1,k2)}} form so the
 * secret is only ever substituted inside core.
 */
export function vaultHttp(fetchVia: (request: Request) => Promise<Response>) {
  return async (req: Request): Promise<Response> => {
    const auth = req.headers.get("authorization");
    if (auth?.startsWith("Basic ")) {
      let decoded = "";
      try { decoded = atob(auth.slice(6)); } catch { /* not base64: leave as is */ }
      const m = /^(?:\{\{secret\.([a-z0-9_]+)\}\}|([^:{}]+)):\{\{secret\.([a-z0-9_]+)\}\}$/.exec(decoded);
      if (m) {
        const headers = new Headers(req.headers);
        // A non-secret username (Twilio Account SID) is stored in meta and also kept as a secret key of the same name.
        headers.set("authorization", `Basic {{basic(${m[1] ?? "account_sid"},${m[3]})}}`);
        req = new Request(req, { headers });
      }
    }
    return fetchVia(req);
  };
}

/** Stripe keys carry their mode in the prefix; read it from the plaintext key at connect time (never stored in meta as the key). */
export function stripeKeyMeta(key: string): { sandbox: boolean; restricted: boolean } | null {
  const m = /^(sk|rk)_(test|live)_[A-Za-z0-9]{10,}$/.exec(key.trim());
  return m ? { sandbox: m[2] === "test", restricted: m[1] === "rk" } : null;
}

/** Twilio Account SIDs: AC + 32 hex. */
export const isTwilioAccountSid = (s: string) => /^AC[0-9a-f]{32}$/.test(s.trim());
