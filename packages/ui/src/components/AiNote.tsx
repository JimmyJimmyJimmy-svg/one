import { Icon } from "./Icon";

/**
 * One wording for AI features in a workspace without AI (no plan or price
 * names; "coming to paid plans" + a working "Ask to be notified" path on Settings > AI). Every app uses these so the
 * product never says two different things. Not for the daily allowance being used up: that text comes from the AI gate's reason.
 */
export const AI_COMING_TEXT = "AI features are coming to paid plans.";
/** Short form for one feature, e.g. aiComingText("Drafting emails with AI"). Frozen for this wave (module specs assert
 *  it); a grammar pass ("... with AI is an AI feature", "suggestions is") is planned. */
export const aiComingText = (what: string) => `${what} is an AI feature, coming to paid plans.`;
export const AI_ASK_LABEL = "Ask to be notified";
export const aiAskHref = (workspaceSlug: string) => `/w/${workspaceSlug}/settings/ai`;

/** Inline note: "<what> is an AI feature, coming to paid plans. Ask to be notified" (link to Settings > AI). */
export function AiComingNote({ what, workspaceSlug, className }: { what?: string; workspaceSlug: string; className?: string }) {
  return (
    <p className={className ?? "flex flex-wrap items-center gap-3 rounded-[16px] bg-accent-soft py-3 pl-4 pr-3 text-sm text-fg"} data-ai-coming="">
      <Icon name="sparkles" size={16} className="shrink-0 text-accent" />
      <span className="flex-[1_1_200px]">{what ? aiComingText(what) : AI_COMING_TEXT}</span>
      <a href={aiAskHref(workspaceSlug)} className="inline-flex h-9 shrink-0 items-center rounded-full bg-surface px-3.5 text-[13px] font-semibold text-accent transition-colors hover:underline max-lg:h-11">{AI_ASK_LABEL}</a>
    </p>
  );
}
