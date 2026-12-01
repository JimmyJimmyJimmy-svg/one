import { Button, NotFoundState, PageHeader } from "@one/ui";
import { getImport, HttpError, importableTypes, P } from "../../server/service.ts";
import type { IntPageProps } from "../props.ts";
import { ImportFlow } from "./ImportFlow.tsx";

/** One import: match columns, check, import (or its result if it already ran). rest[0] = import id. */
export async function ImportPage({ ctx, base, ws, rest }: IntPageProps) {
  const id = rest[0] ?? "";
  const crumbs = [{ label: "Integrations", href: base }, { label: "Import and export", href: `${base}/import` }];
  // W6 U14 K5: cannot-open states use the shared not-found card (full page, its title is the one h1).
  const problem = (title: string, description: string) => (
    <NotFoundState icon="file-text" title={title} description={description}
      action={<Button href={`${base}/import`} icon="arrow-left">Back to import and export</Button>} />
  );
  if (!ctx.can(P.import)) return problem("You do not have access to import", "Ask an admin to give you access to import records from files.");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return problem("This import no longer exists", "Start a new import from a file.");

  let session: Awaited<ReturnType<typeof getImport>>;
  try {
    session = await getImport(ctx, id);
  } catch (e) {
    if (e instanceof HttpError && (e.status === 404 || e.status === 403 || e.status === 400)) return problem("This import cannot be opened", e.message);
    throw e;
  }
  const type = (await importableTypes(ctx, "import")).find((t) => t.ref === session.recordRef);
  if (!type) return problem("This import cannot be opened", "You can no longer import this kind of record. Ask an admin for access.");

  return (
    <div className="w-full">
      <PageHeader title={`Import ${type.pluralLabel.toLowerCase()}`} description={session.fileName}
        breadcrumbs={[...crumbs, { label: session.fileName }]} />
      <ImportFlow key={`${session.status}:${session.result ? "r" : "-"}`} ws={ws} base={base}
        type={{ label: type.label, pluralLabel: type.pluralLabel, fields: type.fields, importOptions: type.importOptions }}
        initial={session} />
    </div>
  );
}
