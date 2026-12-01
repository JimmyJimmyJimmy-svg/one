/** Agreements: draft from template, legal acknowledgement, send for e-signature, public accept/decline, AI draft/review. */
import type { ModuleContext, Sql } from "@one/contract";
import { normalizeEmail, renderTemplate } from "../domain/index.ts";
import { badRequest, conflict, HttpError, notFound, optStr, optUuid, str, uuid } from "./http.ts";
import { canSee, P, requireEditOf, seesUnowned, viewScope } from "./perm.ts";
import { contactName, type Row } from "./records.ts";
import { SEND_LIMITS } from "../domain/messaging.ts";

export const LEGAL_NOTICE = "This draft is not legal advice. Have a lawyer review it before anyone signs.";

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function agreementData(ctx: ModuleContext, sql: Sql, dealId: string | null, contactId: string | null) {
  const business = await ctx.business();
  const data: Record<string, unknown> = {
    workspace: { name: business.name, legal_name: business.legalName ?? business.name, address: business.postalAddress },
    sender: { name: ctx.principal.name },
    agreement: { date: new Date().toISOString().slice(0, 10) },
  };
  if (dealId) {
    const [d] = await sql<Row>`select * from one_crm.deals where id = ${dealId} and deleted_at is null`;
    if (!d || !canSee(ctx, d.owner_id)) throw notFound("Deal not found.");
    requireEditOf(ctx, d.owner_id);
    if (d) {
      data.deal = { title: d.title, amount: d.amount_cents == null ? null : `${(Number(d.amount_cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })} ${d.currency}`, expected_close_on: d.expected_close_on };
      contactId = contactId ?? d.primary_contact_id;
      if (d.company_id) data.company = (await sql<Row>`select name, domain, address, phone from one_crm.companies where id = ${d.company_id}`)[0];
    }
  }
  if (contactId) {
    const [c] = await sql<Row>`select * from one_crm.contacts where id = ${contactId} and deleted_at is null`;
    if (!dealId) {
      if (!c || !canSee(ctx, c.owner_id)) throw notFound("Contact not found.");
      requireEditOf(ctx, c.owner_id);
    }
    if (c) {
      data.contact = { first_name: c.first_name, last_name: c.last_name, full_name: contactName(c), email: c.email, title: c.title };
      if (!data.company && c.company_id) data.company = (await sql<Row>`select name, domain, address, phone from one_crm.companies where id = ${c.company_id}`)[0];
    }
  }
  return { data, contactId };
}

/** Agreement visibility follows its deal's owner, else its contact's owner (checker M5). Throws 404 when hidden. */
async function visibleAgreement(ctx: ModuleContext, sql: Sql, id: string, lock = false): Promise<Row> {
  const [a] = lock
    ? await sql<Row>`select a.*, coalesce(d.owner_id, c.owner_id) as record_owner from one_crm.agreements a left join one_crm.deals d on d.id = a.deal_id left join one_crm.contacts c on c.id = a.contact_id where a.id = ${id} for update of a`
    : await sql<Row>`select a.*, coalesce(d.owner_id, c.owner_id) as record_owner from one_crm.agreements a left join one_crm.deals d on d.id = a.deal_id left join one_crm.contacts c on c.id = a.contact_id where a.id = ${id}`;
  if (!a || !canSee(ctx, a.record_owner)) throw notFound("Agreement not found.");
  // Every write path locks the row (forUpdate): writing needs edit rights on the deal/contact (W2 checker H1).
  if (lock) requireEditOf(ctx, a.record_owner);
  return a;
}

export async function listAgreements(ctx: ModuleContext) {
  const me = viewScope(ctx);
  return ctx.db.tx((sql) => sql<Row>`select a.id, a.title, a.status, a.sent_at, a.updated_at, a.deal_id, a.contact_id, d.title as deal_title, c.first_name, c.last_name, c.email
    from one_crm.agreements a left join one_crm.deals d on d.id = a.deal_id left join one_crm.contacts c on c.id = a.contact_id
    where a.status <> 'void' ${me ? sql`and (coalesce(d.owner_id, c.owner_id) = ${me}${seesUnowned(ctx) ? sql` or coalesce(d.owner_id, c.owner_id) is null` : sql``})` : sql``} order by a.updated_at desc limit 500` as unknown as Promise<Row[]>);
}

export async function getAgreement(ctx: ModuleContext, id: string) {
  uuid(id, "id");
  ctx.requirePermission(P.view);
  return ctx.db.tx(async (sql) => {
    const a = await visibleAgreement(ctx, sql, id);
    const [d] = a.deal_id ? await sql<Row>`select title from one_crm.deals where id = ${a.deal_id}` : [];
    a.deal_title = d?.title ?? null;
    const signers = await sql<Row>`select id, name, email, viewed_at, accepted_at, declined_at, decline_reason, typed_signature, accepted_content_sha256 from one_crm.agreement_signers where agreement_id = ${id}`;
    return { agreement: a, signers };
  });
}

export async function createAgreement(ctx: ModuleContext, b: Record<string, unknown>) {
  ctx.requirePermission(P.agrEdit);
  const dealId = optUuid(b.dealId, "dealId");
  const templateId = optUuid(b.templateId, "templateId");
  return ctx.db.tx(async (sql) => {
    let body = optStr(b.body, 200_000);
    let title = optStr(b.title, 200);
    if (templateId) {
      const [t] = await sql<Row>`select * from one_crm.templates where id = ${templateId} and kind = 'agreement' and archived_at is null`;
      if (!t) throw badRequest("Template not found.");
      body = body ?? t.body; title = title ?? t.name;
    }
    if (!body) throw badRequest("Start from a template or write the agreement.");
    const { data, contactId } = await agreementData(ctx, sql, dealId, optUuid(b.contactId, "contactId"));
    const rendered = renderTemplate(body, data).text;
    const [a] = await sql<Row>`insert into one_crm.agreements (workspace_id, deal_id, contact_id, template_id, title, body_md)
      values (one.current_workspace_id(), ${dealId}, ${contactId}, ${templateId}, ${title ?? "Agreement"}, ${rendered}) returning *`;
    await ctx.audit.log({ action: "crm.agreement.created", targetType: "agreement", targetId: a!.id });
    return a!;
  });
}

export async function updateAgreement(ctx: ModuleContext, id: string, b: Record<string, unknown>) {
  uuid(id, "id");
  ctx.requirePermission(P.agrEdit);
  return ctx.db.tx(async (sql) => {
    const cur = await visibleAgreement(ctx, sql, id, true);
    requireEditOf(ctx, cur.record_owner);
    if (cur.status === "accepted") throw conflict("A signed agreement can't be changed. Create a new one.");
    const body = optStr(b.body, 200_000) ?? cur.body_md;
    const title = optStr(b.title, 200) ?? cur.title;
    const reopened = cur.status === "sent" || cur.status === "viewed" || cur.status === "declined";
    // Editing after sending creates a new version: old signing links stop working (content hash changes).
    const [a] = await sql<Row>`update one_crm.agreements set title = ${title}, body_md = ${body}, version = version + ${reopened ? 1 : 0},
      status = ${reopened ? "draft" : cur.status}, sent_content_sha256 = ${reopened ? null : cur.sent_content_sha256}, legal_ack_by = ${reopened || body !== cur.body_md ? null : cur.legal_ack_by}, legal_ack_at = ${reopened || body !== cur.body_md ? null : cur.legal_ack_at},
      ai_review = ${body !== cur.body_md ? null : cur.ai_review}, updated_at = now() where id = ${id} returning *`;
    if (reopened) await sql`delete from one_crm.agreement_signers where agreement_id = ${id} and accepted_at is null`;
    await ctx.audit.log({ action: "crm.agreement.updated", targetType: "agreement", targetId: id, data: { newVersion: reopened } });
    return a!;
  });
}

export async function acknowledgeLegal(ctx: ModuleContext, id: string) {
  uuid(id, "id");
  ctx.requirePermission(P.agrSend);
  return ctx.db.tx(async (sql) => {
    await visibleAgreement(ctx, sql, id, true);
    const [a] = await sql<Row>`update one_crm.agreements set legal_ack_by = ${ctx.principal.id}, legal_ack_at = now() where id = ${id} and status = 'draft' returning *`;
    if (!a) throw notFound("Draft agreement not found.");
    await ctx.audit.log({ action: "crm.agreement.legal_acknowledged", targetType: "agreement", targetId: id, data: { notice: LEGAL_NOTICE } });
    return a;
  });
}

export async function sendAgreement(ctx: ModuleContext, id: string, b: Record<string, unknown>) {
  uuid(id, "id");
  ctx.requirePermission(P.agrSend);
  const name = str(b.signerName, "Signer name", 200);
  const email = normalizeEmail(str(b.signerEmail, "Signer email", 254));
  if (!email) throw badRequest("Signer email doesn't look right.");
  const days = Math.min(Math.max(Number(b.expiresInDays ?? 30) || 30, 1), 90);
  // per-person daily cap on agreements sent for signature.
  if (!(await ctx.rateLimit(`agreement-send-day:${ctx.principal.id}`, SEND_LIMITS.agreementsPerDay, 86_400))) throw new HttpError(429, "You've reached today's limit for sending agreements. Try again tomorrow.");
  const out = await ctx.db.tx(async (sql) => {
    const a = await visibleAgreement(ctx, sql, id, true);
    if (a.status !== "draft") throw conflict("Only drafts can be sent. Edit it to make a new version.");
    if (!a.legal_ack_at) throw new HttpError(400, `Please confirm first: ${LEGAL_NOTICE}`);
    const hash = await sha256Hex(a.body_md);
    const expires = new Date(Date.now() + days * 86_400_000);
    const [s] = await sql<Row>`insert into one_crm.agreement_signers (workspace_id, agreement_id, name, email) values (one.current_workspace_id(), ${id}, ${name}, ${email}) returning id`;
    await sql`update one_crm.agreements set status = 'sent', sent_content_sha256 = ${hash}, sent_at = now(), expires_at = ${expires}, updated_at = now() where id = ${id}`;
    const token = ctx.tokens.sign({ a: id, s: s!.id, h: hash.slice(0, 32) }, { scope: "sign", expiresInSeconds: days * 86_400 });
    const url = ctx.publicHref("sign", token);
    if (a.deal_id || a.contact_id) await sql`insert into one_crm.activities (workspace_id, type, subject, deal_id, contact_id) values (one.current_workspace_id(), 'system', ${`Agreement sent to ${name} for signature`}, ${a.deal_id}, ${a.contact_id})`;
    await ctx.audit.log({ action: "crm.agreement.sent", targetType: "agreement", targetId: id, data: { signer: email, sha256: hash } });
    await ctx.events.publish("crm.agreement.sent", { agreementId: id, dealId: a.deal_id, contactId: a.contact_id, contentSha256: hash });
    return { a, url, hash };
  });
  const business = await ctx.business();
  const result = await ctx.integrations.email.send({
    to: [email], subject: `Please review and sign: ${out.a.title}`,
    text: `Hi ${name},\n\n${ctx.principal.name} at ${business.name} sent you "${out.a.title}" to review and sign.\n\nOpen it here: ${out.url}\n\nThe link works for ${days} days.\n`,
    fromName: business.defaultFromName ?? business.name, replyTo: business.replyTo ?? undefined, idempotencyKey: `agreement:${id}:${out.hash}`, tags: { module: "crm", agreement: id },
  });
  return { ok: true, signUrl: out.url, emailStatus: result.status };
}

export async function voidAgreement(ctx: ModuleContext, id: string) {
  uuid(id, "id");
  ctx.requirePermission(P.agrSend);
  return ctx.db.tx(async (sql) => {
    await visibleAgreement(ctx, sql, id, true);
    const [a] = await sql<Row>`update one_crm.agreements set status = 'void', updated_at = now() where id = ${id} and status <> 'accepted' returning id`;
    if (!a) throw conflict("Signed agreements can't be voided here.");
    await ctx.audit.log({ action: "crm.agreement.voided", targetType: "agreement", targetId: id });
    return { ok: true };
  });
}

// ── Public signing (token-authenticated) ────────────────────────────────────────────────────────

export interface SignView { agreement: Row; signer: Row; business: string; expired: boolean; changed: boolean }

/** Verify a signing token and load the document. Returns null for any invalid link. */
export async function loadForSigning(ctx: ModuleContext, token: string, markViewed: boolean): Promise<SignView | null> {
  const v = ctx.tokens.verify<{ a: string; s: string; h: string }>(token, "sign");
  if (!v) return null;
  const sys = await ctx.elevate("verified agreement signing link");
  const business = (await sys.business()).name;
  return sys.db.tx(async (sql) => {
    const [a] = await sql<Row>`select * from one_crm.agreements where id = ${v.a}`;
    const [s] = await sql<Row>`select * from one_crm.agreement_signers where id = ${v.s} and agreement_id = ${v.a}`;
    if (!a || !s) return null;
    const changed = !a.sent_content_sha256 || !a.sent_content_sha256.startsWith(v.h) || (await sha256Hex(a.body_md)) !== a.sent_content_sha256;
    const expired = !!a.expires_at && new Date(a.expires_at) < new Date();
    if (markViewed && !s.viewed_at && !changed) {
      await sql`update one_crm.agreement_signers set viewed_at = now() where id = ${s.id}`;
      if (a.status === "sent") await sql`update one_crm.agreements set status = 'viewed' where id = ${a.id}`;
    }
    return { agreement: a, signer: s, business, expired, changed };
  });
}

export async function respondToAgreement(ctx: ModuleContext, token: string, form: Record<string, string>, meta: { ip: string | null; userAgent: string | null }) {
  if (!(await ctx.rateLimit(`sign:${meta.ip ?? "?"}`, 20, 600))) throw new HttpError(429, "Too many attempts. Try again in a few minutes.");
  const v = ctx.tokens.verify<{ a: string; s: string; h: string }>(token, "sign");
  if (!v) throw new HttpError(403, "This signing link is not valid.");
  const decision = form.decision === "decline" ? "decline" : "accept";
  const sys = await ctx.elevate("verified agreement signing link");
  return sys.db.tx(async (sql) => {
    const [a] = await sql<Row>`select * from one_crm.agreements where id = ${v.a} for update`;
    const [s] = await sql<Row>`select * from one_crm.agreement_signers where id = ${v.s} and agreement_id = ${v.a} for update`;
    if (!a || !s) throw new HttpError(403, "This signing link is not valid.");
    if (s.accepted_at || s.declined_at) return { status: s.accepted_at ? "accepted" : "declined", already: true };
    if (a.status === "void") throw new HttpError(410, "This agreement was withdrawn.");
    if (a.expires_at && new Date(a.expires_at) < new Date()) throw new HttpError(410, "This signing link has expired. Ask the sender for a new one.");
    const hash = await sha256Hex(a.body_md);
    if (!a.sent_content_sha256 || hash !== a.sent_content_sha256 || !hash.startsWith(v.h)) throw new HttpError(409, "The document changed after it was sent. Ask the sender for the latest version.");
    const payload = { agreementId: a.id, dealId: a.deal_id, contactId: a.contact_id, contentSha256: hash };
    if (decision === "accept") {
      const typed = (form.signature ?? "").trim();
      if (typed.length < 2 || typed.length > 200) throw badRequest("Type your full name to sign.");
      if (form.consent !== "on" && form.consent !== "true") throw badRequest("Please agree to sign electronically.");
      await sql`update one_crm.agreement_signers set accepted_at = now(), typed_signature = ${typed}, accepted_content_sha256 = ${hash}, ip = ${meta.ip}, user_agent = ${meta.userAgent?.slice(0, 300) ?? null} where id = ${s.id}`;
      await sql`update one_crm.agreements set status = 'accepted', updated_at = now() where id = ${a.id}`;
    } else {
      await sql`update one_crm.agreement_signers set declined_at = now(), decline_reason = ${(form.reason ?? "").slice(0, 1000) || null}, ip = ${meta.ip} where id = ${s.id}`;
      await sql`update one_crm.agreements set status = 'declined', updated_at = now() where id = ${a.id}`;
    }
    const verb = decision === "accept" ? "signed" : "declined";
    if (a.deal_id || a.contact_id) await sql`insert into one_crm.activities (workspace_id, type, subject, body, deal_id, contact_id, meta) values (one.current_workspace_id(), 'system', ${`${s.name} ${verb} "${a.title}"`}, ${decision === "accept" ? `Signed as "${(form.signature ?? "").trim()}". Document fingerprint ${hash.slice(0, 16)}…` : form.reason || null}, ${a.deal_id}, ${a.contact_id}, ${sql.json({ sha256: hash, signerId: s.id }) as any})`;
    await sys.audit.log({ action: `crm.agreement.${decision === "accept" ? "accepted" : "declined"}`, targetType: "agreement", targetId: a.id, data: { signer: s.email, sha256: hash, ip: meta.ip } });
    await sys.events.publish(decision === "accept" ? "crm.agreement.accepted" : "crm.agreement.declined", payload);
    const [d] = a.deal_id ? await sql<Row>`select owner_id from one_crm.deals where id = ${a.deal_id}` : [];
    const to = [...new Set([a.created_by, d?.owner_id].filter(Boolean))] as string[];
    if (to.length) await sys.notify({ to, kind: "crm.agreement_signed", title: `${s.name} ${verb} "${a.title}"`, link: sys.href("agreements", a.id) });
    return { status: decision === "accept" ? "accepted" : "declined", already: false };
  });
}

// ── AI (gated) ──────────────────────────────────────────────────────────────────────────────────

export async function aiDraftAgreement(ctx: ModuleContext, id: string, instructions: string) {
  uuid(id, "id");
  ctx.requirePermission(P.agrEdit);
  await ctx.ai.require("crm.agreement_draft");
  const { agreement } = await getAgreement(ctx, id);
  requireEditOf(ctx, agreement.record_owner);
  if (agreement.status !== "draft") throw conflict("Only drafts can be redrafted.");
  const business = await ctx.business();
  const res = await ctx.ai.complete({
    feature: "crm.agreement_draft", maxTokens: 4000,
    system: `You draft clear, plain-language business agreements in Markdown for ${business.name}. Keep every party, amount and date that is already in the draft. Mark anything you had to assume with [CHECK]. Output only the agreement.`,
    messages: [{ role: "user", content: `Current draft:\n\n${agreement.body_md}\n\nInstructions: ${instructions.slice(0, 4000) || "Improve clarity and completeness."}` }],
  });
  return ctx.db.tx(async (sql) => {
    const [a] = await sql<Row>`update one_crm.agreements set body_md = ${res.text}, ai_drafted = true, ai_review = null, legal_ack_by = null, legal_ack_at = null, updated_at = now() where id = ${id} and status = 'draft' returning *`;
    await ctx.audit.log({ action: "crm.agreement.ai_drafted", targetType: "agreement", targetId: id });
    return a!;
  });
}

export async function aiReviewAgreement(ctx: ModuleContext, id: string) {
  uuid(id, "id");
  ctx.requirePermission(P.agrEdit);
  await ctx.ai.require("crm.agreement_review");
  const { agreement } = await getAgreement(ctx, id);
  const res = await ctx.ai.complete({
    feature: "crm.agreement_review", maxTokens: 2000,
    system: 'Review a business agreement. Return JSON only: {"issues":[{"severity":"high"|"medium"|"low","clause":"…","problem":"…","suggestion":"…"}]}. Look for missing terms (payment, term, termination, liability, IP, confidentiality, governing law), ambiguity and one-sided clauses. You are not a lawyer; say nothing else.',
    messages: [{ role: "user", content: agreement.body_md.slice(0, 60_000) }],
  });
  let issues: unknown[] = [];
  try { const m = res.text.match(/\{[\s\S]*\}/); issues = m ? (JSON.parse(m[0]).issues ?? []) : []; } catch { issues = [{ severity: "low", clause: "", problem: "The review could not be read.", suggestion: "Try again." }]; }
  const review = { issues: Array.isArray(issues) ? issues.slice(0, 50) : [], reviewed_at: new Date().toISOString() };
  return ctx.db.tx(async (sql) => {
    const [a] = await sql<Row>`update one_crm.agreements set ai_review = ${sql.json(review) as any} where id = ${id} returning *`;
    await ctx.audit.log({ action: "crm.agreement.ai_reviewed", targetType: "agreement", targetId: id, data: { issues: review.issues.length } });
    return a!;
  });
}
