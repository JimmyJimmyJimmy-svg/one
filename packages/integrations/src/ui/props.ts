/**
 * Props every Integrations page receives from the router in src/index.tsx. Shared by every page: change it additively.
 * Pages are async server components: read through the service functions (src/server/service.ts) with ctx,
 * mutate from client components through useIntApi / ActionButton (src/ui/kit.tsx) and the routes in src/server/api.ts.
 */
import type { ModuleContext } from "@one/contract";

export interface IntPageProps {
  ctx: ModuleContext;
  /** App base path, e.g. /w/acme/integrations */
  base: string;
  /** Workspace slug for client API calls. */
  ws: string;
  /** Path segments after the page's own prefix (e.g. for connections/<id> -> [<id>]). */
  rest: string[];
  searchParams: Record<string, string | string[] | undefined>;
}
