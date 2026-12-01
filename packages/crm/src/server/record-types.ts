/**
 * Contract 1.3.1 (W5; permissions.export from 1.3.5): crm.contact / crm.company / crm.deal for import, export and sync (ModuleManifest.records).
 * Core routes ctx.records.* here with the CALLER's principal (a sync acts as the member who connected) and tags every
 * event published inside upsert with OneEvent.source, so automations can skip imported changes (N4).
 * Rules as declared to integrations 2026-11-28 (N1-N8): row scope inside list/upsert, email / domain-then-name match
 * keys, deals matched by id only, opt-outs only ever go to true, consent is never imported, three-way merge per field,
 * removeImported keeps records with work on them or edited since the import, never removes records created in One.
 */
import type {
  ModuleContext, RecordFieldValue, RecordListInput, RecordListResult, RecordRemoveInput, RecordTypeDefinition,
  RecordUpsertInput, RecordUpsertResult, RecordUpsertRow, Sql,
} from "@one/contract";
import {
  ACTIVITY_FIELDS, cleanBool, cleanResponse, cleanCurrency, cleanDate, cleanDateTime, cleanDomain, cleanEmail, cleanLifecycle, cleanMoney, cleanPhone, COMPANY_FIELDS,
  CONTACT_FIELDS, DEAL_FIELDS, decideField, decodeCursor, encodeCursor, listWords, NO_CONTACT_FOR_ADDRESSES, nameKey, participantEmails, emailIn, rowStatus, same, text, withFullName,
} from "../domain/records.ts";
import { isValidTimeZone } from "../domain/index.ts";
import { canSee, P, seesUnowned, viewScope, caps } from "./perm.ts";
import { editDenied } from "../domain/access.ts";
import { conflict, HttpError, iso, isUuid, notFound, uuid } from "./http.ts";
import { contactName, inheritOptOuts, optOut, type Row } from "./records.ts";
import { consentOf } from "./events.ts";
import { ensureDefaultPipeline, moveDealTo } from "./deals.ts";
import { positionBetween } from "../domain/index.ts";

type Result = RecordUpsertResult["results"][number];
type Policy = "keep_one" | "take_incoming";
type Kind = "import" | "sync";
interface Batch { input: RecordUpsertInput; kind: Kind; policy: Policy; dryRun: boolean; provider: string; /** in-memory caches to undo when a row's savepoint rolls back (checker M1) */ undo: (() => void)[] }
/** Search index + realtime, run once after the batch commits (fewer round trips than per row). */
interface After { index: { type: "contact" | "company" | "deal"; id: string }[]; removed: { type: "contact" | "company" | "deal"; id: string }[]; withThem?: WithThem }
/** What went with removed contacts (integrations n17): imported notes, and meetings/emails (group ids gone from One; copies
 *  removed while the meeting stays on other people). Returned by removeImported as `alsoRemoved`. */
interface WithThem { notes: string[]; meetingsAndEmails: string[]; copies: string[] }

const has = (f: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(f, k);
const PROVIDER = (b: Batch) => b.provider === "spreadsheet" || b.provider === "csv" ? "the file" : b.provider;

/** Row-scope gate inside upsert (N1): may this caller write this existing record? null = yes. */
/** The record id may go back to the caller only if they may see the record (checker L1). */
const seen = (ctx: ModuleContext, r: Row) => (canSee(ctx, r.owner_id) ? r.id as string : undefined);

function writeDenied(ctx: ModuleContext, owner: string | null): string | null {
  if (!canSee(ctx, owner) || (owner && editDenied(caps(ctx), owner))) return "It belongs to someone else, so it wasn't changed.";
  if (!owner && editDenied(caps(ctx), owner)) return "Nobody owns it yet, so it wasn't changed. Open it in Sales and choose Assign to me first.";
  return null;
}

/** Each row in its own savepoint: one bad row never rolls back the others (their events stay in the batch tx). */
async function inSavepoint<T>(sql: Sql, b: Batch, fn: () => Promise<T>): Promise<T> {
  b.undo.length = 0;
  await sql`savepoint crm_record_row`;
  try { const r = await fn(); await sql`release savepoint crm_record_row`; b.undo.length = 0; return r; }
  catch (e) {
    await sql`rollback to savepoint crm_record_row`; await sql`release savepoint crm_record_row`;
    for (const u of b.undo.splice(0).reverse()) u(); // forget records this row created (they no longer exist)
    throw e;
  }
}

function errorOf(e: unknown): string {
  if (e instanceof HttpError) return e.message;
  const m = String((e as { message?: string })?.message ?? e);
  if (/contacts_email_uq/.test(m)) return "Another contact already has this email.";
  if (/companies_domain_uq/.test(m)) return "Another company already has this domain.";
  return "This row could not be saved.";
}

async function runBatch(input: RecordUpsertInput, ctx: ModuleContext, each: (sql: Sql, b: Batch, rows: RecordUpsertRow[], out: Result[], after: After) => Promise<void>): Promise<RecordUpsertResult> {
  const b: Batch = {
    input, kind: input.source?.kind === "sync" ? "sync" : "import", policy: input.conflictPolicy === "take_incoming" ? "take_incoming" : "keep_one",
    dryRun: input.dryRun === true, provider: String(input.source?.provider ?? "import").slice(0, 60), undo: [],
  };
  const rows = input.rows ?? [];
  if (!ctx.can(P.edit)) return { results: rows.map((r) => ({ key: r.key, status: "skipped", message: "You don't have permission to add or change records in Sales." })) };
  const out: Result[] = [];
  const after: After = { index: [], removed: [] };
  await ctx.db.tx(async (sql) => {
    await each(sql, b, rows, out, after);
    if (b.dryRun) return;
    const written = out.filter((r) => r.status === "created" || r.status === "updated" || r.status === "archived").length;
    if (written) await ctx.audit.log({ action: "crm.records.upserted", data: { provider: b.provider, kind: b.kind, rows: rows.length, written } });
  });
  if (!b.dryRun) await sideEffects(ctx, after);
  return { results: out };
}

async function sideEffects(ctx: ModuleContext, after: After) {
  if (!after.index.length && !after.removed.length) return;
  for (const r of after.removed) await ctx.search.remove(r.type, r.id).catch(() => undefined);
  const ids = (t: string) => [...new Set(after.index.filter((x) => x.type === t).map((x) => x.id))];
  const [contacts, companies, deals] = await ctx.db.tx(async (sql) => [
    ids("contact").length ? await sql<Row>`select c.*, co.name as company_name from one_crm.contacts c left join one_crm.companies co on co.id = c.company_id where c.id = any(${ids("contact")}) and c.deleted_at is null` : [],
    ids("company").length ? await sql<Row>`select * from one_crm.companies where id = any(${ids("company")}) and deleted_at is null` : [],
    ids("deal").length ? await sql<Row>`select * from one_crm.deals where id = any(${ids("deal")}) and deleted_at is null` : [],
  ]);
  for (const c of contacts) await ctx.search.index({ type: "contact", id: c.id, title: contactName(c), body: [c.email, c.phone, c.title, c.company_name].filter(Boolean).join(" · "), url: ctx.href("contacts", c.id), permission: P.viewAll, updatedAt: iso(c.updated_at) ?? undefined }).catch(() => undefined);
  for (const c of companies) await ctx.search.index({ type: "company", id: c.id, title: c.name, body: [c.domain, c.industry].filter(Boolean).join(" · "), url: ctx.href("companies", c.id), permission: P.viewAll, updatedAt: iso(c.updated_at) ?? undefined }).catch(() => undefined);
  for (const d of deals) await ctx.search.index({ type: "deal", id: d.id, title: d.title, body: d.status, url: ctx.href("deals", d.id), permission: P.viewAll, updatedAt: iso(d.updated_at) ?? undefined }).catch(() => undefined);
  await ctx.realtime.publish("crm:records", { type: "import", id: "records" }).catch(() => undefined);
}

// ── Company references (contact.company, deal.company) ──────────────────────────────────────────

interface Resolved { id: string | null; name: string; how: "id" | "domain" | "name" | "created" | "would_create" }
/** id first, then domain, then exact name (N2/C3); createsMissing for both CRM references. */
function companyResolver(sql: Sql, ctx: ModuleContext, b: Batch) {
  const cache = new Map<string, Resolved | null>();
  return async (raw: RecordFieldValue | undefined, opts: { create: boolean }): Promise<Resolved | null> => {
    const v = text(raw, 200);
    if (!v) return null;
    const key = `${opts.create ? "c" : "r"}:${v.toLowerCase()}`;
    if (cache.has(key)) return cache.get(key)!;
    let hit: Resolved | null = null;
    if (isUuid(v)) {
      const [r] = await sql<Row>`select id, name from one_crm.companies where id = ${v} and deleted_at is null`;
      if (r) hit = { id: r.id, name: r.name, how: "id" };
    }
    const dom = cleanDomain(v);
    if (!hit && dom.ok && dom.value && /\./.test(v) && !/\s/.test(v)) {
      const [r] = await sql<Row>`select id, name from one_crm.companies where lower(domain) = ${dom.value} and deleted_at is null`;
      if (r) hit = { id: r.id, name: r.name, how: "domain" };
    }
    if (!hit) {
      const [r] = await sql<Row>`select id, name from one_crm.companies where lower(name) = ${v.toLowerCase()} and deleted_at is null order by created_at limit 1`;
      if (r) hit = { id: r.id, name: r.name, how: "name" };
    }
    if (!hit && opts.create) {
      if (b.dryRun) hit = { id: null, name: v, how: "would_create" };
      else {
        const [co] = await sql<Row>`insert into one_crm.companies (workspace_id, name, owner_id, source) values (one.current_workspace_id(), ${v}, ${ctx.principal.id}, ${b.kind}) returning *`;
        await ctx.events.publish("crm.company.created", { companyId: co!.id, name: co!.name, domain: co!.domain });
        hit = { id: co!.id, name: co!.name, how: "created" };
      }
    }
    cache.set(key, hit);
    if (hit?.id) cache.set(`${opts.create ? "r" : "c"}:${v.toLowerCase()}`, hit);
    if (hit?.how === "created") b.undo.push(() => { cache.delete(`c:${v.toLowerCase()}`); cache.delete(`r:${v.toLowerCase()}`); });
    return hit;
  };
}
const companyNote = (r: Resolved | null, created: string[]) => {
  if (r?.how === "created") created.push(`Company "${r.name}" added.`);
  if (r?.how === "would_create") created.push(`Company "${r.name}" will be added.`);
};

// ── Shared: what keeps a record when an import is undone (N8) ───────────────────────────────────

const EDIT_SLACK_MS = 5000;

async function linkedWork(sql: Sql, type: "contact" | "company" | "deal", id: string): Promise<string[]> {
  const [r] = type === "contact"
    ? await sql<Row>`select
        exists (select 1 from one_crm.deals where primary_contact_id = ${id} and deleted_at is null) as deals,
        exists (select 1 from one_crm.activities where contact_id = ${id} and deleted_at is null and type not in ('system','stage_change') and coalesce(meta->>'imported','') <> 'true') as activity,
        exists (select 1 from one_crm.messages where contact_id = ${id}) as messages,
        exists (select 1 from one_crm.enrollments where contact_id = ${id}) as sequences,
        exists (select 1 from one_crm.agreements where contact_id = ${id}) as agreements`
    : type === "company"
      ? await sql<Row>`select
        exists (select 1 from one_crm.contacts where company_id = ${id} and deleted_at is null) as people,
        exists (select 1 from one_crm.deals where company_id = ${id} and deleted_at is null) as deals,
        exists (select 1 from one_crm.activities where company_id = ${id} and contact_id is null and deal_id is null and deleted_at is null and type <> 'system') as activity`
      : await sql<Row>`select
        exists (select 1 from one_crm.activities where deal_id = ${id} and deleted_at is null and type not in ('system','stage_change') and coalesce(meta->>'imported','') <> 'true') as activity,
        exists (select 1 from one_crm.messages where deal_id = ${id}) as messages,
        exists (select 1 from one_crm.agreements where deal_id = ${id}) as agreements`;
  const words: Record<string, string> = { deals: "deals", activity: "notes or tasks", messages: "messages", sequences: "sequences", agreements: "agreements", people: "people" };
  return Object.entries(r ?? {}).filter(([, v]) => v === true).map(([k]) => words[k]!);
}

/**
 * Why this record must stay, or null. `last` = values the importer wrote last time (edited-since check); without
 * them, any change after the import time (or after creation) counts as an edit.
 */
async function keepReason(sql: Sql, ctx: ModuleContext, type: "contact" | "company" | "deal", row: Row, last: { importedAt?: string | null; values?: Record<string, RecordFieldValue> } | null): Promise<string | null> {
  if (!canSee(ctx, row.owner_id) || editDenied(caps(ctx), row.owner_id)) return "It belongs to someone else, so it stays.";
  if (row.source !== "import" && row.source !== "sync") return "It was added in One, not by the import, so it stays.";
  const work = await linkedWork(sql, type, row.id);
  if (work.length) return `It has ${listWords(work)} in One, so it stays.`;
  if (last?.values && Object.keys(last.values).length) {
    const cur = await fieldsOf(sql, type, row);
    const changed = Object.entries(last.values).filter(([k, v]) => k in cur && !same(comparable(type, k, v), comparable(type, k, cur[k] ?? null))).map(([k]) => labelOf(type, k));
    if (changed.length) return `It was changed in One after the import (${listWords(changed)}), so it stays.`;
    return null;
  }
  const since = Date.parse(last?.importedAt ?? "") || new Date(row.created_at).getTime();
  if (new Date(row.updated_at).getTime() > since + EDIT_SLACK_MS) return "It was changed in One after the import, so it stays.";
  return null;
}

const FIELDS = { contact: CONTACT_FIELDS, company: COMPANY_FIELDS, deal: DEAL_FIELDS };
const labelOf = (type: keyof typeof FIELDS, k: string) => FIELDS[type].find((f) => f.key === k)?.label.toLowerCase() ?? k;

/** Normalised form for comparisons (what the importer sent vs what One holds). */
function comparable(type: keyof typeof FIELDS, k: string, v: RecordFieldValue): unknown {
  const def = FIELDS[type].find((f) => f.key === k);
  if (!def) return v;
  if (def.type === "email") { const e = cleanEmail(v); return e.ok ? e.value : v; }
  if (def.type === "phone") return cleanPhone(v);
  if (def.type === "boolean") return cleanBool(v) ?? false;
  if (k === "domain") { const d = cleanDomain(v); return d.ok ? d.value : v; }
  if (def.type === "reference" || k === "pipeline" || k === "stage" || k === "lifecycle" || k === "currency") return text(v, 300)?.toLowerCase() ?? null;
  if (def.type === "money") { const m = cleanMoney(v); return m.ok ? m.value : v; }
  if (def.type === "date") { const d = cleanDate(v); return d.ok ? d.value : v; }
  return text(v, 5000);
}

/** One record in field space (export, and the edited-since check). */
async function fieldsOf(sql: Sql, type: keyof typeof FIELDS, r: Row): Promise<Record<string, RecordFieldValue>> {
  if (type === "contact") {
    const company = r.company_name !== undefined ? r.company_name : r.company_id ? (await sql<Row>`select name from one_crm.companies where id = ${r.company_id}`)[0]?.name ?? null : null;
    return contactFields(r, company);
  }
  if (type === "company") return companyFields(r);
  const [x] = await sql<Row>`select p.name as pipeline, s.name as stage, co.name as company, pc.email as contact_email, pc.id as contact_id
    from one_crm.deals d join one_crm.pipelines p on p.id = d.pipeline_id join one_crm.stages s on s.id = d.stage_id
    left join one_crm.companies co on co.id = d.company_id and co.deleted_at is null left join one_crm.contacts pc on pc.id = d.primary_contact_id and pc.deleted_at is null where d.id = ${r.id}`;
  return dealFields({ ...r, ...x });
}

const contactFields = (c: Row, company: string | null): Record<string, RecordFieldValue> => ({
  first_name: c.first_name ?? null, last_name: c.last_name ?? null,
  full_name: [c.first_name, c.last_name].filter((x) => x && String(x).trim()).join(" ") || null, email: c.email ?? null, phone: c.phone ?? null, title: c.title ?? null,
  company, lifecycle: c.lifecycle ?? null, timezone: c.timezone ?? null, telegram_username: c.telegram_username ?? null,
  email_opt_out: !!c.email_opt_out_at, sms_opt_out: !!c.sms_opt_out_at, consent_basis: c.consent_basis ?? null,
});
const companyFields = (c: Row): Record<string, RecordFieldValue> => ({
  name: c.name, domain: c.domain ?? null, industry: c.industry ?? null, size_band: c.size_band ?? null, website: c.website ?? null,
  phone: c.phone ?? null, address: c.address ?? null, description: c.description ?? null,
});
const dealFields = (d: Row): Record<string, RecordFieldValue> => ({
  title: d.title, pipeline: d.pipeline ?? null, stage: d.stage ?? null, status: d.status,
  amount: d.amount_cents == null ? null : Number(d.amount_cents), currency: d.currency,
  expected_close_on: d.expected_close_on ? iso(d.expected_close_on)!.slice(0, 10) : null, company: d.company ?? null,
  contact: d.contact_email ?? d.contact_id ?? null, lost_reason: d.lost_reason ?? null,
});

// ── crm.contact ─────────────────────────────────────────────────────────────────────────────────

const CONTACT_TEXT: [string, string, number][] = [["first_name", "first_name", 100], ["last_name", "last_name", 100], ["title", "title", 200], ["telegram_username", "telegram_username", 64]];

async function upsertContacts(input: RecordUpsertInput, ctx: ModuleContext) {
  return runBatch(input, ctx, async (sql, b, rows, out, after) => {
    const emails = [...new Set(rows.map((r) => cleanEmail(r.fields?.email)).filter((e) => e.ok && e.value).map((e) => (e as { value: string }).value))];
    const ids = rows.map((r) => r.id).filter(isUuid);
    const found = await sql<Row>`select c.*, co.name as company_name from one_crm.contacts c left join one_crm.companies co on co.id = c.company_id
      where (c.deleted_at is null and c.email = any(${emails})) or c.id = any(${ids})`;
    const byId = new Map(found.map((c) => [c.id as string, c]));
    const byEmail = new Map(found.filter((c) => !c.deleted_at && c.email).map((c) => [c.email as string, c]));
    const company = companyResolver(sql, ctx, b);
    for (const raw of rows) {
      const row: RecordUpsertRow = { ...raw, fields: withFullName(raw.fields), previous: withFullName(raw.previous) };
      const f = row.fields ?? {};
      try {
        out.push(await inSavepoint(sql, b, async () => {
          const email = cleanEmail(f.email);
          if (!email.ok) return { key: row.key, status: "error", message: `${email.reason}.` } as Result;
          let cur: Row | null = null;
          if (row.id) {
            cur = byId.get(row.id) ?? null;
            if (!cur) return { key: row.key, status: row.deleted ? "skipped" : "error", message: "This contact is no longer in One." } as Result;
            if (cur.deleted_at) return { key: row.key, status: "skipped", id: cur.id, message: "This contact was deleted in One, so it wasn't brought back." } as Result;
          } else if (email.value) cur = byEmail.get(email.value) ?? null;
          if (row.deleted) return archive(sql, ctx, b, "contact", row, cur, after);
          if (cur && b.input.mode === "create_only") return { key: row.key, status: "skipped", id: seen(ctx, cur), message: "Already in One (same email), so it wasn't added again." } as Result;
          if (!cur && b.input.mode === "update_only") return { key: row.key, status: "skipped", message: "No matching contact in One." } as Result;
          if (cur) return updateContact(sql, ctx, b, row, cur, company, after);
          const res = await createContact(sql, ctx, b, row, email.value, company, after);
          if (res.status === "created" && res.id && email.value) {
            const [c] = await sql<Row>`select c.*, co.name as company_name from one_crm.contacts c left join one_crm.companies co on co.id = c.company_id where c.id = ${res.id}`;
            if (c) { const e = email.value; byEmail.set(e, c); b.undo.push(() => byEmail.delete(e)); }
          }
          return res;
        }));
      } catch (e) { out.push({ key: row.key, status: "error", message: errorOf(e) }); }
    }
  });
}

async function createContact(sql: Sql, ctx: ModuleContext, b: Batch, row: RecordUpsertRow, email: string | null, company: ReturnType<typeof companyResolver>, after: After): Promise<Result> {
  const f = row.fields ?? {};
  const notes: string[] = [];
  const v: Record<string, unknown> = { email, phone: cleanPhone(f.phone) };
  for (const [k, col, max] of CONTACT_TEXT) v[col] = text(f[k], max);
  if (v.telegram_username) v.telegram_username = String(v.telegram_username).replace(/^@/, "");
  if (!v.first_name && !v.last_name && !v.email && !v.phone) return { key: row.key, status: "error", message: "Add a name, email or phone." };
  const lc = cleanLifecycle(f.lifecycle);
  if (!lc.ok) notes.push(`${lc.reason}, so stage was left as Lead.`);
  v.lifecycle = (lc.ok && lc.value) || "lead";
  const tz = text(f.timezone, 64);
  if (tz && !isValidTimeZone(tz)) notes.push(`Time zone "${tz}" isn't known, so it was left empty.`);
  v.timezone = tz && isValidTimeZone(tz) ? tz : null;
  const co = await company(f.company, { create: true });
  companyNote(co, notes);
  if (b.dryRun) return { key: row.key, status: "created", message: notes.join(" ") || undefined };
  const [ins] = await sql<Row>`insert into one_crm.contacts (workspace_id, first_name, last_name, email, phone, title, company_id, timezone, lifecycle, telegram_username, owner_id, source)
    values (one.current_workspace_id(), ${v.first_name as string | null}, ${v.last_name as string | null}, ${email}, ${v.phone as string | null}, ${v.title as string | null}, ${co?.id ?? null},
      ${v.timezone as string | null}, ${v.lifecycle as string}, ${v.telegram_username as string | null}, ${ctx.principal.id}, ${b.kind}) returning *`;
  let c = await inheritOptOuts(sql, ins!);
  // Imported opt-outs are recorded BEFORE the created event, so no consumer ever sees this person as reachable (checker M4).
  const outs = (["email", "sms"] as const).filter((ch) => cleanBool(f[`${ch}_opt_out`]) === true && !c[`${ch}_opt_out_at`]);
  if (outs.length) {
    c = (await sql<Row>`update one_crm.contacts set email_opt_out_at = ${outs.includes("email") ? new Date() : c.email_opt_out_at}, sms_opt_out_at = ${outs.includes("sms") ? new Date() : c.sms_opt_out_at} where id = ${c.id} returning *`)[0]!;
    for (const ch of outs) {
      await sql`insert into one_crm.activities (workspace_id, type, subject, body, contact_id) values (one.current_workspace_id(), 'system', ${`Unsubscribed from ${ch}`}, ${`Marked unsubscribed in ${PROVIDER(b)}.`}, ${c.id})`;
      await ctx.audit.log({ action: "crm.contact.opted_out", targetType: "contact", targetId: c.id, data: { channel: ch, reason: `imported from ${b.provider}` } });
    }
  }
  const note = text(f.notes, 5000);
  if (note) await sql`insert into one_crm.activities (workspace_id, type, body, contact_id, meta) values (one.current_workspace_id(), 'note', ${note}, ${c.id}, ${sql.json({ imported: true, provider: b.provider }) as any})`;
  await ctx.events.publish("crm.contact.created", { contactId: c.id, email: c.email, name: contactName(c), companyId: c.company_id, companyName: co?.name ?? null, optedOut: !!c.email_opt_out_at, consent: consentOf(c) });
  for (const ch of outs) await ctx.events.publish("crm.contact.opted_out", { contactId: c.id, email: c.email, channel: ch });
  after.index.push({ type: "contact", id: c.id });
  if (co?.how === "created") after.index.push({ type: "company", id: co.id! });
  return { key: row.key, status: "created", id: c.id, message: notes.join(" ") || undefined };
}

async function updateContact(sql: Sql, ctx: ModuleContext, b: Batch, row: RecordUpsertRow, cur: Row, company: ReturnType<typeof companyResolver>, after: After): Promise<Result> {
  const denied = writeDenied(ctx, cur.owner_id);
  if (denied) return { key: row.key, status: "skipped", id: seen(ctx, cur), message: denied };
  const f = row.fields ?? {};
  const prev = row.previous;
  const p = (k: string) => ({ has: !!prev && has(prev, k), value: prev?.[k] ?? null });
  const notes: string[] = [];
  const set: Record<string, unknown> = {};
  const conflicts: NonNullable<Result["conflicts"]> = [];
  const consider = (k: string, col: string, incoming: unknown, current: unknown, previous: { has: boolean; value: unknown }, oneShown: RecordFieldValue = current as RecordFieldValue) => {
    if (!has(f, k)) return;
    const d = decideField(incoming, current, previous, b.policy);
    if (d === "write") set[col] = incoming ?? null;
    if (d === "conflict") conflicts.push({ field: k, one: oneShown, incoming: f[k] ?? null });
  };
  for (const [k, col, max] of CONTACT_TEXT) {
    const inc = k === "telegram_username" ? text(f[k], max)?.replace(/^@/, "") ?? null : text(f[k], max);
    consider(k, col, inc, cur[col], { ...p(k), value: text(p(k).value, max) });
  }
  consider("phone", "phone", cleanPhone(f.phone), cur.phone, { ...p("phone"), value: cleanPhone(p("phone").value) });
  if (has(f, "email")) {
    const e = cleanEmail(f.email), pe = cleanEmail(p("email").value);
    consider("email", "email", e.ok ? e.value : null, cur.email, { ...p("email"), value: pe.ok ? pe.value : null });
    if (set.email === null) { delete set.email; notes.push("Email kept: it is how this contact is matched."); }
    if (set.email && set.email !== cur.email) {
      const [dupe] = await sql<Row>`select id from one_crm.contacts where email = ${set.email as string} and id <> ${cur.id} and deleted_at is null`;
      if (dupe) { delete set.email; notes.push(`Email kept: another contact already has ${f.email}.`); }
    }
  }
  if (has(f, "lifecycle")) {
    const lc = cleanLifecycle(f.lifecycle), pl = cleanLifecycle(p("lifecycle").value);
    if (!lc.ok) notes.push(`${lc.reason}, so stage wasn't changed.`);
    else if (lc.value) consider("lifecycle", "lifecycle", lc.value, cur.lifecycle, { ...p("lifecycle"), value: pl.ok ? pl.value : p("lifecycle").value });
  }
  if (has(f, "timezone")) {
    const tz = text(f.timezone, 64);
    if (tz && !isValidTimeZone(tz)) notes.push(`Time zone "${tz}" isn't known, so it wasn't changed.`);
    else consider("timezone", "timezone", tz, cur.timezone, { ...p("timezone"), value: text(p("timezone").value, 64) });
  }
  if (has(f, "company")) {
    const inc = await company(f.company, { create: false });
    const before = p("company").has ? await company(p("company").value, { create: false }) : null;
    const prevId = p("company").has ? (before?.id ?? (text(p("company").value, 200) ? `unresolved:${text(p("company").value, 200)}` : null)) : null;
    const d = decideField(inc?.id ?? (text(f.company, 200) ? "new" : null), cur.company_id, { has: p("company").has, value: prevId }, b.policy);
    if (d === "conflict") conflicts.push({ field: "company", one: cur.company_name ?? null, incoming: f.company ?? null });
    if (d === "write") {
      const target = inc ?? (text(f.company, 200) ? await company(f.company, { create: true }) : null);
      companyNote(target, notes);
      if (!target || target.id) set.company_id = target?.id ?? null; // would_create (dry run) leaves it
      if (target?.how === "created") after.index.push({ type: "company", id: target.id! });
    }
  }
  // Blanks that would leave no name, email or phone are not written (the record must stay findable).
  const next = { first_name: cur.first_name, last_name: cur.last_name, email: cur.email, phone: cur.phone, ...set };
  if (!next.first_name && !next.last_name && !next.email && !next.phone) {
    for (const k of ["first_name", "last_name", "email", "phone"]) delete set[k];
    notes.push("Name and phone kept: a contact needs a name, email or phone.");
  }
  // Opt-outs only ever go to true (N3); consent is never imported.
  const optOuts: ("email" | "sms")[] = [];
  for (const ch of ["email", "sms"] as const) {
    if (!has(f, `${ch}_opt_out`)) continue;
    const want = cleanBool(f[`${ch}_opt_out`]);
    if (want === true && !cur[`${ch}_opt_out_at`]) optOuts.push(ch);
    if (want === false && cur[`${ch}_opt_out_at`]) notes.push(`Still unsubscribed from ${ch === "email" ? "email" : "texts"}: only the person can sign up again.`);
  }
  const changed = Object.keys(set).filter((k) => !same(set[k], cur[k]));
  // The source's note lands on a contact One already had, as it does on a new one (W5 A4 n19): once per text, so a
  // re-sync or an unchanged note adds nothing.
  const note = has(f, "notes") ? text(f.notes, 5000) : null;
  const addNote = !!note && !(prev && has(prev, "notes") && text(prev.notes, 5000) === note)
    && !(await sql<Row>`select 1 from one_crm.activities where contact_id = ${cur.id} and type = 'note' and deleted_at is null and body = ${note} limit 1`).length;
  const written = changed.length + optOuts.length + (addNote ? 1 : 0);
  const status = rowStatus(written, conflicts.length);
  if (b.dryRun || written === 0) return { key: row.key, status, id: cur.id, message: notes.join(" ") || undefined, ...(conflicts.length ? { conflicts } : {}) };
  let c = cur;
  if (changed.length) {
    const vals: Record<string, unknown> = {};
    for (const k of changed) vals[k] = set[k];
    vals.updated_at = new Date();
    c = (await sql<Row>`update one_crm.contacts set ${sql(vals, ...Object.keys(vals)) as any} where id = ${cur.id} returning *`)[0]!;
    const [co] = c!.company_id ? await sql<Row>`select name from one_crm.companies where id = ${c!.company_id}` : [];
    await ctx.events.publish("crm.contact.updated", { contactId: c!.id, email: c!.email, name: contactName(c!), companyName: co?.name ?? null, optedOut: !!c!.email_opt_out_at, consent: consentOf(c!), changedFields: changed });
  }
  for (const ch of optOuts) await optOut(sql, ctx, cur.id, ch, `Marked unsubscribed in ${PROVIDER(b)}.`, "provider");
  if (addNote) await sql`insert into one_crm.activities (workspace_id, type, body, contact_id, meta) values (one.current_workspace_id(), 'note', ${note}, ${cur.id}, ${sql.json({ imported: true, provider: b.provider }) as any})`;
  after.index.push({ type: "contact", id: cur.id });
  return { key: row.key, status, id: cur.id, message: notes.join(" ") || undefined, ...(conflicts.length ? { conflicts } : {}) };
}

// ── crm.company ─────────────────────────────────────────────────────────────────────────────────

const COMPANY_TEXT: [string, number][] = [["industry", 300], ["size_band", 300], ["website", 300], ["phone", 300], ["address", 300], ["description", 5000]];

async function upsertCompanies(input: RecordUpsertInput, ctx: ModuleContext) {
  return runBatch(input, ctx, async (sql, b, rows, out, after) => {
    const ids = rows.map((r) => r.id).filter(isUuid);
    const domains = [...new Set(rows.map((r) => cleanDomain(r.fields?.domain)).filter((d) => d.ok && d.value).map((d) => (d as { value: string }).value))];
    const names = [...new Set(rows.map((r) => text(r.fields?.name, 200)?.toLowerCase()).filter(Boolean) as string[])];
    const found = await sql<Row>`select * from one_crm.companies where id = any(${ids})
      or (deleted_at is null and (lower(domain) = any(${domains}) or lower(name) = any(${names}))) order by created_at`;
    const byId = new Map(found.map((c) => [c.id as string, c]));
    const live = found.filter((c) => !c.deleted_at);
    for (const row of rows) {
      const f = row.fields ?? {};
      try {
        out.push(await inSavepoint(sql, b, async () => {
          const dom = cleanDomain(f.domain);
          const name = text(f.name, 200);
          let cur: Row | null = null;
          let how = "";
          if (row.id) {
            cur = byId.get(row.id) ?? null;
            if (!cur) return { key: row.key, status: row.deleted ? "skipped" : "error", message: "This company is no longer in One." } as Result;
            if (cur.deleted_at) return { key: row.key, status: "skipped", id: cur.id, message: "This company was deleted in One, so it wasn't brought back." } as Result;
          } else {
            if (dom.ok && dom.value) { cur = live.find((c) => c.domain && c.domain.toLowerCase() === dom.value) ?? null; how = "domain"; }
            if (!cur && name) { cur = live.find((c) => c.name.toLowerCase() === name.toLowerCase()) ?? null; how = "name"; }
          }
          if (row.deleted) return archive(sql, ctx, b, "company", row, cur, after);
          if (cur && b.input.mode === "create_only") return { key: row.key, status: "skipped", id: seen(ctx, cur), message: `Already in One (same ${how || "record"}), so it wasn't added again.` } as Result;
          if (!cur && b.input.mode === "update_only") return { key: row.key, status: "skipped", message: "No matching company in One." } as Result;
          const notes: string[] = [];
          if (!dom.ok) notes.push(`${dom.reason}, so domain was left out.`);
          if (!cur) {
            if (!name) return { key: row.key, status: "error", message: "Add the company name." } as Result;
            if (b.dryRun) return { key: row.key, status: "created", message: notes.join(" ") || undefined } as Result;
            const vals: Record<string, unknown> = { workspace_id: ctx.workspace.id, name, domain: dom.ok ? dom.value : null, owner_id: ctx.principal.id, source: b.kind };
            for (const [k, max] of COMPANY_TEXT) vals[k] = k === "phone" ? cleanPhone(f.phone) : text(f[k], max);
            const [co] = await sql<Row>`insert into one_crm.companies ${sql(vals) as any} returning *`;
            live.push(co!);
            b.undo.push(() => { const i = live.indexOf(co!); if (i >= 0) live.splice(i, 1); });
            await ctx.events.publish("crm.company.created", { companyId: co!.id, name: co!.name, domain: co!.domain });
            after.index.push({ type: "company", id: co!.id });
            return { key: row.key, status: "created", id: co!.id, message: notes.join(" ") || undefined } as Result;
          }
          const denied = writeDenied(ctx, cur.owner_id);
          if (denied) return { key: row.key, status: "skipped", id: seen(ctx, cur), message: denied } as Result;
          const prev = row.previous;
          const p = (k: string) => ({ has: !!prev && has(prev, k), value: prev?.[k] ?? null });
          const set: Record<string, unknown> = {};
          const conflicts: NonNullable<Result["conflicts"]> = [];
          const consider = (k: string, incoming: unknown, previous: { has: boolean; value: unknown }) => {
            if (!has(f, k)) return;
            const d = decideField(incoming, cur![k], previous, b.policy);
            if (d === "write") set[k] = incoming ?? null;
            if (d === "conflict") conflicts.push({ field: k, one: cur![k] ?? null, incoming: f[k] ?? null });
          };
          consider("name", name, { ...p("name"), value: text(p("name").value, 200) });
          if (has(set, "name") && !set.name) { delete set.name; notes.push("Name kept: a company needs a name."); }
          if (dom.ok) { const pd = cleanDomain(p("domain").value); consider("domain", dom.value, { ...p("domain"), value: pd.ok ? pd.value : p("domain").value }); }
          if (set.domain && set.domain !== cur.domain) {
            const [d] = await sql<Row>`select id from one_crm.companies where lower(domain) = ${set.domain as string} and id <> ${cur.id} and deleted_at is null`;
            if (d) { delete set.domain; notes.push(`Domain kept: another company already uses ${set.domain ?? f.domain}.`); }
          }
          for (const [k, max] of COMPANY_TEXT) consider(k, k === "phone" ? cleanPhone(f.phone) : text(f[k], max), { ...p(k), value: k === "phone" ? cleanPhone(p(k).value) : text(p(k).value, max) });
          const changed = Object.keys(set).filter((k) => !same(set[k], cur![k]));
          const status = rowStatus(changed.length, conflicts.length);
          if (b.dryRun || !changed.length) return { key: row.key, status, id: cur.id, message: notes.join(" ") || undefined, ...(conflicts.length ? { conflicts } : {}) } as Result;
          const vals: Record<string, unknown> = {};
          for (const k of changed) vals[k] = set[k];
          vals.updated_at = new Date();
          const [co] = await sql<Row>`update one_crm.companies set ${sql(vals, ...Object.keys(vals)) as any} where id = ${cur.id} returning *`;
          Object.assign(cur, co);
          await ctx.events.publish("crm.company.updated", { companyId: co!.id, name: co!.name, domain: co!.domain });
          after.index.push({ type: "company", id: co!.id });
          return { key: row.key, status, id: cur.id, message: notes.join(" ") || undefined, ...(conflicts.length ? { conflicts } : {}) } as Result;
        }));
      } catch (e) { out.push({ key: row.key, status: "error", message: errorOf(e) }); }
    }
  });
}

// ── crm.deal ────────────────────────────────────────────────────────────────────────────────────

async function upsertDeals(input: RecordUpsertInput, ctx: ModuleContext) {
  const currencyDefault = (await ctx.business()).currency || "USD"; // core call before the transaction
  return runBatch(input, ctx, async (sql, b, rows, out, after) => {
    if (!b.dryRun) await ensureDefaultPipeline(sql);
    const pipelines = await sql<Row>`select id, name, is_default from one_crm.pipelines where archived_at is null order by position, created_at`;
    const stages = await sql<Row>`select id, pipeline_id, name, kind, position from one_crm.stages order by position`;
    const ids = rows.map((r) => r.id).filter(isUuid);
    const found = await sql<Row>`select * from one_crm.deals where id = any(${ids})`;
    const byId = new Map(found.map((d) => [d.id as string, d]));
    const company = companyResolver(sql, ctx, b);
    const contactOf = async (raw: RecordFieldValue | undefined): Promise<Row | "ambiguous" | null> => {
      const v = text(raw, 254);
      if (!v) return null;
      if (isUuid(v)) { const [r] = await sql<Row>`select id, email, company_id from one_crm.contacts where id = ${v} and deleted_at is null`; if (r) return r; }
      const e = emailIn(v);
      if (e) { const [r] = await sql<Row>`select id, email, company_id from one_crm.contacts where email = ${e} and deleted_at is null`; if (r) return r; }
      // By name (integrations ask 2026-11-29T12:35Z: exports may write the contact's name): only when exactly one contact
      // the caller can see has that name; two with the same name link nothing, and the row says so.
      const n = nameKey(v.replace(/<[^<>]*>/, ""));
      if (n && !/@/.test(n)) {
        const owner = viewScope(ctx), unowned = seesUnowned(ctx);
        const hits = await sql<Row>`select id, email, company_id, owner_id from one_crm.contacts where deleted_at is null
          and lower(regexp_replace(trim(coalesce(first_name, '') || ' ' || coalesce(last_name, '')), '\\s+', ' ', 'g')) = ${n}
          ${owner ? sql`and (owner_id = ${owner}${unowned ? sql` or owner_id is null` : sql``})` : sql``} limit 2`;
        if (hits.length === 1) return hits[0]!;
        if (hits.length > 1) return "ambiguous";
      }
      return null;
    };
    const stageNames = (pid: string) => stages.filter((s) => s.pipeline_id === pid).map((s) => s.name);
    for (const row of rows) {
      const f = row.fields ?? {};
      try {
        out.push(await inSavepoint(sql, b, async () => {
          let cur: Row | null = null;
          if (row.id) {
            cur = byId.get(row.id) ?? null;
            if (!cur) return { key: row.key, status: row.deleted ? "skipped" : "error", message: "This deal is no longer in One." } as Result;
            if (cur.deleted_at) return { key: row.key, status: "skipped", id: cur.id, message: "This deal was deleted in One, so it wasn't brought back." } as Result;
          }
          if (row.deleted) return archive(sql, ctx, b, "deal", row, cur, after);
          if (cur && b.input.mode === "create_only") return { key: row.key, status: "skipped", id: seen(ctx, cur), message: "Already in One, so it wasn't added again." } as Result;
          if (!cur && b.input.mode === "update_only") return { key: row.key, status: "skipped", message: "Deals are matched only to ones this connection brought in before, and this one wasn't." } as Result;
          const notes: string[] = [];
          const amount = cleanMoney(f.amount), currency = cleanCurrency(f.currency), close = cleanDate(f.expected_close_on);
          for (const c of [amount, currency, close]) if (!c.ok) return { key: row.key, status: "error", message: `${c.reason}.` } as Result;
          // Pipeline + stage by name (N6). CRM never creates stages or pipelines.
          const pname = text(f.pipeline, 200);
          const pipeline = cur ? pipelines.find((p) => p.id === cur!.pipeline_id) ?? { id: cur.pipeline_id, name: "" }
            : pname ? pipelines.find((p) => p.name.toLowerCase() === pname.toLowerCase()) : pipelines.find((p) => p.is_default) ?? pipelines[0];
          if (!pipeline && pname) return { key: row.key, status: "error", message: `There is no pipeline named "${pname}". Pipelines: ${listWords(pipelines.map((p) => p.name))}.` } as Result;
          if (cur && pname && pipeline && pipeline.name.toLowerCase() !== pname.toLowerCase()) notes.push("Pipeline kept: move a deal to another pipeline in One.");
          const sname = text(f.stage, 200);
          const stage = sname && pipeline ? stages.find((s) => s.pipeline_id === pipeline.id && s.name.toLowerCase() === sname.toLowerCase()) : null;
          if (sname && pipeline && !stage) {
            const msg = `"${sname}" isn't a stage in ${pipeline.name || "this pipeline"}. Stages: ${listWords(stageNames(pipeline.id))}.`;
            if (!cur) return { key: row.key, status: "error", message: msg } as Result;
            notes.push(`Stage kept: ${msg}`); // an update still applies its other fields (checker L5)
          }
          const found = has(f, "contact") ? await contactOf(f.contact) : null;
          const contact = found === "ambiguous" ? null : found;
          if (found === "ambiguous") notes.push(`More than one contact is called "${text(f.contact, 254)}", so the deal has no contact. Use their email instead.`);
          else if (has(f, "contact") && text(f.contact, 254) && !contact) notes.push(`No contact matches "${text(f.contact, 254)}", so the deal has no contact.`);
          if (!cur) {
            const title = text(f.title, 200);
            if (!title) return { key: row.key, status: "error", message: "Add the deal name." } as Result;
            if (!pipeline) return b.dryRun ? { key: row.key, status: "created", message: "The default pipeline will be added." } as Result : { key: row.key, status: "error", message: "There is no pipeline." } as Result;
            const st = stage ?? stages.find((s) => s.pipeline_id === pipeline.id && s.kind === "open");
            if (!st) return { key: row.key, status: "error", message: "This pipeline has no open stage." } as Result;
            let co = await company(f.company, { create: true });
            companyNote(co, notes);
            if (b.dryRun) return { key: row.key, status: "created", message: notes.join(" ") || undefined } as Result;
            const companyId = co?.id ?? contact?.company_id ?? null;
            const [last] = await sql<Row>`select max(board_position) as m from one_crm.deals where stage_id = ${st.id} and deleted_at is null`;
            const closed = st.kind === "won" || st.kind === "lost";
            const [d] = await sql<Row>`insert into one_crm.deals ${sql({
              workspace_id: ctx.workspace.id, pipeline_id: pipeline.id, stage_id: st.id, title, amount_cents: (amount as { value: number | null }).value,
              currency: (currency as { value: string | null }).value ?? currencyDefault, expected_close_on: (close as { value: string | null }).value,
              owner_id: ctx.principal.id, company_id: companyId, primary_contact_id: contact?.id ?? null, status: st.kind,
              closed_at: closed ? new Date() : null, board_position: positionBetween(last?.m == null ? null : Number(last.m), null), source: b.kind,
            }) as any} returning *`;
            await sql`insert into one_crm.stage_history (workspace_id, deal_id, from_stage_id, to_stage_id, changed_by) values (one.current_workspace_id(), ${d!.id}, null, ${st.id}, ${ctx.principal.id})`;
            await ctx.events.publish("crm.deal.created", { dealId: d!.id, pipelineId: pipeline.id, stageId: st.id, amountCents: d!.amount_cents == null ? null : Number(d!.amount_cents), currency: d!.currency, ownerId: d!.owner_id });
            after.index.push({ type: "deal", id: d!.id });
            if (co?.how === "created") after.index.push({ type: "company", id: co.id! });
            return { key: row.key, status: "created", id: d!.id, message: notes.join(" ") || undefined } as Result;
          }
          const denied = writeDenied(ctx, cur.owner_id);
          if (denied) return { key: row.key, status: "skipped", id: seen(ctx, cur), message: denied } as Result;
          const prev = row.previous;
          const p = (k: string) => ({ has: !!prev && has(prev, k), value: prev?.[k] ?? null });
          const set: Record<string, unknown> = {};
          const conflicts: NonNullable<Result["conflicts"]> = [];
          const consider = (k: string, col: string, incoming: unknown, previous: { has: boolean; value: unknown }, oneShown?: RecordFieldValue) => {
            if (!has(f, k)) return;
            const d = decideField(incoming, cur![col] instanceof Date ? iso(cur![col])!.slice(0, 10) : cur![col], previous, b.policy);
            if (d === "write") set[col] = incoming ?? null;
            if (d === "conflict") conflicts.push({ field: k, one: oneShown ?? (cur![col] instanceof Date ? iso(cur![col])!.slice(0, 10) : cur![col] ?? null), incoming: f[k] ?? null });
          };
          consider("title", "title", text(f.title, 200), { ...p("title"), value: text(p("title").value, 200) });
          if (has(set, "title") && !set.title) { delete set.title; notes.push("Deal name kept: a deal needs a name."); }
          const pm = cleanMoney(p("amount").value), pc = cleanCurrency(p("currency").value), pd = cleanDate(p("expected_close_on").value);
          consider("amount", "amount_cents", (amount as { value: number | null }).value, { ...p("amount"), value: pm.ok ? pm.value : p("amount").value }, cur.amount_cents == null ? null : Number(cur.amount_cents));
          if (has(set, "amount_cents") && set.amount_cents != null) set.amount_cents = Number(set.amount_cents);
          consider("currency", "currency", (currency as { value: string | null }).value, { ...p("currency"), value: pc.ok ? pc.value : p("currency").value });
          if (has(set, "currency") && !set.currency) delete set.currency; // currency is required: a blank never clears it
          const curClose = cur.expected_close_on ? iso(cur.expected_close_on)!.slice(0, 10) : null;
          if (has(f, "expected_close_on")) {
            const d = decideField((close as { value: string | null }).value, curClose, { ...p("expected_close_on"), value: pd.ok ? pd.value : p("expected_close_on").value }, b.policy);
            if (d === "write") set.expected_close_on = (close as { value: string | null }).value;
            if (d === "conflict") conflicts.push({ field: "expected_close_on", one: curClose, incoming: f.expected_close_on ?? null });
          }
          if (has(f, "company")) {
            const inc = await company(f.company, { create: false });
            const before = p("company").has ? await company(p("company").value, { create: false }) : null;
            const prevId = p("company").has ? (before?.id ?? (text(p("company").value, 200) ? `unresolved:${text(p("company").value, 200)}` : null)) : null;
            const d = decideField(inc?.id ?? (text(f.company, 200) ? "new" : null), cur.company_id, { has: p("company").has, value: prevId }, b.policy);
            if (d === "conflict") conflicts.push({ field: "company", one: (await sql<Row>`select name from one_crm.companies where id = ${cur.company_id}`)[0]?.name ?? null, incoming: f.company ?? null });
            if (d === "write") {
              const target = inc ?? (text(f.company, 200) ? await company(f.company, { create: true }) : null);
              companyNote(target, notes);
              set.company_id = target?.id ?? null;
              if (target?.how === "created") after.index.push({ type: "company", id: target.id! });
            }
          }
          if (has(f, "contact") && (contact || !text(f.contact, 254))) {
            const b0 = p("contact").has ? await contactOf(p("contact").value) : null;
            const before = b0 === "ambiguous" ? null : b0;
            const prevId = p("contact").has ? (before?.id ?? (text(p("contact").value, 254) ? `unresolved:${text(p("contact").value, 254)}` : null)) : null;
            const d = decideField(contact?.id ?? null, cur.primary_contact_id, { has: p("contact").has, value: prevId }, b.policy);
            if (d === "write") set.primary_contact_id = contact?.id ?? null;
            if (d === "conflict") conflicts.push({ field: "contact", one: (await sql<Row>`select email from one_crm.contacts where id = ${cur.primary_contact_id}`)[0]?.email ?? null, incoming: f.contact ?? null });
          }
          let moveTo: Row | null = null;
          if (stage) {
            const curStage = stages.find((s) => s.id === cur!.stage_id);
            const ps = text(p("stage").value, 200)?.toLowerCase() ?? null;
            const d = decideField(stage.name.toLowerCase(), curStage?.name.toLowerCase() ?? null, { has: p("stage").has, value: ps }, b.policy);
            if (d === "write" && stage.id !== cur.stage_id) moveTo = stage;
            if (d === "conflict") conflicts.push({ field: "stage", one: curStage?.name ?? null, incoming: f.stage ?? null });
          }
          const changed = Object.keys(set).filter((k) => !same(set[k], k === "expected_close_on" ? curClose : cur![k]));
          const written = changed.length + (moveTo ? 1 : 0);
          const status = rowStatus(written, conflicts.length);
          if (b.dryRun || !written) return { key: row.key, status, id: cur.id, message: notes.join(" ") || undefined, ...(conflicts.length ? { conflicts } : {}) } as Result;
          if (changed.length) {
            const vals: Record<string, unknown> = {};
            for (const k of changed) vals[k] = set[k];
            vals.updated_at = new Date();
            await sql`update one_crm.deals set ${sql(vals, ...Object.keys(vals)) as any} where id = ${cur.id}`;
            await ctx.audit.log({ action: "crm.deal.updated", targetType: "deal", targetId: cur.id, data: { changed, provider: b.provider } });
          }
          // Stage moves go through the normal move (history, timeline, stage/won/lost events); imported lost deals get a reason.
          if (moveTo) await moveDealTo(ctx, cur.id, { stageId: moveTo.id, lostReason: moveTo.kind === "lost" ? `Marked lost in ${PROVIDER(b)}.` : undefined }, sql);
          after.index.push({ type: "deal", id: cur.id });
          return { key: row.key, status, id: cur.id, message: notes.join(" ") || undefined, ...(conflicts.length ? { conflicts } : {}) } as Result;
        }));
      } catch (e) { out.push({ key: row.key, status: "error", message: errorOf(e) }); }
    }
  });
}

// ── Archive (row.deleted) and removeImported ────────────────────────────────────────────────────

const TABLE = { contact: "contacts", company: "companies", deal: "deals" } as const;

/**
 * Owner ruling M3 (2026-11-28): with crm.records.delete the records are removed (as Delete does); with only
 * crm.records.edit they are ARCHIVED: same removal from Sales, plus a one_crm.import_archive row so the person can bring
 * them back (Import page, POST imports/archived/:id/restore). Both are audited.
 */
type Mode = "delete" | "archive";
const modeOf = (ctx: ModuleContext): Mode => (ctx.can(P.del) ? "delete" : "archive");

async function softDelete(sql: Sql, ctx: ModuleContext, type: "contact" | "company" | "deal", r: Row, after: After, mode: Mode, reason: "undo_import" | "sync_deleted") {
  const [hit] = await sql<Row>`update ${sql(`one_crm.${TABLE[type]}`) as any} set deleted_at = now(), updated_at = now() where id = ${r.id} and deleted_at is null returning id`;
  if (!hit) return;
  let unlinked: string[] = [];
  if (type === "contact") {
    await sql`update one_crm.enrollments set status = 'stopped', ended_at = now(), end_reason = 'contact removed with import', next_run_at = null where contact_id = ${r.id} and status in ('active','paused')`;
    await ctx.events.publish("crm.contact.deleted", { contactId: r.id, email: r.email ?? null, ...(mode === "archive" ? { archived: true } : {}) });
    await removeImportedOnContact(sql, r.id as string, (after.withThem ??= { notes: [], meetingsAndEmails: [], copies: [] }));
  }
  if (type === "company") unlinked = (await sql<Row>`update one_crm.contacts set company_id = null where company_id = ${r.id} returning id`).map((x) => x.id as string);
  if (type === "deal" && r.pipeline_id) await ctx.realtime.publish(`crm:pipeline:${r.pipeline_id}`, { dealId: r.id }).catch(() => undefined);
  if (mode === "archive") {
    await sql`insert into one_crm.import_archive (workspace_id, record_type, record_id, archived_by, reason, unlinked_contact_ids)
      values (one.current_workspace_id(), ${type}, ${r.id}, ${ctx.principal.id}, ${reason}, ${unlinked}::uuid[])
      on conflict (workspace_id, record_type, record_id) where restored_at is null do nothing`;
  }
  after.removed.push({ type, id: r.id });
}

async function archive(sql: Sql, ctx: ModuleContext, b: Batch, type: "contact" | "company" | "deal", row: RecordUpsertRow, cur: Row | null, after: After): Promise<Result> {
  if (!cur) return { key: row.key, status: "skipped", message: "Not in One, so there was nothing to remove." };
  const why = await keepReason(sql, ctx, type, cur, { values: row.previous });
  if (why) return { key: row.key, status: "skipped", id: seen(ctx, cur), message: why.replace("so it stays", "so it was kept") };
  if (!b.dryRun) {
    const mode = modeOf(ctx);
    await softDelete(sql, ctx, type, cur, after, mode, "sync_deleted");
    await ctx.audit.log({ action: mode === "archive" ? "crm.import.archived" : "crm.import.removed", targetType: type, targetId: cur.id, data: { provider: b.provider, kind: b.kind, by: ctx.principal.id, reason: "deleted upstream" } });
  }
  return { key: row.key, status: "archived", id: cur.id };
}

function removeImported(type: "contact" | "company" | "deal") {
  return async (input: RecordRemoveInput, ctx: ModuleContext) => {
    const ids = [...new Set((input.ids ?? []).filter(isUuid))].slice(0, 1000);
    const items = new Map((input.items ?? []).map((i) => [i.id, i]));
    const removed: string[] = [], kept: { id: string; reason: string }[] = [];
    if (!ids.length) return { removed, kept };
    if (!ctx.can(P.edit)) return { removed, kept: ids.map((id) => ({ id, reason: "You don't have permission to remove records in Sales, so they stay." })) };
    const after: After = { index: [], removed: [] };
    const mode = modeOf(ctx);
    let companies: string[] = [];
    await ctx.db.tx(async (sql) => {
      const rows = type === "contact"
        ? await sql<Row>`select c.*, co.name as company_name from one_crm.contacts c left join one_crm.companies co on co.id = c.company_id where c.id = any(${ids}) for update of c`
        : await sql<Row>`select * from ${sql(`one_crm.${TABLE[type]}`) as any} where id = any(${ids}) for update`;
      const byId = new Map(rows.map((r) => [r.id as string, r]));
      for (const id of ids) {
        const r = byId.get(id);
        if (!r || r.deleted_at) { removed.push(id); continue; } // already gone: the link can go too
        const it = items.get(id);
        const why = await keepReason(sql, ctx, type, r, it ? { importedAt: it.importedAt, values: it.lastValues } : null);
        if (why) { kept.push({ id, reason: why }); continue; }
        await softDelete(sql, ctx, type, r, after, mode, "undo_import");
        removed.push(id);
      }
      if (type === "contact") companies = await removeImportCompanies(sql, ctx, rows.filter((r) => after.removed.some((x) => x.id === r.id)), items, after, mode);
      if (after.removed.length) await ctx.audit.log({ action: mode === "archive" ? "crm.import.archived" : "crm.import.removed", targetType: type,
        data: { [mode === "archive" ? "archived" : "removed"]: after.removed.length - companies.length, kept: kept.length, by: ctx.principal.id,
          ids: after.removed.filter((x) => x.type === type).map((x) => x.id), ...(companies.length ? { companies } : {}), ...(after.withThem ? { withThem: after.withThem } : {}) } });
    });
    await sideEffects(ctx, after);
    const w = after.withThem;
    return { removed, kept, ...(w && (w.notes.length || w.meetingsAndEmails.length || w.copies.length) ? { alsoRemoved: w } : {}) };
  };
}

/**
 * m7 (integrations check A): a company that the import created for these contacts goes with them, unless something
 * else uses it. "Created for them" = import/sync company created in the same transaction as one of the removed contacts
 * (companyResolver creates it just before the contact). Same keep rules as any import removal (people, deals, notes,
 * edited after the import, someone else's). Returns the company ids removed or archived.
 */
async function removeImportCompanies(sql: Sql, ctx: ModuleContext, gone: Row[], items: Map<string, { importedAt?: string | null }>, after: After, mode: Mode): Promise<string[]> {
  const ids = [...new Set(gone.map((r) => r.company_id as string | null).filter(Boolean))] as string[];
  if (!ids.length) return [];
  const cos = await sql<Row>`select * from one_crm.companies where id = any(${ids}) and deleted_at is null and source in ('import','sync') for update`;
  const out: string[] = [];
  for (const co of cos) {
    const makers = gone.filter((r) => r.company_id === co.id && new Date(r.created_at).getTime() === new Date(co.created_at).getTime());
    if (!makers.length) continue;
    const importedAt = makers.map((m) => items.get(m.id)?.importedAt).filter(Boolean).sort()[0] ?? null;
    if (await keepReason(sql, ctx, "company", co, { importedAt })) continue;
    await softDelete(sql, ctx, "company", co, after, mode, "undo_import");
    out.push(co.id);
  }
  return out;
}

/**
 * Integrations n17: what an import or sync brought in ON this contact goes with it: imported notes (meta.imported) and its
 * copies of meetings/emails (crm.activity). A meeting that is also on other people stays for them; when this contact holds
 * the first copy (whose id is the link), that id moves to another person's copy and the extra copy is the one removed.
 * Rows are tagged meta.removed_with = contact id, so bringing the contact back (archive) brings them back too.
 */
async function removeImportedOnContact(sql: Sql, contactId: string, w: WithThem) {
  const tag = () => sql`coalesce(meta, '{}'::jsonb) || jsonb_build_object('removed_with', ${contactId}::text)`;
  w.notes.push(...(await sql<Row>`update one_crm.activities set deleted_at = now(), meta = ${tag()}
    where contact_id = ${contactId} and type = 'note' and meta->>'imported' = 'true' and coalesce(meta->>'record', '') <> ${ACT} and deleted_at is null returning id`).map((x) => x.id as string));
  const copies = await sql<Row>`select id, meta->>'group' as grp from one_crm.activities where contact_id = ${contactId} and meta->>'record' = ${ACT} and deleted_at is null for update`;
  for (const c of copies) {
    let gone = c.id as string;
    if (c.id === c.grp) {
      const [other] = await sql<Row>`select id, contact_id from one_crm.activities where meta->>'group' = ${c.grp} and meta->>'record' = ${ACT} and deleted_at is null and id <> ${c.id} order by created_at, id limit 1 for update`;
      if (other) {
        await sql`update one_crm.activities set contact_id = ${other.contact_id} where id = ${c.id}`;
        await sql`update one_crm.activities set contact_id = ${contactId} where id = ${other.id}`;
        gone = other.id as string;
      }
    }
    await sql`update one_crm.activities set deleted_at = now(), meta = ${tag()} where id = ${gone}`;
    (gone === c.grp ? w.meetingsAndEmails : w.copies).push(gone);
  }
}

// ── Archived imports: list + bring back (owner ruling M3) ───────────────────────────────────────

export interface ArchivedItem { id: string; type: "contact" | "company" | "deal"; recordId: string; name: string; detail: string | null; archivedAt: string; reason: "undo_import" | "sync_deleted"; mine: boolean }

/** Records archived from imports: your own, or everyone's if you can edit anyone's records. Newest first, max 200. */
export async function listArchived(ctx: ModuleContext): Promise<{ items: ArchivedItem[] }> {
  ctx.requirePermission(P.edit);
  const all = ctx.can(P.editAll);
  return ctx.db.tx(async (sql) => {
    const rows = await sql<Row>`select a.id, a.record_type, a.record_id, a.archived_at, a.reason, a.archived_by,
        coalesce(c.owner_id, co.owner_id, d.owner_id) as owner_id,
        nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), '') as person, c.email,
        co.name as company, co.domain, d.title as deal, d.amount_cents
      from one_crm.import_archive a
      left join one_crm.contacts c on a.record_type = 'contact' and c.id = a.record_id
      left join one_crm.companies co on a.record_type = 'company' and co.id = a.record_id
      left join one_crm.deals d on a.record_type = 'deal' and d.id = a.record_id
      where a.restored_at is null ${all ? sql`` : sql`and a.archived_by = ${ctx.principal.id}`}
      order by a.archived_at desc limit 200`;
    return { items: rows.filter((r) => canSee(ctx, r.owner_id)).map((r) => ({
      id: r.id, type: r.record_type, recordId: r.record_id, archivedAt: iso(r.archived_at)!, reason: r.reason, mine: r.archived_by === ctx.principal.id,
      name: r.record_type === "contact" ? (r.person ?? r.email ?? "Unnamed contact") : r.record_type === "company" ? (r.company ?? "Unnamed company") : (r.deal ?? "Untitled deal"),
      detail: r.record_type === "contact" ? (r.person ? r.email : null) : r.record_type === "company" ? r.domain : null,
    })) };
  });
}

/** Bring one archived record back into Sales. Sequences it was in stay stopped. */
export async function restoreArchived(ctx: ModuleContext, archiveId: string) {
  uuid(archiveId, "id");
  ctx.requirePermission(P.edit);
  const after: After = { index: [], removed: [] };
  let created: Row | null = null;
  const out = await ctx.db.tx(async (sql) => {
    const [a] = await sql<Row>`select * from one_crm.import_archive where id = ${archiveId} and restored_at is null for update`;
    if (!a) throw notFound("This record was already brought back, or it isn't archived.");
    if (a.archived_by !== ctx.principal.id && !ctx.can(P.editAll)) throw new HttpError(403, "Only the person who archived it, or an admin, can bring it back.");
    const type = a.record_type as "contact" | "company" | "deal";
    const [r] = await sql<Row>`select * from ${sql(`one_crm.${TABLE[type]}`) as any} where id = ${a.record_id} for update`;
    if (!r) throw notFound("This record no longer exists, so it can't be brought back.");
    const denied = writeDenied(ctx, r.owner_id ?? null);
    if (denied) throw new HttpError(403, denied.replace("so it wasn't changed", "so you can't bring it back"));
    if (r.deleted_at) {
      if (type === "contact" && r.email) {
        const [dup] = await sql<Row>`select id from one_crm.contacts where email = ${r.email} and deleted_at is null and id <> ${r.id} limit 1`;
        if (dup) throw conflict(`Someone with the email ${r.email} is already in Sales, so this contact can't come back. Open the one that's there instead.`);
      }
      if (type === "company" && r.domain) {
        const [dup] = await sql<Row>`select id from one_crm.companies where lower(domain) = lower(${r.domain}) and deleted_at is null and id <> ${r.id} limit 1`;
        if (dup) throw conflict(`A company with the website ${r.domain} is already in Sales, so this one can't come back. Open the one that's there instead.`);
      }
      if (type === "deal") {
        // A deal whose person or company is still removed would point at nothing (checker M2): bring those back first.
        const [l] = await sql<Row>`select
            (select nullif(trim(coalesce(c.first_name,'') || ' ' || coalesce(c.last_name,'')), '') from one_crm.contacts c where c.id = ${r.primary_contact_id} and c.deleted_at is not null) as person,
            (select c.email from one_crm.contacts c where c.id = ${r.primary_contact_id} and c.deleted_at is not null) as person_email,
            (select co.name from one_crm.companies co where co.id = ${r.company_id} and co.deleted_at is not null) as company,
            (select p.name from one_crm.pipelines p where p.id = ${r.pipeline_id} and p.archived_at is not null) as pipeline`;
        const first = [l?.person ?? l?.person_email, l?.company].filter(Boolean) as string[];
        if (first.length) throw conflict(`This deal belongs to ${first.join(" and ")}, who ${first.length > 1 ? "are" : "is"} not in Sales right now. Bring ${first.length > 1 ? "them" : "that"} back first, then this deal.`);
        if (l?.pipeline) throw conflict(`This deal's pipeline (${l.pipeline}) was removed, so the deal can't come back.`);
      }
      try {
        await sql`update ${sql(`one_crm.${TABLE[type]}`) as any} set deleted_at = null, updated_at = now() where id = ${r.id}`;
      } catch (e) {
        // Two people bringing back the same email/website at once (checker L2): same words as above, not a 500.
        if ((e as { code?: string }).code === "23505") throw conflict("Someone with the same email or website is already in Sales, so this can't come back. Open the one that's there instead.");
        throw e;
      }
      // Opt-outs recorded on an earlier copy of this person carry over, as for any re-added contact (checker H1).
      if (type === "contact") await inheritOptOuts(sql, { ...r, deleted_at: null });
    }
    // Notes, meetings and emails that went with this contact (removeImportedOnContact) come back with it.
    if (type === "contact") await sql`update one_crm.activities set deleted_at = null, meta = meta - 'removed_with' where contact_id = ${r.id} and meta->>'removed_with' = ${r.id}::text and deleted_at is not null`;
    let relinked = 0;
    if (type === "company" && (a.unlinked_contact_ids as string[]).length) {
      // Also re-link people still archived, so restore order doesn't matter (checker M1).
      relinked = (await sql`update one_crm.contacts set company_id = ${r.id} where id = any(${a.unlinked_contact_ids}) and company_id is null returning id`).length;
    }
    if (type === "contact" && !r.company_id) {
      const [co] = await sql<Row>`select x.record_id from one_crm.import_archive x join one_crm.companies co on co.id = x.record_id and co.deleted_at is null
        where x.record_type = 'company' and ${r.id} = any(x.unlinked_contact_ids) order by x.archived_at desc limit 1`;
      if (co) relinked = (await sql`update one_crm.contacts set company_id = ${co.record_id} where id = ${r.id} and company_id is null returning id`).length;
    }
    const fk = sql(`${type}_id`) as any;
    await sql`insert into one_crm.activities (workspace_id, type, subject, body, ${fk}) values (one.current_workspace_id(), 'system', 'Brought back from an archived import',
      ${type === "contact" ? "Sequences they were in when it was archived stay stopped." : null}, ${r.id})`;
    await sql`update one_crm.import_archive set restored_at = now(), restored_by = ${ctx.principal.id} where id = ${a.id}`;
    await ctx.audit.log({ action: "crm.import.restored", targetType: type, targetId: r.id, data: { archiveId: a.id, archivedBy: a.archived_by, archivedAt: iso(a.archived_at), relinkedContacts: relinked } });
    after.index.push({ type, id: r.id });
    if (type === "contact") created = (await sql<Row>`select c.*, co.name as company_name from one_crm.contacts c left join one_crm.companies co on co.id = c.company_id where c.id = ${r.id}`)[0] ?? null;
    if (created) await ctx.events.publish("crm.contact.created", { contactId: created.id, email: created.email ?? null, name: contactName(created), companyId: created.company_id ?? null, companyName: created.company_name ?? null, optedOut: !!created.email_opt_out_at, consent: consentOf(created), restored: true });
    if (type === "deal") await ctx.realtime.publish(`crm:pipeline:${r.pipeline_id}`, { dealId: r.id }).catch(() => undefined);
    return { ok: true, type, id: r.id as string, relinkedContacts: relinked };
  });
  await sideEffects(ctx, after);
  return out;
}

// ── list (export / mapping preview) ─────────────────────────────────────────────────────────────

function listOf(type: "contact" | "company" | "deal") {
  return async (input: RecordListInput, ctx: ModuleContext): Promise<RecordListResult> => {
    // Export is admin-only (crm.records.export, declared as permissions.export since contract 1.3.5); kept here too so a
    // direct call cannot skip it. read stays crm.records.view so members can see and import the type (M3 e2e).
    ctx.requirePermission(P.export);
    const owner = viewScope(ctx);
    const unowned = seesUnowned(ctx);
    const limit = Math.min(Math.max(Math.floor(Number(input.limit) || 200), 1), 1000);
    const cur = decodeCursor(input.cursor);
    if (input.cursor && !cur) throw new HttpError(400, "That page link is no longer valid. Start the export again.");
    const ids = (input.ids ?? []).filter(isUuid);
    const since = input.updatedSince && !Number.isNaN(Date.parse(input.updatedSince)) ? new Date(input.updatedSince) : null;
    return ctx.db.tx(async (sql) => {
      const scope = (alias: string) => owner ? sql`and (${sql(`${alias}.owner_id`) as any} = ${owner}${unowned ? sql` or ${sql(`${alias}.owner_id`) as any} is null` : sql``})` : sql``;
      const page = (alias: string) => sql`
        ${since ? sql`and ${sql(`${alias}.updated_at`) as any} >= ${since}` : sql``}
        ${input.ids ? sql`and ${sql(`${alias}.id`) as any} = any(${ids})` : sql``}
        ${cur ? sql`and (${sql(`${alias}.updated_at`) as any}, ${sql(`${alias}.id`) as any}) > (${cur.at}::timestamptz, ${cur.id}::uuid)` : sql``}`;
      let rows: Row[];
      if (type === "contact") {
        rows = await sql<Row>`select c.*, c.updated_at::text as cursor_at, co.name as company_name_raw, co.owner_id as company_owner_id
          from one_crm.contacts c left join one_crm.companies co on co.id = c.company_id and co.deleted_at is null
          where c.deleted_at is null ${scope("c")} ${page("c")} order by c.updated_at, c.id limit ${limit}`;
      } else if (type === "company") {
        rows = await sql<Row>`select co.*, co.updated_at::text as cursor_at from one_crm.companies co where co.deleted_at is null ${scope("co")} ${page("co")} order by co.updated_at, co.id limit ${limit}`;
      } else {
        rows = await sql<Row>`select d.*, d.updated_at::text as cursor_at, p.name as pipeline, s.name as stage, co.name as company_raw, co.owner_id as company_owner_id,
            pc.email as contact_email_raw, pc.id as contact_id_raw, pc.owner_id as contact_owner_id
          from one_crm.deals d join one_crm.pipelines p on p.id = d.pipeline_id join one_crm.stages s on s.id = d.stage_id
          left join one_crm.companies co on co.id = d.company_id and co.deleted_at is null left join one_crm.contacts pc on pc.id = d.primary_contact_id and pc.deleted_at is null
          where d.deleted_at is null ${scope("d")} ${page("d")} order by d.updated_at, d.id limit ${limit}`;
      }
      // Linked records the caller may not see are blanked (W2 checker H2).
      const out = rows.map((r) => ({
        id: r.id as string, updatedAt: iso(r.updated_at)!,
        fields: type === "contact" ? contactFields(r, canSee(ctx, r.company_owner_id) ? r.company_name_raw ?? null : null)
          : type === "company" ? companyFields(r)
          : dealFields({ ...r, company: canSee(ctx, r.company_owner_id) ? r.company_raw : null,
              contact_email: canSee(ctx, r.contact_owner_id) ? r.contact_email_raw : null, contact_id: canSee(ctx, r.contact_owner_id) ? r.contact_id_raw : null }),
      }));
      const last = rows[rows.length - 1];
      return { rows: out, nextCursor: rows.length === limit && last ? encodeCursor(last.cursor_at, last.id) : null };
    });
  };
}

// ── crm.activity: meetings and emails (Google Calendar / Gmail, or a file) ────────────────────────

/**
 * Integrations ask 2026-11-29T12:05Z. One row = one meeting or email, written once per EXISTING contact among its
 * participants that the caller can see (a meeting with Ada and Bob shows on both timelines). Copies share
 * meta.group = the first copy's id, which is the id returned to the caller and used for later syncs and removal.
 * Contacts are never created from addresses. The source owns these rows (fields merge "module"): later syncs
 * overwrite them. Metadata only (subject, preview, people, time); bodies and attachments are never stored.
 */
const ACT = "crm.activity";
const DIRECTION: Record<string, "inbound" | "outbound"> = { inbound: "inbound", in: "inbound", received: "inbound", outbound: "outbound", out: "outbound", sent: "outbound" };

async function upsertActivities(input: RecordUpsertInput, ctx: ModuleContext): Promise<RecordUpsertResult> {
  const res = await runBatch(input, ctx, async (sql, b, rows, out) => {
    const ids = rows.map((r) => r.id).filter(isUuid);
    const found = ids.length ? await sql<Row>`select id, type, subject, body, occurred_at, meta, created_by, deleted_at from one_crm.activities
      where id = any(${ids}) and meta->>'record' = ${ACT} and meta->>'group' = id::text` : [];
    const byId = new Map(found.map((a) => [a.id as string, a]));
    const emails = [...new Set(rows.flatMap((r) => participantEmails(r.fields?.participants)))];
    const people = emails.length ? await sql<Row>`select id, email, owner_id from one_crm.contacts where deleted_at is null and email = any(${emails})` : [];
    // Same rule as logging an activity by hand (deals.ts requireEditOf): only contacts the caller may change.
    const byEmail = new Map(people.filter((c) => !writeDenied(ctx, c.owner_id)).map((c) => [c.email as string, c]));
    // Sync rows are also found by the provider's id, so a lost link (runner stopped after we committed) never duplicates.
    const extKey = (r: RecordUpsertRow) => b.kind === "sync" && input.source?.connectionId ? `crm.activity:${input.source.connectionId}:${String(r.key).slice(0, 300)}` : null;
    const keys = rows.filter((r) => !r.id).map(extKey).filter((k): k is string => !!k);
    const byKey = new Map((keys.length ? await sql<Row>`select id, type, subject, body, occurred_at, meta, created_by, deleted_at, idempotency_key from one_crm.activities
      where idempotency_key = any(${keys}) and meta->>'record' = ${ACT}` : []).map((a) => [a.idempotency_key as string, a]));
    for (const row of rows) {
      const f = row.fields ?? {};
      try {
        out.push(await inSavepoint(sql, b, async () => {
          let cur: Row | null = null;
          if (row.id) {
            cur = byId.get(row.id) ?? null;
            if (!cur) return { key: row.key, status: "skipped", message: "This meeting or email is no longer in One." } as Result;
          } else if (extKey(row)) cur = byKey.get(extKey(row)!) ?? null;
          if (cur) {
            if (cur.deleted_at) return { key: row.key, status: "skipped", id: cur.id, message: "This was removed in One, so it wasn't brought back." } as Result;
            if (cur.created_by !== ctx.principal.id && !ctx.can(P.editAll)) return { key: row.key, status: "skipped", message: "Someone else brought this in, so it wasn't changed." } as Result;
          }
          if (row.deleted) {
            if (!cur) return { key: row.key, status: "skipped", message: "Not in One, so there was nothing to remove." } as Result;
            if (!b.dryRun) await removeActivityGroup(sql, cur.id);
            return { key: row.key, status: "archived", id: cur.id } as Result;
          }
          if (cur && b.input.mode === "create_only") return { key: row.key, status: "skipped", id: cur.id, message: "Already in One, so it wasn't added again." } as Result;
          if (!cur && b.input.mode === "update_only") return { key: row.key, status: "skipped", message: "Only meetings and emails brought in before are updated, and this one wasn't." } as Result;
          const type = text(f.type, 20)?.toLowerCase() ?? (cur?.type as string | undefined) ?? null;
          if (type !== "meeting" && type !== "email") return { key: row.key, status: "error", message: 'Kind must be "meeting" or "email".' } as Result;
          const when = cleanDateTime(f.occurred_at), ends = cleanDateTime(f.ends_at);
          for (const c of [when, ends]) if (!c.ok) return { key: row.key, status: "error", message: `${c.reason}.` } as Result;
          // An all-day date has no time zone: keep it at midday UTC so it shows on the same date almost everywhere.
          const allDay = cleanBool(f.all_day) === true;
          const dateOnly = allDay ? /^(\d{4}-\d{2}-\d{2})$/.exec(text(f.occurred_at, 40) ?? "")?.[1] : undefined;
          const occurred = dateOnly ? `${dateOnly}T12:00:00.000Z` : (when as { value: string | null }).value ?? (cur ? iso(cur.occurred_at) : null);
          if (!occurred) return { key: row.key, status: "error", message: "Add when it happened." } as Result;
          const dirRaw = text(f.direction, 20)?.toLowerCase() ?? null;
          const direction = type === "email" && dirRaw ? DIRECTION[dirRaw] ?? null : null;
          const participants = participantEmails(f.participants);
          const matched = [...new Map(participants.map((e) => byEmail.get(e)).filter((c): c is Row => !!c).map((c) => [c.id as string, c])).values()];
          if (!cur && !matched.length) return { key: row.key, status: "skipped", message: NO_CONTACT_FOR_ADDRESSES } as Result;
          const old = (cur?.meta ?? {}) as Record<string, unknown>;
          const meta: Record<string, unknown> = {
            record: ACT, imported: true, provider: cur ? old.provider ?? b.provider : b.provider, group: cur?.id ?? null,
            ends_at: (ends as { value: string | null }).value, all_day: allDay, ...(dateOnly ? { date: dateOnly } : {}), location: text(f.location, 300),
            direction, participants, thread_key: text(f.thread_key, 200), status: text(f.status, 40),
            video_link: httpsLink(f.video_link), my_response: type === "meeting" ? cleanResponse(f.my_response) : null,
            my_email: participantEmails(f.my_email)[0] ?? null,
          };
          // A field the caller did not send keeps its value (a sync may send only what changed).
          for (const k of ["ends_at", "all_day", "date", "location", "direction", "participants", "thread_key", "status", "video_link", "my_response", "my_email"]) if (cur && !has(f, k === "date" ? "all_day" : k) && old[k] != null) meta[k] = old[k];
          const subject = has(f, "subject") || !cur ? text(f.subject, 300) : cur.subject ?? null;
          const body = has(f, "body") || !cur ? text(f.body, 300) : cur.body ?? null; // a preview, never a full message or agenda
          if (!cur) {
            if (b.dryRun) return { key: row.key, status: "created", message: matched.length > 1 ? `Added to ${matched.length} people.` : undefined } as Result;
            const group = globalThis.crypto.randomUUID();
            meta.group = group;
            for (const [i, c] of matched.entries()) {
              await sql`insert into one_crm.activities (id, workspace_id, type, subject, body, contact_id, occurred_at, meta, idempotency_key)
                values (${i === 0 ? group : globalThis.crypto.randomUUID()}, one.current_workspace_id(), ${type}, ${subject}, ${body}, ${c.id}, ${occurred}, ${sql.json(meta as any) as any}, ${i === 0 ? extKey(row) : null})`;
            }
            await touchContacts(sql, matched.map((c) => c.id as string), occurred);
            return { key: row.key, status: "created", id: group, message: matched.length > 1 ? `Added to ${matched.length} people.` : undefined } as Result;
          }
          const same0 = cur.type === type && (cur.subject ?? null) === subject && (cur.body ?? null) === body && iso(cur.occurred_at) === new Date(occurred).toISOString()
            && metaKey(meta) === metaKey({ ...old, group: cur.id });
          const copies = await sql<Row>`select a.id, a.contact_id, c.owner_id from one_crm.activities a left join one_crm.contacts c on c.id = a.contact_id
            where a.meta->>'group' = ${cur.id} and a.meta->>'record' = ${ACT} and a.deleted_at is null`;
          const have = new Set(copies.map((c) => c.contact_id as string));
          const want = new Set(matched.map((c) => c.id as string));
          let add = has(f, "participants") ? matched.filter((c) => !have.has(c.id)) : [];
          // Only copies on contacts this caller may change are dropped (an admin's edit never strips other people's copies).
          let drop = has(f, "participants") ? copies.filter((c) => !want.has(c.contact_id) && !writeDenied(ctx, c.owner_id)) : [];
          // The first copy's id is the link, so it never goes: when its person left the meeting, it moves to someone still in it.
          let movePrimary: string | null = null;
          if (drop.some((c) => c.id === cur!.id)) {
            drop = drop.filter((c) => c.id !== cur!.id);
            const other = copies.find((c) => c.id !== cur!.id && want.has(c.contact_id));
            if (other) { movePrimary = other.contact_id; drop.push(other); }
            else if (add.length) { movePrimary = add[0]!.id; add = add.slice(1); }
          }
          if (same0 && !add.length && !drop.length && !movePrimary) return { key: row.key, status: "unchanged", id: cur.id } as Result;
          if (b.dryRun) return { key: row.key, status: "updated", id: cur.id } as Result;
          meta.group = cur.id;
          await sql`update one_crm.activities set type = ${type}, subject = ${subject}, body = ${body}, occurred_at = ${occurred}, meta = ${sql.json(meta as any) as any}
            where meta->>'group' = ${cur.id} and meta->>'record' = ${ACT} and deleted_at is null`;
          for (const c of add) await sql`insert into one_crm.activities (workspace_id, type, subject, body, contact_id, occurred_at, meta)
            values (one.current_workspace_id(), ${type}, ${subject}, ${body}, ${c.id}, ${occurred}, ${sql.json(meta as any) as any})`;
          if (drop.length) await sql`update one_crm.activities set deleted_at = now() where id = any(${drop.map((d) => d.id as string)})`;
          if (movePrimary) await sql`update one_crm.activities set contact_id = ${movePrimary} where id = ${cur.id}`;
          await touchContacts(sql, matched.map((c) => c.id as string), occurred);
          return { key: row.key, status: "updated", id: cur.id } as Result;
        }));
      } catch (e) { out.push({ key: row.key, status: "error", message: errorOf(e) }); }
    }
  });
  if (!input.dryRun && res.results.some((r) => r.status === "created" || r.status === "updated" || r.status === "archived")) {
    await ctx.realtime.publish("crm:records", { type: "activity", id: "records" }).catch(() => undefined);
  }
  return res;
}

/** A stored link must be https (http, tel:, javascript: and the rest are dropped). */
function httpsLink(v: RecordFieldValue | undefined): string | null {
  const raw = text(v, 500);
  if (!raw) return null;
  try { const u = new URL(raw); return u.protocol === "https:" ? u.toString() : null; } catch { return null; }
}

/** Comparable form of an activity's meta: provider ignored, empty values (null / missing) treated alike. */
const metaKey = (m: Record<string, unknown>) => JSON.stringify(Object.entries(m).filter(([k, v]) => k !== "provider" && v != null).sort(([a], [b]) => a.localeCompare(b)));

/** "Last activity" on the contacts moves forward to this meeting or email (never to the future, never back). */
async function touchContacts(sql: Sql, ids: string[], at: string) {
  if (!ids.length) return;
  await sql`update one_crm.contacts set last_activity_at = greatest(coalesce(last_activity_at, ${at}::timestamptz), ${at}::timestamptz)
    where id = any(${ids}) and ${at}::timestamptz <= now()`;
}

async function removeActivityGroup(sql: Sql, id: string) {
  await sql`update one_crm.activities set deleted_at = now() where meta->>'group' = ${id} and meta->>'record' = ${ACT} and deleted_at is null`;
}

/** Undo / disconnect-remove: these rows came only from the source, so they always go, unless someone else brought them in. */
async function removeImportedActivities(input: RecordRemoveInput, ctx: ModuleContext) {
  const ids = [...new Set((input.ids ?? []).filter(isUuid))].slice(0, 1000);
  const removed: string[] = [], kept: { id: string; reason: string }[] = [];
  if (!ids.length) return { removed, kept };
  if (!ctx.can(P.edit)) return { removed, kept: ids.map((id) => ({ id, reason: "You don't have permission to remove records in Sales, so they stay." })) };
  await ctx.db.tx(async (sql) => {
    const rows = await sql<Row>`select id, created_by from one_crm.activities where id = any(${ids}) and meta->>'record' = ${ACT} and meta->>'group' = id::text`;
    const byId = new Map(rows.map((r) => [r.id as string, r]));
    for (const id of ids) {
      const r = byId.get(id);
      if (r && r.created_by !== ctx.principal.id && !ctx.can(P.editAll)) { kept.push({ id, reason: "Someone else brought it in, so it stays." }); continue; }
      if (r) await removeActivityGroup(sql, id);
      removed.push(id);
    }
    if (removed.length) await ctx.audit.log({ action: "crm.import.removed", targetType: "activity", data: { removed: removed.length, kept: kept.length, by: ctx.principal.id } });
  });
  if (removed.length) await ctx.realtime.publish("crm:records", { type: "activity", id: "records" }).catch(() => undefined);
  return { removed, kept };
}

// ── Definitions ─────────────────────────────────────────────────────────────────────────────────

/** read = see the type (core lists it; canImport also needs write); export = contract 1.3.5 (core: canExport + list gate).
 *  list() keeps its own P.export check for direct callers. */
const perms = { read: P.view, write: P.import, export: P.export };

export const RECORD_TYPES: Record<string, RecordTypeDefinition> = {
  contact: {
    label: "Contact", pluralLabel: "Contacts", permissions: perms, fields: CONTACT_FIELDS, batchSize: 200,
    matchKeys: [["email"]], dependsOn: ["crm.company"],
    upsert: upsertContacts, list: listOf("contact"), removeImported: removeImported("contact"),
  },
  company: {
    label: "Company", pluralLabel: "Companies", permissions: perms, fields: COMPANY_FIELDS, batchSize: 200,
    matchKeys: [["domain"], ["name"]],
    upsert: upsertCompanies, list: listOf("company"), removeImported: removeImported("company"),
  },
  deal: {
    label: "Deal", pluralLabel: "Deals", permissions: perms, fields: DEAL_FIELDS, batchSize: 200,
    dependsOn: ["crm.company", "crm.contact"],
    upsert: upsertDeals, list: listOf("deal"), removeImported: removeImported("deal"),
  },
  // No list(): meetings and emails are not exported (metadata from someone's mailbox stays in Sales).
  activity: {
    label: "Meeting or email", pluralLabel: "Meetings and emails", permissions: perms, fields: ACTIVITY_FIELDS, batchSize: 200,
    dependsOn: ["crm.contact"],
    upsert: upsertActivities, removeImported: removeImportedActivities,
  },
};
