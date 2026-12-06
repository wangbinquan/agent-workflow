// RFC-660 (RFC-294 S17 batch 7) — the scheduled-task facts other contexts read and write: resource-catalog's delete
// checks (which schedules launch this agent / workflow / workgroup, inside the catalog transaction) and source-control's
// repository references, credential sealing and repository-group delete (on the handle its store holds — the store's
// transaction for the two writes). Integration owns `scheduled_tasks`; the statements moved here verbatim from
// `resource-catalog/infrastructure/{agent,workflow}PersistenceSemantics.ts`, `workgroupRepository.ts` and
// `source-control/infrastructure/repositoryWorkspace{Sql,}Store.ts` (SQL text, whitespace included, is unchanged).
// The rules stay with the callers: which payload key references what, and the message a disabled schedule carries.

import { rawRows } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { engineOf } from '@/platform/persistence/databaseTransaction'
import { eq, inArray, sql } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'

interface RawScheduleRow {
  readonly id: string
  readonly name: string
  readonly launch_payload: string
  readonly enabled: boolean
}

function scheduleOf(row: RawScheduleRow) {
  return {
    id: row.id,
    name: row.name,
    launchPayload: row.launch_payload,
    enabled: row.enabled,
  }
}

export function createScheduledTaskReferenceFacts(db: PersistenceDb) {
  return Object.freeze({
    /** Every schedule's launch target (id, name, kind, payload, owner), unfiltered and unordered. */
    async launchTargets() {
      const { scheduledTasks } = tablesOf(db)
      return await db
        .select({
          id: scheduledTasks.id,
          name: scheduledTasks.name,
          launchKind: scheduledTasks.launchKind,
          launchPayload: scheduledTasks.launchPayload,
          ownerUserId: scheduledTasks.ownerUserId,
        })
        .from(scheduledTasks)
    },
    /** Every schedule's launch payload. */
    async launchPayloads(): Promise<readonly string[]> {
      const { scheduledTasks } = tablesOf(db)
      const rows = await rawRows<{ launch_payload: string }>(
        db,
        sql`
      SELECT ${scheduledTasks.launchPayload} AS launch_payload FROM ${scheduledTasks}
    `,
      )
      return rows.map((row) => row.launch_payload)
    },
    /** Every schedule (id, name, payload, enabled) — the credential sealing snapshot's schedules. */
    async schedules() {
      const { scheduledTasks } = tablesOf(db)
      const rows = await rawRows<RawScheduleRow>(
        db,
        sql`
        SELECT ${scheduledTasks.id} AS id, ${scheduledTasks.name} AS name,
          ${scheduledTasks.launchPayload} AS launch_payload,
          ${scheduledTasks.enabled} AS enabled
        FROM ${scheduledTasks}
      `,
        { enabled: 'bool' },
      )
      return rows.map(scheduleOf)
    },
    /** The enabled schedules whose payload contains `needle` (case-insensitive LIKE; a candidate filter). */
    async enabledSchedulesContaining(needle: string) {
      const { scheduledTasks } = tablesOf(db)
      const engine = engineOf(db)
      const { pattern, escape } = engine.likeEscape(needle)
      const rows = await rawRows<RawScheduleRow>(
        db,
        sql`
        SELECT ${scheduledTasks.id} AS id, ${scheduledTasks.name} AS name,
          ${scheduledTasks.launchPayload} AS launch_payload,
          ${scheduledTasks.enabled} AS enabled
        FROM ${scheduledTasks}
        WHERE ${scheduledTasks.enabled} = ${true}
          AND ${engine.likeCaseInsensitive(scheduledTasks.launchPayload, pattern, escape)}
      `,
        { enabled: 'bool' },
      )
      return rows.map(scheduleOf)
    },
    /** Rewrites one schedule's launch payload. */
    async rewriteLaunchPayload(id: string, launchPayload: string): Promise<void> {
      const { scheduledTasks } = tablesOf(db)
      await db.update(scheduledTasks).set({ launchPayload }).where(eq(scheduledTasks.id, id))
    },
    /** Disables the given schedules, clears their next run and records why (no statement for an empty list). */
    async disable(ids: readonly string[], lastError: string): Promise<void> {
      if (ids.length === 0) return
      const { scheduledTasks } = tablesOf(db)
      await db
        .update(scheduledTasks)
        .set({ enabled: false, nextRunAt: null, lastError })
        .where(inArray(scheduledTasks.id, [...ids]))
    },
  })
}

export type ScheduledTaskReferenceFacts = ReturnType<typeof createScheduledTaskReferenceFacts>
