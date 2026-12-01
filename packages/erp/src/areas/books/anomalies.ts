/** Daily unusual-spending check (AI plan only). Deterministic detectors from domain/anomalies; findings are stored once (fingerprint). */
import { job, type ModuleContext } from "@one/contract";
import { duplicateBills, missingRecurring, unusualAmounts, type ExpenseLite, type Finding } from "../../domain/anomalies.ts";
import { addDays } from "../../domain/dates.ts";
import { day, n, today, tx } from "../../server/util.ts";

export function fingerprint(f: Finding, today: string): string {
  const ids = [...f.recordIds].sort().join(",");
  // a missing monthly bill is reported once per month
  return f.kind === "missing_recurring" ? `${f.kind}:${ids}:${today.slice(0, 7)}` : `${f.kind}:${ids}`;
}

export async function scanAnomalies(ctx: ModuleContext): Promise<{ created: number }> {
  if (!(await ctx.ai.isEnabled("erp.anomalies"))) return { created: 0 };
  const t = await today(ctx);
  const members = await ctx.members();
  const admins = members.filter((m) => m.principal.kind === "user" && ["owner", "admin"].includes(m.roleId)).map((m) => m.principal.id);
  const created = await tx(ctx, async (sql) => {
    const rows = await sql`select id, party_id, day, base_total, reference from one_erp.expenses
      where workspace_id = ${ctx.workspace.id} and status not in ('draft','void','rejected') and day >= ${addDays(t, -400)} order by day`;
    const xs: ExpenseLite[] = rows.map((r) => ({ id: String(r.id), partyId: (r.party_id as string | null) ?? null, date: day(r.day), total: n(r.base_total), reference: String(r.reference ?? "") || null }));
    const recent = xs.filter((x) => x.date >= addDays(t, -30));
    const older = xs.filter((x) => x.date < addDays(t, -30));
    const findings: Finding[] = [
      ...duplicateBills(xs.filter((x) => x.date >= addDays(t, -60))),
      ...unusualAmounts(older, recent),
      ...missingRecurring(xs, t),
    ];
    let count = 0;
    for (const f of findings) {
      const recordType = f.kind === "missing_recurring" ? "party" : "expense";
      const [r] = await sql`insert into one_erp.findings (workspace_id, kind, severity, record_type, record_ids, detail, fingerprint)
        values (${ctx.workspace.id}, ${f.kind}, ${f.severity}, ${recordType}, ${f.recordIds}, ${f.detail}, ${fingerprint(f, t)})
        on conflict (workspace_id, fingerprint) do nothing returning id`;
      if (!r) continue;
      count++;
      await ctx.events.publish("erp.anomaly.detected", { findingId: String(r.id), kind: f.kind, severity: f.severity });
    }
    if (count && admins.length)
      await ctx.notify({ to: admins, kind: "erp.anomaly", groupKey: `anomaly:${t}`, title: count === 1 ? "1 unusual expense to look at" : `${count} unusual expenses to look at`, body: findings[0]?.detail, link: ctx.href() });
    if (count) await ctx.audit.log({ action: "erp.anomalies.found", targetType: "finding", data: { count } });
    return count;
  });
  return { created };
}

export const anomaliesJob = job("erp.anomalies.scan", async (_payload, ctx) => {
  await scanAnomalies(ctx);
}, "0 6 * * *");
