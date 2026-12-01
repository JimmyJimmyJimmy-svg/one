/**
 * Purchases + bank ops. Same op from forms, agents (POST /api/w/<ws>/erp/ops/<name>) and agent tools.
 */
import type { ModuleContext } from "@one/contract";
import type { Op } from "../../server/area.ts";
import { getBooks, listAccounts } from "../../server/books.ts";
import { insertExpenseDraft, ensureParty, loadLines, saveLines } from "../../server/documents.ts";
import { PERM } from "../../server/permissions.ts";
import { bool, dateField, fileField, id, idOrNull, int, json, moneyField, NotFoundError, str, today, tx, UserError, type Input, type UploadedFile } from "../../server/util.ts";
import { dedupe, importCsv, importOfx, ImportError, parseCsv, suggestMapping, type CsvMapping, type StatementLine } from "../../domain/bankImport.ts";
import {
  applyRules, approveExpense, assertParty, assertTaxRate, canEditExpense, createFromLine, getBankAccount, getExpense, indexExpense, isOwn, listBankLines, matchLine, payExpense,
  postExpense, readExpenseFields, rejectExpense, skipLine, submitExpense, transferLine, undoLine, updateExpenseDraft, voidExpense, type SplitIn,
} from "./server.ts";
import { afterSave, isReceiptType, looksWrong, mappingFromInput, nextBankCode, parseCategoriseReply, parseReceiptGuess, pdfText } from "./logic.ts";

/* ───────── receipts ───────── */

async function storeReceipt(ctx: ModuleContext, f: UploadedFile | null, ownerId: string): Promise<string | null> {
  if (!f) return null;
  if (!isReceiptType(f.contentType)) throw new UserError("Upload a photo or a PDF of the receipt", [{ path: "receipt", message: "Photo or PDF" }]);
  // core download link: the submitter only; approvers and managers open it through /erp/receipts/<expense>/<file>,
  // which checks erp.expense.approve / manage against the expense (core's file check can't express "approver OR submitter")
  const stored = await ctx.files.put({ name: f.name, contentType: f.contentType, data: f.data, permission: PERM.expenseSubmit, visibleTo: [ownerId] });
  return stored.id;
}

/** files.put runs outside the transaction; if the transaction then fails, the orphan file is removed. */
async function withReceipt<T>(ctx: ModuleContext, i: Input, ownerId: string, fn: (fileId: string | null) => Promise<T>): Promise<T> {
  const fileId = await storeReceipt(ctx, await fileField(i, "receipt"), ownerId);
  try {
    return await fn(fileId);
  } catch (e) {
    if (fileId) await ctx.files.remove(fileId).catch(() => undefined);
    throw e;
  }
}

const MSG = { draft: "Saved as draft", submit: "Sent for approval", post: "Expense recorded" } as const;

/* ───────── expenses ───────── */

export const expenseOps: Record<string, Op> = {
  "expense.create": {
    permission: PERM.expenseSubmit,
    description:
      "Record an expense or supplier bill. Fields: supplierName or partyId, day (YYYY-MM-DD), paidFrom ('later' for a bill, or a bank/cash account id) or dueDate, " +
      "description, reference, lines (JSON [{description, quantity, unitPrice (cents), taxRateId?, accountId?}]) or amount/amountCents + accountId? + taxRateId?, " +
      "pricesIncludeTax (default true), receipt ({name, contentType, base64}), then ('post' records it, 'submit' sends for approval, 'draft'). Members can only submit.",
    run: async (ctx, i) => {
      const then = afterSave(str(i, "then"), ctx.can(PERM.expenseManage));
      return withReceipt(ctx, i, ctx.principal.id, (fileId) =>
        tx(ctx, async (sql) => {
          const books = await getBooks(sql, ctx);
          const f = await readExpenseFields(sql, ctx, i, books);
          const expenseId = await insertExpenseDraft(sql, ctx, { ...f, receiptFileIds: fileId ? [fileId] : [] });
          await ctx.audit.log({ action: "erp.expense.created", targetType: "expense", targetId: expenseId });
          if (then === "submit") await submitExpense(sql, ctx, expenseId);
          if (then === "post") await postExpense(sql, ctx, expenseId);
          await indexExpense(sql, ctx, expenseId);
          const e = await getExpense(sql, ctx, expenseId);
          return { id: expenseId, redirect: `expenses/${expenseId}`, message: then === "post" && e.status === "paid" ? "Expense recorded as paid" : MSG[then], data: e };
        }),
      );
    },
  },
  "expense.update": {
    permission: PERM.expenseSubmit,
    description: "Change a draft or sent-back expense. Fields: id + any expense.create field; then ('draft' | 'submit' | 'post').",
    run: async (ctx, i) => {
      const expenseId = id(i, "id");
      const then = afterSave(str(i, "then") || "draft", ctx.can(PERM.expenseManage));
      const owner = await tx(ctx, async (sql) => (await getExpense(sql, ctx, expenseId)).submittedBy ?? ctx.principal.id);
      return withReceipt(ctx, i, owner, (fileId) =>
        tx(ctx, async (sql) => {
          const e = await getExpense(sql, ctx, expenseId, { lock: true });
          if (!canEditExpense(ctx, e)) throw new UserError(["draft", "rejected"].includes(e.status) ? "You can only change your own expenses" : "This expense is already recorded. Void it and enter it again to change it.");
          const f = await readExpenseFields(sql, ctx, i, await getBooks(sql, ctx), e);
          await updateExpenseDraft(sql, ctx, e, f);
          if (fileId) await sql`update one_erp.expenses set receipt_file_ids = array_append(receipt_file_ids, ${fileId}::uuid) where workspace_id = ${ctx.workspace.id} and id = ${e.id}`;
          if (e.status === "rejected" && then === "draft") await sql`update one_erp.expenses set status = 'draft' where workspace_id = ${ctx.workspace.id} and id = ${e.id}`;
          await ctx.audit.log({ action: "erp.expense.updated", targetType: "expense", targetId: e.id });
          if (then === "submit") await submitExpense(sql, ctx, e.id);
          if (then === "post") await postExpense(sql, ctx, e.id);
          await indexExpense(sql, ctx, e.id);
          return { id: e.id, redirect: `expenses/${e.id}`, message: then === "draft" ? "Saved" : MSG[then] };
        }),
      );
    },
  },
  "expense.submit": {
    permission: PERM.expenseSubmit,
    description: "Send a draft expense for approval. Fields: id.",
    run: async (ctx, i) => {
      const expenseId = id(i, "id");
      return tx(ctx, async (sql) => {
        const e = await getExpense(sql, ctx, expenseId);
        if (!isOwn(ctx, e) && !ctx.can(PERM.expenseManage)) throw new UserError("You can only send your own expenses");
        await submitExpense(sql, ctx, expenseId);
        return { id: expenseId, message: "Sent for approval" };
      });
    },
  },
  "expense.approve": {
    permission: PERM.expenseApprove,
    description: "Approve an expense waiting for approval; it is recorded in the books at once. Fields: id.",
    run: async (ctx, i) => {
      const expenseId = id(i, "id");
      return tx(ctx, async (sql) => {
        const e = await approveExpense(sql, ctx, expenseId);
        return { id: expenseId, message: `Approved and recorded as ${e.number}`, data: e };
      });
    },
  },
  "expense.reject": {
    permission: PERM.expenseApprove,
    description: "Send an expense back to the person who submitted it. Fields: id, reason.",
    run: async (ctx, i) => {
      const expenseId = id(i, "id");
      const reason = str(i, "reason", { required: true, max: 500, label: "Reason" });
      return tx(ctx, async (sql) => {
        await rejectExpense(sql, ctx, expenseId, reason);
        return { id: expenseId, message: "Sent back" };
      });
    },
  },
  "expense.post": {
    permission: PERM.expenseManage,
    description: "Record a draft or approved expense in the books (paid-now receipts are marked paid). Fields: id.",
    run: async (ctx, i) => {
      const expenseId = id(i, "id");
      return tx(ctx, async (sql) => {
        const e = await postExpense(sql, ctx, expenseId);
        return { id: expenseId, message: e.status === "paid" ? `Recorded as ${e.number} and paid` : `Recorded as ${e.number}`, data: e };
      });
    },
  },
  "expense.pay": {
    permission: PERM.expenseManage,
    description: "Pay an unpaid bill. Fields: id, accountId (bank/cash account), day (default today), amount/amountCents (default what is owed), reference.",
    run: async (ctx, i) => {
      const expenseId = id(i, "id");
      const d = dateField(i, "day", { label: "Date" }) ?? (await today(ctx));
      return tx(ctx, async (sql) => {
        const e = await getExpense(sql, ctx, expenseId, { lock: true });
        const amount = moneyField(i, "amount", e.currency, { label: "Amount" }) ?? e.amountDue;
        const accountId = idOrNull(i, "accountId") ?? (await listAccounts(sql, ctx)).find((a) => a.subtype === "bank")?.id;
        if (!accountId) throw new UserError("Pick the account you paid from", [{ path: "accountId", message: "Required" }]);
        const r = await payExpense(sql, ctx, e, { accountId, day: d, amount, reference: str(i, "reference", { max: 200 }) });
        await ctx.realtime.publish(`erp:expense:${e.id}`, { changed: true });
        return { id: expenseId, message: amount < e.amountDue ? "Part payment recorded" : "Bill paid", data: { paymentId: r.paymentId } };
      });
    },
  },
  "expense.void": {
    permission: PERM.expenseSubmit,
    destructive: true,
    description: "Void an expense (discard a draft; reverse a recorded expense and its payments). Fields: id.",
    run: async (ctx, i) => {
      const expenseId = id(i, "id");
      return tx(ctx, async (sql) => {
        await voidExpense(sql, ctx, expenseId);
        return { id: expenseId, message: "Expense voided" };
      });
    },
  },
  "expense.attach_receipt": {
    permission: PERM.expenseSubmit,
    description: "Add a receipt photo or PDF to an expense. Fields: id, receipt ({name, contentType, base64}).",
    run: async (ctx, i) => {
      const expenseId = id(i, "id");
      const e0 = await tx(ctx, (sql) => getExpense(sql, ctx, expenseId));
      if (!isOwn(ctx, e0) && !ctx.can(PERM.expenseManage)) throw new UserError("You can only add receipts to your own expenses");
      if (!(await fileField(i, "receipt"))) throw new UserError("Choose a photo or PDF of the receipt", [{ path: "receipt", message: "Required" }]);
      return withReceipt(ctx, i, e0.submittedBy ?? ctx.principal.id, (fileId) =>
        tx(ctx, async (sql) => {
          await sql`update one_erp.expenses set receipt_file_ids = array_append(receipt_file_ids, ${fileId}::uuid), updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${expenseId}`;
          await ctx.audit.log({ action: "erp.expense.receipt_added", targetType: "expense", targetId: expenseId });
          return { id: expenseId, message: "Receipt added" };
        }),
      );
    },
  },
  "expense.read_receipt": {
    permission: PERM.expenseSubmit,
    description: "Fill in supplier, date, total and tax of a draft from its receipt (AI feature). The draft stays a draft for you to check. Fields: id.",
    run: async (ctx, i) => {
      const expenseId = id(i, "id");
      await ctx.ai.require("erp.read_receipt");
      const e = await tx(ctx, (sql) => getExpense(sql, ctx, expenseId));
      if (!canEditExpense(ctx, e)) throw new UserError("Only drafts can be filled in from the receipt");
      const fileId = e.receiptFileIds[e.receiptFileIds.length - 1];
      if (!fileId) throw new UserError("Add a receipt first");
      const file = await ctx.files.get(fileId);
      if (!file) throw new UserError("The receipt file is missing");
      const text = file.contentType === "application/pdf" ? pdfText(file.data) : "";
      if (!text) return { id: expenseId, message: "This receipt can't be read automatically. Please fill in the details." };
      const books = await tx(ctx, (sql) => getBooks(sql, ctx));
      const reply = await ctx.ai.complete({
        feature: "erp.read_receipt",
        system: 'You read receipts. Reply with JSON only: {"supplier": string|null, "date": "YYYY-MM-DD"|null, "total": string|null, "tax": string|null}. Amounts are decimals in the receipt currency.',
        messages: [{ role: "user", content: `Receipt text:\n${text}` }],
        maxTokens: 300,
      });
      const g = parseReceiptGuess(reply.text);
      if (!g || (!g.supplier && !g.total)) return { id: expenseId, message: "Couldn't find the details on this receipt. Please fill them in." };
      return tx(ctx, async (sql) => {
        const cur = await getExpense(sql, ctx, expenseId, { lock: true });
        const partyId = g.supplier && !cur.partyId ? (await ensureParty(sql, ctx, { name: g.supplier, kind: "supplier" })).id : cur.partyId;
        await sql`update one_erp.expenses set party_id = ${partyId}, day = ${g.date ?? cur.day}, updated_at = now() where workspace_id = ${ctx.workspace.id} and id = ${cur.id}`;
        const lines = await loadLines(sql, ctx, "expense", cur.id);
        if (g.total && lines.every((l) => !l.unitPrice)) {
          const total = moneyField({ t: g.total }, "t", cur.currency) ?? 0;
          await saveLines(sql, ctx, "expense", cur.id, [{ description: cur.description || g.supplier || "Expense", quantity: 1, unitPrice: total, accountId: lines[0]?.accountId ?? null, taxRateId: null }], true);
        }
        await ctx.audit.log({ action: "erp.expense.read_receipt", targetType: "expense", targetId: cur.id, data: { suggested: g } });
        return { id: cur.id, message: `Filled in from the receipt${g.tax ? ` (tax shown: ${g.tax}; pick the tax rate)` : ""}. Please check before saving.`, data: g };
      });
    },
  },
};

/* ───────── bank ───────── */

/** CSV/OFX file from a form (File), an agent ({name, contentType, base64}) or plain text (fileText). */
async function statementFile(i: Input): Promise<UploadedFile> {
  const f = (await fileField(i, "file")) ?? (await fileField(i, "fileText"));
  if (!f) throw new UserError("Choose a CSV or OFX file from your bank", [{ path: "file", message: "Required" }]);
  return f;
}

function isOfx(f: UploadedFile, text: string) {
  return /\.(ofx|qfx)$/i.test(f.name) || /<OFX>|OFXHEADER/i.test(text.slice(0, 2000));
}

async function storeLines(ctx: ModuleContext, bankAccountId: string, importId: string, lines: StatementLine[]): Promise<{ added: number; duplicates: number }> {
  return tx(ctx, async (sql) => {
    const existing = await sql`select external_hash from one_erp.bank_lines where workspace_id = ${ctx.workspace.id} and bank_account_id = ${bankAccountId}`;
    const { fresh, duplicates } = dedupe(lines, new Set(existing.map((r) => String(r.external_hash))));
    for (const l of fresh) {
      await sql`insert into one_erp.bank_lines (workspace_id, bank_account_id, import_id, day, description, reference, amount, balance, external_hash)
        values (${ctx.workspace.id}, ${bankAccountId}, ${importId}, ${l.date}, ${l.description.slice(0, 500)}, ${(l.reference ?? "").slice(0, 200)}, ${l.amount}, ${l.balance ?? null}, ${l.externalHash})
        on conflict do nothing`;
    }
    await sql`update one_erp.bank_imports set line_count = ${fresh.length}, duplicate_count = ${duplicates} where workspace_id = ${ctx.workspace.id} and id = ${importId}`;
    await ctx.audit.log({ action: "erp.bank.imported", targetType: "bank_account", targetId: bankAccountId, data: { importId, lines: fresh.length, duplicates } });
    await ctx.events.publish("erp.bank.imported", { bankAccountId, importId, lines: fresh.length });
    await ctx.realtime.publish(`erp:bank:${bankAccountId}`, { changed: true });
    return { added: fresh.length, duplicates };
  });
}

function importedMessage(r: { added: number; duplicates: number }, errors: number) {
  const parts = [`${r.added} new line${r.added === 1 ? "" : "s"}`];
  if (r.duplicates) parts.push(`${r.duplicates} already imported`);
  if (errors) parts.push(`${errors} row${errors === 1 ? "" : "s"} couldn't be read`);
  return parts.join(", ");
}

async function runCsv(ctx: ModuleContext, bankAccountId: string, importId: string, text: string, mapping: CsvMapping, currency: string) {
  let res;
  try {
    res = importCsv(text, mapping, currency, bankAccountId);
  } catch (e) {
    if (e instanceof ImportError) throw new UserError(e.message);
    throw e;
  }
  if (!res.lines.length) throw new UserError(res.errors[0] ? `No lines could be read (row ${res.errors[0].row}: ${res.errors[0].message}). Check the columns.` : "The file has no transactions");
  if (looksWrong(res.lines, await today(ctx))) throw new UserError("Some dates look wrong. Check the date format.");
  return { lines: res.lines, errors: res.errors.length };
}

export const bankOps: Record<string, Op> = {
  "bank.account_create": {
    permission: PERM.bankReconcile,
    description: "Add a bank account (creates its account in the chart of accounts). Fields: name.",
    run: async (ctx, i) => {
      const name = str(i, "name", { required: true, max: 120, label: "Name" });
      return tx(ctx, async (sql) => {
        const books = await getBooks(sql, ctx);
        const codes = await sql`select code from one_erp.accounts where workspace_id = ${ctx.workspace.id}`;
        let code: string;
        try {
          code = nextBankCode(codes.map((r) => String(r.code)));
        } catch {
          throw new UserError("There is no free account number left for bank accounts");
        }
        const [a] = await sql`insert into one_erp.accounts (workspace_id, code, name, type, subtype) values (${ctx.workspace.id}, ${code}, ${name}, 'asset', 'bank') returning id`;
        const [b] = await sql`insert into one_erp.bank_accounts (workspace_id, account_id, name, currency) values (${ctx.workspace.id}, ${a!.id}, ${name}, ${books.baseCurrency}) returning id`;
        await ctx.audit.log({ action: "erp.bank.account_created", targetType: "bank_account", targetId: String(b!.id) });
        return { id: String(b!.id), redirect: `bank/${b!.id}`, message: `${name} added` };
      });
    },
  },
  "bank.account_rename": {
    permission: PERM.bankReconcile,
    description: "Rename a bank account. Fields: id, name.",
    run: async (ctx, i) => {
      const bid = id(i, "id");
      const name = str(i, "name", { required: true, max: 120, label: "Name" });
      return tx(ctx, async (sql) => {
        const b = await getBankAccount(sql, ctx, bid);
        await sql`update one_erp.bank_accounts set name = ${name} where workspace_id = ${ctx.workspace.id} and id = ${bid}`;
        await sql`update one_erp.accounts set name = ${name} where workspace_id = ${ctx.workspace.id} and id = ${b.accountId}`;
        await ctx.audit.log({ action: "erp.bank.account_renamed", targetType: "bank_account", targetId: bid });
        return { id: bid, message: "Saved" };
      });
    },
  },
  "bank.import": {
    permission: PERM.bankReconcile,
    description:
      "Import a bank statement (CSV or OFX/QFX). Fields: bankAccountId, file ({name, contentType, base64}) or fileText (string), mapping? (CSV columns: " +
      "{dateColumn, dateFormat, descriptionColumns[], amountColumn | debitColumn+creditColumn, invertAmount?, balanceColumn?, hasHeader}). " +
      "Without a mapping the account's saved one, or one read from the header, is used. Re-importing the same lines is safe.",
    run: async (ctx, i) => {
      const bankAccountId = id(i, "bankAccountId");
      const confirm = bool(i, "confirmMapping");
      const remap = bool(i, "remap");
      const f = await statementFile(i);
      const text = new TextDecoder("utf-8").decode(f.data);
      const account = await tx(ctx, (sql) => getBankAccount(sql, ctx, bankAccountId));
      const stored = await ctx.files.put({ name: f.name, contentType: f.contentType || "text/csv", data: f.data, permission: PERM.bankReconcile });
      const importId = await tx(ctx, async (sql) => {
        const [r] = await sql`insert into one_erp.bank_imports (workspace_id, bank_account_id, file_name, file_id) values (${ctx.workspace.id}, ${bankAccountId}, ${f.name.slice(0, 200)}, ${stored.id}) returning id`;
        return String(r!.id);
      });
      if (isOfx(f, text)) {
        let res;
        try {
          res = importOfx(text, account.currency, bankAccountId);
        } catch (e) {
          if (e instanceof ImportError) throw new UserError(e.message);
          throw e;
        }
        const r = await storeLines(ctx, bankAccountId, importId, res.lines);
        return { id: importId, redirect: `bank/${bankAccountId}`, message: importedMessage(r, res.errors.length), data: r };
      }
      const mObj = typeof i.mapping === "string" ? json<Record<string, unknown>>(i, "mapping", {}) : i.mapping;
      const given = mObj && typeof mObj === "object" ? mappingFromInput(mObj as Record<string, unknown>) : null;
      let mapping = given ?? (account.csvMapping && !remap ? mappingFromInput(account.csvMapping as Record<string, unknown>) : null);
      if (!mapping) {
        let rows: string[][];
        try {
          rows = parseCsv(text);
        } catch (e) {
          if (e instanceof ImportError) throw new UserError(e.message);
          throw e;
        }
        if (!rows.length) throw new UserError("The file is empty");
        const header = rows[0]!;
        const dateCol = suggestMapping(header).dateColumn ?? 0;
        const sug = suggestMapping(header, rows.slice(1, 20).map((r) => r[dateCol] ?? ""));
        // people check the columns once per account; agents get the suggestion applied when it is complete
        if (confirm) return { id: importId, redirect: `bank/${bankAccountId}/import/${importId}`, message: "Check the columns" };
        mapping = mappingFromInput(sug as Record<string, unknown>);
        if (!mapping) throw new UserError("Tell us which columns hold the date and amount (send a mapping)", [{ path: "mapping", message: JSON.stringify(sug) }]);
      }
      try {
        const res = await runCsv(ctx, bankAccountId, importId, text, mapping, account.currency);
        const r = await storeLines(ctx, bankAccountId, importId, res.lines);
        if (given) await tx(ctx, (sql) => sql`update one_erp.bank_accounts set csv_mapping = ${sql.json(given as never)} where workspace_id = ${ctx.workspace.id} and id = ${bankAccountId}`);
        return { id: importId, redirect: `bank/${bankAccountId}`, message: importedMessage(r, res.errors), data: r };
      } catch (e) {
        if (confirm && e instanceof UserError) return { id: importId, redirect: `bank/${bankAccountId}/import/${importId}`, message: `${e.message} Check the columns.` };
        throw e;
      }
    },
  },
  "bank.import_map": {
    permission: PERM.bankReconcile,
    description: "Finish a CSV import with the chosen columns (remembered for the account). Fields: importId, dateColumn, dateFormat, descriptionColumns, amountColumn or debitColumn+creditColumn, invertAmount, balanceColumn, hasHeader.",
    run: async (ctx, i) => {
      const importId = id(i, "importId");
      const mapping = mappingFromInput(i);
      if (!mapping) throw new UserError("Pick the date column, its format, and the amount column (or money out and money in)");
      const imp = await tx(ctx, async (sql) => {
        const [r] = await sql`select * from one_erp.bank_imports where workspace_id = ${ctx.workspace.id} and id = ${importId}`;
        if (!r) throw new NotFoundError("Import");
        return r;
      });
      if (Number(imp.line_count) > 0) throw new UserError("This file was already imported");
      const file = imp.file_id ? await ctx.files.get(String(imp.file_id)) : null;
      if (!file) throw new UserError("The uploaded file is gone. Upload it again.");
      const bankAccountId = String(imp.bank_account_id);
      const account = await tx(ctx, (sql) => getBankAccount(sql, ctx, bankAccountId));
      const res = await runCsv(ctx, bankAccountId, importId, new TextDecoder("utf-8").decode(file.data), mapping, account.currency);
      const r = await storeLines(ctx, bankAccountId, importId, res.lines);
      await tx(ctx, (sql) => sql`update one_erp.bank_accounts set csv_mapping = ${sql.json(mapping as never)} where workspace_id = ${ctx.workspace.id} and id = ${bankAccountId}`);
      return { id: importId, redirect: `bank/${bankAccountId}`, message: importedMessage(r, res.errors), data: r };
    },
  },
  "bank.match": {
    permission: PERM.bankReconcile,
    description: "Match a bank line to an open invoice (money in), an unpaid bill (money out) or a recorded payment. Fields: lineId, targetType (invoice|expense|payment), targetId (or target as 'type:id').",
    run: async (ctx, i) => {
      const lineId = id(i, "lineId");
      let targetType = str(i, "targetType");
      let targetId = str(i, "targetId");
      const t = str(i, "target");
      if (t.includes(":")) [targetType, targetId] = t.split(":") as [string, string];
      if (!targetId) throw new UserError("Pick what this line pays", [{ path: "target", message: "Required" }]);
      id({ targetId }, "targetId");
      return tx(ctx, async (sql) => ({ id: lineId, message: await matchLine(sql, ctx, lineId, targetType, targetId) }));
    },
  },
  "bank.create": {
    permission: PERM.bankReconcile,
    description: "Record a bank line to an account (fees, sales without an invoice...). Fields: lineId, accountId, taxRateId?, partyId?; or splits JSON [{accountId, amountCents, taxRateId?, partyId?}] adding up to the line.",
    run: async (ctx, i) => {
      const lineId = id(i, "lineId");
      const raw = json<unknown>(i, "splits", null);
      let splits: SplitIn[];
      if (Array.isArray(raw) && raw.length) {
        splits = (raw as Record<string, unknown>[]).map((s, k) => ({
          accountId: id({ a: s.accountId }, "a", { label: `Split ${k + 1} account` }),
          amount: s.amountCents === undefined && s.amount === undefined ? undefined : Number(s.amountCents ?? s.amount),
          taxRateId: idOrNull({ t: s.taxRateId }, "t"),
          partyId: idOrNull({ p: s.partyId }, "p"),
        }));
        if (splits.some((s) => s.amount !== undefined && !Number.isSafeInteger(s.amount))) throw new UserError("Split amounts are in cents (whole numbers)");
      } else splits = [{ accountId: id(i, "accountId", { label: "Account" }), taxRateId: idOrNull(i, "taxRateId"), partyId: idOrNull(i, "partyId") }];
      return tx(ctx, async (sql) => {
        await createFromLine(sql, ctx, lineId, splits);
        return { id: lineId, message: "Recorded" };
      });
    },
  },
  "bank.transfer": {
    permission: PERM.bankReconcile,
    description: "Mark a bank line as a transfer to/from another of your bank or cash accounts. Fields: lineId, otherAccountId.",
    run: async (ctx, i) => {
      const lineId = id(i, "lineId");
      const other = id(i, "otherAccountId", { label: "Other account" });
      return tx(ctx, async (sql) => {
        const r = await transferLine(sql, ctx, lineId, other);
        return { id: lineId, message: r.paired ? "Transfer recorded on both accounts" : "Transfer recorded" };
      });
    },
  },
  "bank.skip": {
    permission: PERM.bankReconcile,
    description: "Skip a bank line (nothing is recorded). Fields: lineId.",
    run: async (ctx, i) => {
      const lineId = id(i, "lineId");
      return tx(ctx, async (sql) => {
        await skipLine(sql, ctx, lineId);
        return { id: lineId, message: "Skipped" };
      });
    },
  },
  "bank.undo": {
    permission: PERM.bankReconcile,
    destructive: true,
    description: "Undo what was done with a bank line (voids the payment or reverses the entry it created) and put it back to review. Fields: lineId.",
    run: async (ctx, i) => {
      const lineId = id(i, "lineId");
      return tx(ctx, async (sql) => {
        await undoLine(sql, ctx, lineId);
        return { id: lineId, message: "Back to review" };
      });
    },
  },
  "bank.apply_rules": {
    permission: PERM.bankReconcile,
    description: "Record every line to review that a bank rule matches. Fields: bankAccountId.",
    run: async (ctx, i) => {
      const bankAccountId = id(i, "bankAccountId");
      return tx(ctx, async (sql) => {
        const k = await applyRules(sql, ctx, bankAccountId);
        return { id: bankAccountId, message: k ? `${k} line${k === 1 ? "" : "s"} recorded by rules` : "No lines matched a rule", data: { recorded: k } };
      });
    },
  },
  "bank.categorise": {
    permission: PERM.bankReconcile,
    description: "Suggest accounts for lines to review (AI feature). Suggestions show on the lines; nothing is recorded. Fields: bankAccountId.",
    run: async (ctx, i) => {
      const bankAccountId = id(i, "bankAccountId");
      await ctx.ai.require("erp.categorise");
      const { lines, accounts } = await tx(ctx, async (sql) => ({
        lines: await listBankLines(sql, ctx, bankAccountId, ["unmatched"], 40),
        accounts: (await listAccounts(sql, ctx)).filter((a) => ["income", "expense", "equity"].includes(a.type) || (a.type === "liability" && a.subtype === "other")),
      }));
      if (!lines.length) return { message: "Nothing to review" };
      const reply = await ctx.ai.complete({
        feature: "erp.categorise",
        system: 'You categorise bank transactions for a small business. Reply with JSON only: [{"line": <number>, "account": "<account code>", "why": "<few words>"}]. Use only the given account codes; skip lines you are unsure about.',
        messages: [{ role: "user", content: `Accounts:\n${accounts.map((a) => `${a.code} ${a.name} (${a.type})`).join("\n")}\n\nTransactions:\n${lines.map((l, k) => `${k + 1}. ${l.day} ${l.amount < 0 ? "out" : "in"} ${Math.abs(l.amount) / 100} ${l.description}`).join("\n")}` }],
        maxTokens: 1500,
      });
      const found = parseCategoriseReply(reply.text, lines.map((l) => l.id), new Map(accounts.map((a) => [a.code, a.id])));
      const prev = ((await ctx.settings.get<Record<string, unknown>>(`bank_suggestions:${bankAccountId}`)) ?? {}) as Record<string, unknown>;
      await ctx.settings.set(`bank_suggestions:${bankAccountId}`, { ...prev, ...found });
      const k = Object.keys(found).length;
      return { message: k ? `${k} suggestion${k === 1 ? "" : "s"} added` : "No confident suggestions", data: found };
    },
  },
  "bank_rule.save": {
    permission: PERM.bankReconcile,
    description: "Create or change a bank rule. Fields: id?, name, contains, direction (in|out|''), amountMin, amountMax, accountId, taxRateId?, partyId?, bankAccountId?, priority (lower first), active.",
    run: async (ctx, i) => {
      const rid = idOrNull(i, "id");
      const name = str(i, "name", { required: true, max: 120, label: "Name" });
      const contains = str(i, "contains", { max: 200 });
      const direction = str(i, "direction");
      if (direction && !["in", "out"].includes(direction)) throw new UserError("Direction is money in or money out");
      const bankAccountIdIn = idOrNull(i, "bankAccountId");
      return tx(ctx, async (sql) => {
        const books = await getBooks(sql, ctx);
        const amountMin = moneyField(i, "amountMin", books.baseCurrency, { label: "Smallest amount" });
        const amountMax = moneyField(i, "amountMax", books.baseCurrency, { label: "Largest amount" });
        if (!contains && !direction && amountMin === null && amountMax === null) throw new UserError("Say which lines the rule is for (text, direction or amount)", [{ path: "contains", message: "Required" }]);
        const accountId = id(i, "accountId", { label: "Account" });
        const [a] = await sql`select subtype from one_erp.accounts where workspace_id = ${ctx.workspace.id} and id = ${accountId} and archived_at is null`;
        if (!a || ["ar", "ap"].includes(String(a.subtype))) throw new UserError("Pick the account to record these lines to", [{ path: "accountId", message: "Invalid" }]);
        const match = { ...(contains ? { contains } : {}), ...(direction ? { direction } : {}), ...(amountMin !== null ? { amountMin } : {}), ...(amountMax !== null ? { amountMax } : {}) };
        const action = { accountId, partyId: idOrNull(i, "partyId"), taxRateId: idOrNull(i, "taxRateId") };
        await assertParty(sql, ctx, action.partyId);
        await assertTaxRate(sql, ctx, action.taxRateId);
        if (bankAccountIdIn) await getBankAccount(sql, ctx, bankAccountIdIn);
        const priority = int(i, "priority", { dflt: 100, min: 0, max: 10000, label: "Order" });
        const bankAccountId = bankAccountIdIn;
        const active = i.active === undefined ? !i.activeChoice : bool(i, "active");
        let row;
        if (rid) {
          [row] = await sql`update one_erp.bank_rules set name = ${name}, match = ${sql.json(match)}, action = ${sql.json(action)}, priority = ${priority}, bank_account_id = ${bankAccountId}, active = ${active}
            where workspace_id = ${ctx.workspace.id} and id = ${rid} returning id`;
          if (!row) throw new NotFoundError("Rule");
        } else {
          [row] = await sql`insert into one_erp.bank_rules (workspace_id, name, priority, bank_account_id, match, action, active)
            values (${ctx.workspace.id}, ${name}, ${priority}, ${bankAccountId}, ${sql.json(match)}, ${sql.json(action)}, ${active}) returning id`;
        }
        await ctx.audit.log({ action: rid ? "erp.bank.rule_updated" : "erp.bank.rule_created", targetType: "bank_rule", targetId: String(row!.id) });
        return { id: String(row!.id), redirect: "bank/rules", message: rid ? "Rule saved" : "Rule added" };
      });
    },
  },
  "bank_rule.delete": {
    permission: PERM.bankReconcile,
    destructive: true,
    description: "Delete a bank rule (lines already recorded stay). Fields: id.",
    run: async (ctx, i) => {
      const rid = id(i, "id");
      return tx(ctx, async (sql) => {
        const r = await sql`delete from one_erp.bank_rules where workspace_id = ${ctx.workspace.id} and id = ${rid} returning id`;
        if (!r.length) throw new NotFoundError("Rule");
        await ctx.audit.log({ action: "erp.bank.rule_deleted", targetType: "bank_rule", targetId: rid });
        return { id: rid, redirect: "bank/rules", message: "Rule deleted" };
      });
    },
  },
};

