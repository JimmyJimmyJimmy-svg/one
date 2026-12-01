/**
 * App and record names as people see them in One's sidebar (design B M5). One source for the server views, the
 * catalogue, the import/export pickers and the connect pages: "CRM", not "Sales".
 * Kept equal to each module's manifest `name` (crm/erp/marketing/messaging src/index.tsx) and its nav labels; the
 * contract exposes no module names to other modules, so a test pins these.
 */

export const APP_NAMES = { crm: "CRM", erp: "Operations", marketing: "Marketing", messaging: "Chat" } as const;
export type AppName = (typeof APP_NAMES)[keyof typeof APP_NAMES];

/** Record types whose sidebar name differs from their plural label (CRM shows contacts as "People"). */
const NAV_NAMES: Record<string, string> = { "crm.contact": "People" };

/** "crm" / "crm.contact" -> "CRM". Unknown module -> its id. */
export function appName(moduleOrRef: string | null | undefined): string {
  const m = (moduleOrRef ?? "").split(".")[0] ?? "";
  return (APP_NAMES as Record<string, string>)[m] ?? (m || "One");
}

/** Plural name of a record type as the sidebar shows it ("crm.contact" -> "People"). */
export function typeName(ref: string, pluralLabel: string): string {
  return NAV_NAMES[ref] ?? pluralLabel;
}

/** Record types with no page of their own: where people find them (check B3 n13: CRM has no "Meetings and emails"
 * page; meetings and emails show in each person's History). */
const PLACE_NAMES: Record<string, string> = { "crm.activity": "People (each person's History)" };

/** Name in the import/export pickers ("CRM: People"). Check B4 n22: History items are named where they show. */
const PICKER_NAMES: Record<string, string> = { "crm.activity": "People's History (meetings and emails)" };
export function pickerName(ref: string, pluralLabel: string): string {
  return PICKER_NAMES[ref] ?? typeName(ref, pluralLabel);
}

/** Record types nobody downloads (crm: meetings and emails have no list(), mailbox details stay in CRM). Check B4
 * n23: so "only an admin can download" never names them. */
const NEVER_DOWNLOADED = new Set(["crm.activity"]);
export const downloadable = (ref: string) => !NEVER_DOWNLOADED.has(ref);

/** Record types One does not edit (meetings and emails from a calendar or mailbox): no "changed in both places" choice
 * on their streams (check B4 n18). */
const NOT_EDITED_IN_ONE = new Set(["crm.activity"]);
export const editedInOne = (ref: string | null) => !!ref && !NOT_EDITED_IN_ONE.has(ref);

/** "CRM > People", "Operations > Invoices". */
export function placeLabel(ref: string, pluralLabel: string): string {
  return `${appName(ref)} > ${PLACE_NAMES[ref] ?? typeName(ref, pluralLabel)}`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en")} ${n === 1 ? one : many}`;

export type HeadlineTone = "success" | "accent" | "warning" | "danger" | "neutral";

/** What the connection page header (and the catalogue card) says about a connection, summed up from its streams
 * (design B M2: never "Up to date" while nothing has run or rows wait). Pure: same answer on server and client. */
export function connectionHeadline(input: {
  status: string;
  paused: boolean;
  openConflicts: number;
  streams: readonly { enabled: boolean; status: string; lastSuccessAt: string | null; lastError: string | null; failedCount: number; retryingCount: number; hiddenForMe?: boolean }[];
}): { tone: HeadlineTone; text: string } {
  if (input.status === "needs_attention") return { tone: "danger", text: "Needs to be reconnected" };
  if (input.paused || input.status === "paused") return { tone: "neutral", text: "Paused" };
  const on = input.streams.filter((s) => s.enabled && !s.hiddenForMe);
  if (!on.length) return { tone: "neutral", text: "Nothing is brought in" };
  const stopped = on.filter((s) => s.status === "needs_attention" || (!!s.lastError && s.status !== "running")).length;
  if (stopped) return { tone: "danger", text: `${plural(stopped, "list")} stopped with a problem` };
  const rows = on.reduce((n, s) => n + s.failedCount + s.retryingCount, 0);
  if (rows) return { tone: "warning", text: `${plural(rows, "row")} need${rows === 1 ? "s" : ""} attention` };
  if (input.openConflicts) return { tone: "warning", text: `${plural(input.openConflicts, "difference")} to review` };
  if (on.every((s) => !s.lastSuccessAt)) return { tone: "accent", text: on.some((s) => s.status === "running") ? "Importing for the first time…" : "First import starts in a few minutes" };
  if (on.some((s) => !s.lastSuccessAt)) return { tone: "accent", text: "Still importing some lists…" };
  if (on.some((s) => s.status === "running")) return { tone: "accent", text: "Syncing…" };
  // Check B2 n3: a member who cannot see some lists must not read "Up to date" as a claim about all of them.
  return { tone: "success", text: input.streams.some((s) => s.enabled && s.hiddenForMe) ? "Up to date for the lists you can see" : "Up to date" };
}

/** Names the row a sync problem is about, from the fields it carried (design B M3): "Invoice INV-0012 · Ridgeway
 * University · NZD 1,250.00". Falls back to the record label. */
export function rowLabel(label: string, f: Readonly<Record<string, unknown>>): string {
  const s = (k: string) => (typeof f[k] === "string" && (f[k] as string).trim() ? (f[k] as string).trim() : null);
  const head = s("number") ?? s("reference") ?? s("code");
  const who = s("counterparty_name") ?? s("customer_name") ?? s("supplier_name") ?? s("party_name") ?? s("contact_name") ?? s("name") ?? s("full_name") ?? s("email") ?? s("title");
  const cur = s("currency");
  const cents = typeof f.total_cents === "number" ? f.total_cents : typeof f.amount_cents === "number" ? f.amount_cents : null;
  const amount = cents !== null ? `${cur ? `${cur} ` : ""}${(cents / 100).toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : null;
  const date = s("issue_date") ?? s("date") ?? s("paid_on") ?? s("start");
  const parts = [head ? `${label} ${head}` : label, who, amount, head || who ? null : date?.slice(0, 10) ?? null].filter(Boolean);
  return parts.join(" · ");
}

/** "tax_rate" -> "Tax rate". */
export const kindLabel = (kind: string) => (kind.charAt(0).toUpperCase() + kind.slice(1)).replace(/_/g, " ");

/** Options that only apply when another option has a given value. The contract has no showWhen, so the
 * known pair is kept here by its stable keys: the account payments went into only matters when invoices are marked paid.
 * Unknown controlling value (not set yet) = shown. */
const SHOWN_WHEN: Record<string, { key: string; value: string }> = { paid_into: { key: "paid_documents", value: "mark_paid" } };
export function optionShown(key: string, values: Readonly<Record<string, unknown>>): boolean {
  const w = SHOWN_WHEN[key];
  const v = w ? values[w.key] : undefined;
  return !w || v === undefined || v === null || v === "" || String(v) === w.value;
}
