import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import type { OneEvent } from "@one/contract";

/** v1.3.1: events published inside ctx.records.upsert carry the import/sync source (OneEvent.source). */
export const recordSource = new AsyncLocalStorage<NonNullable<OneEvent["source"]>>();
