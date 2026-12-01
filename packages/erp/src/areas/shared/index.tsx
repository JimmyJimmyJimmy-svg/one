/**
 * Shared area: customers + suppliers (one party table). Shared by every area: change it additively.
 * Pages for customer/supplier lists live in sales (invoices/customers) and purchases (expenses/suppliers).
 */
import type { Area } from "../../server/area.ts";
import { toParty } from "../../server/documents.ts";
import { PERM } from "../../server/permissions.ts";
import { id, idOrNull, int, NotFoundError, str, strOrNull, tx, UserError, type Input } from "../../server/util.ts";
import type { ModuleContext } from "@one/contract";

function canEditParty(ctx: ModuleContext, kind: string) {
  if (kind === "supplier") return ctx.can(PERM.expenseManage) || ctx.can(PERM.purchaseManage);
  if (kind === "customer") return ctx.can(PERM.invoiceManage);
  return ctx.can(PERM.invoiceManage) && (ctx.can(PERM.expenseManage) || ctx.can(PERM.purchaseManage));
}

/** Throws unless the caller may create/set a party of this kind ("both" needs the customer AND the supplier side). */
function requirePartyEdit(ctx: ModuleContext, kind: string) {
  if (canEditParty(ctx, kind)) return;
  if (kind !== "customer" && !ctx.can(PERM.expenseManage) && !ctx.can(PERM.purchaseManage)) ctx.requirePermission(PERM.expenseManage);
  ctx.requirePermission(PERM.invoiceManage);
  ctx.requirePermission(PERM.expenseManage);
}

/**
 * Throws unless the caller may change an EXISTING party of the stored kind. A customer or a "both" party carries the
 * email invoices and payment links go to, so it needs invoice rights; a supplier needs expense or purchase rights.
 * (Expenses can widen a customer to "both"; invoice managers keep editing it.)
 */
function requireStoredPartyEdit(ctx: ModuleContext, stored: string) {
  if (stored === "supplier") { if (!ctx.can(PERM.expenseManage) && !ctx.can(PERM.purchaseManage)) ctx.requirePermission(PERM.expenseManage); return; }
  ctx.requirePermission(PERM.invoiceManage);
}

async function saveParty(ctx: ModuleContext, i: Input) {
  const pid = idOrNull(i, "id");
  const given = str(i, "kind");
  if (given && !["customer", "supplier", "both"].includes(given)) throw new UserError("Pick customer or supplier");
  let kind = given || "customer";
  if (!pid) requirePartyEdit(ctx, kind);
  else if (!canEditParty(ctx, "customer") && !canEditParty(ctx, "supplier")) ctx.requirePermission(PERM.invoiceManage);
  const name = str(i, "name", { required: true, max: 200, label: "Name" });
  const email = strOrNull(i, "email", 320);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new UserError("Enter a valid email", [{ path: "email", message: "Invalid" }]);
  const currency = (strOrNull(i, "currency", 3) ?? "").toUpperCase() || null;
  if (currency && !/^[A-Z]{3}$/.test(currency)) throw new UserError("Currency must be a 3-letter code");
  const terms = str(i, "paymentTermsDays") ? int(i, "paymentTermsDays", { min: 0, max: 365, label: "Payment terms" }) : null;
  return tx(ctx, async (sql) => {
    if (pid) {
      // Permission for the STORED kind too: changing kind must not let a supplier-only role rewrite a customer
      // (its email is where invoices and payment links go).
      const [cur] = await sql`select kind from one_erp.parties where workspace_id = ${ctx.workspace.id} and id = ${pid} for update`;
      if (!cur) throw new NotFoundError("Contact");
      const stored = String(cur.kind);
      if (!given) kind = stored; // an update without kind keeps it
      requireStoredPartyEdit(ctx, stored);
      if (kind !== stored) requirePartyEdit(ctx, stored === "both" ? "both" : kind); // narrowing "both" drops a side: needs both
    }
    const vals = { kind, name, email, phone: strOrNull(i, "phone", 50), tax_number: strOrNull(i, "taxNumber", 50), address: str(i, "address", { max: 1000 }), currency, payment_terms_days: terms, notes: str(i, "notes", { max: 5000 }) };
    let row;
    if (pid) {
      [row] = await sql`update one_erp.parties set kind = ${vals.kind}, name = ${vals.name}, email = ${vals.email}, phone = ${vals.phone}, tax_number = ${vals.tax_number},
        address = ${vals.address}, currency = ${vals.currency}, payment_terms_days = ${vals.payment_terms_days}, notes = ${vals.notes}, updated_at = now()
        where workspace_id = ${ctx.workspace.id} and id = ${pid} returning *`;
      if (!row) throw new NotFoundError("Contact");
    } else {
      [row] = await sql`insert into one_erp.parties (workspace_id, kind, name, email, phone, tax_number, address, currency, payment_terms_days, notes)
        values (${ctx.workspace.id}, ${vals.kind}, ${vals.name}, ${vals.email}, ${vals.phone}, ${vals.tax_number}, ${vals.address}, ${vals.currency}, ${vals.payment_terms_days}, ${vals.notes}) returning *`;
    }
    const p = toParty(row!);
    const base = p.kind === "supplier" ? ["expenses", "suppliers"] : ["invoices", "customers"];
    await ctx.search.index({ type: "party", id: p.id, title: p.name, body: [p.email, p.address].filter(Boolean).join(" "), url: ctx.href(...base, p.id), permission: p.kind === "supplier" ? PERM.expenseManage : PERM.invoiceView });
    await ctx.audit.log({ action: pid ? "erp.party.updated" : "erp.party.created", targetType: "party", targetId: p.id });
    return { id: p.id, redirect: [...base, p.id].join("/"), message: pid ? "Saved" : `${p.name} added`, data: p };
  });
}

export const shared: Area = {
  id: "shared",
  ops: {
    "party.save": {
      permission: null,
      description: "Create or update a customer/supplier. Fields: id?, kind (customer|supplier|both), name, email, phone, taxNumber, address, currency, paymentTermsDays, notes.",
      run: saveParty,
    },
    "party.archive": {
      permission: null,
      description: "Archive (or restore with restore=true) a customer/supplier. Fields: id, restore?",
      destructive: true,
      run: async (ctx, i) => {
        const pid = id(i, "id");
        return tx(ctx, async (sql) => {
          const [r] = await sql`select kind from one_erp.parties where workspace_id = ${ctx.workspace.id} and id = ${pid}`;
          if (!r) throw new NotFoundError("Contact");
          if (String(r.kind) === "both") requirePartyEdit(ctx, "both"); // archiving hides it from both sides
          else requireStoredPartyEdit(ctx, String(r.kind));
          const restore = str(i, "restore") === "true";
          await sql`update one_erp.parties set archived_at = ${restore ? null : new Date()}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${pid}`;
          await ctx.audit.log({ action: restore ? "erp.party.restored" : "erp.party.archived", targetType: "party", targetId: pid });
          return { id: pid, message: restore ? "Restored" : "Archived" };
        });
      },
    },
  },
  reads: {
    parties: async ({ ctx, rest, query }) => {
      if (!ctx.can(PERM.invoiceView) && !ctx.can(PERM.expenseManage)) ctx.requirePermission(PERM.invoiceView);
      return tx(ctx, async (sql) => {
        if (rest[0]) {
          const [r] = await sql`select * from one_erp.parties where workspace_id = ${ctx.workspace.id} and id = ${rest[0]}`;
          if (!r) throw new NotFoundError("Contact");
          return toParty(r);
        }
        const kind = query.get("kind");
        const q = query.get("q");
        const rows = await sql`select * from one_erp.parties where workspace_id = ${ctx.workspace.id} and archived_at is null
          ${kind ? sql`and kind in (${kind}, 'both')` : sql``} ${q ? sql`and name ilike ${"%" + q + "%"}` : sql``} order by lower(name) limit 500`;
        return { parties: rows.map(toParty) };
      });
    },
  },
};
