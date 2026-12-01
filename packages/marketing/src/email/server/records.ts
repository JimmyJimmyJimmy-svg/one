/**
 * Record type marketing.contact (contract 1.3.1): import / sync / export of the audience through integrations.
 * Subscriber lists (Mailchimp-style, subscriber CSV) land here; people/company sources go to crm.contact.
 *
 * Consent is a legal fact, so it never arrives as a column: the importer chooses it once for the list
 * (importOptions.consent_choice, same three choices as the paste import), and only opt-outs travel in from outside.
 * Rows without that choice are refused. Imported people do not start sequences or count as sign-ups.
 */
import type { ModuleContext, RecordTypeDefinition, RecordUpsertInput, RecordUpsertResult, RecordListInput, RecordListResult, RecordRemoveInput, RecordFieldValue, Sql } from "@one/contract";
import { mergeContact, optOutOf, sameTags, type ContactIncoming } from "../../domain/records.ts";
import { normalizeEmail } from "../../domain/text.ts";
import { PERM } from "../../shared/types.ts";
import { CONSENT_CHOICES, cleanTags, cleanText, isConsentChoice, type ConsentChoice } from "../lib/util.ts";
import { saveStaffContact, applyPersonConsent } from "./audience.ts";
import type { ContactDb as Db } from "./db.ts";

type ContactDb = Db & { updated_at: Date };

export const NEED_CHOICE = "Choose email permission for this list first.";
const OPTED_OUT_KEPT = "Kept: they opted out, so One keeps their address to make sure they get no email.";

const CONSENT_OPTIONS = [
  { value: "subscribed", label: "Subscribed" },
  { value: "pending", label: "Not yet subscribed" },
  { value: "unsubscribed", label: "Unsubscribed" },
  { value: "bounced", label: "Email bounced" },
  { value: "complained", label: "Marked as spam" },
  // Other apps' words for the same opt-outs (file imports only accept listed values).
  { value: "cleaned", label: "Cleaned" },
  { value: "spam", label: "Spam" },
];

const providerName = (p: string) => (p && p !== "import" && p !== "file" ? p.charAt(0).toUpperCase() + p.slice(1) : "the other app");

function incomingOf(f: Record<string, RecordFieldValue> | undefined): ContactIncoming {
  const out: ContactIncoming = {};
  if (!f) return out;
  if ("name" in f) out.name = cleanText(f.name, 200);
  if ("tags" in f) out.tags = cleanTags(f.tags);
  // A non-text status (false, 0...) is not "no status": keep it so the list's permission choice does not apply.
  if ("consent" in f) out.consent = typeof f.consent === "string" ? f.consent : f.consent === null ? null : String(f.consent);
  return out;
}

const optedOut = (c: ContactDb) => c.consent === "unsubscribed" || c.consent === "bounced" || c.consent === "complained";

/** CRM decides permission for people it has marked or withdrawn (pending with a crm source): an import does not override. */
const crmHolds = (c: ContactDb) => c.consent === "pending" && !!c.consent_source && c.consent_source.startsWith("crm");

async function upsert(input: RecordUpsertInput, ctx: ModuleContext): Promise<RecordUpsertResult> {
  ctx.requirePermission(PERM.audience);
  const choiceRaw = input.options?.consent_choice;
  const choice: ConsentChoice | null = isConsentChoice(choiceRaw) ? choiceRaw : null;
  const extraTags = cleanTags(input.options?.add_tags ?? []);
  const policy = input.conflictPolicy ?? "keep_one";
  const who = providerName(input.source.provider);
  const results: RecordUpsertResult["results"] = [];
  const counts = { created: 0, updated: 0, unchanged: 0, skipped: 0, conflict: 0, error: 0, optedOut: 0 };

  await ctx.db.tx(async (sql) => {
    // One read for the batch (rows of one call share a transaction); kept current as rows are written.
    const emails = [...new Set(input.rows.map((r) => normalizeEmail(r.fields?.email)).filter((e): e is string => !!e))];
    const found = emails.length ? await sql<ContactDb>`select * from one_marketing.contacts where email = any(${emails}::text[]) for update` : [];
    const byEmail = new Map(found.map((c) => [c.email, c]));
    const seen = new Set<string>();

    for (const row of input.rows) {
      const email = normalizeEmail(row.fields?.email);
      if (!email) { results.push({ key: row.key, status: "error", message: "Enter a valid email address." }); continue; }
      // Permission belongs to an address, so the email decides the match (a changed address is a new contact).
      let cur = byEmail.get(email) ?? null;
      const dupInDryRun = !!input.dryRun && seen.has(email);
      seen.add(email);
      if (row.deleted) {
        if (!cur) results.push({ key: row.key, status: "skipped", message: "Not in your audience." });
        else results.push({ key: row.key, id: cur.id, status: "skipped", message: optedOut(cur) ? OPTED_OUT_KEPT : `Kept: removing them in ${who} does not remove them from your audience.` });
        continue;
      }
      const plan = mergeContact({
        now: cur ? { name: cur.name, tags: cur.tags ?? [], consent: cur.consent } : null,
        incoming: incomingOf(row.fields), previous: row.previous ? incomingOf(row.previous) : undefined, extraTags, policy,
        sameRecord: !!cur && !!row.id && row.id === cur.id,
      });

      // An opt-out for someone already here is recorded whatever else blocks the row (no choice, mode).
      const blocked = !choice ? NEED_CHOICE : cur && input.mode === "create_only" ? "Already in your audience." : !cur && input.mode === "update_only" ? "Not in your audience." : null;
      if (blocked) {
        if (cur && plan.optOut) {
          if (!input.dryRun) {
            const r = await applyPersonConsent(sql, ctx, cur.id, { type: plan.optOut }, { source: `import:${input.source.provider}`, origin: "provider" });
            if (r.contact) byEmail.set(email, r.contact as ContactDb);
            counts.optedOut++; counts.updated++;
          }
          results.push({ key: row.key, id: cur.id, status: "updated", message: `Opt-out recorded; nothing else changed. ${blocked}` });
        } else results.push({ key: row.key, ...(cur ? { id: cur.id } : {}), status: !choice ? "error" : "skipped", message: blocked });
        continue;
      }

      // Archived in CRM (M3) and the address comes in again: the row shows again as its own person, unlinked from the
      // archived CRM record (same rule as a staff add or a sign-up; shared/data.ts upsertContact).
      const revive = !!cur?.archived_at;
      if (revive && !input.dryRun) {
        const [u] = await sql<ContactDb>`update one_marketing.contacts set archived_at = null, crm_contact_id = null, signed_up_after_no_at = null,
          consent_source = case when consent = 'pending' and consent_source in ('crm_none', 'crm_implied') then null else consent_source end,
          updated_at = now() where id = ${cur!.id} returning *`;
        cur = u ?? cur;
        byEmail.set(email, cur!);
      } else if (revive) cur = { ...cur!, archived_at: null, crm_contact_id: null };

      // Effective permission choice: only when the row allows it and CRM does not hold this person.
      const eff: ConsentChoice = plan.optOut || !plan.listChoiceApplies || (cur && crmHolds(cur)) ? "none" : choice!;
      const grants = !!cur && eff !== "none" && cur.consent === "pending";
      const fieldsChange = !!cur && (plan.name !== cur.name || !sameTags(plan.tags, cur.tags ?? []));
      const conflicts = plan.conflicts.length ? { conflicts: plan.conflicts } : {};
      const status0 = typeof row.fields?.consent === "string" ? row.fields.consent.trim() : String(row.fields?.consent ?? "");
      const note = choice !== "none" && !plan.optOut && !plan.listChoiceApplies && (!cur || cur.consent === "pending")
        ? { message: `Saved without email permission: "${status0.slice(0, 40)}" in ${who}.` }
        : choice !== "none" && cur && crmHolds(cur) && plan.listChoiceApplies ? { message: "Saved without email permission: CRM decides permission for this person." } : {};
      const predicted = !cur ? "created" : revive || grants || fieldsChange || plan.optOut ? "updated" : plan.conflicts.length ? "conflict" : "unchanged";

      if (input.dryRun) {
        results.push({ key: row.key, ...(cur ? { id: cur.id } : {}), status: dupInDryRun && predicted === "created" ? "updated" : predicted, ...conflicts, ...note });
        continue;
      }
      if (predicted === "unchanged" || predicted === "conflict") {
        // Nothing to write: updated_at stays, so exports "since" and undo's edited check stay honest.
        counts[predicted]++;
        results.push({ key: row.key, id: cur!.id, status: predicted, ...conflicts, ...note });
        continue;
      }

      let c: ContactDb | null = cur;
      if (!cur || grants) {
        const saved = await saveStaffContact(sql, ctx, { email, name: cur ? null : plan.name, tags: cur ? [] : plan.tags, choice: eff, source: "import" });
        c = saved.contact as ContactDb;
      }
      if (plan.optOut) {
        const r = await applyPersonConsent(sql, ctx, c!.id, { type: plan.optOut }, { source: `import:${input.source.provider}`, origin: "provider" });
        c = (r.contact as ContactDb | null) ?? c;
        counts.optedOut++;
      }
      if (cur && fieldsChange) {
        const [u] = await sql<ContactDb>`update one_marketing.contacts set name = ${plan.name}, tags = ${plan.tags}, updated_at = now() where id = ${c!.id} returning *`;
        c = u!;
      }
      byEmail.set(email, c!);
      const status = !cur ? "created" : c!.name !== cur.name || !sameTags(c!.tags ?? [], cur.tags ?? []) || c!.consent !== cur.consent ? "updated" : plan.conflicts.length ? "conflict" : "unchanged";
      counts[status]++;
      results.push({ key: row.key, id: c!.id, status, ...conflicts, ...note });
    }
    for (const r of results) if (r.status === "skipped" || r.status === "error") counts[r.status]++;
    if (!input.dryRun && (counts.created || counts.updated)) {
      await ctx.audit.log({ action: "marketing.contact.imported", data: { provider: input.source.provider, kind: input.source.kind, consent: choice, ...counts } });
    }
  });
  return { results };
}

/* ───────── export ───────── */

// Cursor keeps Postgres' microseconds (a JS Date drops them; rows written in one transaction share one now()).
const encodeCursor = (at: string, id: string) => Buffer.from(`${at}|${id}`).toString("base64url");
function decodeCursor(c: string | null): { at: string; id: string } | null {
  if (!c) return null;
  const [at, id] = Buffer.from(c, "base64url").toString().split("|");
  return at && id && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(at) && /^[0-9a-f-]{36}$/i.test(id) ? { at, id } : null;
}

async function list(input: RecordListInput, ctx: ModuleContext): Promise<RecordListResult> {
  ctx.requirePermission(PERM.audienceExport);
  const limit = Math.min(Math.max(Math.floor(input.limit) || 100, 1), 1000);
  const after = decodeCursor(input.cursor);
  const since = input.updatedSince && !Number.isNaN(Date.parse(input.updatedSince)) ? input.updatedSince : null;
  const byIds = Array.isArray(input.ids);
  const ids = (input.ids ?? []).filter((x) => /^[0-9a-f-]{36}$/i.test(x));
  if (byIds && !ids.length) return { rows: [], nextCursor: null };
  const rows = await ctx.db.tx((sql) => sql<ContactDb & { at: string }>`select *, to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') at
    from one_marketing.contacts
    where archived_at is null and (${since}::timestamptz is null or updated_at >= ${since}::timestamptz)
      and (${!byIds} or id = any(${ids}::uuid[]))
      -- ::text first: a timestamptz-typed parameter goes through a JS Date in postgres.js and loses the microseconds.
      and (${after?.at ?? null}::text is null or (updated_at, id) > (${after?.at ?? null}::text::timestamptz, ${after?.id ?? null}::uuid))
    order by updated_at, id limit ${limit + 1}`);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    rows: page.map((c) => ({ id: c.id, updatedAt: c.at, fields: { email: c.email, name: c.name, consent: c.consent, tags: c.tags ?? [] } })),
    nextCursor: rows.length > limit && last ? encodeCursor(last.at, last.id) : null,
  };
}

/* ───────── undo an import ───────── */

async function removeImported(input: RecordRemoveInput, ctx: ModuleContext): Promise<{ removed: string[]; kept: { id: string; reason: string }[] }> {
  ctx.requirePermission(PERM.audience);
  const items = new Map((input.items ?? []).map((i) => [i.id, i]));
  const ids = [...new Set(input.ids)].filter((x) => /^[0-9a-f-]{36}$/i.test(x));
  const removed: string[] = [];
  const kept: { id: string; reason: string }[] = [];
  await ctx.db.tx(async (sql) => {
    const rows = ids.length ? await sql<ContactDb & { history: boolean }>`select c.*, (
        exists (select 1 from one_marketing.messages m where m.contact_id = c.id)
        or exists (select 1 from one_marketing.form_submissions f where f.contact_id = c.id)
        or exists (select 1 from one_marketing.segment_members s where s.contact_id = c.id)
        or exists (select 1 from one_marketing.enrollments e where e.contact_id = c.id)) history
      from one_marketing.contacts c where c.id = any(${ids}::uuid[]) for update of c` : [];
    for (const id of ids) {
      const c = rows.find((r) => r.id === id);
      if (!c) { removed.push(id); continue; } // already gone
      const item = items.get(id);
      let reason: string | null = null;
      if (optedOut(c)) reason = OPTED_OUT_KEPT;
      else if (c.crm_contact_id) reason = "Kept: they are linked to a person in CRM.";
      else if (c.history) reason = "Kept: they have emails, sign-ups or lists in One.";
      else if (c.consent_source && c.consent_source !== "import") reason = "Kept: their email permission was set in One after the import.";
      else if (item) {
        // Edited in One: a different name than the caller last wrote, or any write after the import (unchanged
        // syncs do not write, so this only sees real edits; tags added in One count, which lastValues cannot tell).
        const lv = item.lastValues ? incomingOf(item.lastValues) : {};
        if (("name" in lv && (lv.name ?? null) !== c.name) || c.updated_at.getTime() > Date.parse(item.importedAt) + 5_000) reason = "Kept: changed since the import.";
      }
      if (reason) { kept.push({ id, reason }); continue; }
      await sql`update one_marketing.offline_items set contact_id = null where contact_id = ${id}`;
      await sql`update one_marketing.analytics_events set contact_id = null where contact_id = ${id}`;
      await sql`delete from one_marketing.contacts where id = ${id}`;
      removed.push(id);
    }
    if (removed.length) await ctx.audit.log({ action: "marketing.contact.import_removed", data: { removed: removed.length, kept: kept.length } });
  });
  return { removed, kept };
}

export const contactRecord: RecordTypeDefinition = {
  label: "Email contact",
  pluralLabel: "Email contacts",
  // Visible to anyone who sees Marketing; import needs contact management; export needs "Export contacts"
  // (declared so core offers the export only to people who have it; list() still checks).
  permissions: { read: PERM.view, write: PERM.audience, export: PERM.audienceExport },
  fields: [
    { key: "email", label: "Email", type: "email", required: true, matchKey: true, aliases: ["email address", "e-mail"] },
    { key: "name", label: "Name", type: "string", aliases: ["full name"] },
    { key: "consent", label: "Email permission", type: "select", merge: "module", options: CONSENT_OPTIONS, aliases: ["status", "subscription status"] },
    { key: "tags", label: "Tags", type: "list", aliases: ["tag", "labels"] },
  ],
  matchKeys: [["email"]],
  importOptions: [
    { key: "consent_choice", label: "Email permission for this list", type: "select", required: true, options: CONSENT_CHOICES.map((c) => ({ value: c.value, label: c.label })) },
    { key: "add_tags", label: "Add these tags to everyone", type: "list" },
  ],
  batchSize: 200,
  upsert,
  list,
  removeImported,
};

/** For tests: the opt-out values accepted from outside. */
export { optOutOf };
