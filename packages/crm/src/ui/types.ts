import type { ModuleContext } from "@one/contract";
/** Every CRM page receives this (FROZEN for the wave). `path` is the module-relative path split on "/". */
export interface PageProps {
  ctx: ModuleContext;
  path: string[];
  searchParams: Record<string, string | string[] | undefined>;
}
export const sp = (p: PageProps, k: string): string | undefined => { const v = p.searchParams[k]; return Array.isArray(v) ? v[0] : v; };
