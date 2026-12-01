/** Bank screens: accounts, reconcile (import, suggestions, match/record/transfer/skip/undo), column mapping, rules. */
import Link from "next/link";
import type { ModuleContext } from "@one/contract";
import { Button, EmptyState, Field, Input, Select, Checkbox } from "@one/ui";
import type { PageArgs } from "../../server/area.ts";
import { getBooks, listAccounts, listTaxRates } from "../../server/books.ts";
import { moneyAccountOptions, partyOptions } from "../../server/editor.ts";
import { PERM } from "../../server/permissions.ts";
import { isUuid, n, NotFoundError, tx } from "../../server/util.ts";
import { AiOff, aiState, FormGrid, Hint, ListTable, Screen, Section, sp, Stat, StatGrid, StatusBadge, statusTabs } from "../../ui/kit.tsx";
import { OpButton, OpForm } from "../../ui/OpForm.tsx";
import { dateLabel, majorString, money } from "../../ui/fmt.ts";
import { DATE_FORMATS, parseCsv, suggestMapping } from "../../domain/bankImport.ts";
import { getBankAccount, lineTargets, type BankAccountView, type BankLineRow, listBankAccounts, listBankLines, loadRules, matchCandidates, suggestionsFor } from "./server.ts";

const ws = (ctx: ModuleContext) => ctx.workspace.slug;

function dedupeOpts(xs: { value: string; label: string }[]) {
  const seen = new Set<string>();
  return xs.filter((x) => (seen.has(x.value) ? false : (seen.add(x.value), true)));
}

/* ───────── accounts ───────── */

export async function bankRoute(args: PageArgs) {
  const { ctx, rest } = args;
  ctx.requirePermission(PERM.bankReconcile);
  const [first, sub, third] = rest;
  if (first === "new") return newAccountPage(ctx);
  if (first) {
    if (!isUuid(first)) throw new NotFoundError("Bank account");
    if (sub === "import" && third && isUuid(third)) return mappingPage(ctx, first, third);
    return reconcilePage(args, first);
  }
  const { accounts, waiting } = await tx(ctx, async (sql) => {
    // Up to 5 lines to review per account, as a preview linking to the full list (same statement as the accounts).
    const accounts = await listBankAccounts(sql, ctx, undefined, 5);
    const waiting = new Map(accounts.filter((a) => a.toReview).map((a) => [a.id, a.preview ?? []] as const));
    return { accounts, waiting };
  });
  const only = accounts.length === 1 ? accounts[0]! : null;
  const reviewLabel = (k: number) => `Review ${k} ${k === 1 ? "line" : "lines"}`;
  // One clear next step: review waiting lines, else import a statement, else add the first account.
  const primary = !accounts.length ? (
    <Button href={ctx.href("bank", "new")} icon="plus">Add account</Button>
  ) : only ? (
    only.toReview ? <Button href={ctx.href("bank", only.id)} icon="list-checks">{reviewLabel(only.toReview)}</Button> : <Button href={`${ctx.href("bank", only.id)}#import`} icon="upload">Import statement</Button>
  ) : null;
  return (
    <Screen
      title="Bank"
      breadcrumbs={[{ label: "Operations", href: ctx.href() }, { label: "Bank" }]}
      description="Import your bank statements and check every line against your books."
      actions={
        <>
          <Button href={ctx.href("bank", "rules")} variant="secondary" icon="sliders-horizontal">Rules</Button>
          {accounts.length ? <Button href={ctx.href("bank", "new")} variant="secondary" icon="plus">Add account</Button> : null}
          {primary}
        </>
      }
    >
      {accounts.length === 0 ? (
        <EmptyState
          icon="landmark"
          title="Add your bank account"
          description="Add each business bank account or card, then import its statement to check every payment against your books."
          action={<Button href={ctx.href("bank", "new")} icon="plus">Add a bank account</Button>}
        />
      ) : (
        accounts.map((a) => <AccountCard key={a.id} ctx={ctx} a={a} showActions={!only} preview={waiting.get(a.id) ?? []} />)
      )}
      <Hint>Live bank feeds aren't available yet: download a CSV or OFX file from your online banking and import it.</Hint>
    </Screen>
  );
}

/** One bank account: both balances labelled, the difference explained, and the next step. */
function AccountCard({ ctx, a, showActions, preview }: { ctx: ModuleContext; a: BankAccountView; showActions: boolean; preview: BankLineRow[] }) {
  const href = ctx.href("bank", a.id);
  const diff = a.statementBalance === null ? null : a.statementBalance - a.ledgerBalance;
  const rest = diff === null ? 0 : diff - a.toReviewTotal;
  const m = (v: number) => money(v, a.currency);
  const lines = (k: number) => `${k} ${k === 1 ? "line" : "lines"}`;
  let explain: string;
  if (!a.lines) explain = "No statement imported yet. Import one to compare what the bank shows with your books.";
  else if (diff === null) explain = a.toReview ? `${lines(a.toReview)} from your statement still need a match or a category.` : "Your statement file had no balance column, so we can't compare balances.";
  else if (diff === 0) explain = a.toReview ? `Balances agree. ${lines(a.toReview)} still need a match or a category.` : "Balances agree and every line is reviewed.";
  else if (!a.toReview) explain = "Usually an opening balance not entered yet, or payments in your books that aren't on this statement.";
  else if (rest === 0) explain = `Reviewing the ${lines(a.toReview)} waiting will close the gap.`;
  else explain = `Review the ${lines(a.toReview)} waiting first. Anything left over is usually an opening balance not entered yet.`;
  // Date goes in the label so all three values sit on the same line.
  const figure = (label: string, value: string, tone?: string) => (
    <div className="flex items-baseline justify-between gap-3 @sm/main:flex-col @sm/main:items-start @sm/main:gap-0.5">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className={`text-right tabular-nums @sm/main:text-left @sm/main:text-lg @sm/main:font-semibold ${tone ?? "text-fg"}`}>{value}</dd>
    </div>
  );
  return (
    <section className="flex flex-col gap-4 rounded-lg bg-surface p-4 shadow-card @sm/main:p-5" aria-label={a.name}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link href={href} className="min-w-0 break-words text-base font-semibold text-fg hover:text-accent">{a.name}</Link>
        {a.toReview ? <StatusBadge status="unmatched" label={`${a.toReview} to review`} /> : a.lines ? <StatusBadge status="matched" label="All reviewed" /> : null}
      </div>
      <dl className="grid grid-cols-1 gap-2 @sm/main:grid-cols-3 @sm/main:gap-4">
        {figure(a.statementDay ? `Bank statement, ${dateLabel(a.statementDay)}` : "Bank statement balance", a.statementBalance === null ? "—" : m(a.statementBalance))}
        {figure("Balance in your books", m(a.ledgerBalance))}
        {figure("Difference", diff === null ? "—" : m(diff), diff ? "text-warning" : diff === 0 ? "text-success" : undefined)}
      </dl>
      <p className="text-sm text-muted">{explain}</p>
      {preview.length ? (
        <div className="flex flex-col gap-1">
          <h3 className="text-xs font-medium text-muted">Waiting for review</h3>
          <ul className="divide-y divide-border rounded-[16px] bg-subtle p-1.5">
            {preview.map((l) => (
              <li key={l.id}>
                <Link href={href} className="flex min-h-14 items-center justify-between gap-3 rounded-md px-3.5 py-2.5 text-sm hover:bg-surface focus-visible:outline-offset-[-2px]">
                  <span className="min-w-0">
                    <span className="block truncate text-fg">{l.description || "No description"}</span>
                    <span className="block text-xs text-muted">{dateLabel(l.day)}</span>
                  </span>
                  <span className={`shrink-0 tabular-nums ${l.amount < 0 ? "text-fg" : "text-success"}`}>{money(l.amount, a.currency, { sign: true })}</span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {showActions ? (
        <div className="flex flex-col gap-2 @sm/main:flex-row">
          {a.toReview ? <Button href={href} icon="list-checks">{`Review ${lines(a.toReview)}`}</Button> : null}
          <Button href={`${href}#import`} icon="upload" variant={a.toReview ? "secondary" : "primary"}>Import statement</Button>
        </div>
      ) : a.toReview ? (
        <div className="flex flex-col gap-2 @sm/main:flex-row">
          {a.toReview > preview.length ? <Button href={href} variant="secondary" icon="arrow-right">{`See all ${a.toReview} lines`}</Button> : null}
          <Button href={`${href}#import`} icon="upload" variant="secondary">Import another statement</Button>
        </div>
      ) : null}
    </section>
  );
}

function newAccountPage(ctx: ModuleContext) {
  return (
    <Screen title="Add bank account" width="narrow" breadcrumbs={[{ label: "Bank", href: ctx.href("bank") }, { label: "New" }]}>
      <Section>
        <OpForm ws={ws(ctx)} op="bank.account_create" submitLabel="Add account">
          <Field label="Name" htmlFor="name" hint="As you'd recognise it, e.g. Business savings or Company credit card.">
            <Input name="name" required className="max-lg:h-11" />
          </Field>
        </OpForm>
      </Section>
    </Screen>
  );
}

/* ───────── reconcile ───────── */

async function reconcilePage({ ctx, searchParams }: PageArgs, bankAccountId: string) {
  const raw = sp(searchParams, "status") ?? "";
  const tab = raw === "done" || raw === "skipped" ? raw : "";
  const statuses = tab === "done" ? ["matched", "created", "transfer"] : tab === "skipped" ? ["skipped"] : ["unmatched"];
  const data = await tx(ctx, async (sql) => {
    const account = await getBankAccount(sql, ctx, bankAccountId);
    const lines = await listBankLines(sql, ctx, account.id, statuses, 200);
    const sugg = await suggestionsFor(sql, ctx, account, lines);
    const targets = await lineTargets(sql, ctx, account, lines);
    const cands = tab ? [] : await matchCandidates(sql, ctx, account);
    const accounts = await listAccounts(sql, ctx);
    const taxes = await listTaxRates(sql, ctx);
    const parties = dedupeOpts([...(await partyOptions(sql, ctx, "supplier")), ...(await partyOptions(sql, ctx, "customer"))]);
    const moneyAccts = await moneyAccountOptions(sql, ctx);
    const rules = await loadRules(sql, ctx);
    return { account, lines, sugg, targets, cands, accounts, taxes, parties, moneyAccts, rules };
  });
  const { account, lines, sugg, targets, cands, accounts, taxes, parties, moneyAccts, rules } = data;
  const ai = await aiState(ctx, "erp.categorise");
  const aiOn = ai === "on";
  const aiSugg = aiOn ? ((await ctx.settings.get<Record<string, { accountId: string; note: string }>>(`bank_suggestions:${account.id}`)) ?? {}) : {};
  const W = ws(ctx);
  const base = ctx.href("bank", account.id);
  const accName = new Map(accounts.map((a) => [a.id, `${a.code} ${a.name}`]));
  const ruleName = new Map(rules.map((r) => [r.id, r.name]));
  const partyName = new Map(parties.map((p) => [p.value, p.label]));
  const taxName = new Map(taxes.map((t) => [t.id, t.name]));
  const recordable = accounts.filter((a) => !["ar", "ap"].includes(a.subtype) && a.id !== account.accountId).map((a) => ({ value: a.id, label: `${a.code} ${a.name}` }));
  const taxOpts = [{ value: "", label: "No tax" }, ...taxes.map((t) => ({ value: t.id, label: t.name }))];
  const partyOpts = [{ value: "", label: "No contact" }, ...parties];
  const others = moneyAccts.filter((m) => m.value !== account.accountId);
  const diff = account.statementBalance === null ? null : account.statementBalance - account.ledgerBalance;
  const kind = (t: string) => (t === "invoice" ? "Invoice" : t === "expense" ? "Bill" : "Payment");
  return (
    <Screen
      title={account.name}
      description={`Account ${account.code} · ${account.currency}`}
      breadcrumbs={[{ label: "Bank", href: ctx.href("bank") }, { label: account.name }]}
      tabs={statusTabs(base, tab, [{ value: "", label: "To review", count: account.toReview || undefined }, { value: "done", label: "Done" }, { value: "skipped", label: "Skipped" }])}
      actions={
        <>
          {!tab && account.toReview ? <OpButton ws={W} op="bank.apply_rules" fields={{ bankAccountId: account.id }} label="Apply rules" icon="wand-sparkles" /> : null}
          <Button href="#import" icon="upload">Import statement</Button>
        </>
      }
    >
      <StatGrid>
        <Stat label="Statement balance" value={account.statementBalance === null ? "—" : money(account.statementBalance, account.currency)} hint={account.statementDay ? `On ${dateLabel(account.statementDay)}` : "Your file had no balance column"} />
        <Stat label="Balance in books" value={money(account.ledgerBalance, account.currency)} />
        <Stat label="Difference" value={diff === null ? "—" : money(diff, account.currency)} tone={diff ? "warning" : diff === 0 ? "success" : undefined} hint={diff ? (account.toReview ? `${account.toReview} to review: ${money(account.toReviewTotal, account.currency, { sign: true })}` : "Often an opening balance not entered yet") : undefined} />
        <Stat label="To review" value={account.toReview} tone={account.toReview ? "warning" : undefined} />
      </StatGrid>
      {!tab && account.toReview ? (
        aiOn ? <div><OpButton ws={W} op="bank.categorise" fields={{ bankAccountId: account.id }} label="Suggest categories" icon="sparkles" /></div>
          : <div className="space-y-1"><AiOff state={ai} ws={W} what="Smarter category suggestions" /><Hint>Rules and your past choices already suggest categories.</Hint></div>
      ) : null}
      {lines.length === 0 ? (
        <EmptyState
          icon={tab ? "inbox" : "check"}
          title={tab ? "Nothing here" : account.lines ? "All lines are reviewed" : "Import your first statement"}
          description={tab || account.lines ? undefined : "Download a CSV or OFX file from your online banking and import it below."}
        />
      ) : (
        <ul className="flex flex-col gap-3">
          {lines.map((l) => {
            const s = sugg.get(l.id);
            const top = s?.matches[0];
            const rule = s?.rule;
            const hist = s?.history;
            const ai = aiSugg[l.id];
            const proposal = rule
              ? { accountId: rule.action.accountId, taxRateId: rule.action.taxRateId ?? null, partyId: rule.action.partyId ?? null, why: `Rule: ${ruleName.get(rule.id) ?? "bank rule"}` }
              : hist
                ? { accountId: hist.accountId, taxRateId: hist.taxRateId, partyId: hist.partyId, why: `Like ${hist.seen} earlier line${hist.seen === 1 ? "" : "s"}` }
                : ai
                  ? { accountId: ai.accountId, taxRateId: null, partyId: null, why: `Suggested${ai.note ? `: ${ai.note}` : ""}` }
                  : null;
            const sameSign = cands.filter((c) => Math.sign(c.amount) === Math.sign(l.amount) && Math.abs(c.amount) >= Math.abs(l.amount) && (c.type !== "payment" || c.amount === l.amount));
            const t = targets.get(l.id);
            return (
              <li key={l.id} className="rounded-lg bg-surface p-4 shadow-card @sm/main:p-5" data-testid="bank-line">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="break-words font-medium text-fg">{l.description || "No description"}</p>
                    <p className="text-xs text-muted">{dateLabel(l.day)}{l.reference ? ` · ${l.reference}` : ""}</p>
                  </div>
                  <span className={`shrink-0 font-semibold tabular-nums ${l.amount < 0 ? "text-fg" : "text-success"}`}>{money(l.amount, account.currency, { sign: true })}</span>
                </div>
                {l.status === "unmatched" ? (
                  <div className="mt-3 flex flex-col gap-3">
                    {top ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[16px] bg-subtle py-3 pl-4 pr-3">
                        <span className="min-w-0 text-sm">
                          {kind(top.candidate.type)} {top.candidate.number ?? ""}{top.candidate.partyName ? ` · ${top.candidate.partyName}` : ""}{" "}
                          <span className="text-xs text-muted">({top.reasons.join(", ")})</span>
                        </span>
                        <OpButton ws={W} op="bank.match" fields={{ lineId: l.id, targetType: top.candidate.type, targetId: top.candidate.id }} label="Match" variant="primary" />
                      </div>
                    ) : proposal ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[16px] bg-subtle py-3 pl-4 pr-3">
                        <span className="min-w-0 text-sm">
                          {accName.get(proposal.accountId) ?? "Account"}
                          {proposal.partyId ? ` · ${partyName.get(proposal.partyId) ?? ""}` : ""}
                          {proposal.taxRateId ? ` · ${taxName.get(proposal.taxRateId) ?? ""}` : ""} <span className="text-xs text-muted">({proposal.why})</span>
                        </span>
                        <OpButton ws={W} op="bank.create" fields={{ lineId: l.id, accountId: proposal.accountId, taxRateId: proposal.taxRateId, partyId: proposal.partyId }} label="Record" variant="primary" />
                      </div>
                    ) : null}
                    <details className="rounded-[16px] bg-subtle">
                      <summary className="flex min-h-11 cursor-pointer items-center rounded-[16px] px-4 text-sm font-medium text-muted hover:text-fg">{top || proposal ? "Other options" : "Match or record"}</summary>
                      <div className="flex flex-col gap-4 border-t border-border p-4">
                        {sameSign.length ? (
                          <OpForm ws={W} op="bank.match" fields={{ lineId: l.id }} submitLabel="Match" submitVariant="secondary">
                            <Field label="Match to" htmlFor={`m-${l.id}`}>
                              <Select id={`m-${l.id}`} name="target" options={sameSign.slice(0, 100).map((c) => ({ value: `${c.type}:${c.id}`, label: `${kind(c.type)} ${c.number ?? ""} · ${c.partyName ?? ""} · ${money(Math.abs(c.amount), account.currency)}` }))} />
                            </Field>
                          </OpForm>
                        ) : null}
                        <OpForm ws={W} op="bank.create" fields={{ lineId: l.id }} submitLabel="Record" submitVariant="secondary">
                          <FormGrid>
                            <Field label="Account" htmlFor={`a-${l.id}`}><Select id={`a-${l.id}`} name="accountId" defaultValue={proposal?.accountId} options={recordable} /></Field>
                            <Field label="Tax" htmlFor={`t-${l.id}`}><Select id={`t-${l.id}`} name="taxRateId" defaultValue={proposal?.taxRateId ?? ""} options={taxOpts} /></Field>
                            <Field label="Contact" htmlFor={`p-${l.id}`}><Select id={`p-${l.id}`} name="partyId" defaultValue={proposal?.partyId ?? ""} options={partyOpts} /></Field>
                          </FormGrid>
                        </OpForm>
                        {others.length ? (
                          <OpForm ws={W} op="bank.transfer" fields={{ lineId: l.id }} submitLabel="Record transfer" submitVariant="secondary">
                            <Field label={l.amount < 0 ? "Moved to" : "Moved from"} htmlFor={`x-${l.id}`}><Select id={`x-${l.id}`} name="otherAccountId" options={others} /></Field>
                          </OpForm>
                        ) : null}
                        <div><OpButton ws={W} op="bank.skip" fields={{ lineId: l.id }} label="Skip this line" variant="ghost" /></div>
                      </div>
                    </details>
                  </div>
                ) : (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-2 text-sm">
                      <StatusBadge status={l.status} />
                      {t ? (t.href ? <a className="text-accent hover:underline" href={t.href}>{t.label}</a> : <span className="text-muted">{t.label}</span>) : null}
                    </span>
                    <OpButton ws={W} op="bank.undo" fields={{ lineId: l.id }} label="Undo" variant="ghost" danger confirm={l.status === "skipped" ? undefined : "This removes what was recorded for this line and puts it back to review."} />
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div id="import">
        <Section title="Import a statement" description="CSV or OFX/QFX from your online banking. Lines already imported are skipped.">
          <OpForm ws={W} op="bank.import" fields={{ bankAccountId: account.id, confirmMapping: "true" }} submitLabel="Import">
            <Field label="Statement file" htmlFor="file">
              <input id="file" name="file" type="file" required accept=".csv,.ofx,.qfx,.txt,text/csv,application/x-ofx" className="block min-h-10 w-full rounded-md border border-control bg-surface px-3 py-2 text-sm max-lg:min-h-11" />
            </Field>
            {account.csvMapping ? (
              <Checkbox name="remap" value="true" label="Choose the CSV columns again (we use your choices from last time)" className="min-h-10" />
            ) : null}
          </OpForm>
        </Section>
      </div>
      <Section title="Account name">
        <OpForm ws={W} op="bank.account_rename" fields={{ id: account.id }} submitLabel="Save" submitVariant="secondary">
          <Field label="Name" htmlFor="rename"><Input id="rename" name="name" defaultValue={account.name} className="max-lg:h-11" /></Field>
        </OpForm>
      </Section>
    </Screen>
  );
}

/* ───────── column mapping step ───────── */

async function mappingPage(ctx: ModuleContext, bankAccountId: string, importId: string) {
  const { account, imp } = await tx(ctx, async (sql) => {
    const account = await getBankAccount(sql, ctx, bankAccountId);
    const [imp] = await sql`select * from one_erp.bank_imports where workspace_id = ${ctx.workspace.id} and id = ${importId} and bank_account_id = ${bankAccountId}`;
    if (!imp) throw new NotFoundError("Import");
    return { account, imp };
  });
  const back = <Button href={ctx.href("bank", account.id)}>Back to the account</Button>;
  if (n(imp.line_count) > 0) return <EmptyState icon="check" title="This file is already imported" action={back} />;
  const file = imp.file_id ? await ctx.files.get(String(imp.file_id)) : null;
  if (!file) return <EmptyState icon="circle-alert" title="The uploaded file is gone" description="Upload it again." action={back} />;
  let rows: string[][] = [];
  try {
    rows = parseCsv(new TextDecoder("utf-8").decode(file.data));
  } catch {
    return <EmptyState icon="circle-alert" title="This file can't be read as CSV" action={back} />;
  }
  const header = rows[0] ?? [];
  const width = Math.max(0, ...rows.slice(0, 10).map((r) => r.length));
  const s0 = suggestMapping(header);
  const sug = suggestMapping(header, rows.slice(1, 20).map((r) => r[s0.dateColumn ?? 0] ?? ""));
  const colOpts = Array.from({ length: width }, (_, k) => ({ value: String(k), label: `Column ${k + 1}${header[k] ? `: ${header[k]}` : ""}` }));
  const none = [{ value: "none", label: "None" }, ...colOpts];
  const v = (x: number | undefined) => (x === undefined ? "none" : String(x));
  return (
    <Screen title="Check the columns" width="narrow" description={`${String(imp.file_name)} · ${account.name}`} breadcrumbs={[{ label: "Bank", href: ctx.href("bank") }, { label: account.name, href: ctx.href("bank", account.id) }, { label: "Columns" }]}>
      <Section title="First rows of your file">
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <tbody>
              {rows.slice(0, 5).map((r, k) => (
                <tr key={k} className="border-b border-border last:border-0">
                  {Array.from({ length: width }, (_, c) => <td key={c} className="whitespace-nowrap px-2 py-1">{r[c] ?? ""}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
      <Section title="Which column holds what?" description="We'll remember this for the next import into this account.">
        <OpForm ws={ws(ctx)} op="bank.import_map" fields={{ importId, headerChoice: "1" }} submitLabel="Import lines">
          <FormGrid>
            <Field label="Date" htmlFor="dateColumn"><Select id="dateColumn" name="dateColumn" defaultValue={v(sug.dateColumn)} options={colOpts} /></Field>
            <Field label="Date format" htmlFor="dateFormat"><Select id="dateFormat" name="dateFormat" defaultValue={sug.dateFormat ?? "YYYY-MM-DD"} options={DATE_FORMATS.map((f) => ({ value: f, label: f }))} /></Field>
            <Field label="Description" htmlFor="descriptionColumns"><Select id="descriptionColumns" name="descriptionColumns" defaultValue={v(sug.descriptionColumns?.[0])} options={none} /></Field>
            <Field label="Amount (+ in, − out)" htmlFor="amountColumn" hint="Or use money out / money in below."><Select id="amountColumn" name="amountColumn" defaultValue={v(sug.amountColumn)} options={none} /></Field>
            <Field label="Money out" htmlFor="debitColumn"><Select id="debitColumn" name="debitColumn" defaultValue={v(sug.debitColumn)} options={none} /></Field>
            <Field label="Money in" htmlFor="creditColumn"><Select id="creditColumn" name="creditColumn" defaultValue={v(sug.creditColumn)} options={none} /></Field>
            <Field label="Balance" htmlFor="balanceColumn"><Select id="balanceColumn" name="balanceColumn" defaultValue={v(sug.balanceColumn)} options={none} /></Field>
            <Field label="Reference" htmlFor="referenceColumn"><Select id="referenceColumn" name="referenceColumn" defaultValue={v(sug.referenceColumn)} options={none} /></Field>
          </FormGrid>
          <Checkbox name="hasHeader" value="true" defaultChecked={sug.hasHeader !== false} label="The first row is a header" className="min-h-10" />
          <Checkbox name="invertAmount" value="true" label="My bank shows money out as positive amounts" className="min-h-10" />
        </OpForm>
      </Section>
    </Screen>
  );
}

/* ───────── rules ───────── */

export async function rulesRoute({ ctx, rest }: PageArgs) {
  ctx.requirePermission(PERM.bankReconcile);
  const [rid] = rest;
  const { rules, accounts, taxes, parties, banks, books } = await tx(ctx, async (sql) => ({
    rules: await loadRules(sql, ctx),
    accounts: await listAccounts(sql, ctx),
    taxes: await listTaxRates(sql, ctx),
    parties: dedupeOpts([...(await partyOptions(sql, ctx, "supplier")), ...(await partyOptions(sql, ctx, "customer"))]),
    banks: await listBankAccounts(sql, ctx),
    books: await getBooks(sql, ctx),
  }));
  const accName = new Map(accounts.map((a) => [a.id, `${a.code} ${a.name}`]));
  const editing = rid ? rules.find((r) => r.id === rid) : undefined;
  if (rid && !editing) throw new NotFoundError("Rule");
  const recordable = accounts.filter((a) => !["ar", "ap"].includes(a.subtype)).map((a) => ({ value: a.id, label: `${a.code} ${a.name}` }));
  const cur = books.baseCurrency;
  const form = (
    <OpForm ws={ws(ctx)} op="bank_rule.save" fields={editing ? { id: editing.id, activeChoice: "1" } : undefined} submitLabel={editing ? "Save rule" : "Add rule"} resetOnSuccess={!editing}>
      <FormGrid>
        <Field label="Name" htmlFor="rule-name"><Input id="rule-name" name="name" required defaultValue={editing?.name ?? ""} placeholder="Bank fees" className="max-lg:h-11" /></Field>
        <Field label="Description contains" htmlFor="contains"><Input id="contains" name="contains" defaultValue={editing?.match.contains ?? ""} placeholder="MONTHLY FEE" className="max-lg:h-11" /></Field>
        <Field label="Money" htmlFor="direction"><Select id="direction" name="direction" defaultValue={editing?.match.direction ?? ""} options={[{ value: "", label: "In or out" }, { value: "out", label: "Going out" }, { value: "in", label: "Coming in" }]} /></Field>
        <Field label="Record to" htmlFor="rule-account"><Select id="rule-account" name="accountId" defaultValue={editing?.action.accountId} options={recordable} /></Field>
        <Field label="Tax" htmlFor="rule-tax"><Select id="rule-tax" name="taxRateId" defaultValue={editing?.action.taxRateId ?? ""} options={[{ value: "", label: "No tax" }, ...taxes.map((t) => ({ value: t.id, label: t.name }))]} /></Field>
        <Field label="Contact" htmlFor="rule-party"><Select id="rule-party" name="partyId" defaultValue={editing?.action.partyId ?? ""} options={[{ value: "", label: "No contact" }, ...parties]} /></Field>
        <Field label="Smallest amount" htmlFor="amountMin"><Input id="amountMin" name="amountMin" inputMode="decimal" defaultValue={editing?.match.amountMin !== undefined ? majorString(editing.match.amountMin, cur) : ""} className="max-lg:h-11" /></Field>
        <Field label="Largest amount" htmlFor="amountMax"><Input id="amountMax" name="amountMax" inputMode="decimal" defaultValue={editing?.match.amountMax !== undefined ? majorString(editing.match.amountMax, cur) : ""} className="max-lg:h-11" /></Field>
        <Field label="Bank account" htmlFor="rule-bank"><Select id="rule-bank" name="bankAccountId" defaultValue={editing?.bankAccountId ?? ""} options={[{ value: "", label: "All accounts" }, ...banks.map((b) => ({ value: b.id, label: b.name }))]} /></Field>
        <Field label="Order" htmlFor="priority" hint="Lower numbers are tried first."><Input id="priority" name="priority" type="number" min={0} defaultValue={editing?.priority ?? 100} className="max-lg:h-11" /></Field>
      </FormGrid>
      {editing ? (
        <Checkbox name="active" value="true" defaultChecked={editing.active} label="Active" className="min-h-10" />
      ) : null}
    </OpForm>
  );
  if (editing)
    return (
      <Screen title={`Rule: ${editing.name}`} width="narrow" breadcrumbs={[{ label: "Bank", href: ctx.href("bank") }, { label: "Rules", href: ctx.href("bank", "rules") }, { label: editing.name }]}
        actions={<OpButton ws={ws(ctx)} op="bank_rule.delete" fields={{ id: editing.id }} label="Delete" variant="ghost" danger confirm="Delete this rule? Lines already recorded stay as they are." />}>
        <Section>{form}</Section>
      </Screen>
    );
  return (
    <Screen title="Bank rules" description="Record recurring lines (fees, subscriptions, rent) the same way every time." breadcrumbs={[{ label: "Bank", href: ctx.href("bank") }, { label: "Rules" }]}>
      <ListTable
        columns={[{ header: "Rule" }, { header: "When" }, { header: "Record to" }, { header: "Status", hideOnMobile: true }]}
        rows={rules.map((r) => ({
          key: r.id,
          href: ctx.href("bank", "rules", r.id),
          cells: [
            r.name,
            [r.match.contains ? `contains "${r.match.contains}"` : null, r.match.direction === "in" ? "money in" : r.match.direction === "out" ? "money out" : null,
              r.match.amountMin !== undefined ? `from ${money(r.match.amountMin, cur)}` : null, r.match.amountMax !== undefined ? `up to ${money(r.match.amountMax, cur)}` : null].filter(Boolean).join(", "),
            accName.get(r.action.accountId) ?? "—",
            <StatusBadge key="s" status={r.active ? "active" : "archived"} label={r.active ? "Active" : "Off"} />,
          ],
        }))}
        empty={<EmptyState icon="list-checks" title="No rules yet" description="Add one below, e.g. lines containing MONTHLY FEE go to Bank fees." />}
      />
      <Section title="Add a rule">{form}</Section>
    </Screen>
  );
}
