/** Paste-CSV import for the audience: pure parsing, no database. Columns: email, name, tags. */
import { normalizeEmail } from "../../domain/text.ts";

export const MAX_IMPORT_ROWS = 5000;

/** RFC 4180-ish parser: commas, double-quote escaping, CRLF/LF. Returns rows of cells. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell.trim() === "") { quoted = true; cell = ""; continue; }
    if (ch === ",") { row.push(cell); cell = ""; continue; }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      continue;
    }
    cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

/** Tags inside one cell: separated by ; or | (commas also work when the cell is quoted). */
export function splitTags(cell: string | undefined): string[] {
  if (!cell) return [];
  const out = new Set<string>();
  for (const t of cell.split(/[;|,]/)) {
    const v = t.trim().slice(0, 40);
    if (v) out.add(v);
  }
  return [...out].slice(0, 20);
}

export interface ImportRow { line: number; email: string; name: string | null; tags: string[] }
export interface ImportParse { rows: ImportRow[]; errors: Array<{ line: number; message: string }> }

/**
 * Turn pasted text into import rows. A header row is optional: when the first row has an "email" cell its
 * column positions are used; otherwise columns are email, name, tags. Duplicate emails keep the first row.
 */
export function parseImport(text: string): ImportParse {
  const table = parseCsv(String(text ?? ""));
  const errors: ImportParse["errors"] = [];
  const rows: ImportRow[] = [];
  if (table.length === 0) return { rows, errors: [{ line: 0, message: "Paste at least one row: email, name, tags." }] };
  let col = { email: 0, name: 1, tags: 2 };
  let start = 0;
  const head = table[0]!.map((c) => c.trim().toLowerCase());
  if (head.includes("email") || head.includes("e-mail")) {
    const at = (names: string[]) => head.findIndex((h) => names.includes(h));
    col = { email: at(["email", "e-mail"]), name: at(["name", "full name", "full_name"]), tags: at(["tags", "tag"]) };
    start = 1;
  }
  const seen = new Set<string>();
  for (let i = start; i < table.length; i++) {
    const r = table[i]!;
    const line = i + 1;
    if (rows.length >= MAX_IMPORT_ROWS) {
      errors.push({ line, message: `Only the first ${MAX_IMPORT_ROWS} rows are imported at a time.` });
      break;
    }
    const email = normalizeEmail(r[col.email]);
    if (!email) {
      errors.push({ line, message: `"${(r[col.email] ?? "").trim().slice(0, 80)}" is not an email address.` });
      continue;
    }
    if (seen.has(email)) continue;
    seen.add(email);
    const name = col.name >= 0 ? (r[col.name] ?? "").trim().slice(0, 200) || null : null;
    rows.push({ line, email, name, tags: col.tags >= 0 ? splitTags(r[col.tags]) : [] });
  }
  return { rows, errors };
}
