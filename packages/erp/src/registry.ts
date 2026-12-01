/**
 * Composes the five ERP areas into one route/op table. Shared by every area: change it additively.
 * Areas own src/areas/<area>/**; names (pages, ops, reads) must be unique across areas.
 */
import type { ModuleContext } from "@one/contract";
import type { Area, Op, PageFn, RawApiFn, ReadFn } from "./server/area.ts";
import { UserError } from "./server/util.ts";
import { sales } from "./areas/sales/index.tsx";
import { purchases } from "./areas/purchases/index.tsx";
import { books } from "./areas/books/index.tsx";
import { inventory } from "./areas/inventory/index.tsx";
import { people } from "./areas/people/index.tsx";
import { shared } from "./areas/shared/index.tsx";
import { seedFlowsDemo } from "./flows/demo.ts";

const DEMO_ORDER = ["inventory", "sales", "purchases", "people", "books"];

/** Demo data for the seeded demo workspace. Idempotent per area; failures in one area don't stop the rest. */
export async function seedDemo(ctx: ModuleContext): Promise<string[]> {
  const done: string[] = [];
  for (const id of DEMO_ORDER) {
    const area = AREAS.find((a) => a.id === id);
    if (!area?.demo) continue;
    try {
      await area.demo(ctx);
      done.push(id);
    } catch (e) {
      console.error(`[erp demo ${id}]`, e);
    }
  }
  // Business health activity (moves over the last weeks); needs the areas' customers and people.
  try {
    if (await seedFlowsDemo(ctx)) done.push("activity");
  } catch (e) {
    console.error("[erp demo activity]", e);
  }
  return done;
}

const system: Area = {
  id: "system",
  ops: {
    "demo.seed": {
      permission: "erp.settings.manage",
      description: "Add demo data (customers, invoices, expenses, stock, people) to the demo workspace. Safe to run twice.",
      run: async (ctx) => {
        if (ctx.workspace.slug !== "demo") throw new UserError("Demo data can only be added to the demo workspace.");
        const done = await seedDemo(await ctx.elevate("demo seed requested by an admin").catch(() => ctx));
        return { message: done.length ? "Demo data added" : "Nothing to add", data: { areas: done } };
      },
    },
  },
};

export const AREAS: Area[] = [system, shared, books, sales, purchases, inventory, people];

function merge<T>(pick: (a: Area) => Record<string, T> | undefined, what: string): Record<string, T> {
  const out: Record<string, T> = {};
  for (const a of AREAS) {
    for (const [k, v] of Object.entries(pick(a) ?? {})) {
      if (k in out) throw new Error(`erp: duplicate ${what} "${k}" (area ${a.id})`);
      out[k] = v;
    }
  }
  return out;
}

export const PAGES: Record<string, PageFn> = merge((a) => a.pages, "page");
export const OPS: Record<string, Op> = merge((a) => a.ops, "op");
export const READS: Record<string, ReadFn> = merge((a) => a.reads, "read");
export const RAW: Record<string, RawApiFn> = merge((a) => a.raw, "raw api");
export const PUBLIC_PAGES: Record<string, PageFn> = merge((a) => a.publicPages, "public page");
export const PUBLIC_API: Record<string, RawApiFn> = merge((a) => a.publicApi, "public api");
export const ENTITIES = merge((a) => a.entities, "entity");
export const EXPORTS = merge((a) => a.exports, "export");
export const all = <T,>(pick: (a: Area) => T[] | undefined): T[] => AREAS.flatMap((a) => pick(a) ?? []);
