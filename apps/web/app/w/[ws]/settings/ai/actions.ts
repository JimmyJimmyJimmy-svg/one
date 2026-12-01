"use server";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { aiBilling, BillingError, parseLimit, requireActor, dollars } from "@/lib/one";
import type { FormState } from "@/app/actions";

function fail(e: unknown): FormState {
  if (e instanceof BillingError) return { error: e.message };
  console.error("[billing]", (e as Error)?.message ?? e);
  return { error: "Something went wrong. Please try again." };
}

/** "Add a card": open Stripe's secure card page; it comes back to Settings > AI. */
export async function addCardAction(slug: string, _s: FormState, _f: FormData): Promise<FormState> {
  let url: string;
  try {
    const actor = await requireActor(slug);
    url = (await aiBilling.startCheckout(actor.workspace.id, actor.principal.id, actor.permissions)).url;
  } catch (e) {
    return fail(e);
  }
  redirect(url);
}

export async function removeCardAction(slug: string, _s: FormState, _f: FormData): Promise<FormState> {
  try {
    const actor = await requireActor(slug);
    await aiBilling.removeCard(actor.workspace.id, actor.principal.id, actor.permissions);
    revalidatePath(`/w/${slug}/settings/ai`);
    return { ok: "Card removed. AI is off; your apps keep working. AI used this month is billed at the start of next month." };
  } catch (e) {
    return fail(e);
  }
}

export async function setLimitAction(slug: string, _s: FormState, f: FormData): Promise<FormState> {
  try {
    const actor = await requireActor(slug);
    const p = parseLimit(String(f.get("limit") ?? ""));
    if ("error" in p) return { error: p.error };
    await aiBilling.setSpendLimit(actor.workspace.id, actor.principal.id, actor.permissions, p.cents);
    revalidatePath(`/w/${slug}/settings/ai`);
    return { ok: `Monthly limit set to ${dollars(p.cents)}.` };
  } catch (e) {
    return fail(e);
  }
}
