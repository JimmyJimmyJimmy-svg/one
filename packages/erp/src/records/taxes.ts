/**
 * erp.tax_rate: tax rates (QuickBooks tax codes with their rates, Xero tax rates with their components, CSV).
 * Synced before documents, so an imported invoice line can name its rate and One computes the same tax the source did
 * (the source's tax stays a check: documents.ts checkTotals). A rate is one or more parts, each posting to an account
 * (default Sales tax), the same shape as Operations settings > Tax.
 *
 * Wall 2026-11-29 QBO_DOCUMENTS_DO_NOT_LAND_FRESH_WORKSPACE, Q1 option (a): no document-level tax without a rate (the
 * tax report by rate and the per-part postings need the rate).
 */
import type { ModuleContext, RecordFieldDefinition, RecordTypeDefinition, Sql } from "@one/contract";
import { PERM } from "../server/permissions.ts";
import { setupOnce, systemAccount } from "../server/books.ts";
import { percentToMilliBps, type TaxComponent } from "../domain/tax.ts";
import { isUuid, UserError } from "../server/util.ts";
import { cursorOf, iso, limitOf, nextCursor, removable } from "./master.ts";
import { addedArchivedMessage, flag, keptActiveMessage, madeInOne, markImported, mergeFields, modeAllows, num, resolveRef, same, text, upsertRows, type Fields } from "./shared.ts";

const W = (ctx: ModuleContext) => ctx.workspace.id;

const fields: RecordFieldDefinition[] = [
  { key: "id", label: "One id", type: "string", readOnly: true },
  { key: "name", label: "Name", type: "string", required: true, matchKey: true, aliases: ["tax rate", "tax code", "tax name", "tax"] },
  { key: "rate_percent", label: "Rate (%)", type: "number", aliases: ["rate", "percent", "tax rate %", "tax %"] },
  { key: "components", label: "Parts (name and percent, e.g. \"State 6.25\")", type: "list", aliases: ["parts", "tax components"] },
  { key: "account", label: "Posts to account", type: "reference", reference: "erp.account", aliases: ["tax account", "liability account"] },
  { key: "active", label: "Active", type: "boolean", aliases: ["is active", "status"] },
];

const round3 = (x: number) => Math.round(x * 100_000) / 100_000;

function checkPercent(p: number, label: string) {
  if (!Number.isFinite(p) || p < 0 || p > 100) throw new UserError(`${label}: a tax rate must be between 0 and 100%`);
  try { percentToMilliBps(p); } catch { throw new UserError(`${label}: use a percent with up to 5 decimals`); }
}

/** "State 6.25", "State: 6.25%", "6.25" -> { name, ratePercent }. */
export function parsePart(s: string, fallbackName: string): { name: string; ratePercent: number } {
  const m = /^(.*?)[\s:=]*(-?\d+(?:\.\d+)?)\s*%?$/.exec(s.trim());
  if (!m) throw new UserError(`Part "${s}" needs a name and a percent, like "State 6.25"`);
  const ratePercent = Number(m[2]);
  checkPercent(ratePercent, `Part "${s}"`);
  return { name: (m[1]!.trim() || fallbackName).slice(0, 60), ratePercent };
}

/** The incoming parts: from `components`, else one part at `rate_percent`; null when neither was sent. */
function incomingParts(f: Fields, name: string): { name: string; ratePercent: number }[] | null {
  const pct = num(f, "rate_percent", "Rate");
  const raw = f.components;
  const list = raw === undefined || raw === null || raw === "" ? [] : Array.isArray(raw) ? raw : String(raw).split(/[;\n]/);
  const parts = list.map((x) => String(x).trim()).filter(Boolean).map((x, k, all) => parsePart(x, all.length === 1 ? name : `Part ${k + 1}`));
  if (parts.length > 10) throw new UserError("A tax rate can have at most 10 parts");
  if (parts.length) {
    const sum = round3(parts.reduce((a, p) => a + p.ratePercent, 0));
    if (pct !== null && Math.abs(sum - pct) > 1e-6) throw new UserError(`The parts add up to ${sum}%, the rate says ${pct}%`);
    if (sum > 100) throw new UserError("A tax rate can't be over 100%");
    return parts;
  }
  if (pct === null) return null;
  checkPercent(pct, "Rate");
  return [{ name: name.slice(0, 60), ratePercent: pct }];
}

const partText = (c: { name: string; ratePercent: number }) => `${c.name} ${c.ratePercent}`;

function taxFields(r: Record<string, unknown>): Fields {
  const comps = (r.components as TaxComponent[] | null) ?? [];
  return {
    id: String(r.id), name: String(r.name),
    rate_percent: round3(comps.reduce((a, c) => a + c.ratePercent, 0)),
    components: comps.map(partText),
    account: comps[0]?.accountId ?? null,
    active: r.archived_at == null,
  };
}

async function taxAccount(sql: Sql, ctx: ModuleContext, ref: string | null): Promise<string> {
  if (!ref) return systemAccount(sql, ctx, "salesTax");
  const pick = async (q: Promise<Record<string, unknown>[]>) => { const [r] = await q; return r ? String(r.id) : null; };
  const m = await resolveRef(sql, ctx, "account", ref,
    (id) => pick(sql`select id from one_erp.accounts where workspace_id = ${W(ctx)} and id = ${id} and type in ('liability','asset') and archived_at is null`),
    [
      { name: "code", find: (x) => pick(sql`select id from one_erp.accounts where workspace_id = ${W(ctx)} and code = ${x} and type in ('liability','asset') and archived_at is null`) },
      { name: "name", find: (x) => pick(sql`select id from one_erp.accounts where workspace_id = ${W(ctx)} and lower(name) = lower(${x}) and type in ('liability','asset') and archived_at is null order by code limit 1`) },
    ]);
  if (!m) throw new UserError(`Account "${ref}" is not an active liability or asset account in One (tax posts to one, like Sales tax)`);
  return m.id;
}

/** Parts with ids: keep the id of a part with the same name (reports and postings group by part id). */
function withIds(parts: { name: string; ratePercent: number }[], old: TaxComponent[], accountId: string): TaxComponent[] {
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 30) || "tax";
  const used = new Set<string>();
  // a single part renamed at the source is the same part
  if (parts.length === 1 && old.length === 1) return [{ id: old[0]!.id, name: parts[0]!.name, ratePercent: parts[0]!.ratePercent, accountId }];
  return parts.map((p, k) => {
    let id = old.find((o) => o.name.toLowerCase() === p.name.toLowerCase() && !used.has(o.id))?.id ?? slug(p.name);
    while (used.has(id)) id = `${id}_${k}`;
    used.add(id);
    return { id, name: p.name, ratePercent: p.ratePercent, accountId };
  });
}

export const taxRateRecords: RecordTypeDefinition = {
  label: "Tax rate", pluralLabel: "Tax rates",
  permissions: { read: PERM.financeView, write: PERM.settingsManage },
  batchSize: 100,
  fields,
  matchKeys: [["name"]],
  dependsOn: ["erp.account"],
  upsert: (input, ctx) => upsertRows(ctx, input, PERM.settingsManage, async (sql, row) => {
    const f = row.fields;
    const name = text(f, "name", 100);
    const active = flag(f, "active");
    let cur: Record<string, unknown> | undefined;
    let how = "";
    if (row.id && isUuid(row.id)) { [cur] = await sql`select * from one_erp.tax_rates where workspace_id = ${W(ctx)} and id = ${row.id}`; how = "linked"; }
    if (!cur && name) {
      [cur] = await sql`select * from one_erp.tax_rates where workspace_id = ${W(ctx)} and (lower(name) = lower(${name}) or lower(key) = lower(${name}))
        order by archived_at nulls first, created_at limit 1`;
      how = "name";
    }
    const blocked = modeAllows(input.mode, !!cur);
    if (blocked) return { status: "skipped", message: blocked };

    if (!cur) {
      if (row.deleted) return { status: "skipped", message: "Removed at the source and not in One: not added" };
      if (!name) throw new UserError("A tax rate needs a name");
      const parts = incomingParts(f, name);
      if (!parts) throw new UserError("A tax rate needs a rate (percent) or its parts");
      const accountId = await taxAccount(sql, ctx, text(f, "account", 300));
      const components = withIds(parts, [], accountId);
      // inactive at the source: added archived, so old documents can still use it
      const [r] = await sql`insert into one_erp.tax_rates (workspace_id, key, name, components, archived_at)
        values (${W(ctx)}, ${null}, ${name}, ${sql.json(components as never)}, ${active === false ? new Date() : null}) returning id`;
      const id = String(r!.id);
      await markImported(sql, ctx, "erp.tax_rate", id, input, row, true);
      await ctx.audit.log({ action: "erp.tax_rate.created", targetType: "tax_rate", targetId: id, data: { name, components, imported: input.source.provider } });
      return { status: "created", id, message: active === false ? addedArchivedMessage(input) : undefined };
    }

    const id = String(cur.id);
    const one = taxFields(cur);
    if (row.deleted || active === false) {
      if (cur.key != null) return { status: "unchanged", id, message: "One's own rate for your country stays active (archive it in Operations settings if you don't use it)" };
      if (!one.active) { await markImported(sql, ctx, "erp.tax_rate", id, input, row, false); return { status: "unchanged", id }; }
      if (await madeInOne(sql, ctx, "erp.tax_rate", id)) { await markImported(sql, ctx, "erp.tax_rate", id, input, row, false); return { status: "unchanged", id, message: keptActiveMessage(input.source.provider, Boolean(row.deleted)) }; }
      await sql`update one_erp.tax_rates set archived_at = now() where workspace_id = ${W(ctx)} and id = ${id}`;
      await markImported(sql, ctx, "erp.tax_rate", id, input, row, false);
      return { status: "archived", id, message: "Archived rates stay on past documents and reports" };
    }
    const incoming: Fields = {};
    if (name) incoming.name = name;
    const parts = incomingParts(f, name ?? String(one.name));
    if (parts) incoming.components = parts.map(partText);
    if (f.account !== undefined && text(f, "account", 300)) incoming.account = await taxAccount(sql, ctx, text(f, "account", 300));
    const prev: Fields | undefined = row.previous ? (() => {
      const p: Fields = {};
      if (row.previous!.name !== undefined) p.name = text(row.previous!, "name", 100);
      try { const pp = incomingParts(row.previous!, String(p.name ?? one.name)); if (pp) p.components = pp.map(partText); } catch { /* old shape: treat as unknown */ }
      return p;
    })() : undefined;
    const { patch, conflicts } = mergeFields(prev, { name: one.name ?? null, components: one.components ?? null, account: one.account ?? null }, incoming, input.conflictPolicy);
    if (patch.name !== undefined) {
      const [dup] = await sql`select 1 from one_erp.tax_rates where workspace_id = ${W(ctx)} and lower(name) = lower(${String(patch.name)}) and id <> ${id} and archived_at is null`;
      if (dup) { delete patch.name; conflicts.push({ field: "name", one: one.name ?? null, incoming: incoming.name ?? null }); }
    }
    const restore = active === true && !one.active;
    if (!Object.keys(patch).length && !restore) {
      await markImported(sql, ctx, "erp.tax_rate", id, input, row, false);
      return { status: conflicts.length ? "conflict" : "unchanged", id, conflicts };
    }
    const oldComps = (cur.components as TaxComponent[] | null) ?? [];
    const accountId = String(patch.account ?? one.account ?? (await systemAccount(sql, ctx, "salesTax")));
    const comps = patch.components !== undefined && parts ? withIds(parts, oldComps, accountId)
      : patch.account !== undefined ? oldComps.map((c) => ({ ...c, accountId })) : oldComps;
    await sql`update one_erp.tax_rates set name = ${String(patch.name ?? one.name)}, components = ${sql.json(comps as never)},
      archived_at = ${restore ? null : (cur.archived_at ?? null)} where workspace_id = ${W(ctx)} and id = ${id}`;
    await markImported(sql, ctx, "erp.tax_rate", id, input, row, false);
    await ctx.audit.log({ action: "erp.tax_rate.updated", targetType: "tax_rate", targetId: id, data: { name: patch.name ?? one.name, components: comps, imported: input.source.provider } });
    const notes = [`Matched by ${how}`];
    if (patch.components !== undefined && !same(one.components, incoming.components)) notes.push("documents already in the books keep the tax they were posted with");
    return { status: conflicts.length ? "conflict" : "updated", id, conflicts, message: notes.join("; ") };
  }),
  list: async (input, ctx) => {
    ctx.requirePermission(PERM.financeView);
    await setupOnce(ctx);
    const lim = limitOf(input);
    const { after, afterId } = cursorOf(input);
    const rows = await ctx.db.tx((sql) => sql`select *, updated_at as _at, updated_at::text as _ts from one_erp.tax_rates
      where workspace_id = ${W(ctx)} and (updated_at, id) > (${after}::text::timestamptz, ${afterId}::uuid)
      ${input.updatedSince ? sql`and updated_at >= ${input.updatedSince}` : sql``}
      ${input.ids?.length ? sql`and id = any(${input.ids.filter(isUuid)}::uuid[])` : sql``}
      order by updated_at, id limit ${lim}`);
    return { rows: rows.map((r) => ({ id: String(r.id), updatedAt: iso(r._at), fields: taxFields(r) })), nextCursor: nextCursor(rows, lim) };
  },
  removeImported: async (input, ctx) => {
    ctx.requirePermission(PERM.settingsManage);
    return ctx.db.tx(async (sql) => {
      const { ok, kept } = await removable(sql, ctx, "erp.tax_rate", input, async (id) => {
        const [r] = await sql`select * from one_erp.tax_rates where workspace_id = ${W(ctx)} and id = ${id}`;
        return r ? taxFields(r) : null;
      });
      const removed: string[] = [];
      for (const id of ok) {
        const [u] = await sql`select (exists (select 1 from one_erp.invoice_lines where workspace_id = ${W(ctx)} and tax_rate_id = ${id})
          or exists (select 1 from one_erp.expense_lines where workspace_id = ${W(ctx)} and tax_rate_id = ${id})
          or exists (select 1 from one_erp.journal_lines where workspace_id = ${W(ctx)} and tax_rate_id = ${id})
          or exists (select 1 from one_erp.bank_rules where workspace_id = ${W(ctx)} and action->>'taxRateId' = ${id}::text)
          or exists (select 1 from one_erp.purchase_order_lines where workspace_id = ${W(ctx)} and tax_rate_id = ${id})
          or exists (select 1 from one_erp.items where workspace_id = ${W(ctx)} and (sale_tax_rate_id = ${id} or purchase_tax_rate_id = ${id}))) as used`;
        if (u?.used) {
          await sql`update one_erp.tax_rates set archived_at = coalesce(archived_at, now()) where workspace_id = ${W(ctx)} and id = ${id}`;
          kept.push({ id, reason: "Used by documents or products in One, so it was archived instead of deleted." });
          continue;
        }
        await sql`delete from one_erp.tax_rates where workspace_id = ${W(ctx)} and id = ${id}`;
        await sql`delete from one_erp.record_imports where workspace_id = ${W(ctx)} and record_type = 'erp.tax_rate' and record_id = ${id}`;
        removed.push(id);
      }
      return { removed, kept };
    });
  },
};
