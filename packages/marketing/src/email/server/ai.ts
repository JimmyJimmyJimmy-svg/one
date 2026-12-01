/**
 * "Draft with AI" for an email (AI feature; gate closed in workspaces without AI). Returns a draft the person edits; nothing is saved or sent here.
 * ctx.ai.complete throws AIGateClosedError when the gate is closed (api -> 402, UI shows the plan panel).
 */
import type { ModuleContext } from "@one/contract";
import { validateEmailBlocks, type EmailBlock } from "../../domain/blocks.ts";
import { AI, PERM } from "../../shared/types.ts";
import { badRequest } from "../../shared/http.ts";
import { cleanText } from "../lib/util.ts";

export interface EmailDraft { subjects: string[]; preheader: string; blocks: EmailBlock[] }

/** Parse the model reply defensively: only known block types with valid content survive. */
export function parseDraft(text: string): EmailDraft | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  const subjects = (Array.isArray(raw.subjects) ? raw.subjects : []).map((s) => cleanText(s, 200)).filter((s): s is string => !!s).slice(0, 5);
  const blocks: EmailBlock[] = [];
  for (const b of Array.isArray(raw.blocks) ? raw.blocks.slice(0, 12) : []) {
    const o = (b && typeof b === "object" ? b : {}) as Record<string, unknown>;
    const s = (k: string, max: number) => (typeof o[k] === "string" ? (o[k] as string).slice(0, max) : "");
    const block: EmailBlock | null =
      o.type === "heading" ? { type: "heading", text: s("text", 200) }
      : o.type === "text" ? { type: "text", body: s("body", 5000) }
      : o.type === "button" ? { type: "button", label: s("label", 40), href: s("href", 2000) || "https://" }
      : o.type === "divider" ? { type: "divider" }
      : null;
    if (block && (block.type === "button" || validateEmailBlocks([block]).length === 0)) blocks.push(block);
  }
  if (!subjects.length || !blocks.length) return null;
  return { subjects, preheader: cleanText(raw.preheader, 200) ?? "", blocks };
}

export async function draftEmail(ctx: ModuleContext, input: { brief?: unknown }): Promise<EmailDraft> {
  ctx.requirePermission(PERM.email);
  const brief = cleanText(input.brief, 2000);
  if (!brief) throw badRequest("Say in a sentence or two what this email is about.", { field: "brief" });
  await ctx.ai.require(AI.emailDraft);
  const biz = await ctx.business();
  const reply = await ctx.ai.complete({
    feature: AI.emailDraft,
    system: `You write short marketing emails for ${biz.name}.${biz.brandVoice ? ` Brand voice: ${biz.brandVoice}.` : ""} ` +
      `Reply with only a JSON object: {"subjects": [5 subject lines, each under 60 characters], "preheader": "one line under 90 characters", ` +
      `"blocks": [blocks of type "heading" {"text"}, "text" {"body"}, "button" {"label","href"}]}. One idea, one call to action, plain words.`,
    messages: [{ role: "user", content: brief }],
    maxTokens: 1200,
  });
  const draft = parseDraft(reply.text);
  if (!draft) throw badRequest("The draft came back incomplete. Try again with a little more detail.");
  return draft;
}
