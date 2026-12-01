import { parseMarkup } from "./billing-pure";
/** Runtime configuration. All server-side. */
function ref() {
  return process.env.SUPABASE_PROJECT_REF;
}
export const config = {
  databaseUrl(): string {
    if (process.env.ONE_DATABASE_URL) return process.env.ONE_DATABASE_URL;
    const r = ref();
    const p = process.env.SUPABASE_DB_PASS;
    if (!r || !p) throw new Error("Database not configured (ONE_DATABASE_URL or SUPABASE_PROJECT_REF+SUPABASE_DB_PASS)");
    return `postgres://postgres.${r}:${encodeURIComponent(p)}@${process.env.SUPABASE_POOLER_HOST || "aws-0-us-east-1.pooler.supabase.com"}:6543/postgres`;
  },
  appUrl: () => (process.env.ONE_APP_URL || "http://localhost:3177").replace(/\/$/, ""),
  secretKey: () => {
    const k = process.env.ONE_SECRET_KEY;
    if (k) return k;
    if (process.env.NODE_ENV === "production" && process.env.NEXT_PHASE !== "phase-production-build") throw new Error("ONE_SECRET_KEY is required in production");
    return "dev-only-insecure-secret-change-me-0000000000";
  },
  emailMode: () => (process.env.ONE_EMAIL_MODE || (process.env.RESEND_API_KEY ? "resend" : "log")) as "resend" | "log",
  /**
   * Email verification of password sign-ups (ONE_EMAIL_VERIFICATION "on" | "off"). Default: on when the server sends
   * email; off in "log" mode, where no link could ever arrive and new accounts could not create a workspace.
   */
  emailVerification: () => (process.env.ONE_EMAIL_VERIFICATION || (config.emailMode() === "log" ? "off" : "on")) !== "off",
  /** Bare sender address; a "Name <addr>" value is reduced to addr (the display name is added per message). */
  emailFrom: () => { const v = (process.env.ONE_EMAIL_FROM || "notifications@example.com").trim(); const m = v.match(/<([^<>\s]+@[^<>\s]+)>\s*$/); return m ? m[1]! : v; },
  /** Comma list. Empty = no restriction (production). Staging MUST set it. "*@example.com" wildcards allowed. */
  emailAllowlist: () =>
    (process.env.ONE_EMAIL_ALLOWLIST || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  /** AI provider: ONE_AI_PROVIDER if set, else Anthropic when its key is present, else OpenAI when its key is present. */
  aiProvider: (): "anthropic" | "openai" => {
    const p = (process.env.ONE_AI_PROVIDER || "").toLowerCase();
    if (p === "anthropic" || p === "openai") return p;
    return process.env.ANTHROPIC_API_KEY || !process.env.OPENAI_API_KEY ? "anthropic" : "openai";
  },
  /** Model for the selected provider (ONE_AI_MODEL applies to Anthropic; ONE_OPENAI_MODEL to OpenAI). */
  aiModel: () =>
    config.aiProvider() === "openai"
      ? process.env.ONE_OPENAI_MODEL || "gpt-5.4"
      : process.env.ONE_AI_MODEL || "claude-sonnet-5-5",
  /**
   * Local tests only: send AI calls to a stub provider (OpenAI or Anthropic shape) at this base URL instead of the real
   * one, so metering and billing can be checked with fixed token counts. Ignored when NODE_ENV=production.
   */
  aiStubUrl: () => (process.env.NODE_ENV === "production" ? "" : (process.env.ONE_AI_STUB_URL || "").replace(/\/$/, "")),
  anthropicKey: () => process.env.ANTHROPIC_API_KEY || "",
  openaiKey: () => process.env.OPENAI_API_KEY || "",
  aiKey: () => (config.aiProvider() === "openai" ? config.openaiKey() : config.anthropicKey()),
  /** Hard per-workspace cap on AI tokens (input + output) per UTC day; the gate closes when reached. 0 = AI off (reason "plan"). */
  aiDailyTokenCap: () => {
    const n = Number(process.env.ONE_AI_DAILY_TOKEN_CAP ?? "300000");
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 300000;
  },
  /** Platform-wide ceiling on billed paid AI across all workspaces in the last 24 h, in cents (circuit breaker). Default $500 (about 50 new cards at their $10 cap). */
  aiPlatformDailyCents: () => {
    const n = Number(process.env.ONE_AI_PLATFORM_DAILY_CENTS ?? "50000");
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 50000;
  },
  /** Separate 24 h ceiling, in cents, on billed paid AI of all workspaces that have not paid a bill yet together. They pause
   *  at this ceiling while paying workspaces keep the platform ceiling to themselves (one card on many new workspaces). Default $50. */
  aiUnprovenDailyCents: () => {
    const n = Number(process.env.ONE_AI_UNPROVEN_DAILY_CENTS ?? "5000");
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 5000;
  },
  /** Optional server allow-list of workspace slugs; when set, the AI gate opens only for these (staging spend guard). */
  aiWorkspaceAllowlist: () =>
    (process.env.ONE_AI_WORKSPACE_ALLOWLIST || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  /** Paid AI (card on file, invoiced each month). Off until ONE_STRIPE_SECRET_KEY is set; without it, AI is free in the
   * workspaces where the server operator turns it on. */
  stripeKey: () => process.env.ONE_STRIPE_SECRET_KEY || "",
  stripeWebhookSecret: () => process.env.ONE_STRIPE_WEBHOOK_SECRET || "",
  /** Stripe API base; only for stripe-mock in tests (ONE_STRIPE_API_BASE=http://127.0.0.1:12111). */
  stripeApiBase: () => (process.env.ONE_STRIPE_API_BASE || "https://api.stripe.com").replace(/\/$/, ""),
  paidAi: () => !!process.env.ONE_STRIPE_SECRET_KEY,
  /** AI price = provider list price x ONE_AI_MARKUP, as basis points. Default: no markup (bill at the provider's cost). */
  aiMarkupBp: () => parseMarkup(process.env.ONE_AI_MARKUP),
  cronSecret: () => process.env.CRON_SECRET || "",
  /** Sign-up open to anyone (default true). */
  openSignup: () => process.env.ONE_OPEN_SIGNUP !== "false",
  /** Staging/test-only tools: outbox viewer + demo seed (also require CRON_SECRET). */
  devTools: () => process.env.ONE_DEV_TOOLS === "true" && process.env.ONE_NOINDEX !== "false", // never in production
};

/** Which server owns a job: the app URL it renders links with (staging and local dev share one database). */
export const jobOrigin = (): string => process.env.ONE_JOB_ORIGIN || config.appUrl();
// ONE_JOB_ORIGIN: a stable owner id when the app URL is not stable (e.g. behind a tunnel whose URL changes).
