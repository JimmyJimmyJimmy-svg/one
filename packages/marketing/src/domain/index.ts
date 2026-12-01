/**
 * @one/marketing domain core: pure logic with no database, UI or core imports.
 * The data layer, server actions, job handlers and public routes are thin adapters over these functions.
 */
export * from "./text.ts";
export * from "./segments.ts";
export * from "./consent.ts";
export * from "./sequences.ts";
export * from "./blocks.ts";
export * from "./render.ts";
export * from "./analytics.ts";
export * from "./plan.ts";
export * from "./forms.ts";
export * from "./sites.ts";
export * from "./calendar.ts";
