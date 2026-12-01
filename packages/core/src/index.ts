/**
 * @one/core public server API.
 *
 * Modules may import ONLY: getModuleContext (server actions / route handlers), the error classes, and types.
 * Everything else here is for apps/web (the shell). Modules never touch core tables directly.
 */
import "server-only";

export { getModuleContext, requireActor, requireUser, currentUser, startSession, endSession, apiActor, publicModuleContext, clientIp, safeNext, type SessionUser } from "./next";
export { registerModules, installedModules, getModule, allPermissions, hasPermission } from "./registry";
export { buildContext, type Actor } from "./context";
export { completeOAuth, VaultError } from "./connections";
export { attentionFor, workspaceHealth, workspaceHealthCached, healthSupported, canSeeHealth, healthSummaryText, type HealthView, type AttentionView, type DrillRow } from "./health/server";
export * as auth from "./auth";
export { AuthError } from "./auth";
export * as workspaces from "./workspaces";
export * as agentTeam from "./agent-team";
export * as admin from "./admin";
export { registerTelegramWebhook } from "./integrations/telegram";
export * as channels from "./integrations/api";
export { WorkspaceError } from "./workspaces";
export { runDueJobs, tickCron, prune, cronMatches, lastSlot, recordRequestError, backgroundLagSeconds } from "./runner";
export { rateLimit } from "./ratelimit";
export {
  realtimeSince, realtimeHead, searchWorkspace, settingsFor, filesFor, fileForDownload, canSeeFile, publicFile, businessProfile, aiEnabledFor, aiGateState, aiTokensToday, aiUsageToday, aiTestShare, aiTestRunOpen, openAiTestRun, endAiTestRun, billing,
  activeModuleIds, heldEventCount, unreadNotificationCount, HELD_EVENT_DAYS, membersOf, CORE_SETTINGS, CORE_AI_FEATURES,
  AIBillingClosedError, aiBilledThisMonth, type AiGateReason, type AiGateView,
} from "./services";
export * as aiBilling from "./billing";
export { BillingError, type AiBillingSummary } from "./billing";
export { AI_PRICES, dollars, dollarsNano, markupPercentText, parseLimit, signStripe } from "./billing-pure";
export { sql as privilegedSql } from "./db";
export { config } from "./env";
export { agentCapabilityGroups } from "./agents";
export { describeAuditAction, auditTarget } from "./audit-text";
