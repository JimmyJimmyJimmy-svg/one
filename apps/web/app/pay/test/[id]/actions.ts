"use server";
import { revalidatePath } from "next/cache";
import { channels, clientIp, rateLimit } from "@/lib/one";

export async function settleTestPaymentAction(id: string, _: { error?: string } | undefined, f: FormData): Promise<{ error?: string } | undefined> {
  if (!(await rateLimit(`pay:${(await clientIp()) ?? "?"}`, 30, 60))) return { error: "Too many attempts. Wait a minute and try again." };
  const outcome = f.get("outcome") === "failed" ? "failed" : "succeeded";
  const r = await channels.settleTestPayment(id, outcome);
  if (!r.ok) return { error: "This payment can't be changed any more." };
  revalidatePath(`/pay/test/${id}`);
  return undefined;
}
