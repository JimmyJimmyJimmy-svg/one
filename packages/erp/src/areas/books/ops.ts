/** Books area ops (one mutation each; same op for forms, agents and tools). */
import type { Op } from "../../server/area.ts";
import { getBooks, listAccounts, systemAccounts, type DocKind } from "../../server/books.ts";
import { postEntry, reverseEntry, loadEntry } from "../../server/ledger.ts";
import { PERM } from "../../server/permissions.ts";
import { bool, currencyField, dateField, id, idOrNull, int, json, moneyField, NotFoundError, str, today, tx, UserError, type Input } from "../../server/util.ts";
import { ACCOUNT_SUBTYPES, ACCOUNT_TYPES, cr, dr, isDebitNormal, type AccountSubtype, type AccountType, type CashFlowCategory, type JournalLine } from "../../domain/ledger.ts";
import { canArchiveAccount, SYSTEM_ACCOUNTS } from "../../domain/coa.ts";
import { DEFAULT_NUMBERING, type NumberingRule } from "../../domain/schedule.ts";
import { percentToMilliBps } from "../../domain/tax.ts";
import { hasPostings } from "./data.ts";

const has = (i: Input, k: string) => i[k] !== undefined && i[k] !== null;
/** Forms list their checkboxes in a hidden "checkboxes" field so an unchecked box means false; API callers omit = keep. */
function boolIfSent(i: Input, k: string, current: boolean): boolean {
  const listed = String(i.checkboxes ?? "").split(",").map((s) => s.trim()).includes(k);
  if (has(i, k)) return bool(i, k);
  return listed ? false : current;
}

/* ───────── settings ───────── */

const booksUpdate: Op = {
  permission: PERM.settingsManage,
  description: "Update finance settings. Fields (all optional, omitted = unchanged): baseCurrency (only before the first posting), fiscalYearStartMonth (1-12), pricesIncludeTax, paymentTermsDays, invoiceNote, lockDate (YYYY-MM-DD, empty = no lock), allowNegativeStock.",
  run: async (ctx, i) => {
    await tx(ctx, async (sql) => {
      const b = await getBooks(sql, ctx);
      const baseCurrency = has(i, "baseCurrency") ? currencyField(i, "baseCurrency", b.baseCurrency) : b.baseCurrency;
      if (baseCurrency !== b.baseCurrency && (await hasPostings(sql, ctx)))
        throw new UserError("The base currency can't change once anything has been recorded in the books.", [{ path: "baseCurrency", message: "Locked" }]);
      const fiscal = has(i, "fiscalYearStartMonth") ? int(i, "fiscalYearStartMonth", { dflt: b.fiscalYearStartMonth, min: 1, max: 12, label: "Fiscal year start month" }) : b.fiscalYearStartMonth;
      const terms = has(i, "paymentTermsDays") ? int(i, "paymentTermsDays", { dflt: b.paymentTermsDays, min: 0, max: 365, label: "Payment terms" }) : b.paymentTermsDays;
      const note = has(i, "invoiceNote") ? str(i, "invoiceNote", { max: 2000, label: "Invoice note" }) : b.invoiceNote;
      const lockDate = has(i, "lockDate") ? dateField(i, "lockDate", { label: "Lock date" }) : b.lockDate;
      const pit = boolIfSent(i, "pricesIncludeTax", b.pricesIncludeTax);
      const neg = boolIfSent(i, "allowNegativeStock", b.allowNegativeStock);
      await sql`update one_erp.books set base_currency = ${baseCurrency}, fiscal_year_start_month = ${fiscal}, payment_terms_days = ${terms},
          invoice_note = ${note}, lock_date = ${lockDate}, prices_include_tax = ${pit}, allow_negative_stock = ${neg}, updated_at = now()
        where workspace_id = ${ctx.workspace.id}`;
      // keep the main bank account's currency in step while nothing is recorded
      if (baseCurrency !== b.baseCurrency)
        await sql`update one_erp.bank_accounts set currency = ${baseCurrency} where workspace_id = ${ctx.workspace.id} and currency = ${b.baseCurrency}`;
      await ctx.audit.log({ action: "erp.settings.updated", targetType: "books", data: { baseCurrency, fiscalYearStartMonth: fiscal, lockDate, paymentTermsDays: terms } });
    });
    return { message: "Settings saved" };
  },
};

const KINDS = Object.keys(DEFAULT_NUMBERING) as DocKind[];

const booksNumbering: Op = {
  permission: PERM.settingsManage,
  description: `Set document numbering. JSON: numbering: { <kind>: { prefix, next, padding } } for kinds ${KINDS.join(", ")}; or form fields prefix_<kind>, next_<kind>, padding_<kind>.`,
  run: async (ctx, i) => {
    const given = json<Record<string, Partial<NumberingRule>>>(i, "numbering", {});
    await tx(ctx, async (sql) => {
      const [r] = await sql`select numbering from one_erp.books where workspace_id = ${ctx.workspace.id} for update`;
      const cur = { ...DEFAULT_NUMBERING, ...((r?.numbering as object) ?? {}) } as Record<DocKind, NumberingRule>;
      const out = { ...cur };
      for (const k of KINDS) {
        const g = given[k] ?? {};
        const pick = (f: "prefix" | "next" | "padding") => (g[f] !== undefined ? g[f] : i[`${f}_${k}`]);
        if (pick("prefix") === undefined && pick("next") === undefined && pick("padding") === undefined) continue;
        const prefix = pick("prefix") === undefined ? cur[k].prefix : String(pick("prefix")).trim();
        if (prefix.length > 20 || /[^\w\-/.#]/.test(prefix)) throw new UserError("A prefix can have up to 20 letters, digits, - / . # or _", [{ path: `prefix_${k}`, message: "Invalid" }]);
        const next = pick("next") === undefined ? cur[k].next : int({ v: pick("next") }, "v", { min: 1, max: 1_000_000_000, label: "Next number" });
        const padding = pick("padding") === undefined ? cur[k].padding : int({ v: pick("padding") }, "v", { min: 0, max: 10, label: "Digits" });
        if (prefix === cur[k].prefix && next < cur[k].next)
          throw new UserError(`The next number can't go back below ${cur[k].next} with the same prefix (numbers must stay unique).`, [{ path: `next_${k}`, message: "Too low" }]);
        out[k] = { prefix, next, padding };
      }
      await sql`update one_erp.books set numbering = ${sql.json(out)}, updated_at = now() where workspace_id = ${ctx.workspace.id}`;
      await ctx.audit.log({ action: "erp.settings.numbering_updated", targetType: "books", data: out as unknown as Record<string, unknown> });
    });
    return { message: "Numbering saved" };
  },
};

export function parseOffsets(v: unknown): number[] {
  const raw = Array.isArray(v) ? v : String(v ?? "").split(/[\s,;]+/).filter(Boolean);
  const out = raw.map((x) => Number(String(x).replace(/^\+/, "")));
  if (out.some((x) => !Number.isInteger(x) || x < -60 || x > 365)) throw new UserError("Use whole days between -60 and 365, like -3, 7, 14", [{ path: "offsets", message: "Invalid" }]);
  if (out.length > 10) throw new UserError("Up to 10 reminders");
  return [...new Set(out)].sort((a, b) => a - b);
}

const booksReminders: Op = {
  permission: PERM.settingsManage,
  description: "Set the payment reminder schedule. offsets: days relative to the due date (negative = before), e.g. [-3, 7, 14] or \"-3, 7, 14\". Empty = no reminders.",
  run: async (ctx, i) => {
    const offsets = parseOffsets(i.offsets);
    await tx(ctx, async (sql) => {
      await sql`update one_erp.books set reminder_offsets = ${offsets}, updated_at = now() where workspace_id = ${ctx.workspace.id}`;
      await ctx.audit.log({ action: "erp.settings.reminders_updated", targetType: "books", data: { offsets } });
    });
    return { message: "Reminder schedule saved", data: { offsets } };
  },
};

/* ───────── tax rates ───────── */

interface CompIn { id?: string; name?: string; ratePercent?: number | string; accountId?: string }

function componentsFrom(i: Input): CompIn[] {
  const j = json<CompIn[] | null>(i, "components", null);
  if (j) return j;
  const out: CompIn[] = [];
  for (let k = 0; k < 4; k++) {
    const name = str(i, `componentName_${k}`), pct = str(i, `componentPercent_${k}`);
    if (!name && !pct) continue;
    out.push({ id: str(i, `componentId_${k}`) || undefined, name, ratePercent: pct, accountId: str(i, `componentAccount_${k}`) || undefined });
  }
  return out;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 30) || "tax";

const taxSave: Op = {
  permission: PERM.settingsManage,
  description: "Create or update a tax rate. Fields: id?, name, components: [{ name, ratePercent, accountId? }] (one or more; each posts to its own account, default Sales tax). Form: componentName_0, componentPercent_0, componentAccount_0 ...",
  run: async (ctx, i) => {
    const rid = idOrNull(i, "id");
    const name = str(i, "name", { required: true, max: 100, label: "Name" });
    const comps = componentsFrom(i);
    if (!comps.length) throw new UserError("Add at least one rate (for example 5%)", [{ path: "componentPercent_0", message: "Required" }]);
    return tx(ctx, async (sql) => {
      const sys = await systemAccounts(sql, ctx);
      const accounts = new Map((await listAccounts(sql, ctx)).map((a) => [a.id, a]));
      const used = new Set<string>();
      const components = comps.map((c, k) => {
        const pct = Number(String(c.ratePercent ?? "").replace("%", "").trim());
        if (String(c.ratePercent ?? "").trim() === "" || !Number.isFinite(pct)) throw new UserError(`Rate ${k + 1}: enter a percent like 5 or 9.975`, [{ path: `componentPercent_${k}`, message: "Invalid" }]);
        try { percentToMilliBps(pct); } catch { throw new UserError(`Rate ${k + 1}: use a percent between 0 and 100 with up to 5 decimals`, [{ path: `componentPercent_${k}`, message: "Invalid" }]); }
        if (pct > 100) throw new UserError(`Rate ${k + 1}: a tax rate can't be over 100%`);
        const accountId = c.accountId || sys.salesTax;
        const a = accounts.get(accountId);
        if (!a) throw new UserError(`Rate ${k + 1}: pick an active account`, [{ path: `componentAccount_${k}`, message: "Invalid" }]);
        if (a.type !== "liability" && a.type !== "asset") throw new UserError(`Rate ${k + 1}: tax must post to a liability or asset account (like ${a.code === sys.salesTax ? "Sales tax" : "2100 Sales tax"})`);
        const cname = (c.name ?? "").trim() || (comps.length === 1 ? name : `Part ${k + 1}`);
        let cid = c.id || slug(cname);
        while (used.has(cid)) cid = `${cid}_${k}`;
        used.add(cid);
        return { id: cid, name: cname.slice(0, 60), ratePercent: pct, accountId };
      });
      let row;
      if (rid) {
        [row] = await sql`update one_erp.tax_rates set name = ${name}, components = ${sql.json(components)} where workspace_id = ${ctx.workspace.id} and id = ${rid} returning id`;
        if (!row) throw new NotFoundError("Tax rate");
      } else {
        [row] = await sql`insert into one_erp.tax_rates (workspace_id, key, name, components) values (${ctx.workspace.id}, ${null}, ${name}, ${sql.json(components)}) returning id`;
      }
      await ctx.audit.log({ action: rid ? "erp.tax_rate.updated" : "erp.tax_rate.created", targetType: "tax_rate", targetId: String(row!.id), data: { name, components } });
      return { id: String(row!.id), message: rid ? "Tax rate saved" : `${name} added`, redirect: "settings/tax", data: { id: String(row!.id), name, components } };
    });
  },
};

const taxArchive: Op = {
  permission: PERM.settingsManage,
  description: "Archive a tax rate (restore=true to bring it back). Archived rates stay on past documents and reports. Fields: id, restore?",
  destructive: true,
  run: async (ctx, i) => {
    const rid = id(i, "id");
    const restore = bool(i, "restore");
    return tx(ctx, async (sql) => {
      const [r] = await sql`update one_erp.tax_rates set archived_at = ${restore ? null : new Date()} where workspace_id = ${ctx.workspace.id} and id = ${rid} returning name`;
      if (!r) throw new NotFoundError("Tax rate");
      await ctx.audit.log({ action: restore ? "erp.tax_rate.restored" : "erp.tax_rate.archived", targetType: "tax_rate", targetId: rid });
      return { id: rid, message: restore ? "Tax rate restored" : "Tax rate archived" };
    });
  },
};

/* ───────── exchange rates ───────── */

const fxSave: Op = {
  permission: PERM.settingsManage,
  description: "Add or update an exchange rate: currency (3 letters), date (YYYY-MM-DD), rate = how much 1 unit of the currency is worth in the base currency. Same currency + date replaces the rate.",
  run: async (ctx, i) => {
    const date = dateField(i, "date", { required: true, label: "Date" })!;
    const rateStr = str(i, "rate", { required: true, label: "Rate" }).replace(/,/g, "");
    const rate = Number(rateStr);
    if (!/^\d+(\.\d{1,8})?$/.test(rateStr) || !(rate > 0)) throw new UserError("Rate must be a positive number with up to 8 decimals", [{ path: "rate", message: "Invalid" }]);
    return tx(ctx, async (sql) => {
      const b = await getBooks(sql, ctx);
      const currency = currencyField(i, "currency", "");
      if (currency === b.baseCurrency) throw new UserError(`${currency} is your base currency; it doesn't need a rate.`, [{ path: "currency", message: "Base currency" }]);
      const [r] = await sql`insert into one_erp.fx_rates (workspace_id, currency, day, rate) values (${ctx.workspace.id}, ${currency}, ${date}, ${rateStr})
        on conflict (workspace_id, currency, day) do update set rate = excluded.rate returning id`;
      await ctx.audit.log({ action: "erp.fx_rate.saved", targetType: "fx_rate", targetId: String(r!.id), data: { currency, date, rate: rateStr } });
      return { id: String(r!.id), message: `1 ${currency} = ${rateStr} ${b.baseCurrency} saved` };
    });
  },
};

const fxDelete: Op = {
  permission: PERM.settingsManage,
  description: "Delete an exchange rate. Documents already recorded keep the rate they used. Fields: id.",
  destructive: true,
  run: async (ctx, i) => {
    const rid = id(i, "id");
    return tx(ctx, async (sql) => {
      const [r] = await sql`delete from one_erp.fx_rates where workspace_id = ${ctx.workspace.id} and id = ${rid} returning currency`;
      if (!r) throw new NotFoundError("Exchange rate");
      await ctx.audit.log({ action: "erp.fx_rate.deleted", targetType: "fx_rate", targetId: rid });
      return { id: rid, message: "Rate deleted" };
    });
  },
};

/* ───────── accounts ───────── */

const CF = ["operating", "investing", "financing"] as const;

const accountSave: Op = {
  permission: PERM.ledgerManage,
  description: `Create or update an account. Fields: id?, code, name, type (${ACCOUNT_TYPES.join("|")}), subtype (${ACCOUNT_SUBTYPES.join("|")}), cashFlowCategory? (operating|investing|financing), description?. Accounts used automatically can be renamed only; type can't change once an account has entries.`,
  run: async (ctx, i) => {
    const aid = idOrNull(i, "id");
    const name = str(i, "name", { required: true, max: 120, label: "Name" });
    const description = str(i, "description", { max: 1000 });
    return tx(ctx, async (sql) => {
      const [cur] = aid ? await sql`select * from one_erp.accounts where workspace_id = ${ctx.workspace.id} and id = ${aid}` : [];
      if (aid && !cur) throw new NotFoundError("Account");
      const system = Boolean(cur?.is_system);
      const code = system ? String(cur!.code) : str(i, "code", { required: !cur, max: 20, label: "Code" }) || String(cur?.code ?? "");
      if (!/^[A-Za-z0-9.\-]{1,20}$/.test(code)) throw new UserError("Code: use letters, digits, dots or dashes (like 6150)", [{ path: "code", message: "Invalid" }]);
      if (!system && (Object.values(SYSTEM_ACCOUNTS) as string[]).includes(code) && code !== String(cur?.code ?? ""))
        throw new UserError(`Code ${code} is reserved`, [{ path: "code", message: "Reserved" }]);
      const type = (system ? cur!.type : (str(i, "type") || cur?.type)) as AccountType;
      if (!ACCOUNT_TYPES.includes(type)) throw new UserError("Pick a type: asset, liability, equity, income or expense", [{ path: "type", message: "Required" }]);
      const subtype = (system ? cur!.subtype : (str(i, "subtype") || cur?.subtype || "other")) as AccountSubtype;
      if (!ACCOUNT_SUBTYPES.includes(subtype)) throw new UserError("Unknown account kind", [{ path: "subtype", message: "Invalid" }]);
      const cfRaw = has(i, "cashFlowCategory") ? str(i, "cashFlowCategory") : (cur?.cash_flow_category ?? "");
      const cashFlowCategory = (cfRaw || null) as CashFlowCategory | null;
      if (cashFlowCategory && !CF.includes(cashFlowCategory)) throw new UserError("Cash flow group must be operating, investing or financing");
      if (cur && !system && type !== cur.type) {
        const [u] = await sql`select 1 from one_erp.journal_lines where workspace_id = ${ctx.workspace.id} and account_id = ${aid} limit 1`;
        if (u) throw new UserError("This account already has entries, so its type can't change. Archive it and create a new one.", [{ path: "type", message: "Locked" }]);
      }
      const [dup] = await sql`select id from one_erp.accounts where workspace_id = ${ctx.workspace.id} and code = ${code} ${aid ? sql`and id <> ${aid}` : sql``}`;
      if (dup) throw new UserError(`Another account already uses code ${code}`, [{ path: "code", message: "Taken" }]);
      let row;
      if (cur) {
        [row] = await sql`update one_erp.accounts set code = ${code}, name = ${name}, type = ${type}, subtype = ${subtype}, cash_flow_category = ${cashFlowCategory}, description = ${description}
          where workspace_id = ${ctx.workspace.id} and id = ${aid} returning id`;
      } else {
        [row] = await sql`insert into one_erp.accounts (workspace_id, code, name, type, subtype, cash_flow_category, description)
          values (${ctx.workspace.id}, ${code}, ${name}, ${type}, ${subtype}, ${cashFlowCategory}, ${description}) returning id`;
      }
      const rid = String(row!.id);
      await ctx.audit.log({ action: cur ? "erp.account.updated" : "erp.account.created", targetType: "account", targetId: rid, data: { code, name, type } });
      return { id: rid, message: cur ? "Account saved" : `${code} ${name} added`, redirect: `reports/accounts/${rid}`, data: { id: rid, code, name, type, subtype } };
    });
  },
};

const accountArchive: Op = {
  permission: PERM.ledgerManage,
  description: "Archive an account so it takes no new entries (restore=true to bring it back). History stays in reports. Accounts used automatically can't be archived. Fields: id, restore?",
  destructive: true,
  run: async (ctx, i) => {
    const aid = id(i, "id");
    const restore = bool(i, "restore");
    return tx(ctx, async (sql) => {
      const [a] = await sql`select code, name, is_system from one_erp.accounts where workspace_id = ${ctx.workspace.id} and id = ${aid}`;
      if (!a) throw new NotFoundError("Account");
      if (!restore) {
        const can = canArchiveAccount(String(a.code));
        if (!can.ok || a.is_system) throw new UserError(can.reason ?? "This account is used automatically and can't be archived");
        const [bank] = await sql`select 1 from one_erp.bank_accounts where workspace_id = ${ctx.workspace.id} and account_id = ${aid} and archived_at is null`;
        if (bank) throw new UserError("This account is linked to a bank account. Archive the bank account in Bank first.");
      }
      await sql`update one_erp.accounts set archived_at = ${restore ? null : new Date()} where workspace_id = ${ctx.workspace.id} and id = ${aid}`;
      await ctx.audit.log({ action: restore ? "erp.account.restored" : "erp.account.archived", targetType: "account", targetId: aid });
      return { id: aid, message: restore ? "Account restored" : "Account archived" };
    });
  },
};

/* ───────── journal ───────── */

interface JLineIn { accountId?: string; debit?: unknown; credit?: unknown; debitCents?: unknown; creditCents?: unknown; memo?: string; partyId?: string }

export function journalLinesFrom(raw: unknown, currency: string): JournalLine[] {
  if (!Array.isArray(raw)) throw new UserError("Add the entry lines");
  const out: JournalLine[] = [];
  (raw as JLineIn[]).forEach((l, k) => {
    const o = (l ?? {}) as Input;
    const d = moneyField(o, "debit", currency, { label: `Line ${k + 1} debit` }) ?? 0;
    const c = moneyField(o, "credit", currency, { label: `Line ${k + 1} credit` }) ?? 0;
    const acct = String(o.accountId ?? "");
    if (!acct && !d && !c) return; // blank row from the form
    if (!acct) throw new UserError(`Line ${k + 1}: pick an account`, [{ path: `lines.${k}.accountId`, message: "Required" }]);
    if (d && c) throw new UserError(`Line ${k + 1}: enter a debit or a credit, not both`, [{ path: `lines.${k}`, message: "Both" }]);
    if (!d && !c) throw new UserError(`Line ${k + 1}: enter an amount`, [{ path: `lines.${k}`, message: "Amount" }]);
    out.push({ accountId: acct, debit: d, credit: c, memo: String(o.memo ?? "").slice(0, 500), partyId: (o.partyId as string) || null });
  });
  if (out.length < 2) throw new UserError("An entry needs at least two lines");
  const td = out.reduce((s, l) => s + l.debit, 0), tc = out.reduce((s, l) => s + l.credit, 0);
  if (td !== tc) throw new UserError("Debits and credits must be equal before you can post");
  return out;
}

const journalPost: Op = {
  permission: PERM.ledgerManage,
  description: "Post a manual journal entry in the base currency. Fields: date (YYYY-MM-DD), memo, lines: [{ accountId, debit | credit (\"120.50\") or debitCents | creditCents, memo? }]. Debits must equal credits; dates on or before the lock date are refused.",
  run: async (ctx, i) => {
    const date = dateField(i, "date", { required: true, label: "Date" })!;
    const memo = str(i, "memo", { max: 500 });
    return tx(ctx, async (sql) => {
      const b = await getBooks(sql, ctx);
      const lines = journalLinesFrom(json<unknown>(i, "lines", null), b.baseCurrency);
      const eid = await postEntry(sql, ctx, { date, sourceType: "manual", memo, lines });
      await ctx.audit.log({ action: "erp.journal.posted", targetType: "journal_entry", targetId: eid, data: { date, memo } });
      return { id: eid, message: "Journal entry posted", redirect: `reports/journal/${eid}` };
    });
  },
};

const journalReverse: Op = {
  permission: PERM.ledgerManage,
  description: "Reverse a manual or opening-balance journal entry (posts the opposite entry). Fields: id, date? (default: original date, or today when that period is locked). Entries from invoices, expenses, payments etc. are changed from their own record.",
  destructive: true,
  run: async (ctx, i) => {
    const eid = id(i, "id");
    const given = dateField(i, "date", { label: "Date" });
    return tx(ctx, async (sql) => {
      const e = await loadEntry(sql, ctx, eid);
      if (!e) throw new NotFoundError("Journal entry");
      if (e.sourceType !== "manual" && e.sourceType !== "opening") throw new UserError("This entry belongs to another record (invoice, expense, payment...). Void or change that record instead.");
      if (e.reversesId) throw new UserError("This entry is itself a reversal. Post a new entry instead.");
      const b = await getBooks(sql, ctx);
      const date = given ?? (b.lockDate && e.date <= b.lockDate ? await today(ctx) : e.date);
      const rid = await reverseEntry(sql, ctx, eid, date);
      await ctx.audit.log({ action: "erp.journal.reversed", targetType: "journal_entry", targetId: eid, data: { reversal: rid, date } });
      return { id: rid, message: "Entry reversed", redirect: `reports/journal/${rid}` };
    });
  },
};

const journalOpening: Op = {
  permission: PERM.ledgerManage,
  description: "Record opening balances on a date (usually the day before you start using One). Fields: date, balances: [{ accountId, amount (\"1200.00\", in the account's normal direction; negative allowed) or amountCents }]. The difference goes to 3900 Opening balances.",
  run: async (ctx, i) => {
    const date = dateField(i, "date", { required: true, label: "Date" })!;
    return tx(ctx, async (sql) => {
      const b = await getBooks(sql, ctx);
      const accounts = new Map((await listAccounts(sql, ctx)).map((a) => [a.id, a]));
      const sys = await systemAccounts(sql, ctx);
      const raw = json<Input[]>(i, "balances", []);
      // form: one amount_<accountId> field per account
      for (const [k, v] of Object.entries(i)) if (k.startsWith("amount_") && String(v ?? "").trim()) raw.push({ accountId: k.slice(7), amount: v });
      const lines: JournalLine[] = [];
      let net = 0;
      raw.forEach((o, k) => {
        const amount = moneyField(o ?? {}, "amount", b.baseCurrency, { allowNegative: true, label: `Row ${k + 1} amount` }) ?? 0;
        if (!amount) return;
        const a = accounts.get(String(o.accountId ?? ""));
        if (!a) throw new UserError(`Row ${k + 1}: pick an account`);
        if (a.id === sys.openingBalances) throw new UserError("Pick the accounts you're bringing balances into; the difference goes to Opening balances automatically.");
        if (a.type === "income" || a.type === "expense") throw new UserError(`Row ${k + 1}: opening balances are for assets, liabilities and equity (not ${a.type} accounts)`);
        const signed = isDebitNormal(a.type) ? amount : -amount; // + = debit
        lines.push(dr(a.id, signed, { memo: "Opening balance" }));
        net += signed;
      });
      if (!lines.length) throw new UserError("Enter at least one opening balance");
      if (net !== 0) lines.push(cr(sys.openingBalances, net, { memo: "Opening balance" }));
      const eid = await postEntry(sql, ctx, { date, sourceType: "opening", memo: "Opening balances", lines });
      await ctx.audit.log({ action: "erp.journal.opening_posted", targetType: "journal_entry", targetId: eid, data: { date } });
      return { id: eid, message: "Opening balances recorded", redirect: `reports/journal/${eid}` };
    });
  },
};

/* ───────── findings ───────── */

const findingDismiss: Op = {
  permission: PERM.financeView,
  description: "Dismiss an unusual-spending alert. Fields: id.",
  run: async (ctx, i) => {
    const fid = id(i, "id");
    return tx(ctx, async (sql) => {
      const [r] = await sql`update one_erp.findings set dismissed_at = now(), dismissed_by = ${ctx.principal.id}
        where workspace_id = ${ctx.workspace.id} and id = ${fid} and dismissed_at is null returning id`;
      if (!r) throw new NotFoundError("Alert");
      await ctx.audit.log({ action: "erp.finding.dismissed", targetType: "finding", targetId: fid });
      return { id: fid, message: "Dismissed" };
    });
  },
};

export const ops: Record<string, Op> = {
  "books.update": booksUpdate,
  "books.numbering": booksNumbering,
  "books.reminders": booksReminders,
  "tax.save": taxSave,
  "tax.archive": taxArchive,
  "fx.save": fxSave,
  "fx.delete": fxDelete,
  "account.save": accountSave,
  "account.archive": accountArchive,
  "journal.post": journalPost,
  "journal.reverse": journalReverse,
  "journal.opening": journalOpening,
  "finding.dismiss": findingDismiss,
};

