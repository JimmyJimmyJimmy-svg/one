/**
 * The agent loop, free of storage and of the runtime: model -> optional tool -> model ..., stopping at destructive
 * tools for human confirmation. Pure (imports only ./text.ts) so it is unit-tested with node --test.
 */
import { parseAgentStep, snippet, toolLabel } from "./text.ts";
import { APPROVAL_LEAD } from "./approval.ts";

export interface LoopMessage { role: "user" | "assistant"; content: string }
export interface LoopTool { id: string; description: string; destructive: boolean; inputSchema: Record<string, unknown> }
export type RunStep = { tool: string; ok: boolean; summary: string };
/**
 * `description` is fixed text (never the model's); `note` is the model's own sentence, shown only as a labelled note
 * and `input` is exactly what runs on approval.
 */
export type PendingTool = { tool: string; description: string; note?: string; input: unknown; transcript: LoopMessage[] };

const MAX_STEPS = 4;

/** What a person sees for a successful step: a record name if the result has one, never raw JSON or ids. */
export function summarize(v: unknown): string {
  if (typeof v === "string") return snippet(v, 160);
  const rec = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  const inner = rec && rec.data && typeof rec.data === "object" && !Array.isArray(rec.data) ? (rec.data as Record<string, unknown>) : rec;
  for (const k of ["name", "title", "subject", "label", "display_name", "displayName"]) {
    const x = inner?.[k] ?? rec?.[k];
    if (typeof x === "string" && x.trim()) return snippet(x.trim(), 160);
  }
  if (Array.isArray(v)) return `${v.length} found`;
  for (const k of ["items", "results", "contacts", "deals", "records", "rows"]) {
    const x = inner?.[k];
    if (Array.isArray(x)) return `${x.length} found`;
  }
  return "done";
}

/** Dependency seam for tests: the model call and tool runner. */
export interface AgentDeps {
  complete: (system: string, messages: LoopMessage[]) => Promise<string>;
  tools: LoopTool[];
  runTool: (id: string, input: unknown) => Promise<unknown>;
  /** after any tool result, tools that may change something wait for approval (jobs always sets it). */
  approveWritesAfterResults?: boolean;
}

export type LoopOutcome =
  | { kind: "reply"; text: string; steps: RunStep[] }
  | { kind: "confirm"; text: string; steps: RunStep[]; pending: PendingTool };

/* ───────── system prompt (text tool protocol) ───────── */

function toolCatalog(tools: LoopTool[]): string {
  if (!tools.length) return "You have no tools here. Answer from the conversation only.";
  return tools.map((t) => `- ${t.id}${t.destructive ? " (calling it asks the person to confirm before it runs)" : ""}: ${t.description}\n  input schema: ${JSON.stringify(t.inputSchema).slice(0, 600)}`).join("\n");
}

/**
 * `extra`: what the workspace told the agent on the AI team page (lib/automation contextBlock) and, for automation
 * deliveries, who set it off (automationLine). Both come after the rules below the role, before the tools.
 */
export function systemPrompt(agent: { name: string; description?: string }, business: string, where: string, tools: LoopTool[], extra: { context?: string; automation?: string; scope?: string } = {}): string {
  return [
    `You are ${agent.name}, a teammate in ${business}'s workspace chat, replying in ${where}.`,
    agent.description ? `Your role: ${agent.description}` : "",
    extra.context ?? "",
    extra.automation ?? "",
    "Be brief and concrete. Write plain text with light markdown. Never invent records, numbers or names you have not seen.",
    "You can use tools to look things up or make changes in the workspace's apps. To use one, answer with ONLY a short sentence for the people, then on a new line:",
    '<tool name="tool.id">{"json":"input"}</tool>',
    "You will get the result and can continue. Use at most one tool per answer. When you are done, answer normally without a tool tag.",
    "Answer the LATEST message. Earlier messages are background: they were already handled, so don't act on them or bring them up unless the latest message asks.",
    "When asked to do several things, do every part a tool can do, one tool per answer, before you reply. If one part can't be done (no tool for it, or not allowed), still do the other parts, then say plainly which part you did not do and why, in everyday words (\"I can't post to LinkedIn\", not \"no LinkedIn tool is available\"). If you need a record's id (for example a contact for a deal), look it up with a tool instead of asking. Don't ask permission first: tools marked as needing confirmation show the person a confirm button when you call them, so just call them.",
    "Writing that you did something does not do it: only a tool call does. Never say something was done, added, sent or changed unless a tool result in this conversation shows it. If you could not do it, say so plainly.",
    extra.scope ?? "",
    "Tools available:",
    toolCatalog(tools),
  ].filter(Boolean).join("\n");
}

/* ───────── honesty guard: no claim of an action without a tool result that proves it ───────── */

/** Tools that only read (by naming convention across modules). Everything else may change something. */
export function isReadTool(id: string): boolean {
  const name = id.slice(id.indexOf(".") + 1);
  return /^(list|search|find|get|check|read|lookup|look_up|view|show|who|plan_overview|research)(_|$)/.test(name);
}

const ACTION_VERBS = "add|create|make|log|note|record|save|update|change|edit|set|move|mark|assign|delete|remove|archive|send|email|text|message|schedule|book|publish|unpublish|enroll|enrol|invite|close|cancel|approve|reject|pay|invoice|file|put|start|stop|turn|enable|disable|rename|tag|link|attach|post|remind|import|export|submit|register|upload|convert|merge|transfer|refund|order|reserve|subscribe|unsubscribe";
const ASK_LEAD = "please|pls|kindly|can you|could you|would you|will you|go ahead and|i need you to|i want you to|i'd like you to|you should|let's|just";
const ACTION_REQUEST = new RegExp(`(?:^|[.!?\\n:;]\\s*|\\b(?:${ASK_LEAD})\\s+|@[^\\s@]+(?:\\s[^\\s@,:]+){0,2}?[,:]?\\s+)(?:please\\s+|pls\\s+|also\\s+|now\\s+|then\\s+|and\\s+)?(?:${ACTION_VERBS})\\b(?!\\s+(?:me|us)\\b)`, "i");

const QUESTION_START = /^(?:what|who|whom|whose|when|where|why|how|which|is|are|was|were|do|does|did|has|have|any|status|summari[sz]e|summary|tell me|show me|update me|remind me|list|find|look up|check|give me|catch me up)\b/i;

/** A plain question (not an action request): passive wording in the answer is then read as a fact, not a claim. */
export function looksLikeQuestion(text: string): boolean {
  const line = straight(text).trim().split("\n").pop()!.replace(/^[^:\n]{1,40}:\s+/, "").replace(/^@\S+\s+/, "").replace(/^(?:hey|hi|ok|okay|please|pls|kindly|can you|could you|would you|will you)[,!]?\s+/i, "").trim();
  return !looksLikeActionRequest(text) && (line.endsWith("?") || QUESTION_START.test(line));
}

/** How to read claims in a reply to this request. */
const claimMode = (request: string): boolean | "question" => (looksLikeActionRequest(request) ? true : looksLikeQuestion(request) ? "question" : false);

/** Models write curly apostrophes ("haven\u2019t"); compare on straight ones. */
const straight = (s: string) => s.replace(/[\u2018\u2019\u02bc]/g, "'");

/** Did the person ask for something to be done (rather than ask a question)? Heuristic, errs toward "yes". */
export function looksLikeActionRequest(text: string): boolean {
  return ACTION_REQUEST.test(straight(text).trim());
}

const DONE_PAST = "added|created|made|logged|noted|recorded|saved|updated|changed|edited|set|moved|marked|assigned|deleted|removed|archived|sent|emailed|texted|messaged|scheduled|booked|published|unpublished|enrolled|invited|closed|cancelled|canceled|approved|rejected|paid|invoiced|filed|put|written|wrote|started|stopped|turned|enabled|disabled|renamed|tagged|linked|attached|posted|replied|reminded|imported|exported|submitted|registered|uploaded|converted|merged|transferred|refunded|ordered|reserved|subscribed|unsubscribed|taken care of|handled|completed|finished|done";
const NEGATION = /\b(not|never|nothing|no (?:change|changes|tool|tools|access|way)|unable|cannot|failed|will|going to|want me|would you like|do you want|shall i|should i)\b|n't\b|'ll\b/i;
const CLAIM_STRICT = new RegExp(`^(?:done|all set|all done|finished|sorted|got it[,.!]? (?:i(?:'ve| have)?\\s+)?(?:${DONE_PAST}))\\b|\\bi(?:'ve| have| just| already)?(?:\\s+(?:just|already|now|also|successfully))?\\s+(?:${DONE_PAST})\\b|^(?:${DONE_PAST})\\b|\\b(?:it's|it is|that's|that is) (?:done|all set|in)\\b`, "i");
const CLAIM_PASSIVE = new RegExp(`\\b(?:is|are|was|were|been|got|'s|'re)\\s+(?:now\\s+|all\\s+|just\\s+|already\\s+|successfully\\s+)?(?:${DONE_PAST})\\b|\\b(?:complete|completed|successful|successfully|on (?:its|their) way|is out|are out|is now|are now|is in (?:your|the)|is on (?:your|the)|are in (?:your|the)|now (?:has|shows|lists))\\b|\\btool \\S+ result\\b|[\\u2705\\u2714]`, "iu");
const RECORD_NOUN = "call|note|deal|contact|company|task|meeting|email|message|text|invoice|bill|page|site|form|campaign|test|goal|activity|reminder|event|item|entry|record|booking|order|quote|payment|it|everything|that|this|both|all";
const CLAIM_NOUN_FIRST = new RegExp(`^(?:the |your |a |an )?(?:new )?(?:${RECORD_NOUN})s? (?:${DONE_PAST})\\b`, "i");
const CLAIM_BARE = new RegExp(`\\b(?:${DONE_PAST})\\b`, "i");

/**
 * Does the reply say something was done? Sentence by sentence; questions and negated or conditional sentences don't
 * count. First-person, bare and passive claims always count; `broad` also counts any past-tense action verb
 * ("Call logged for Bob") — used when the person asked for an action, so third-party facts ("Bob closed the deal") survive.
 */
export function claimsAction(text: string, mode: boolean | "question" = false): boolean {
  const broad = mode === true, passive = mode !== "question";
  const sentences = straight(text).replace(/[*_`#>]/g, "").split(/(?<=[.!?])\s+|\n+/).map((x) => x.trim()).filter(Boolean);
  return sentences.some((x) => x.split(/\s*(?:[,;:\u2013\u2014]|\s-\s|\b(?:and|but|so|then)\b)\s*/i).some((c) =>
    !!c && !c.endsWith("?") && !NEGATION.test(c) && (CLAIM_STRICT.test(c) || (passive && CLAIM_PASSIVE.test(c)) || CLAIM_NOUN_FIRST.test(c) || (broad && CLAIM_BARE.test(c)))));
}

/**
 * Which apps the agent may use, so a refusal names the real reason ("CRM isn't one of my apps") instead of "no tools
 * in this workspace" (checker 7). `summary` is core's capability sentence; `apps` null = every app turned on.
 */
export function scopeLine(summary: string | null | undefined, apps: string[] | null | undefined): string {
  const s = (summary ?? "").trim();
  if (apps === null || apps === undefined) return s ? `What you may do here: ${s}` : "";
  const names = apps.map((a) => APP_NAMES[a] ?? a);
  return [
    `Apps you are allowed to use: ${names.length ? names.join(", ") : "none"}.${s ? ` ${s}` : ""}`,
    "If asked to do something in another app, say plainly that it isn't one of your apps and that someone who manages AI agents can change that on the AI team page. Don't say the workspace has no tools.",
  ].join("\n");
}
const APP_NAMES: Record<string, string> = { crm: "CRM", erp: "Operations", marketing: "Marketing", messaging: "Chat" };

/** Prefix on the message that triggered a run, so older asks in the channel read as background. */
export const LATEST_MARK = "Latest message (answer this one):\n";

/** The latest thing a person said (tool results and loop prompts excluded). */
export function lastRequest(msgs: LoopMessage[]): string {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role !== "user" || /^(Tool \S+ (result|failed)|That tool request|There is no tool|Check: |\(please reply)/.test(m.content)) continue;
    const at = m.content.lastIndexOf(LATEST_MARK);
    if (at >= 0) return m.content.slice(at + LATEST_MARK.length);
    return m.content.split("\n").slice(-3).join("\n");
  }
  return "";
}

/** Lookups may have run, so the plain statement is about changes (the run's step line counts them the same way). */
export const NOTHING_DONE = "No change was made.";
const NUDGE = "Check: no tool has run successfully for this request, so nothing has been changed. If the person asked you to do something and a tool can do it, answer now with the tool tag. If you can't, say plainly that you have not done it. Never say something was done unless a tool result above shows it.";

const changed = (steps: RunStep[]) => steps.some((s) => s.ok && !isReadTool(s.tool));

/**
 * Final text a person may see. Claims of action are only allowed after a changing tool succeeded. Otherwise a claim is
 * replaced, and a reply to an action request starts by saying plainly that nothing was done. Failed steps are always
 * mentioned, so one success cannot cover for another failure.
 */
export function honestReply(text: string, steps: RunStep[], request: string, haveTools: boolean): string {
  const failed = steps.filter((s) => !s.ok && !isReadTool(s.tool)).length;
  const failNote = failed ? `\n\nNot everything worked: ${failed === 1 ? "1 step" : `${failed} steps`} failed (see the actions taken).` : "";
  if (changed(steps)) return `${text}${failNote}`;
  const asked = looksLikeActionRequest(request);
  if (claimsAction(text, claimMode(request))) {
    return `I didn't do that. ${NOTHING_DONE} ${haveTools ? "Ask me again, or make the change in the app." : "None of the apps I'm allowed to use can do that, so please make the change in the app."}`;
  }
  if (asked && !/\bnothing (was|has been) (done|changed)\b|\bno changes? (was|were|has been|have been) made\b/i.test(straight(text))) return `${NOTHING_DONE}\n\n${text}`.trim();
  return text;
}

/**
 * The line under an agent's reply, counted the way the reply speaks: a lookup is not a change, so a run that looked a
 * contact up and then failed to edit it reads "No change made (1 failed, 1 lookup)", never "1 action done" beside a
 * reply that says no change was made (checker 7 J4).
 */
export function stepsHeader(steps: { tool: string; ok: boolean }[]): string {
  const reads = steps.filter((s) => isReadTool(s.tool)), writes = steps.filter((s) => !isReadTool(s.tool));
  const made = writes.filter((s) => s.ok).length, failed = writes.length - made;
  const looked = reads.filter((s) => s.ok).length, readFailed = reads.length - looked;
  const head = made ? `${made} ${made === 1 ? "change" : "changes"} made` : "No change made";
  const extra = [
    failed ? `${failed} failed` : "",
    looked ? `${looked} ${looked === 1 ? "lookup" : "lookups"}` : "",
    readFailed ? `${readFailed} ${readFailed === 1 ? "lookup" : "lookups"} failed` : "",
  ].filter(Boolean);
  return extra.length ? `${head} (${extra.join(", ")})` : head;
}

const PARTIAL_NUDGE = "Check: nothing has been done yet. Do every part of the request that a tool can do now: answer with the tool tag for the first part. Only the part no tool can do stays undone; at the end say plainly which part you did not do and why.";

/**
 * A reply that offers or declines without acting ("I can create the contact, but I can't place calls"): a weak model
 * drops the doable half of a mixed request. Only read on action requests where no change has happened.
 */
const OFFER = /\b(?:i can|i could|i'm able to|i am able to|i'd be happy to|i'll|i will|happy to|let me know if you(?:'d| would)? (?:like|want) me to|want me to|would you like me to)\b/i;
const DECLINE = /\b(?:can't|cannot|can not|unable to|not able to|don't have (?:a |any )?(?:tool|way|access)|no tool|isn't something i can|is not something i can|outside what i can)\b/i;
export function offersInsteadOfActing(text: string): boolean {
  const t = straight(text);
  return OFFER.test(t) || DECLINE.test(t);
}

/**
 * Re-prompt once when the reply claims something no tool proved (a model that forgot the tag), or when the person
 * asked for an action and the model only offered or declined without trying (the doable half of a mixed request).
 */
function nudgeFor(text: string, steps: RunStep[], request: string): string | null {
  if (changed(steps)) return null;
  if (claimsAction(text, claimMode(request))) return NUDGE;
  // Only before any changing tool was tried: after a failed attempt the model has already met the limit it reports.
  if (steps.every((s) => isReadTool(s.tool)) && looksLikeActionRequest(request) && offersInsteadOfActing(text)) return PARTIAL_NUDGE;
  return null;
}

/**
 * The model's sentence for a confirmation card, as a note, or "" when it claims the change already happened. It is
 * never the description of what will run (the card shows the tool input itself).
 */
export function confirmNote(modelText: string): string {
  const t = (modelText ?? "").trim();
  return t && !claimsAction(t, true) && !/\b(now|on (its|their) way|\w+ing\b.*\bnow)\b/i.test(straight(t)) ? snippet(t, 400) : "";
}

/** Text for a confirmation request outside the card (notification, automation run log): fixed, names the tool. */
export function confirmText(toolId: string): string {
  return `${APPROVAL_LEAD} ${toolLabel(toolId)} (${toolId}).`;
}

/** The agent loop, free of storage: model -> optional tool -> model ..., stopping at destructive tools. */
export async function agentLoop(system: string, transcript: LoopMessage[], deps: AgentDeps, steps: RunStep[] = [], preapproved?: { tool: string; input: unknown }): Promise<LoopOutcome> {
  const msgs = [...transcript];
  const request = lastRequest(transcript);
  const haveTools = deps.tools.length > 0;
  const byId = new Map(deps.tools.map((t) => [t.id, t]));
  const exec = async (toolId: string, input: unknown) => {
    try {
      const r = await deps.runTool(toolId, input);
      const rec = r && typeof r === "object" ? (r as Record<string, unknown>) : null;
      if (rec && (rec.ok === false || (rec.error != null && rec.error !== false && rec.error !== ""))) throw new Error(snippet(String(rec.error ?? "the tool reported a failure"), 160));
      steps.push({ tool: toolId, ok: true, summary: summarize(r) });
      msgs.push({ role: "user", content: `Tool ${toolId} result:\n${JSON.stringify(r ?? null).slice(0, 4000)}` });
    } catch (e) {
      const reason = (e as Error)?.name === "PermissionDeniedError" ? "not allowed for this person" : (e as Error).message;
      steps.push({ tool: toolId, ok: false, summary: snippet(reason, 160) });
      msgs.push({ role: "user", content: `Tool ${toolId} failed: ${reason}` });
    }
  };
  // Only a tool the agent may still use (its apps can be narrowed after the approval).
  if (preapproved) {
    if (byId.has(preapproved.tool)) await exec(preapproved.tool, preapproved.input);
    else { steps.push({ tool: preapproved.tool, ok: false, summary: "no longer allowed for this agent" }); msgs.push({ role: "user", content: `Tool ${preapproved.tool} failed: no longer allowed for this agent` }); }
  }
  let nudged = false;
  for (let i = 0; i < MAX_STEPS + (nudged ? 1 : 0); i++) {
    const out = await deps.complete(system, msgs);
    const step = parseAgentStep(out);
    if (step.type === "reply") {
      const text = step.text || "Done.";
      // One re-prompt when the reply is unproven: the model may have meant to call the tool but forgot the tag.
      const nudge = haveTools && !nudged ? nudgeFor(text, steps, request) : null;
      if (nudge) {
        nudged = true;
        msgs.push({ role: "assistant", content: out }, { role: "user", content: nudge });
        continue;
      }
      return { kind: "reply", text: honestReply(text, steps, request, haveTools), steps };
    }
    msgs.push({ role: "assistant", content: out });
    if (step.type === "invalid") {
      msgs.push({ role: "user", content: `That tool request was invalid: ${step.error} Try again or answer without a tool.` });
      continue;
    }
    const tool = byId.get(step.tool);
    if (!tool) {
      msgs.push({ role: "user", content: `There is no tool called ${step.tool}. Use one from the list or answer without a tool.` });
      continue;
    }
    // Once any tool result is in the conversation (it can carry text from outside: form fields, emails, record
    // names), a tool that may change something waits for approval even if its app doesn't flag it.
    if (tool.destructive || (deps.approveWritesAfterResults && steps.length > 0 && !isReadTool(tool.id))) {
      // Nothing has happened yet: the text on the confirmation card must not say it has.
      const note = confirmNote(step.text);
      return { kind: "confirm", text: confirmText(tool.id), steps, pending: { tool: tool.id, description: APPROVAL_LEAD, ...(note ? { note } : {}), input: step.input, transcript: msgs } };
    }
    await exec(tool.id, step.input);
  }
  const final = await deps.complete(system, [...msgs, { role: "user", content: "Stop using tools now and give your final answer." }]);
  const last = parseAgentStep(final);
  const text = last.type === "reply" ? last.text : last.text || "I couldn't finish that.";
  return { kind: "reply", text: honestReply(text || "I couldn't finish that.", steps, request, haveTools), steps };
}
