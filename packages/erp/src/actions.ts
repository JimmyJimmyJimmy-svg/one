"use server";
/**
 * The single server action behind every ERP form (<OpForm>, <OpButton>). Shared by every area: change it additively.
 * Runs the same Op the agent API runs; permission check first, errors become form messages.
 */
import { getModuleContext } from "@one/core";
import { AI_COMING_TEXT } from "@one/ui";
import { PermissionDeniedError, AIGateClosedError } from "@one/contract";
import { OPS } from "./registry.ts";
import { formToInput } from "./server/forms.ts";
import { UserError, NotFoundError } from "./server/util.ts";

export interface OpState {
  ok: boolean;
  error?: string;
  issues?: { path: string; message: string }[];
  message?: string;
  redirect?: string;
  id?: string;
  /** increments per submit so the client can react to repeated identical results */
  seq: number;
}

export async function runOp(prev: OpState, formData: FormData): Promise<OpState> {
  const seq = (prev?.seq ?? 0) + 1;
  const ws = String(formData.get("__ws") ?? "");
  const name = String(formData.get("__op") ?? "");
  const op = OPS[name];
  if (!ws || !op) return { ok: false, error: "Unknown action", seq };
  const ctx = await getModuleContext(ws, "erp");
  try {
    if (op.permission) ctx.requirePermission(op.permission);
    const res = await op.run(ctx, formToInput(formData));
    const redirectTo = res.redirect !== undefined ? ctx.href(...res.redirect.split("/").filter(Boolean)) : (formData.get("__redirect") ? String(formData.get("__redirect")) : undefined);
    return { ok: true, message: res.message, redirect: redirectTo, id: res.id, seq };
  } catch (e) {
    if (e instanceof UserError) return { ok: false, error: e.message, issues: e.issues, seq };
    if (e instanceof NotFoundError) return { ok: false, error: e.message, seq };
    if (e instanceof PermissionDeniedError) return { ok: false, error: "You don't have permission to do that.", seq };
    if (e instanceof AIGateClosedError)
      return { ok: false, error: e.reason === "daily_limit" ? e.message : AI_COMING_TEXT, seq };
    console.error(`[erp op ${name}]`, e);
    return { ok: false, error: "Something went wrong. Please try again.", seq };
  }
}
