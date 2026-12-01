/**
 * The shape every ERP area (sales, purchases+bank, books, inventory, people) exports, and the op type that
 * gives humans and agents the same surface. Shared by every area: change it additively.
 *
 * One mutation = one Op. The same Op runs from:
 *   - forms in the UI (server action runOp in ../actions.ts, via <OpForm op="..."> from ../ui),
 *   - the agent API: POST /api/w/<ws>/erp/ops/<op> with a JSON body (Bearer agent token),
 *   - agent tools (registry wraps selected ops).
 * Reads for agents: GET /api/w/<ws>/erp/<area read key>/...  (JSON).
 */
import type { ReactNode } from "react";
import type { AgentTool, EntityCard, EventSubscription, JobDefinition, ModuleContext, ModuleExport, PermissionKey } from "@one/contract";
import type { Input } from "./util.ts";

export interface OpResult {
  /** id of the record created/changed */
  id?: string;
  /** module-relative path to open next ("invoices/<id>"); the form navigates there */
  redirect?: string;
  /** short success message for the toast */
  message?: string;
  /** extra JSON for API callers */
  data?: unknown;
}

export interface Op {
  /** Checked before run (ctx.requirePermission). null = the op checks itself (own-record rules). */
  permission: PermissionKey | null;
  /** One line for API docs / agent tools. */
  description: string;
  /** Destructive ops need explicit confirmation in UI and agent tools. */
  destructive?: boolean;
  run(ctx: ModuleContext, input: Input): Promise<OpResult>;
}

export type PageArgs = { ctx: ModuleContext; rest: string[]; searchParams: Record<string, string | string[] | undefined> };
export type PageFn = (a: PageArgs) => ReactNode | Promise<ReactNode>;
export type ReadFn = (a: { ctx: ModuleContext; rest: string[]; query: URLSearchParams }) => Promise<unknown>;
export type RawApiFn = (req: Request, a: { ctx: ModuleContext; rest: string[] }) => Promise<Response>;

export interface Area {
  id: string;
  /** Pages keyed by module-relative route prefix ("invoices", "settings/tax"). Longest prefix wins; rest = remaining segments. */
  pages?: Record<string, PageFn>;
  /** Ops keyed by "<noun>.<verb>" ("invoice.issue"). Names are unique across areas. */
  ops?: Record<string, Op>;
  /** JSON reads keyed by route prefix ("invoices"). */
  reads?: Record<string, ReadFn>;
  /** Raw API handlers (downloads: CSV, PDF) keyed by route prefix ("export", "invoices-pdf"). */
  raw?: Record<string, RawApiFn>;
  /** Public pages /p/<ws>/erp/<prefix>/... (anonymous ctx; verify token then ctx.elevate). */
  publicPages?: Record<string, PageFn>;
  /** Public API /api/public/<ws>/erp/<prefix>/... */
  publicApi?: Record<string, RawApiFn>;
  jobs?: JobDefinition<any>[];
  consumes?: EventSubscription<any>[];
  tools?: AgentTool[];
  entities?: Record<string, (id: string, ctx: ModuleContext) => Promise<EntityCard | null>>;
  exports?: Record<string, ModuleExport<any>>;
  /** Small block on the workspace home / ERP overview (books area only). */
  overview?: PageFn;
  /**
   * Idempotent demo data for the seeded demo workspace (slug "demo"). Run order: inventory, sales, purchases,
   * people, books. Must skip when its data already exists. Runs as the Automations agent (system context).
   */
  demo?: (ctx: ModuleContext) => Promise<void>;
}

/** Longest-prefix route match over keys like "invoices", "settings/tax". */
export function matchRoute<T>(table: Record<string, T>, path: string[]): { fn: T; rest: string[] } | null {
  for (let k = Math.min(path.length, 4); k >= 0; k--) {
    const key = path.slice(0, k).join("/");
    const fn = table[key];
    if (fn) return { fn, rest: path.slice(k) };
  }
  return null;
}

/**
 * Wrap an op as an agent tool (input = the op's JSON body). Every op writes or sends, so every wrapped tool is
 * destructive: the agent loop stops and a person approves before it runs (an agent run can start from untrusted
 * text, e.g. a public form or an inbound email). Read-only tools are plain AgentTool objects, not opTool.
 */
export function opTool(name: string, op: Op, inputSchema: Record<string, unknown>, run: (ctx: ModuleContext, input: Input) => Promise<OpResult>): AgentTool {
  return {
    id: `erp.${name.replace(/\./g, "_")}`,
    description: op.description,
    inputSchema,
    permission: (op.permission ?? "erp.finance.view") as PermissionKey,
    destructive: true,
    run: async (input, ctx) => run(ctx, (input ?? {}) as Input),
  };
}
