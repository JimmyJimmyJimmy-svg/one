/**
 * Launch security review H3 (2026-11-30): what an approval card shows and who may see a tool-using answer.
 * Pure (no storage, no runtime) so it is unit-tested with node --test.
 *
 * a person approves the tool input that will run, shown in full; the model's own sentence is only a note.
 * runs set off by outside text (automations) stop for approval before any change.
 * answers built from tool results go only to the person whose access the tools used.
 */
import { toolLabel } from "./text.ts";

export const APPROVAL_LEAD = "Not done yet, this needs your approval.";

/** Stable JSON (sorted keys) so the same input always gives the same approval key. */
export function canonical(v: unknown): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
}

/**
 * Binds an approval to exactly what the card showed: the client sends this key back; the server recomputes it from
 * the stored pending tool and refuses a mismatch (the stored input is what runs).
 */
export async function approvalKey(tool: string, input: unknown): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical({ tool, input })));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const ID_KEY = /^(.*?)(?:_id|Id|ID)$/;
const UUIDISH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "contactId" -> "Contact", "due_at" -> "Due at", "items.2.amount" -> "Items 3 · Amount". */
export const SEP = "\u001f";
export function fieldLabel(path: string): string {
  return path.split(SEP).map((part) => {
    if (/^\d+$/.test(part)) return String(Number(part) + 1);
    const base = part.replace(ID_KEY, (_, a: string) => a || part).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
    return base ? base[0]!.toUpperCase() + base.slice(1) : part;
  }).join(" · ").replace(/ · (\d+)(?= · |$)/g, " $1");
}

/** Record references in a tool input: keys like contactId / deal_id holding an id, read as <module>.<entity>. */
export function entityRefs(toolId: string, input: unknown): { path: string; module: string; entity: string; id: string }[] {
  const module = toolId.slice(0, toolId.indexOf("."));
  const out: { path: string; module: string; entity: string; id: string }[] = [];
  walk(input, "", (path, key, v) => {
    const m = ID_KEY.exec(key);
    if (m && m[1] && typeof v === "string" && UUIDISH.test(v)) out.push({ path, module, entity: m[1].replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase(), id: v });
  });
  return out;
}

function walk(v: unknown, path: string, leaf: (path: string, key: string, v: unknown) => void) {
  if (v && typeof v === "object") {
    const entries = Array.isArray(v) ? v.map((x, i) => [String(i), x] as const) : Object.entries(v as Record<string, unknown>);
    if (!entries.length) return leaf(path, path.split(SEP).pop() ?? "", EMPTY);
    for (const [k, x] of entries) walk(x, path ? `${path}${SEP}${k}` : k, leaf);
    return;
  }
  leaf(path, path.split(SEP).pop() ?? "", v);
}
const EMPTY = Symbol("empty");

/** Invisible or direction-changing characters are shown as codes, so a value cannot look like another one. */
export function visible(s: string): string {
  return s.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFEFF]/g, (c) => `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`);
}
const MARKERS = new Set(["(empty)", "(nothing)", "(none)"]);

export interface InputRow { label: string; value: string }

/**
 * Every value of the input that will run, in full (no truncation: a person approves all of it). Ids that name a
 * record show the record's name when `names` has it, with the id kept beside it.
 */
export function inputRows(input: unknown, names: Record<string, string> = {}): InputRow[] {
  if (input === null || input === undefined || (typeof input === "object" && !Array.isArray(input) && !Object.keys(input as object).length)) return [{ label: "Input", value: "(nothing)" }];
  const rows: InputRow[] = [];
  walk(input, "", (path, _key, v) => {
    // Markers in parentheses mean "no value"; a string that happens to read like one is quoted.
    const shown = v === EMPTY || v === null || v === undefined || v === "" ? "(empty)" : typeof v === "boolean" ? (v ? "Yes" : "No") : typeof v === "string" ? (MARKERS.has(v.trim()) ? JSON.stringify(v) : visible(v)) : String(v);
    const name = names[path];
    rows.push({ label: path ? visible(fieldLabel(path)) : "Input", value: name ? `${visible(name)} (${shown})` : shown });
  });
  return rows;
}

/** The card's heading: plain label plus the exact tool id. */
export function approvalTitle(toolId: string): string {
  return `${toolLabel(toolId)} (${toolId})`;
}

/**
 * Which tools stop for a person's approval in this run. Chat runs: tools the module flags destructive.
 * Automation runs (their text comes from outside: forms, inbound email, record fields): every tool that may change
 * something; with nobody answerable, every tool at all (nothing runs on the agent's own access before an approver
 * caps it). `isRead` is the naming convention (lib/agentloop isReadTool) until the contract carries readOnly.
 */
export function needsApproval(tool: { id: string; destructive: boolean }, run: { kind: string; requested_by: string | null }, isRead: (id: string) => boolean): boolean {
  if (tool.destructive) return true;
  if (run.kind !== "automation") return false;
  return !run.requested_by || !isRead(tool.id);
}

/**
 * Tool results run on the requester's access; may the answer stay where it was asked? Only in the
 * requester's own conversation with the agent (a DM or private channel with no other member) or when no tool ran.
 * Everywhere else (channels, group conversations, the Automations conversation) other readers may have less access.
 */
export function answerStaysInPlace(opts: { usedTools: boolean; channelKind: string; automationConversation: boolean; memberIds: string[]; requester: string | null; agentId: string }): boolean {
  if (!opts.usedTools) return true;
  if (!opts.requester) return true; // no requester: the Automations conversation, readable by approvers only; the run is capped to the approver
  if (opts.automationConversation || opts.channelKind === "public") return false; // public: anyone may browse it
  // DM, group DM or private channel whose only members are the requester and the agent.
  return opts.memberIds.every((id) => id === opts.requester || id === opts.agentId);
}
