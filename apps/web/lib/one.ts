/**
 * The app's single entry to core. Registers every installed module, then re-exports core.
 * All server code in apps/web imports from "@/lib/one" (never "@one/core" directly) so registration always runs.
 */
import "server-only";
import { registerModules } from "@one/core";
import crm from "@one/crm";
import erp from "@one/erp";
import marketing from "@one/marketing";
import messaging from "@one/messaging";
import integrations from "@one/integrations";

// Entries are null only in dev when stubbed with ONE_STUB_MODULES (next.config.ts).
// The Integrations app is registered only with ONE_INTEGRATIONS=1 (off by default).
const w5 = process.env.ONE_INTEGRATIONS === "1" ? [integrations] : [];
registerModules([crm, erp, marketing, messaging, ...w5].filter((m): m is NonNullable<typeof m> => m != null));

export * from "@one/core";
