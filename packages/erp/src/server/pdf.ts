/**
 * Tiny dependency-free PDF writer (A4, Helvetica, WinAnsi). Enough for invoices, credit notes, payslips and
 * purchase orders: text, lines, a filled band. Shared by every area: change it additively. Rendered inside the module.
 */

export interface PdfDoc {
  title: string;
  /** right-aligned under the title: number, dates */
  meta: { label: string; value: string }[];
  /** "From" block (business) and "To" block (party / person), each a few lines */
  from: string[];
  to: { heading: string; lines: string[] };
  table: { columns: { header: string; align?: "left" | "right"; width: number }[]; rows: string[][] };
  totals: { label: string; value: string; bold?: boolean }[];
  notes?: string[];
  footer?: string;
}

const W = 595.28, H = 841.89, M = 48;

function esc(s: string): string {
  // WinAnsi: keep printable Latin-1, replace the rest
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    const mapped = c === 0x2014 || c === 0x2013 ? "-" : c === 0x2019 || c === 0x2018 ? "'" : c === 0x201c || c === 0x201d ? '"' : c === 0x20ac ? "\x80" : c < 32 ? " " : c > 255 ? "?" : ch;
    out += mapped === "\\" || mapped === "(" || mapped === ")" ? `\\${mapped}` : mapped;
  }
  return out;
}

/** Approximate Helvetica width (avg 0.5 em; digits 0.556) for right alignment and wrapping. */
function textWidth(s: string, size: number): number {
  let w = 0;
  for (const ch of s) w += /[0-9]/.test(ch) ? 0.556 : /[il.,:;'|!]/.test(ch) ? 0.28 : /[mwMW@]/.test(ch) ? 0.83 : /[A-Z]/.test(ch) ? 0.66 : ch === " " ? 0.278 : 0.5;
  return w * size;
}

function wrap(s: string, size: number, width: number): string[] {
  const words = s.split(/\s+/);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (textWidth(next, size) > width && cur) {
      lines.push(cur);
      cur = w;
    } else cur = next;
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [""];
}

class Page {
  ops: string[] = [];
  text(x: number, y: number, s: string, size = 10, bold = false, align: "left" | "right" = "left") {
    const xx = align === "right" ? x - textWidth(s, size) : x;
    this.ops.push(`BT /${bold ? "F2" : "F1"} ${size} Tf ${xx.toFixed(2)} ${(H - y).toFixed(2)} Td (${esc(s)}) Tj ET`);
  }
  line(x1: number, y1: number, x2: number, y2: number, gray = 0.8) {
    this.ops.push(`${gray} G 0.6 w ${x1.toFixed(2)} ${(H - y1).toFixed(2)} m ${x2.toFixed(2)} ${(H - y2).toFixed(2)} l S`);
  }
  band(y: number, h: number, gray = 0.95) {
    this.ops.push(`${gray} g ${M} ${(H - y - h).toFixed(2)} ${(W - 2 * M).toFixed(2)} ${h.toFixed(2)} re f 0 g`);
  }
}

export function renderPdf(doc: PdfDoc): Uint8Array {
  const pages: Page[] = [];
  let pg = new Page();
  pages.push(pg);
  let y = M + 10;
  pg.text(M, y, doc.title, 20, true);
  let my = y - 6;
  for (const m of doc.meta) {
    pg.text(W - M - 110, my, m.label, 9, false, "right");
    pg.text(W - M, my, m.value, 9, true, "right");
    my += 13;
  }
  y = Math.max(y + 30, my + 10);
  const blockTop = y;
  doc.from.forEach((l, i) => pg.text(M, blockTop + i * 13, l, 9, i === 0));
  pg.text(W / 2, blockTop, doc.to.heading, 8, false);
  doc.to.lines.forEach((l, i) => pg.text(W / 2, blockTop + 13 + i * 13, l, 9, i === 0));
  y = blockTop + Math.max(doc.from.length, doc.to.lines.length + 1) * 13 + 24;

  const cols = doc.table.columns;
  const total = cols.reduce((a, c) => a + c.width, 0);
  const xs: number[] = [];
  let x = M;
  for (const c of cols) {
    xs.push(x);
    x += (c.width / total) * (W - 2 * M);
  }
  const colW = (i: number) => (cols[i]!.width / total) * (W - 2 * M);
  const header = () => {
    pg.band(y - 11, 18);
    cols.forEach((c, i) => pg.text(c.align === "right" ? xs[i]! + colW(i) - 6 : xs[i]! + 6, y + 2, c.header, 8, true, c.align === "right" ? "right" : "left"));
    y += 20;
  };
  header();
  for (const row of doc.table.rows) {
    const wrapped = row.map((cell, i) => (cols[i]!.align === "right" ? [cell] : wrap(cell, 9, colW(i) - 12)));
    const h = Math.max(...wrapped.map((w) => w.length)) * 12 + 4;
    if (y + h > H - M - 60) {
      pg = new Page();
      pages.push(pg);
      y = M + 10;
      header();
    }
    wrapped.forEach((lines, i) => lines.forEach((l, k) => pg.text(cols[i]!.align === "right" ? xs[i]! + colW(i) - 6 : xs[i]! + 6, y + k * 12, l, 9, false, cols[i]!.align === "right" ? "right" : "left")));
    y += h;
    pg.line(M, y - 8, W - M, y - 8, 0.9);
  }
  y += 6;
  for (const t of doc.totals) {
    if (y > H - M - 40) {
      pg = new Page();
      pages.push(pg);
      y = M + 10;
    }
    pg.text(W - M - 120, y, t.label, t.bold ? 11 : 9, t.bold ?? false, "right");
    pg.text(W - M, y, t.value, t.bold ? 11 : 9, t.bold ?? false, "right");
    y += t.bold ? 18 : 14;
  }
  if (doc.notes?.length) {
    y += 12;
    for (const para of doc.notes)
      for (const l of wrap(para, 9, W - 2 * M)) {
        if (y > H - M - 30) {
          pg = new Page();
          pages.push(pg);
          y = M + 10;
        }
        pg.text(M, y, l, 9);
        y += 12;
      }
  }
  pages.forEach((p, i) => {
    if (doc.footer) p.text(M, H - M + 10, doc.footer, 7);
    if (pages.length > 1) p.text(W - M, H - M + 10, `Page ${i + 1} of ${pages.length}`, 7, false, "right");
  });
  return assemble(pages);
}

function assemble(pages: Page[]): Uint8Array {
  const objs: string[] = [];
  const add = (s: string) => objs.push(s) ;
  add("<< /Type /Catalog /Pages 2 0 R >>");
  add(""); // pages, filled below
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>");
  const kids: number[] = [];
  for (const p of pages) {
    const content = p.ops.join("\n");
    add(`<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`);
    const contentId = objs.length;
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`);
    kids.push(objs.length);
  }
  objs[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  let out = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, "latin1"));
}

/** Response helper for PDF downloads. */
export function pdfResponse(bytes: Uint8Array, filename: string, inline = true): Response {
  return new Response(bytes as unknown as BodyInit, {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": `${inline ? "inline" : "attachment"}; filename="${filename.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
      "cache-control": "private, no-store",
    },
  });
}
