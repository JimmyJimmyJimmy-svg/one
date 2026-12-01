/**
 * SyncStore on one_integrations tables, for use inside ctx.db.tx (tenant bound by core: workspace_id defaults to
 * one.current_workspace_id() via explicit parameter; RLS enforces it). Values are always parameterised.
 */
import type { RecordRef, Sql } from "@one/contract";
import type { NeutralKind } from "../providers/types.ts";
import type { ConflictItem, LinkUpdate, RecordLink, StreamState } from "../sync/engine.ts";
import type { SyncStore } from "../sync/runner.ts";

type Tx = <T>(fn: (sql: Sql) => Promise<T>) => Promise<T>;

type ListUpdated = (ref: RecordRef, ids: string[]) => Promise<{ id: string; updatedAt: string }[]>;

export function dbStore(tx: Tx, connectionId: string, listUpdated?: ListUpdated): SyncStore {
  return {
    ...(listUpdated ? {
      async flagEditedBefore(ref: RecordRef, recordIds: string[]) {
        const ids = [...new Set(recordIds)].slice(0, 500);
        if (!ids.length) return;
        const links = await tx((sql) => sql<{ record_id: string; at: string }>`select record_id, updated_at as at from one_integrations.record_links
          where workspace_id = one.current_workspace_id() and connection_id = ${connectionId} and record_id = any(${ids}) and not edited_in_one`);
        if (!links.length) return;
        // Fail-soft: if the app cannot list them now, the sync still writes (disconnect then falls back to timestamps).
        let rows: { id: string; updatedAt: string }[] = [];
        try { rows = await listUpdated(ref, links.map((l) => l.record_id)); } catch { return; }
        const cur = new Map(rows.map((r) => [r.id, r.updatedAt]));
        const edited = links.filter((l) => { const u = cur.get(l.record_id); return !!u && new Date(u).getTime() > new Date(l.at).getTime() + 1000; }).map((l) => l.record_id);
        if (edited.length) await tx((sql) => sql`update one_integrations.record_links set edited_in_one = true
          where workspace_id = one.current_workspace_id() and connection_id = ${connectionId} and record_id = any(${edited})`);
      },
    } : {}),
    async links(kind: NeutralKind, externalIds: string[]) {
      if (externalIds.length === 0) return new Map();
      const rows = await tx((sql) => sql<{ external_id: string; record_id: string; last_values: Record<string, never>; values_hash: string }>`
        select external_id, record_id, last_values, values_hash from one_integrations.record_links
         where workspace_id = one.current_workspace_id() and connection_id = ${connectionId} and kind = ${kind} and external_id = any(${externalIds})`);
      return new Map<string, RecordLink>(rows.map((r) => [r.external_id, { recordId: r.record_id, lastValues: r.last_values, valuesHash: r.values_hash }]));
    },
    async saveLinks(kind: NeutralKind, recordRef: RecordRef, updates: LinkUpdate[], createdKeys: Set<string>) {
      if (updates.length === 0) return;
      await tx(async (sql) => {
        for (const u of updates) {
          // Link times use clock_timestamp(), the clock apps stamp their rows with (erp touch_updated_at), not the
          // transaction start: a long batch must not make our own write look like a later edit (B1 round 4).
          await sql`insert into one_integrations.record_links (workspace_id, connection_id, kind, external_id, record_ref, record_id, last_values, values_hash, created_by_source, first_seen_at, updated_at)
            values (one.current_workspace_id(), ${connectionId}, ${kind}, ${u.externalId}, ${recordRef}, ${u.recordId}, ${sql.json(u.lastValues)}, ${u.valuesHash}, ${createdKeys.has(u.externalId)}, clock_timestamp(), clock_timestamp())
            on conflict (workspace_id, connection_id, kind, external_id) do update
              set record_ref = excluded.record_ref, record_id = excluded.record_id, last_values = excluded.last_values,
                  values_hash = excluded.values_hash,
                  updated_at = case when ${u.wrote !== false} then clock_timestamp() else one_integrations.record_links.updated_at end`;
        }
      });
    },
    async touchLinks(recordIds: string[]) {
      if (recordIds.length === 0) return;
      await tx((sql) => sql`update one_integrations.record_links set updated_at = clock_timestamp()
        where workspace_id = one.current_workspace_id() and connection_id = ${connectionId} and record_id = any(${recordIds})`);
    },
    async saveConflicts(recordRef: RecordRef, items: ConflictItem[]) {
      if (items.length === 0) return;
      await tx(async (sql) => {
        for (const c of items) {
          // One open item per (record, field): a newer incoming value replaces the older open one.
          await sql`insert into one_integrations.conflicts (workspace_id, connection_id, record_ref, record_id, external_id, field, one_value, incoming_value)
            values (one.current_workspace_id(), ${connectionId}, ${recordRef}, ${c.recordId}, ${c.externalId}, ${c.field}, ${sql.json(c.one)}, ${sql.json(c.incoming)})
            on conflict (workspace_id, record_ref, record_id, field) where status = 'open'
            do update set incoming_value = excluded.incoming_value, one_value = excluded.one_value, created_at = now()`;
        }
      });
    },
  };
}

/** Persist a stream's engine state (+ the denormalised columns the scheduler and health page read). */
export async function saveStreamState(tx: Tx, streamId: string, s: StreamState): Promise<void> {
  await tx((sql) => sql`update one_integrations.streams
       set state = ${sql.json(s)}, status = ${s.status}, next_run_at = ${s.nextRunAt}, last_success_at = ${s.lastSuccessAt}, updated_at = now()
     where workspace_id = one.current_workspace_id() and id = ${streamId}`);
}
