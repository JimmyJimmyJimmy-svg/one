/**
 * Master-data record types: erp.account, erp.customer, erp.supplier, erp.item.
 * Field keys use integrations' neutral names (providers/types.ts) so connector fields map without a mapping table.
 */
import type { ModuleContext, RecordFieldDefinition, RecordListInput, RecordListResult, RecordRemoveInput, RecordTypeDefinition, RecordUpsertInput, Sql } from "@one/contract";
import { PERM } from "../server/permissions.ts";
import { setupOnce } from "../server/books.ts";
import { cleanSku } from "../areas/inventory/helpers.ts";
import { isUuid, UserError } from "../server/util.ts";
import { BASE_ACCOUNTS } from "../domain/coa.ts";
import {
  addedArchivedMessage, currencyValue, flag, importMarker, providerName, dropCaseOnlyName, keptActiveMessage, madeInOne, markImported, mergeFields, minor, modeAllows, num, resolveRef, same, text, upsertRows,
  type ErpRecordType, type Fields, type RowHandlerResult,
} from "./shared.ts";

const W = (ctx: ModuleContext) => ctx.workspace.id;

/* ───────── shared paging + removal ───────── */

export function cursorOf(input: RecordListInput): { after: string; afterId: string } {
  if (!input.cursor) return { after: "1970-01-01T00:00:00.000Z", afterId: "00000000-0000-0000-0000-000000000000" };
  const [after, afterId] = Buffer.from(input.cursor, "base64url").toString("utf8").split("|");
  if (!after || !afterId || !isUuid(afterId) || !/^\d{4}-\d{2}-\d{2}[ T][\d:.]+([+-]\d{2}(:?\d{2})?|Z)?$/.test(after)) throw new UserError("This export link is out of date. Start again.");
  return { after, afterId };
}
/** Cursor from the raw rows: `_ts` = the ordering timestamp as text (full microseconds; an ISO string drops them). */
export const nextCursor = (raw: readonly Record<string, unknown>[], limit: number): string | null =>
  raw.length < limit ? null : Buffer.from(`${String(raw.at(-1)!._ts)}|${String(raw.at(-1)!.id)}`, "utf8").toString("base64url");
export const limitOf = (input: RecordListInput) => Math.max(1, Math.min(500, Math.floor(input.limit || 100)));
export const iso = (v: unknown) => new Date(v as string).toISOString();

/** Which records an undo may delete: created by an import and unchanged since its last write. */
export async function removable(
  sql: Sql, ctx: ModuleContext, type: ErpRecordType, input: RecordRemoveInput,
  current: (id: string) => Promise<Fields | null>,
): Promise<{ ok: string[]; kept: { id: string; reason: string }[] }> {
  const ok: string[] = [];
  const kept: { id: string; reason: string }[] = [];
  const last = new Map((input.items ?? []).map((x) => [x.id, x.lastValues]));
  for (const id of new Set([...input.ids, ...(input.items ?? []).map((x) => x.id)])) {
    if (!isUuid(id)) { kept.push({ id, reason: "Not found" }); continue; }
    const m = await importMarker(sql, ctx, type, id);
    if (!m?.createdByImport) { kept.push({ id, reason: m ? "This record was in One before the import; only the import's changes came from outside." : "This record was made in One, not imported." }); continue; }
    const cur = await current(id);
    if (!cur) { kept.push({ id, reason: "Not found" }); continue; }
    const lv = last.get(id);
    if (lv) {
      const changed = Object.entries(lv).filter(([k, v]) => k in cur && !same(cur[k], v)).map(([k]) => k);
      if (changed.length) { kept.push({ id, reason: `Changed in One since the import (${changed.slice(0, 3).join(", ")}).` }); continue; }
    }
    ok.push(id);
  }
  return { ok, kept };
}

const archiveField: RecordFieldDefinition = { key: "active", label: "Active", type: "boolean", aliases: ["is active", "status"] };

/* ───────── accounts ───────── */

const ACCOUNT_TYPES = ["asset", "liability", "equity", "income", "expense"] as const;
// ar / ap / tax are role hints only: they let a source's receivable, payable and sales-tax accounts take the place of
// One's own; an account created from them is an ordinary one ("other"), since One keeps one account per role.
const IMPORT_SUBTYPES = ["bank", "cash", "other", "ar", "ap", "tax"] as const;
const TYPE_BLOCK: Record<string, number> = { asset: 1000, liability: 2000, equity: 3000, income: 4000, expense: 5000 };

function accountFields(r: Record<string, unknown>): Fields {
  return { id: String(r.id), code: String(r.code), name: String(r.name), type: String(r.type), subtype: String(r.subtype), description: String(r.description ?? ""), active: r.archived_at == null, system: Boolean(r.is_system) };
}

async function freeCode(sql: Sql, ctx: ModuleContext, type: string): Promise<string> {
  const rows = await sql`select code from one_erp.accounts where workspace_id = ${W(ctx)}`;
  const used = new Set(rows.map((r) => String(r.code)));
  const base = TYPE_BLOCK[type] ?? 9000;
  for (let c = base + 900; c < base + 1000; c++) if (!used.has(String(c))) return String(c);
  for (let c = base + 100; c < base + 900; c++) if (!used.has(String(c))) return String(c);
  throw new UserError("There is no free account number left for this type; give the account a code");
}

const STARTING_NAME = new Map(BASE_ACCOUNTS.map((a) => [a.code, a.name]));

async function accountUsed(sql: Sql, ctx: ModuleContext, id: string): Promise<boolean> {
  const [r] = await sql`select (exists (select 1 from one_erp.journal_lines where workspace_id = ${W(ctx)} and account_id = ${id})
    or exists (select 1 from one_erp.bank_lines bl join one_erp.bank_accounts b on b.id = bl.bank_account_id where b.workspace_id = ${W(ctx)} and b.account_id = ${id})
    or exists (select 1 from one_erp.invoice_lines where workspace_id = ${W(ctx)} and account_id = ${id})
    or exists (select 1 from one_erp.expense_lines where workspace_id = ${W(ctx)} and account_id = ${id})
    or exists (select 1 from one_erp.items where workspace_id = ${W(ctx)} and (income_account_id = ${id} or expense_account_id = ${id}))
    or exists (select 1 from one_erp.payments where workspace_id = ${W(ctx)} and account_id = ${id})) as used`;
  return Boolean(r?.used);
}

export const accountRecords: RecordTypeDefinition = {
  label: "Account", pluralLabel: "Chart of accounts",
  permissions: { read: PERM.financeView, write: PERM.ledgerManage },
  batchSize: 100,
  fields: [
    { key: "id", label: "One id", type: "string", readOnly: true },
    { key: "code", label: "Code", type: "string", matchKey: true, aliases: ["account code", "number", "account number", "acctnum"] },
    { key: "name", label: "Name", type: "string", required: true, matchKey: true, aliases: ["account name", "account"] },
    { key: "type", label: "Type", type: "select", options: ACCOUNT_TYPES.map((v) => ({ value: v, label: v[0]!.toUpperCase() + v.slice(1) })), aliases: ["account type", "classification"] },
    { key: "subtype", label: "Kind", type: "select", options: [{ value: "bank", label: "Bank account" }, { value: "cash", label: "Cash" }, { value: "other", label: "Other" }] },
    { key: "description", label: "Description", type: "text" },
    archiveField,
    { key: "system", label: "Used automatically", type: "boolean", readOnly: true },
  ],
  matchKeys: [["code"], ["name"]],
  upsert: (input, ctx) => upsertRows(ctx, input, PERM.ledgerManage, async (sql, row) => {
    const f = row.fields;
    const code = text(f, "code", 20);
    const name = text(f, "name", 200);
    const typeRaw = text(f, "type", 20)?.toLowerCase() ?? null;
    const type = typeRaw === "revenue" ? "income" : typeRaw;
    if (type && !(ACCOUNT_TYPES as readonly string[]).includes(type)) throw new UserError(`Account type "${typeRaw}" is not one of asset, liability, equity, income, expense`);
    const sub = text(f, "subtype", 20)?.toLowerCase() ?? null;
    if (sub && !(IMPORT_SUBTYPES as readonly string[]).includes(sub)) throw new UserError(`Kind "${sub}" must be bank, cash, other, ar (money owed by customers), ap (money owed to suppliers) or tax (sales tax)`);
    const active = flag(f, "active");
    let cur: Record<string, unknown> | undefined;
    let how = "";
    if (row.id && isUuid(row.id)) { [cur] = await sql`select * from one_erp.accounts where workspace_id = ${W(ctx)} and id = ${row.id}`; how = "linked"; }
    let clash: Record<string, unknown> | undefined;
    if (!cur && code) { [cur] = await sql`select * from one_erp.accounts where workspace_id = ${W(ctx)} and code = ${code}`; how = "code"; }
    if (cur && how === "code" && name && name.toLowerCase() !== String(cur.name).trim().toLowerCase()) {
      // Same code, different name. One's untouched starting account takes the source's
      // name when it plays the same part; anything else is a different account: added under a free code, never merged.
      const starting = STARTING_NAME.get(String(cur.code)) === String(cur.name) && !(await importMarker(sql, ctx, "erp.account", String(cur.id)));
      // same part = same type AND same kind: bank/cash and One's role accounts (receivable, payable, sales tax...) need
      // the source to say so (subtype); a plain account only takes a plain one. No type given = not the same part.
      const curSub = String(cur.subtype);
      const sameKind = type === String(cur.type) && (curSub === "other" ? !sub || sub === "other" : sub === curSub);
      const takesOver = starting && sameKind && active !== false && !row.deleted && (Boolean(cur.is_system) || !(await accountUsed(sql, ctx, String(cur.id))));
      if (takesOver && input.mode === "create_only") return { status: "skipped", message: `Already in One as "${String(cur.name)}" (${code}); this import only adds new records` };
      if (takesOver) {
        const id = String(cur.id);
        const desc = String(cur.description ?? "") || (f.description !== undefined ? (text(f, "description") ?? "") : "");
        await sql`update one_erp.accounts set name = ${name}, description = ${desc} where workspace_id = ${W(ctx)} and id = ${id}`;
        await markImported(sql, ctx, "erp.account", id, input, row, false);
        await sql`update one_erp.record_imports set replaced = ${sql.json({ name: String(cur.name), description: String(cur.description ?? ""), wrote: name, wroteDescription: desc } as never)}
          where workspace_id = ${W(ctx)} and record_type = 'erp.account' and record_id = ${id}`;
        // integrations shows this sentence on the connection page by matching "starting account": change both together
        return { status: "updated", id, message: `One's starting account "${String(cur.name)}" (${code}) is now "${name}", the ${providerName(input.source.provider)} name` };
      }
      clash = cur;
      cur = undefined;
    }
    if (!cur && name) { [cur] = await sql`select * from one_erp.accounts where workspace_id = ${W(ctx)} and lower(name) = lower(${name}) order by archived_at nulls first, code limit 1`; how = "name"; }
    const blocked = modeAllows(input.mode, !!cur);
    if (blocked) return { status: "skipped", message: blocked };

    if (!cur) {
      // removed at the source: nothing to add. Inactive (QuickBooks Active=false, Xero ARCHIVED): add it archived, so old
      // documents that use it can still point at it.
      if (row.deleted) return { status: "skipped", message: "Removed at the source and not in One: not added" };
      if (!name) throw new UserError("An account needs a name");
      if (!type) throw new UserError("An account needs a type (asset, liability, equity, income or expense)");
      const subtype = sub === "bank" || sub === "cash" ? (type === "asset" ? sub : null) : "other";
      if (!subtype) throw new UserError("Bank and cash accounts must be assets");
      const c = code && !clash ? code : await freeCode(sql, ctx, type);
      const [r] = await sql`insert into one_erp.accounts (workspace_id, code, name, type, subtype, description, archived_at)
        values (${W(ctx)}, ${c}, ${name}, ${type}, ${subtype}, ${text(f, "description") ?? ""}, ${active === false ? new Date() : null}) returning *`;
      if (subtype === "bank") {
        const books = await sql`select base_currency from one_erp.books where workspace_id = ${W(ctx)}`;
        await sql`insert into one_erp.bank_accounts (workspace_id, account_id, name, currency, archived_at) values (${W(ctx)}, ${r!.id}, ${name}, ${currencyValue(f) ?? String(books[0]?.base_currency ?? "USD")}, ${active === false ? new Date() : null})`;
      }
      await markImported(sql, ctx, "erp.account", String(r!.id), input, row, true);
      await ctx.audit.log({ action: "erp.account.created", targetType: "account", targetId: String(r!.id), data: { code: c, name, type, archived: active === false, imported: input.source.provider } });
      const msgs = [clash ? `Code ${code} is One's account "${String(clash.name)}", so this was added as ${c}` : code ? null : `Given code ${c}`, active === false ? addedArchivedMessage(input) : null].filter(Boolean);
      return { status: "created", id: String(r!.id), message: msgs.length ? msgs.join("; ") : undefined };
    }

    const one = accountFields(cur);
    const id = String(one.id);
    if (row.deleted || active === false) {
      if (one.system) { await markImported(sql, ctx, "erp.account", id, input, row, false); return { status: "unchanged", id, message: "Used automatically by One, so it stays active" }; }
      if (!one.active) return { status: "unchanged", id };
      if (await madeInOne(sql, ctx, "erp.account", id)) { await markImported(sql, ctx, "erp.account", id, input, row, false); return { status: "unchanged", id, message: keptActiveMessage(input.source.provider, Boolean(row.deleted)) }; }
      await sql`update one_erp.accounts set archived_at = now() where workspace_id = ${W(ctx)} and id = ${id}`;
      await sql`update one_erp.bank_accounts set archived_at = coalesce(archived_at, now()) where workspace_id = ${W(ctx)} and account_id = ${id}`;
      await markImported(sql, ctx, "erp.account", id, input, row, false);
      return { status: "archived", id };
    }
    const incoming: Fields = {};
    if (name) incoming.name = name;
    if (code) incoming.code = code;
    if (type) incoming.type = type;
    if (f.description !== undefined) incoming.description = text(f, "description") ?? "";
    const notes: string[] = [`Matched by ${how}`];
    // A name that differs only by letter case is the same name
    // (One's spelling stays). In a sync, a code is One's once the two sides disagree on it: a first import that links by
    // name, or a link whose last-seen source code was never One's. Link only; the message gives both codes. A file import
    // still shows the conflict (or renumbers with take_incoming), so a user can renumber a chart on purpose.
    const base = dropCaseOnlyName(incoming, one, row.previous);
    const keptApart = row.previous === undefined ? how === "name" : row.previous.code != null && String(row.previous.code) !== String(one.code);
    if (input.source.kind === "sync" && keptApart && code && code !== String(one.code)) {
      delete incoming.code;
      notes.push(`One keeps code ${String(one.code)} (${providerName(input.source.provider)} code ${code})`);
    }
    // One posts to its built-in accounts by code (SYSTEM_ACCOUNTS): an import never renumbers them, as in Accounts
    if (one.system && incoming.code !== undefined && incoming.code !== String(one.code)) {
      delete incoming.code;
      notes.push(`code ${String(one.code)} kept: used automatically by One`);
    }
    const { patch, conflicts } = mergeFields(base, one, incoming, input.conflictPolicy);
    if (patch.type !== undefined) {
      const [used] = await sql`select 1 from one_erp.journal_lines where workspace_id = ${W(ctx)} and account_id = ${id} limit 1`;
      if (one.system || used) { delete patch.type; notes.push("type kept: the account already has entries"); }
    }
    if (patch.code !== undefined) {
      const [dup] = await sql`select 1 from one_erp.accounts where workspace_id = ${W(ctx)} and code = ${String(patch.code)} and id <> ${id}`;
      if (dup) { delete patch.code; notes.push(`code ${String(incoming.code)} is used by another account`); }
    }
    if (active === true && !one.active) patch.active = true;
    if (!Object.keys(patch).length) {
      await markImported(sql, ctx, "erp.account", id, input, row, false);
      return { status: conflicts.length ? "conflict" : "unchanged", id, conflicts, message: notes.length > 1 ? notes.join("; ") : undefined };
    }
    await sql`update one_erp.accounts set
      code = ${String(patch.code ?? one.code)}, name = ${String(patch.name ?? one.name)}, type = ${String(patch.type ?? one.type)},
      description = ${String(patch.description ?? one.description)}, archived_at = ${patch.active === true ? null : (cur.archived_at ?? null)}
      where workspace_id = ${W(ctx)} and id = ${id}`;
    if (patch.active === true) await sql`update one_erp.bank_accounts set archived_at = null where workspace_id = ${W(ctx)} and account_id = ${id}`;
    await markImported(sql, ctx, "erp.account", id, input, row, false);
    // a taken-over starting account renamed again by the source: undo still recognises the import's name
    if (patch.name !== undefined || patch.description !== undefined)
      await sql`update one_erp.record_imports set replaced = replaced
          || ${sql.json((patch.name !== undefined ? { wrote: String(patch.name) } : {}) as never)}::jsonb
          || ${sql.json((patch.description !== undefined ? { wroteDescription: String(patch.description) } : {}) as never)}::jsonb
        where workspace_id = ${W(ctx)} and record_type = 'erp.account' and record_id = ${id} and replaced is not null
          and (${patch.name === undefined} or replaced->>'wrote' = ${String(one.name)})`;
    return { status: conflicts.length ? "conflict" : "updated", id, conflicts, message: notes.join("; ") };
  }),
  list: async (input, ctx) => {
    ctx.requirePermission(PERM.financeView);
    await setupOnce(ctx);
    const lim = limitOf(input);
    const { after, afterId } = cursorOf(input);
    // updated_at (migration 0005, trigger-kept) covers renames and archiving
    const rows = await ctx.db.tx((sql) => sql`select * from (select *, updated_at as _at, updated_at::text as _ts
        from one_erp.accounts where workspace_id = ${W(ctx)}) a
      where (_at, id) > (${after}::text::timestamptz, ${afterId}::uuid)
      ${input.updatedSince ? sql`and _at >= ${input.updatedSince}` : sql``}
      ${input.ids?.length ? sql`and id = any(${input.ids.filter(isUuid)}::uuid[])` : sql``}
      order by _at, id limit ${lim}`);
    const out = rows.map((r) => ({ id: String(r.id), updatedAt: iso(r._at), fields: accountFields(r) }));
    return { rows: out, nextCursor: nextCursor(rows, lim) } satisfies RecordListResult;
  },
  removeImported: async (input, ctx) => {
    ctx.requirePermission(PERM.ledgerManage);
    return ctx.db.tx(async (sql) => {
      const { ok, kept } = await removable(sql, ctx, "erp.account", input, async (id) => {
        const [r] = await sql`select * from one_erp.accounts where workspace_id = ${W(ctx)} and id = ${id}`;
        return r ? accountFields(r) : null;
      });
      // starting accounts an import took over (migration 0006 replaced) get their name back while they still carry
      // exactly the name the import wrote; a name the user chose since stays
      for (const k of kept) {
        if (!isUuid(k.id)) continue;
        const [a] = await sql`select a.name, a.description, ri.replaced from one_erp.accounts a join one_erp.record_imports ri
            on ri.workspace_id = a.workspace_id and ri.record_type = 'erp.account' and ri.record_id = a.id and not ri.created_by_import
          where a.workspace_id = ${W(ctx)} and a.id = ${k.id} and ri.replaced is not null`;
        const rep = a?.replaced as { name?: string; description?: string; wrote?: string; wroteDescription?: string } | null | undefined;
        if (!a || !rep?.name || String(a.name) !== rep.wrote) continue;
        const curDesc = String(a.description ?? "");
        await sql`update one_erp.accounts set name = ${rep.name}, description = ${curDesc === "" || curDesc === (rep.wroteDescription ?? "") ? (rep.description ?? "") : curDesc}
          where workspace_id = ${W(ctx)} and id = ${k.id}`;
        await sql`delete from one_erp.record_imports where workspace_id = ${W(ctx)} and record_type = 'erp.account' and record_id = ${k.id}`;
        k.reason = `One's starting account; its name went back to "${rep.name}".`;
      }
      const removed: string[] = [];
      for (const id of ok) {
        if (await accountUsed(sql, ctx, id)) {
          await sql`update one_erp.accounts set archived_at = coalesce(archived_at, now()) where workspace_id = ${W(ctx)} and id = ${id} and not is_system`;
          kept.push({ id, reason: "Used by entries or documents in One, so it was archived instead of deleted." });
          continue;
        }
        await sql`delete from one_erp.bank_accounts where workspace_id = ${W(ctx)} and account_id = ${id}`;
        await sql`delete from one_erp.accounts where workspace_id = ${W(ctx)} and id = ${id} and not is_system`;
        await sql`delete from one_erp.record_imports where workspace_id = ${W(ctx)} and record_type = 'erp.account' and record_id = ${id}`;
        removed.push(id);
      }
      return { removed, kept };
    });
  },
};

/* ───────── customers + suppliers (parties) ───────── */

/** One address text from the neutral parts (address, city, region, postal_code, country). */
export function composeAddress(f: Fields): string | null {
  const parts = ["address", "city", "region", "postal_code", "country"];
  if (!parts.some((k) => f[k] !== undefined)) return null;
  const line2 = [text(f, "city", 100), text(f, "region", 100), text(f, "postal_code", 20)].filter(Boolean).join(" ");
  return [text(f, "address", 500), line2, text(f, "country", 100)].filter(Boolean).join("\n");
}

function partyIncoming(f: Fields): Fields {
  const inc: Fields = {};
  const put = (k: string, v: string | number | null | undefined) => { if (v !== undefined) inc[k] = v; };
  if (f.name !== undefined) put("name", text(f, "name", 200));
  if (f.email !== undefined) {
    const e = text(f, "email", 200)?.toLowerCase() ?? null;
    if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new UserError(`Email "${e}" does not look like an email address`);
    put("email", e);
  }
  if (f.phone !== undefined) put("phone", text(f, "phone", 50));
  if (f.tax_id !== undefined) put("tax_id", text(f, "tax_id", 50));
  if (f.notes !== undefined) put("notes", text(f, "notes", 5000) ?? "");
  if (f.currency !== undefined) put("currency", currencyValue(f));
  if (f.payment_terms_days !== undefined) {
    const d = num(f, "payment_terms_days", "Payment terms");
    if (d !== null && (!Number.isInteger(d) || d < 0 || d > 365)) throw new UserError("Payment terms must be 0 to 365 days");
    put("payment_terms_days", d);
  }
  const addr = composeAddress(f);
  if (addr !== null) put("address", addr);
  return inc;
}

function partyFields(r: Record<string, unknown>): Fields {
  return {
    id: String(r.id), name: String(r.name), email: (r.email as string | null) ?? null, phone: (r.phone as string | null) ?? null,
    address: String(r.address ?? ""), tax_id: (r.tax_number as string | null) ?? null, currency: (r.currency as string | null) ?? null,
    payment_terms_days: r.payment_terms_days == null ? null : Number(r.payment_terms_days), notes: String(r.notes ?? ""), active: r.archived_at == null,
  };
}

const partyFieldDefs = (who: string): RecordFieldDefinition[] => [
  { key: "id", label: "One id", type: "string", readOnly: true },
  { key: "name", label: "Name", type: "string", required: true, matchKey: true, aliases: [`${who} name`, "company", "company name", "display name"] },
  { key: "email", label: "Email", type: "email", matchKey: true, aliases: ["email address"] },
  { key: "phone", label: "Phone", type: "phone", aliases: ["phone number", "telephone"] },
  { key: "address", label: "Address", type: "text", aliases: ["street", "billing address", "address line 1"] },
  { key: "city", label: "City", type: "string" },
  { key: "region", label: "State / province", type: "string", aliases: ["state", "province"] },
  { key: "postal_code", label: "Postal code", type: "string", aliases: ["zip", "zip code", "postcode"] },
  { key: "country", label: "Country", type: "string" },
  { key: "tax_id", label: "Tax number", type: "string", aliases: ["tax number", "vat number", "gst number", "ein"] },
  { key: "currency", label: "Currency", type: "string" },
  { key: "payment_terms_days", label: "Payment terms (days)", type: "number", aliases: ["terms"] },
  { key: "notes", label: "Notes", type: "text" },
  archiveField,
];

function partyRecords(type: "erp.customer" | "erp.supplier"): RecordTypeDefinition {
  const kind = type === "erp.customer" ? "customer" : "supplier";
  const read = kind === "customer" ? PERM.invoiceView : PERM.expenseManage;
  const write = kind === "customer" ? PERM.invoiceManage : PERM.expenseManage;
  const kinds = [kind, "both"];
  return {
    label: kind === "customer" ? "Customer" : "Supplier", pluralLabel: kind === "customer" ? "Customers" : "Suppliers",
    permissions: { read, write },
    batchSize: 100,
    fields: partyFieldDefs(kind),
    matchKeys: [["email"], ["name"]],
    upsert: (input, ctx) => upsertRows(ctx, input, write, async (sql, row): Promise<RowHandlerResult> => {
      const inc = partyIncoming(row.fields);
      const prev = row.previous ? partyIncoming(row.previous) : undefined;
      const active = flag(row.fields, "active");
      let cur: Record<string, unknown> | undefined;
      let how = "";
      if (row.id && isUuid(row.id)) { [cur] = await sql`select * from one_erp.parties where workspace_id = ${W(ctx)} and id = ${row.id}`; how = "linked"; }
      if (!cur && inc.email) { [cur] = await sql`select * from one_erp.parties where workspace_id = ${W(ctx)} and lower(email) = ${String(inc.email)} order by archived_at nulls first, (kind = any(${kinds})) desc, created_at limit 1`; how = "email"; }
      if (!cur && inc.name) {
        [cur] = await sql`select * from one_erp.parties where workspace_id = ${W(ctx)} and lower(name) = lower(${String(inc.name)})
          ${inc.email ? sql`and (email is null or lower(email) = ${String(inc.email)})` : sql``}
          order by archived_at nulls first, (kind = any(${kinds})) desc, created_at limit 1`;
        how = "name";
      }
      const blocked = modeAllows(input.mode, !!cur);
      if (blocked) return { status: "skipped", message: blocked };
      if (!cur) {
        // inactive at the source: added archived so its old documents can link to it; removed at the source: not added
        if (row.deleted) return { status: "skipped", message: "Removed at the source and not in One: not added" };
        if (!inc.name) throw new UserError(`A ${kind} needs a name`);
        const [r] = await sql`insert into one_erp.parties (workspace_id, kind, name, email, phone, tax_number, address, currency, payment_terms_days, notes, archived_at)
          values (${W(ctx)}, ${kind}, ${String(inc.name)}, ${(inc.email as string | null) ?? null}, ${(inc.phone as string | null) ?? null}, ${(inc.tax_id as string | null) ?? null},
            ${(inc.address as string | null) ?? ""}, ${(inc.currency as string | null) ?? null}, ${(inc.payment_terms_days as number | null) ?? null}, ${(inc.notes as string | null) ?? ""},
            ${active === false ? new Date() : null}) returning *`;
        const id = String(r!.id);
        await indexParty(ctx, r!);
        await markImported(sql, ctx, type, id, input, row, true);
        return { status: "created", id, message: active === false ? addedArchivedMessage(input) : undefined };
      }
      const id = String(cur.id);
      // Security: a match that is also (or only) the OTHER side needs that side's permission too,
      // so a supplier import cannot rewrite a customer's email (where invoices and payment links go), and vice versa.
      if (String(cur.kind) !== kind) {
        const other = kind === "customer" ? "supplier" : "customer";
        const mayOther = other === "customer" ? ctx.can(PERM.invoiceManage) : ctx.can(PERM.expenseManage) || ctx.can(PERM.purchaseManage);
        if (!mayOther) return { status: "skipped", id, message: `Matches a ${other} in One; changing it needs permission to manage ${other}s` };
      }
      const one = partyFields(cur);
      const widen = !kinds.includes(String(cur.kind));
      if (row.deleted || active === false) {
        if (!one.active) return { status: "unchanged", id };
        // a party that is both customer and supplier stays while the other side still uses it
        if (String(cur.kind) === "both") return { status: "unchanged", id, message: `Inactive at the source; kept because it is also a ${kind === "customer" ? "supplier" : "customer"} in One` };
        if (await madeInOne(sql, ctx, type, id)) { await markImported(sql, ctx, type, id, input, row, false); return { status: "unchanged", id, message: keptActiveMessage(input.source.provider, Boolean(row.deleted)) }; }
        await sql`update one_erp.parties set archived_at = now(), updated_at = now() where workspace_id = ${W(ctx)} and id = ${id}`;
        await markImported(sql, ctx, type, id, input, row, false);
        return { status: "archived", id };
      }
      const { patch, conflicts } = mergeFields(dropCaseOnlyName(inc, one, prev), one, inc, input.conflictPolicy);
      if (active === true && !one.active) patch.active = true;
      if (patch.email) {
        // never take an email another party already uses (it is the match key)
        const [dup] = await sql`select 1 from one_erp.parties where workspace_id = ${W(ctx)} and lower(email) = ${String(patch.email)} and id <> ${id} and archived_at is null`;
        if (dup) delete patch.email;
      }
      if (!Object.keys(patch).length && !widen) {
        await markImported(sql, ctx, type, id, input, row, false);
        return { status: conflicts.length ? "conflict" : "unchanged", id, conflicts };
      }
      const v = { ...one, ...patch };
      const [u] = await sql`update one_erp.parties set kind = ${widen ? "both" : String(cur.kind)}, name = ${String(v.name)}, email = ${(v.email as string | null) ?? null},
        phone = ${(v.phone as string | null) ?? null}, tax_number = ${(v.tax_id as string | null) ?? null}, address = ${String(v.address ?? "")},
        currency = ${(v.currency as string | null) ?? null}, payment_terms_days = ${(v.payment_terms_days as number | null) ?? null}, notes = ${String(v.notes ?? "")},
        archived_at = ${patch.active === true ? null : (cur.archived_at ?? null)}, updated_at = now()
        where workspace_id = ${W(ctx)} and id = ${id} returning *`;
      await indexParty(ctx, u!);
      await markImported(sql, ctx, type, id, input, row, false);
      return { status: conflicts.length ? "conflict" : "updated", id, conflicts, message: `Matched by ${how}${widen ? `; now both customer and supplier` : ""}` };
    }),
    list: async (input, ctx) => {
      ctx.requirePermission(read);
      await setupOnce(ctx);
      const lim = limitOf(input);
      const { after, afterId } = cursorOf(input);
      const rows = await ctx.db.tx((sql) => sql`select *, updated_at::text as _ts from one_erp.parties where workspace_id = ${W(ctx)} and kind = any(${kinds})
        and (updated_at, id) > (${after}::text::timestamptz, ${afterId}::uuid)
        ${input.updatedSince ? sql`and updated_at >= ${input.updatedSince}` : sql``}
        ${input.ids?.length ? sql`and id = any(${input.ids.filter(isUuid)}::uuid[])` : sql``}
        order by updated_at, id limit ${lim}`);
      const out = rows.map((r) => ({ id: String(r.id), updatedAt: iso(r.updated_at), fields: partyFields(r) }));
      return { rows: out, nextCursor: nextCursor(rows, lim) };
    },
    removeImported: async (input, ctx) => {
      ctx.requirePermission(write);
      return ctx.db.tx(async (sql) => {
        const { ok, kept } = await removable(sql, ctx, type, input, async (id) => {
          const [r] = await sql`select * from one_erp.parties where workspace_id = ${W(ctx)} and id = ${id}`;
          return r ? partyFields(r) : null;
        });
        const removed: string[] = [];
        for (const id of ok) {
          const [use] = await sql`select (exists (select 1 from one_erp.invoices where workspace_id = ${W(ctx)} and party_id = ${id})
            or exists (select 1 from one_erp.expenses where workspace_id = ${W(ctx)} and party_id = ${id})
            or exists (select 1 from one_erp.payments where workspace_id = ${W(ctx)} and party_id = ${id})
            or exists (select 1 from one_erp.purchase_orders where workspace_id = ${W(ctx)} and party_id = ${id})
            or exists (select 1 from one_erp.timesheet_entries where workspace_id = ${W(ctx)} and party_id = ${id})
            or exists (select 1 from one_erp.journal_lines where workspace_id = ${W(ctx)} and party_id = ${id})) as used`;
          if (use?.used) {
            // only on void documents (an undo voids what it cannot delete): archived, the books keep the trail
            const [live] = await sql`select (exists (select 1 from one_erp.invoices where workspace_id = ${W(ctx)} and party_id = ${id} and status <> 'void')
              or exists (select 1 from one_erp.expenses where workspace_id = ${W(ctx)} and party_id = ${id} and status <> 'void')
              or exists (select 1 from one_erp.payments where workspace_id = ${W(ctx)} and party_id = ${id} and voided_at is null)
              or exists (select 1 from one_erp.purchase_orders where workspace_id = ${W(ctx)} and party_id = ${id})
              or exists (select 1 from one_erp.timesheet_entries where workspace_id = ${W(ctx)} and party_id = ${id})
              or exists (select 1 from one_erp.journal_lines l join one_erp.journal_entries e on e.id = l.entry_id
                where l.workspace_id = ${W(ctx)} and l.party_id = ${id} and e.source_type not in ('invoice','expense','payment'))
              or exists (select 1 from one_erp.bank_rules where workspace_id = ${W(ctx)} and action->>'partyId' = ${id}::text)) as live`;
            if (live?.live) { kept.push({ id, reason: "Has invoices, bills or payments in One, so kept." }); continue; }
            await sql`update one_erp.parties set archived_at = coalesce(archived_at, now()), updated_at = now() where workspace_id = ${W(ctx)} and id = ${id}`;
            await ctx.search.remove("party", id);
            kept.push({ id, reason: "Named only on voided documents, so it was archived; the books keep the trail." });
            continue;
          }
          await sql`delete from one_erp.parties where workspace_id = ${W(ctx)} and id = ${id}`;
          await sql`delete from one_erp.record_imports where workspace_id = ${W(ctx)} and record_type in ('erp.customer','erp.supplier') and record_id = ${id}`;
          await ctx.search.remove("party", id);
          removed.push(id);
        }
        return { removed, kept };
      });
    },
  };
}

async function indexParty(ctx: ModuleContext, r: Record<string, unknown>) {
  const supplierOnly = r.kind === "supplier";
  const id = String(r.id);
  if (r.archived_at) return ctx.search.remove("party", id);
  await ctx.search.index({
    type: "party", id, title: String(r.name), body: [r.email, r.address].filter(Boolean).join(" "),
    url: supplierOnly ? ctx.href("expenses", "suppliers", id) : ctx.href("invoices", "customers", id),
    permission: supplierOnly ? PERM.expenseManage : PERM.invoiceView,
  });
}

export const customerRecords = partyRecords("erp.customer");
export const supplierRecords = partyRecords("erp.supplier");

/** Find a party for a document: id, then email, then name; create when allowed. */
export async function findParty(sql: Sql, ctx: ModuleContext, kind: "customer" | "supplier", value: string | null, fallbackName: string | null, create: boolean): Promise<{ id: string; how: string; created: boolean } | null> {
  const kinds = [kind, "both"];
  const pick = async (q: Promise<Record<string, unknown>[]>) => { const [r] = await q; return r ? String(r.id) : null; };
  for (const v of [value, fallbackName]) {
    if (!v) continue;
    const m = await resolveRef(sql, ctx, kind, v,
      (id) => pick(sql`select id from one_erp.parties where workspace_id = ${W(ctx)} and id = ${id}`),
      [
        { name: "email", find: (x) => (x.includes("@") ? pick(sql`select id from one_erp.parties where workspace_id = ${W(ctx)} and lower(email) = lower(${x}) order by archived_at nulls first, (kind = any(${kinds})) desc limit 1`) : Promise.resolve(null)) },
        { name: "name", find: (x) => pick(sql`select id from one_erp.parties where workspace_id = ${W(ctx)} and lower(name) = lower(${x}) order by archived_at nulls first, (kind = any(${kinds})) desc, created_at limit 1`) },
      ]);
    if (m) {
      await sql`update one_erp.parties set kind = case when kind = any(${kinds}) then kind else 'both' end, updated_at = now() where workspace_id = ${W(ctx)} and id = ${m.id} and not (kind = any(${kinds}))`;
      return { ...m, created: false };
    }
  }
  const name = fallbackName ?? (value && !isUuid(value as unknown) && !value.includes("@") ? value : null);
  if (!create || !name) return null;
  const [r] = await sql`insert into one_erp.parties (workspace_id, kind, name) values (${W(ctx)}, ${kind}, ${name.slice(0, 200)}) returning *`;
  await indexParty(ctx, r!);
  return { id: String(r!.id), how: `new ${kind} ${name}`, created: true };
}

/* ───────── items ───────── */

function itemFields(r: Record<string, unknown>): Fields {
  return {
    id: String(r.id), sku: String(r.sku), name: String(r.name), description: String(r.description ?? ""), kind: String(r.kind), unit: String(r.unit ?? "unit"),
    unit_price_cents: Number(r.sale_price), purchase_price_cents: Number(r.purchase_price), active: r.archived_at == null,
    on_hand: r.on_hand == null ? null : Number(r.on_hand),
  };
}

export const itemRecords: RecordTypeDefinition = {
  label: "Product or service", pluralLabel: "Products and services",
  permissions: { read: PERM.inventoryView, write: PERM.inventoryManage },
  batchSize: 100,
  fields: [
    { key: "id", label: "One id", type: "string", readOnly: true },
    { key: "sku", label: "SKU", type: "string", matchKey: true, aliases: ["item code", "code", "product code"] },
    { key: "name", label: "Name", type: "string", required: true, matchKey: true, aliases: ["item", "product", "product name", "item name"] },
    { key: "description", label: "Description", type: "text" },
    { key: "kind", label: "Tracked in stock", type: "select", options: [{ value: "stock", label: "Stock item" }, { value: "service", label: "Service" }], aliases: ["type"] },
    { key: "unit", label: "Unit", type: "string" },
    { key: "unit_price_cents", label: "Sale price", type: "money", aliases: ["price", "sale price", "unit price", "rate"] },
    { key: "purchase_price_cents", label: "Purchase price", type: "money", aliases: ["cost", "purchase cost"] },
    archiveField,
    { key: "on_hand", label: "On hand", type: "number", readOnly: true },
  ],
  matchKeys: [["sku"], ["name"]],
  upsert: (input, ctx) => upsertRows(ctx, input, PERM.inventoryManage, async (sql, row) => {
    const f = row.fields;
    const inc: Fields = {};
    if (f.name !== undefined) inc.name = text(f, "name", 200);
    if (f.sku !== undefined) inc.sku = text(f, "sku", 60) ? cleanSku(text(f, "sku", 60)!) : null;
    if (f.description !== undefined) inc.description = text(f, "description", 5000) ?? "";
    if (f.unit !== undefined) inc.unit = text(f, "unit", 20) ?? "unit";
    if (f.unit_price_cents !== undefined) inc.unit_price_cents = minor(f, "unit_price_cents", "Sale price");
    if (f.purchase_price_cents !== undefined) inc.purchase_price_cents = minor(f, "purchase_price_cents", "Purchase price");
    for (const k of ["unit_price_cents", "purchase_price_cents"]) if (typeof inc[k] === "number" && (inc[k] as number) < 0) throw new UserError("Prices can't be negative");
    const kindRaw = text(f, "kind", 20)?.toLowerCase() ?? null;
    const kind = kindRaw === null ? null : ["stock", "inventory", "inventoried"].includes(kindRaw) ? "stock" : ["service", "non-inventory", "noninventory"].includes(kindRaw) ? "service" : "?";
    if (kind === "?") throw new UserError(`"${kindRaw}" must be stock or service`);
    if (kind) inc.kind = kind;
    const active = flag(f, "active");
    let cur: Record<string, unknown> | undefined;
    let how = "";
    if (row.id && isUuid(row.id)) { [cur] = await sql`select * from one_erp.items where workspace_id = ${W(ctx)} and id = ${row.id}`; how = "linked"; }
    if (!cur && inc.sku) { [cur] = await sql`select * from one_erp.items where workspace_id = ${W(ctx)} and lower(sku) = lower(${String(inc.sku)})`; how = "SKU"; }
    if (!cur && inc.name) { [cur] = await sql`select * from one_erp.items where workspace_id = ${W(ctx)} and lower(name) = lower(${String(inc.name)}) order by archived_at nulls first, created_at limit 1`; how = "name"; }
    const blocked = modeAllows(input.mode, !!cur);
    if (blocked) return { status: "skipped", message: blocked };
    if (!cur) {
      if (row.deleted) return { status: "skipped", message: "Removed at the source and not in One: not added" };
      if (!inc.name) throw new UserError("A product or service needs a name");
      let sku = (inc.sku as string | null) ?? cleanSku(String(inc.name).toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "ITEM");
      const taken = await sql`select lower(sku) as s from one_erp.items where workspace_id = ${W(ctx)} and lower(sku) like lower(${sku}) || '%'`;
      const used = new Set(taken.map((r) => String(r.s)));
      if (used.has(sku.toLowerCase())) { let k = 2; while (used.has(`${sku}-${k}`.toLowerCase())) k++; sku = `${sku}-${k}`; }
      // imports start as services unless the source says stock: stock starts at zero and an imported sale must not drive it negative
      const [r] = await sql`insert into one_erp.items (workspace_id, sku, name, description, kind, unit, sale_price, purchase_price, archived_at)
        values (${W(ctx)}, ${sku}, ${String(inc.name)}, ${String(inc.description ?? "")}, ${kind ?? "service"}, ${String(inc.unit ?? "unit")},
          ${(inc.unit_price_cents as number | null) ?? 0}, ${(inc.purchase_price_cents as number | null) ?? 0}, ${active === false ? new Date() : null}) returning *`;
      const id = String(r!.id);
      if (active !== false) await ctx.search.index({ type: "item", id, title: String(inc.name), body: [sku, inc.description].filter(Boolean).join(" "), url: ctx.href("inventory", "items", id), permission: PERM.inventoryView });
      await markImported(sql, ctx, "erp.item", id, input, row, true);
      const msgs = [inc.sku ? null : `Given SKU ${sku}`, active === false ? addedArchivedMessage(input) : null].filter(Boolean);
      return { status: "created", id, message: msgs.length ? msgs.join("; ") : undefined };
    }
    const id = String(cur.id);
    const one = itemFields(cur);
    if (row.deleted || active === false) {
      if (!one.active) return { status: "unchanged", id };
      if (await madeInOne(sql, ctx, "erp.item", id)) { await markImported(sql, ctx, "erp.item", id, input, row, false); return { status: "unchanged", id, message: keptActiveMessage(input.source.provider, Boolean(row.deleted)) }; }
      await sql`update one_erp.items set archived_at = now(), updated_at = now() where workspace_id = ${W(ctx)} and id = ${id}`;
      await ctx.search.remove("item", id);
      await markImported(sql, ctx, "erp.item", id, input, row, false);
      return { status: "archived", id };
    }
    const prev: Fields | undefined = row.previous ? { ...row.previous, ...(row.previous.sku ? { sku: cleanSku(String(row.previous.sku)) } : {}) } : undefined;
    const { patch, conflicts } = mergeFields(dropCaseOnlyName(inc, one, prev), one, inc, input.conflictPolicy);
    const notes = [`Matched by ${how}`];
    if (patch.sku !== undefined) {
      const [dup] = patch.sku ? await sql`select 1 from one_erp.items where workspace_id = ${W(ctx)} and lower(sku) = lower(${String(patch.sku)}) and id <> ${id}` : [{}];
      if (dup) { delete patch.sku; notes.push("SKU kept: used by another item or empty"); }
    }
    if (patch.kind !== undefined) {
      const [moved] = await sql`select 1 from one_erp.stock_movements where workspace_id = ${W(ctx)} and item_id = ${id} limit 1`;
      if (moved) { delete patch.kind; notes.push("kind kept: the item has stock history"); }
    }
    if (active === true && !one.active) patch.active = true;
    if (!Object.keys(patch).length) {
      await markImported(sql, ctx, "erp.item", id, input, row, false);
      return { status: conflicts.length ? "conflict" : "unchanged", id, conflicts };
    }
    const v = { ...one, ...patch };
    await sql`update one_erp.items set sku = ${String(v.sku)}, name = ${String(v.name)}, description = ${String(v.description ?? "")}, kind = ${String(v.kind)},
      unit = ${String(v.unit ?? "unit")}, sale_price = ${Number(v.unit_price_cents ?? 0)}, purchase_price = ${Number(v.purchase_price_cents ?? 0)},
      archived_at = ${patch.active === true ? null : (cur.archived_at ?? null)}, updated_at = now() where workspace_id = ${W(ctx)} and id = ${id}`;
    await ctx.search.index({ type: "item", id, title: String(v.name), body: [v.sku, v.description].filter(Boolean).join(" "), url: ctx.href("inventory", "items", id), permission: PERM.inventoryView });
    await markImported(sql, ctx, "erp.item", id, input, row, false);
    return { status: conflicts.length ? "conflict" : "updated", id, conflicts, message: notes.join("; ") };
  }),
  list: async (input, ctx) => {
    ctx.requirePermission(PERM.inventoryView);
    await setupOnce(ctx);
    const lim = limitOf(input);
    const { after, afterId } = cursorOf(input);
    const rows = await ctx.db.tx((sql) => sql`select i.*, i.updated_at::text as _ts, (select sum(on_hand) from one_erp.stock_levels s where s.workspace_id = i.workspace_id and s.item_id = i.id) as on_hand
      from one_erp.items i where i.workspace_id = ${W(ctx)} and (i.updated_at, i.id) > (${after}::text::timestamptz, ${afterId}::uuid)
      ${input.updatedSince ? sql`and i.updated_at >= ${input.updatedSince}` : sql``}
      ${input.ids?.length ? sql`and i.id = any(${input.ids.filter(isUuid)}::uuid[])` : sql``}
      order by i.updated_at, i.id limit ${lim}`);
    const out = rows.map((r) => ({ id: String(r.id), updatedAt: iso(r.updated_at), fields: itemFields(r) }));
    return { rows: out, nextCursor: nextCursor(rows, lim) };
  },
  removeImported: async (input, ctx) => {
    ctx.requirePermission(PERM.inventoryManage);
    return ctx.db.tx(async (sql) => {
      const { ok, kept } = await removable(sql, ctx, "erp.item", input, async (id) => {
        const [r] = await sql`select * from one_erp.items where workspace_id = ${W(ctx)} and id = ${id}`;
        return r ? itemFields(r) : null;
      });
      const removed: string[] = [];
      for (const id of ok) {
        const [use] = await sql`select (exists (select 1 from one_erp.invoice_lines where workspace_id = ${W(ctx)} and item_id = ${id})
          or exists (select 1 from one_erp.expense_lines where workspace_id = ${W(ctx)} and item_id = ${id})
          or exists (select 1 from one_erp.purchase_order_lines where workspace_id = ${W(ctx)} and item_id = ${id})
          or exists (select 1 from one_erp.stock_movements where workspace_id = ${W(ctx)} and item_id = ${id})) as used`;
        if (use?.used) {
          const [live] = await sql`select (exists (select 1 from one_erp.invoice_lines l join one_erp.invoices d on d.id = l.invoice_id where l.workspace_id = ${W(ctx)} and l.item_id = ${id} and d.status <> 'void')
            or exists (select 1 from one_erp.expense_lines l join one_erp.expenses d on d.id = l.expense_id where l.workspace_id = ${W(ctx)} and l.item_id = ${id} and d.status <> 'void')
            or exists (select 1 from one_erp.purchase_order_lines where workspace_id = ${W(ctx)} and item_id = ${id})
            or exists (select 1 from one_erp.stock_movements where workspace_id = ${W(ctx)} and item_id = ${id})) as live`;
          if (live?.live) { kept.push({ id, reason: "Still used on documents or stock in One, so kept." }); continue; }
          await sql`update one_erp.items set archived_at = coalesce(archived_at, now()), updated_at = now() where workspace_id = ${W(ctx)} and id = ${id}`;
          await ctx.search.remove("item", id);
          kept.push({ id, reason: "Used only on voided documents, so it was archived; the books keep the trail." });
          continue;
        }
        await sql`delete from one_erp.stock_levels where workspace_id = ${W(ctx)} and item_id = ${id}`;
        await sql`delete from one_erp.items where workspace_id = ${W(ctx)} and id = ${id}`;
        await sql`delete from one_erp.record_imports where workspace_id = ${W(ctx)} and record_type = 'erp.item' and record_id = ${id}`;
        await ctx.search.remove("item", id);
        removed.push(id);
      }
      return { removed, kept };
    });
  },
};

export type { RecordUpsertInput };
