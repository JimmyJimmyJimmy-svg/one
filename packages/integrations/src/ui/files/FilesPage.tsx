import { Badge, EmptyState, PageHeader } from "@one/ui";
import Link from "next/link";
import { importableTypes, P, recentImports } from "../../server/service.ts";
import { downloadable, pickerName, placeLabel } from "../../names.ts";
import { ago } from "../format.ts";
import type { IntPageProps } from "../props.ts";
import { ExportForm, ImportForm, type TypeOption } from "./FilesClient.tsx";
import { countsLine, importStatus } from "./words.ts";

/** Import and export landing: upload a CSV / Excel file, see recent imports, download records as a spreadsheet. */
export async function FilesPage({ ctx, base, ws }: IntPageProps) {
  const canImport = ctx.can(P.import);
  const canExport = ctx.can(P.export);
  const header = (
    <PageHeader title="Import and export" description="Bring records in from a CSV or Excel file, or download them as a spreadsheet."
      breadcrumbs={[{ label: "Integrations", href: base }, { label: "Import and export" }]} />
  );
  if (!canImport && !canExport) {
    return (
      <div className="w-full">
        {header}
        <EmptyState icon="lock" title="You do not have access to import or export" description="Ask an admin to give you access." />
      </div>
    );
  }
  const [importTypes, exportTypes, recent] = await Promise.all([
    canImport ? importableTypes(ctx, "import") : Promise.resolve([]),
    canExport ? importableTypes(ctx, "export") : Promise.resolve([]),
    canImport ? recentImports(ctx) : Promise.resolve([]),
  ]);
  // Names as the sidebar shows them ("CRM: People", "CRM > People"), from names.ts.
  const opt = (t: { ref: string; label: string; pluralLabel: string; app: string }): TypeOption => ({ ref: t.ref, label: pickerName(t.ref, t.pluralLabel), app: t.app });
  // crm 13:26Z (m12): export of CRM people/companies/deals is admin-only on purpose (data leaving One); say so plainly.
  const exportRefs = new Set(exportTypes.map((t) => t.ref));
  // Check B4 n23: only lists an admin could download are named (History is never downloaded, so it is no admin
  // restriction), and an admin is not told about a restriction that does not apply to them.
  const importOnly = ctx.can(P.manage) ? [] : importTypes.filter((t) => !exportRefs.has(t.ref) && downloadable(t.ref)).map((t) => placeLabel(t.ref, t.pluralLabel));
  const importOnlyNote = importOnly.length ? `Only an admin can download ${importOnly.length > 2 ? `${importOnly.slice(0, 2).join(", ")} and others` : importOnly.join(" and ")}.` : null;
  const placeOf = new Map([...importTypes, ...exportTypes].map((t) => [t.ref, placeLabel(t.ref, t.pluralLabel)]));

  return (
    <div className="flex w-full flex-col gap-3.5 @lg/main:gap-6">
      {header}

      {/* W6 U14 I3: import and download side by side once main is wide (>= 1120 px), so the forms use the width. */}
      <div className="flex flex-col gap-3.5 @lg/main:gap-6 @xl/main:flex-row">
      {canImport ? (
        <section aria-labelledby="files-import" className="flex min-w-0 flex-1 flex-col gap-3">
          <h2 id="files-import" className="px-1 font-display text-xl font-medium text-fg">Import from a file</h2>
          <div className="rounded-lg bg-surface p-6 shadow-card max-lg:p-5 @xl/main:flex-1">
            {importTypes.length === 0 ? (
              <p className="text-sm text-muted">There is nothing you can import yet. Turn on an app such as CRM, or ask an admin for access.</p>
            ) : (
              <ImportForm ws={ws} base={base} types={importTypes.map(opt)} />
            )}
          </div>
          {importOnlyNote && !canExport ? <p className="px-1 text-sm text-muted">{importOnlyNote}</p> : null}

        </section>
      ) : null}

      {canExport ? (
        <section aria-labelledby="files-export" className="flex min-w-0 flex-1 flex-col gap-3">
          <h2 id="files-export" className="px-1 font-display text-xl font-medium text-fg">Download as a spreadsheet</h2>
          <div className="rounded-lg bg-surface p-6 shadow-card max-lg:p-5 @xl/main:flex-1">
            {exportTypes.length === 0 ? (
              <p className="text-sm text-muted">There is nothing you can download yet.</p>
            ) : (
              <ExportForm ws={ws} types={exportTypes.map(opt)} />
            )}
          </div>
          {importOnlyNote ? <p className="px-1 text-sm text-muted">{importOnlyNote}</p> : null}
        </section>
      ) : null}

      </div>

      {canImport ? (
        <section aria-labelledby="files-recent" className="flex flex-col gap-3">
          <h2 id="files-recent" className="px-1 font-display text-xl font-medium text-fg">Recent imports</h2>
          <div className="rounded-lg bg-surface p-1.5 shadow-card">
            {recent.length === 0 ? (
              <p className="px-4 py-8 text-center text-sm text-muted">No imports yet. Your imports will show here.</p>
            ) : (
              <ul className="divide-y divide-border">
                {recent.map((r) => {
                  const s = importStatus(r.status);
                  const line = countsLine(r.counts);
                  return (
                    <li key={r.id}>
                      {/* Check B4 N2: at phone width the status goes under the name (long "Waiting at ..." pills squeezed it). */}
                      <Link href={`${base}/import/${r.id}`} className="flex min-h-14 flex-col items-start gap-1.5 rounded-md px-4 py-3 hover:bg-subtle focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent @sm/main:flex-row @sm/main:items-center @sm/main:gap-3">
                        <div className="w-full min-w-0 @sm/main:w-auto @sm/main:flex-1">
                          <p className="truncate text-sm font-semibold text-fg">{r.fileName}</p>
                          <p className="mt-0.5 text-[13px] text-muted">
                            {placeOf.get(r.recordRef) ?? "Records"} · {ago(r.createdAt)}{line ? ` · ${line}` : ""}
                          </p>
                        </div>
                        <span className="max-w-full shrink-0"><Badge tone={s.tone}>{s.label}</Badge></span>
                        <span className="sr-only">Open</span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>
      ) : null}
    </div>
  );
}
