// RFC-633 §4–§7 — the projection's tables, written by one writer per unit at a time.
//
// - Marks are upserts that only ever move `dirty_seq` forward (design §5.1).
// - A claim takes units under a lease; PostgreSQL skips rows another slice holds.
// - A write takes the unit rows' locks first in canonical ascending `unit_id` order (design §4
//   step 4, §7.2, §12), so a deletion or archive mark written first can never be undone by a
//   projection that read the task earlier, and concurrent writers never AB/BA deadlock on
//   PostgreSQL `READ COMMITTED`.
// - Only rows that changed are written (design §3.7); the mark is cleared by compare-and-set on
//   the sequence the claim saw, so a change made while the unit was projected is never lost.

import type { ApplicationWork } from '@/platform/contracts/applicationWork'
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm'
import { insertInBatches, lastPerKey } from '@/platform/persistence/batchInsert'
import {
  databaseSessionFor,
  engineOf,
  queueAfterCommit,
} from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { rawRows } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { diffFactRows, diffViewers, stableJson } from '../../domain/projection/rowDiff'
import {
  factIdentity,
  type ProjectedDefinitionRow,
  type ProjectedFactRow,
  type ProjectedUnitRow,
  type ProjectedViewerRow,
} from '../../domain/projection/rows'
import {
  PROJECTION_LIVE_REASONS,
  PROJECTION_MARK_PRIORITY,
  PROJECTION_MARK_REASONS,
  type ProjectionHostState,
  type ProjectionMarkReason,
  type ProjectionRowState,
} from '../../domain/projection/vocabulary'
import {
  scopesOfUnit,
  type ArchiveReadinessRow,
  type ClaimedUnit,
  type ExistingProjection,
  type ProjectionStore,
  type ProjectionWriteResult,
  type UnitMark,
} from '../../application/projection/ports'

/** Ids bound in one statement. */
const ID_BATCH = 500
/** A failing unit is retried this many times before it is marked failed (design §4 step 7). */
export const PROJECTION_FAILURE_LIMIT = 5
/** A unit that failed waits this long, times its failures so far, before it is claimed again. */
export const PROJECTION_FAILURE_BACKOFF_MS = 5_000
const VERSIONS_KEY = 'versions'

const chunk = <T>(items: readonly T[], size = ID_BATCH): T[][] => {
  const out: T[][] = []
  for (let index = 0; index < items.length; index += size)
    out.push(items.slice(index, index + size))
  return out
}

const sortIds = (items: Iterable<string>): string[] =>
  [...new Set(items)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

const num = (value: unknown): number => (value === null || value === undefined ? 0 : Number(value))
const numOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value)

const parseJson = (value: unknown): unknown => {
  if (typeof value !== 'string') return value ?? null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

/** `PROJECTION_MARK_PRIORITY` of a reason column, as SQL. */
function priorityOf(column: SQL): SQL {
  const cases = PROJECTION_MARK_REASONS.map(
    (reason) =>
      sql`WHEN ${sql.raw(`'${reason}'`)} THEN ${sql.raw(String(PROJECTION_MARK_PRIORITY[reason]))}`,
  )
  return sql`(CASE ${column} ${sql.join(cases, sql.raw(' '))} ELSE 9 END)`
}

/** A fact row as the table stores it: JSON as stable text. */
function storedFact(row: ProjectedFactRow): Record<string, unknown> {
  const { jExtra, kVariant, ...rest } = row
  return {
    ...rest,
    kVariant: kVariant ?? '',
    jExtra: jExtra === undefined || jExtra === null ? null : stableJson(jExtra),
  }
}

/** A fact row as read: JSON parsed, nulls kept, so it compares with a freshly built one. */
function readFact(row: Record<string, unknown>): ProjectedFactRow {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue
    out[key] = key === 'jExtra' ? parseJson(value) : value
  }
  return out as unknown as ProjectedFactRow
}

/** The unit columns a projection writes (everything but the mark and the projection state). */
function unitColumns(row: ProjectedUnitRow): Record<string, unknown> {
  const { typeJson, ...rest } = row
  return {
    ...rest,
    typeJson: typeJson === null || typeJson === undefined ? null : stableJson(typeJson),
  }
}

function readUnit(row: Record<string, unknown>): ProjectedUnitRow {
  return {
    ...(row as unknown as ProjectedUnitRow),
    typeJson: parseJson(row.typeJson),
  }
}

export function createProjectionStore(
  db: PersistenceDb,
  options: {
    /** Told of what fails after its transaction has committed (nobody is left to throw to). */
    readonly report?: (error: unknown) => void
    /**
     * RFC-713: the daemon application's work admission — an archive's version bump (after its transaction committed)
     * runs as its detached work, so a provider switch's freeze drains it; refused while closed it is skipped (open
     * pages learn of the archive with the scope's next change). Absent (the maintenance Worker's store, the read
     * Workers'): the bump runs as before — that realm is stopped by its own handle.
     */
    readonly afterCommitWork?: ApplicationWork
  } = {},
): ProjectionStore {
  const session = () => databaseSessionFor(db)
  const report = options.report ?? (() => {})
  const afterCommitWork = options.afterCommitWork

  async function markWith(handle: PersistenceTx, marks: readonly UnitMark[], now: number) {
    if (marks.length === 0) return
    // One row per unit per statement: the most urgent reason of the batch.
    const byUnit = new Map<string, UnitMark>()
    for (const mark of marks) {
      const previous = byUnit.get(mark.unitId)
      if (
        previous === undefined ||
        PROJECTION_MARK_PRIORITY[mark.reason] < PROJECTION_MARK_PRIORITY[previous.reason]
      )
        byUnit.set(mark.unitId, mark)
    }
    const t = tablesOf(handle)
    const u = t.observationUnits
    const rows = [...byUnit.values()]
      .sort((a, b) => (a.unitId < b.unitId ? -1 : a.unitId > b.unitId ? 1 : 0))
      .map((mark) => ({
        unitId: mark.unitId,
        rowState: 'placeholder' as const,
        unitKind: mark.unitKind,
        dirtySeq: 1,
        projectedSeq: 0,
        dirtyFirstAt: now,
        dirtyReason: mark.reason,
        updatedAt: now,
      }))
    const excluded = (name: string) => sql`excluded.${sql.identifier(name)}`
    await insertInBatches(handle, u, rows, (batch) =>
      handle
        .insert(u)
        .values([...batch])
        .onConflictDoUpdate({
          target: u.unitId,
          set: {
            dirtySeq: sql`${u.dirtySeq} + 1`,
            dirtyFirstAt: sql`COALESCE(${u.dirtyFirstAt}, ${excluded('dirty_first_at')})`,
            dirtyReason: sql`CASE WHEN ${u.dirtySeq} = ${u.projectedSeq} THEN ${excluded('dirty_reason')}
              WHEN ${priorityOf(excluded('dirty_reason'))} < ${priorityOf(sql`${u.dirtyReason}`)} THEN ${excluded('dirty_reason')}
              ELSE ${u.dirtyReason} END`,
            updatedAt: now,
          },
        }),
    )
  }

  async function readExisting(
    handle: PersistenceDb | PersistenceTx,
    unitIds: readonly string[],
  ): Promise<Map<string, ExistingProjection>> {
    const t = tablesOf(handle)
    const out = new Map<string, ExistingProjection>()
    for (const ids of chunk(unitIds)) {
      const [units, facts, viewers] = await Promise.all([
        handle.select().from(t.observationUnits).where(inArray(t.observationUnits.unitId, ids)),
        handle
          .select()
          .from(t.observationUnitFacts)
          .where(inArray(t.observationUnitFacts.unitId, ids)),
        handle
          .select()
          .from(t.observationUnitViewers)
          .where(inArray(t.observationUnitViewers.unitId, ids)),
      ])
      const factsOf = new Map<string, ProjectedFactRow[]>()
      for (const row of facts as Record<string, unknown>[]) {
        const fact = readFact(row)
        const list = factsOf.get(fact.unitId)
        if (list) list.push(fact)
        else factsOf.set(fact.unitId, [fact])
      }
      const viewersOf = new Map<string, ProjectedViewerRow[]>()
      for (const row of viewers as ProjectedViewerRow[]) {
        const list = viewersOf.get(row.unitId)
        if (list) list.push(row)
        else viewersOf.set(row.unitId, [row])
      }
      const unitOf = new Map(
        (units as Record<string, unknown>[]).map((row) => [String(row.unitId), readUnit(row)]),
      )
      for (const id of ids) {
        const unitFacts = factsOf.get(id) ?? []
        const hosts = new Map<string, ProjectionHostState>()
        for (const fact of unitFacts)
          if (fact.kind === 'host-ref' && fact.kRef !== undefined && fact.kRef !== null)
            hosts.set(fact.kRef, (fact.kStatus ?? 'present') as ProjectionHostState)
        out.set(id, {
          unit: unitOf.get(id) ?? null,
          facts: unitFacts,
          viewers: viewersOf.get(id) ?? [],
          hosts,
        })
      }
    }
    return out
  }

  /** Clear the mark the claim saw; a later mark keeps the unit waiting (design §4 step 4). */
  function clearMark(claimed: ClaimedUnit, now: number): Record<string, unknown> {
    const t = tablesOf(db)
    const u = t.observationUnits
    const seq = claimed.claimedSeq
    const carryAt = claimed.claimedAt ?? now
    return {
      projectedSeq: seq,
      dirtyFirstAt: sql`CASE WHEN ${u.dirtySeq} = ${seq} THEN NULL ELSE ${carryAt} END`,
      dirtyReason: sql`CASE WHEN ${u.dirtySeq} = ${seq} THEN NULL ELSE ${u.dirtyReason} END`,
      claimedBy: null,
      claimedUntil: null,
      updatedAt: now,
    }
  }

  async function writeFacts(
    tx: PersistenceTx,
    unitId: string,
    next: readonly ProjectedFactRow[],
    existing: readonly ProjectedFactRow[],
    keepSourceTasks: ReadonlySet<string>,
    projectedUnitStatus: ProjectedUnitRow['status'],
    batchInserts?: Record<string, unknown>[],
  ): Promise<boolean> {
    const t = tablesOf(tx)
    const f = t.observationUnitFacts
    if (existing.length === 0) {
      const seen = new Set<string>()
      for (const row of next) {
        const identity = factIdentity(row)
        if (seen.has(identity))
          throw new Error(`duplicate projection row ${row.kind}/${row.rowKey}`)
        seen.add(identity)
      }
      const inserts = next.map(storedFact)
      if (batchInserts !== undefined) batchInserts.push(...inserts)
      else await insertInBatches(tx, f, inserts, (batch) => tx.insert(f).values(batch as never))
      return inserts.length > 0
    }
    // Rows of a case's archived host tasks stay as they are: nothing can rebuild them (§7.3).
    const kept = existing.filter(
      (row) =>
        (row.kSourceTask !== undefined &&
          row.kSourceTask !== null &&
          keepSourceTasks.has(row.kSourceTask)) ||
        // A host reference that is archived or deleted keeps its state.
        (row.kind === 'host-ref' && row.kStatus !== undefined && row.kStatus !== 'present'),
    )
    const keptIds = new Set(kept.map(factIdentity))
    const diffable = existing.filter((row) => !keptIds.has(factIdentity(row)))
    const wanted = next.filter((row) => !keptIds.has(factIdentity(row)))
    const diff = diffFactRows(diffable, wanted)
    const replaced = [...diff.update, ...diff.remove]
    // Rows are deleted by their identity: kind, variant, row key.
    const byKind = new Map<string, { kind: string; variant: string; keys: string[] }>()
    for (const row of replaced) {
      const variant = row.kVariant ?? ''
      const group = `${row.kind}\u0000${variant}`
      const entry = byKind.get(group)
      if (entry) entry.keys.push(row.rowKey)
      else byKind.set(group, { kind: row.kind, variant, keys: [row.rowKey] })
    }
    for (const { kind, variant, keys } of byKind.values()) {
      for (const part of chunk(keys)) {
        await tx
          .delete(f)
          .where(
            and(
              eq(f.unitId, unitId),
              eq(f.kind, kind as ProjectedFactRow['kind']),
              eq(f.kVariant, variant),
              inArray(f.rowKey, part),
            ),
          )
      }
    }
    const inserts = [...diff.insert, ...diff.update].map(storedFact)
    if (batchInserts !== undefined) batchInserts.push(...inserts)
    else await insertInBatches(tx, f, inserts, (batch) => tx.insert(f).values(batch as never))
    // Keep mirrored `unit_status` on preserved archived-host rows in sync with the unit row so
    // `directFacts` queries (which omit `JOIN observation_units`) never read stale status.
    if (
      projectedUnitStatus !== null &&
      kept.some((row) => row.unitStatus !== projectedUnitStatus)
    ) {
      await tx
        .update(f)
        .set({ unitStatus: projectedUnitStatus })
        .where(and(eq(f.unitId, unitId), sql`${f.unitStatus} <> ${projectedUnitStatus}`))
    }
    return inserts.length > 0 || diff.remove.length > 0
  }

  async function writeViewers(
    tx: PersistenceTx,
    unitId: string,
    next: readonly ProjectedViewerRow[],
    existing: readonly ProjectedViewerRow[],
    batchInserts?: ProjectedViewerRow[],
  ): Promise<boolean> {
    const t = tablesOf(tx)
    const v = t.observationUnitViewers
    if (existing.length === 0) {
      if (batchInserts !== undefined) batchInserts.push(...next)
      else await insertInBatches(tx, v, next, (batch) => tx.insert(v).values([...batch]))
      return next.length > 0
    }
    const diff = diffViewers(existing, next)
    for (const row of diff.remove) {
      await tx
        .delete(v)
        .where(and(eq(v.unitId, unitId), eq(v.userId, row.userId), eq(v.role, row.role)))
    }
    if (batchInserts !== undefined) batchInserts.push(...diff.insert)
    else await insertInBatches(tx, v, diff.insert, (batch) => tx.insert(v).values([...batch]))
    return diff.insert.length > 0 || diff.remove.length > 0
  }

  async function writeDefinitions(
    tx: PersistenceTx,
    rows: readonly ProjectedDefinitionRow[],
    now: number,
  ): Promise<void> {
    if (rows.length === 0) return
    // Deduplicate by primary key BEFORE calling `stableJson` so large batches sharing a small
    // set of workflow/employee definitions serialize each catalog once, then sort canonically
    // so concurrent PostgreSQL drain workers acquire row locks in identical order.
    const uniqueRows = new Map<string, ProjectedDefinitionRow>()
    for (const row of rows) {
      const key = `${row.subjectKind}\u0000${row.subjectId}\u0000${row.revision}`
      uniqueRows.set(key, row)
    }
    const sorted = [...uniqueRows.values()]
      .sort((a, b) => {
        if (a.subjectKind !== b.subjectKind) return a.subjectKind < b.subjectKind ? -1 : 1
        if (a.subjectId !== b.subjectId) return a.subjectId < b.subjectId ? -1 : 1
        return a.revision - b.revision
      })
      .map((row) => ({ row, json: stableJson(row.catalog) }))
    const t = tablesOf(tx)
    const d = t.observationDefinitions
    const existingJson = new Map<string, string>()
    for (const part of chunk(sorted, 200)) {
      const found = await tx
        .select({
          subjectKind: d.subjectKind,
          subjectId: d.subjectId,
          revision: d.revision,
          catalogJson: d.catalogJson,
        })
        .from(d)
        .where(
          sql.join(
            part.map(
              ({ row }) =>
                sql`(${d.subjectKind} = ${row.subjectKind} AND ${d.subjectId} = ${row.subjectId} AND ${d.revision} = ${row.revision})`,
            ),
            sql.raw(' OR '),
          ),
        )
      for (const row of found) {
        existingJson.set(
          `${row.subjectKind}\u0000${row.subjectId}\u0000${Number(row.revision)}`,
          row.catalogJson,
        )
      }
    }
    for (const { row, json } of sorted) {
      const key = `${row.subjectKind}\u0000${row.subjectId}\u0000${row.revision}`
      if (existingJson.get(key) === json) continue
      await tx
        .insert(d)
        .values({
          subjectKind: row.subjectKind,
          subjectId: row.subjectId,
          revision: row.revision,
          catalogJson: json,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [d.subjectKind, d.subjectId, d.revision],
          set: { catalogJson: json, updatedAt: now },
        })
    }
  }

  async function bumpVersionsInTx(
    tx: PersistenceTx,
    scopes: ReadonlySet<string>,
    now: number,
  ): Promise<Map<string, number>> {
    if (scopes.size === 0) return new Map()
    const t = tablesOf(tx)
    const s = t.observationProjectionState
    // One row holds every version; it is locked while it is moved (PG: FOR UPDATE).
    await tx
      .insert(s)
      .values({ key: VERSIONS_KEY, valueJson: '{}', updatedAt: now })
      .onConflictDoNothing()
    await engineOf(tx).lockAggregateRoot(tx, s, s.key, VERSIONS_KEY)
    const [row] = await tx.select({ value: s.valueJson }).from(s).where(eq(s.key, VERSIONS_KEY))
    const versions = (parseJson(row?.value) ?? {}) as Record<string, number>
    const moved = new Map<string, number>()
    for (const scope of scopes) {
      const next = (versions[scope] ?? 0) + 1
      versions[scope] = next
      moved.set(scope, next)
    }
    await tx
      .update(s)
      .set({ valueJson: stableJson(versions), updatedAt: now })
      .where(eq(s.key, VERSIONS_KEY))
    return moved
  }

  /**
   * Design §7.1: delete `observation_definitions` rows no remaining projected unit references,
   * probing one definition at a time via indexed `LIMIT 1` lookups (O(1) memory — never loads
   * `observation_units` into JS).
   */
  async function purgeUnusedDefinitionsInTx(tx: PersistenceTx): Promise<number> {
    const tt = tablesOf(tx)
    const defs = await tx
      .select({
        subjectKind: tt.observationDefinitions.subjectKind,
        subjectId: tt.observationDefinitions.subjectId,
        revision: tt.observationDefinitions.revision,
      })
      .from(tt.observationDefinitions)
    if (defs.length === 0) return 0
    let removed = 0
    for (const def of defs) {
      const rev = Number(def.revision)
      let referenced = false
      if (def.subjectKind === 'workflow') {
        // Uses `observation_units_revision_idx` (type, capability, subject_revision) WHERE row_state = 'projected'.
        const revClause =
          rev === 0
            ? sql`(o.subject_revision = 0 OR o.subject_revision IS NULL)`
            : sql`o.subject_revision = ${rev}`
        const hit = (await Promise.resolve(
          rawRows(
            tx,
            sql`SELECT 1 AS x FROM ${tt.observationUnits} o
              WHERE o.row_state = 'projected' AND o.type = 'workflow'
                AND o.capability = ${def.subjectId} AND o.subject_id = ${def.subjectId}
                AND ${revClause}
              LIMIT 1`,
          ),
        )) as Record<string, unknown>[]
        referenced = hit.length > 0
        if (!referenced && rev === 0) {
          // Orphan workflow unit whose `subject_id IS NULL` uses `unit_id` as its definition key.
          const orphanHit = (await Promise.resolve(
            rawRows(
              tx,
              sql`SELECT 1 AS x FROM ${tt.observationUnits} o
                WHERE o.unit_id = ${def.subjectId} AND o.row_state = 'projected'
                  AND o.type = 'workflow' AND o.subject_id IS NULL
                LIMIT 1`,
            ),
          )) as Record<string, unknown>[]
          referenced = orphanHit.length > 0
        }
      } else {
        // Bounded keyset pagination over `o.unit_id` (O(1) memory) so active digital-employee
        // definitions stop on the first batch while case-sensitive JSON verification stays exact.
        const engine = engineOf(tx)
        const idLike = engine.likeEscape(`"typeId":${JSON.stringify(def.subjectId)}`)
        const revCommaLike = engine.likeEscape(`"typeRevision":${rev},`)
        const revEndLike = engine.likeEscape(`"typeRevision":${rev}}`)
        const PAGE_SIZE = 100
        let afterId: string | null = null
        for (;;) {
          const cursorClause = afterId === null ? sql`` : sql`AND o.unit_id > ${afterId}`
          const candidates = (await Promise.resolve(
            rawRows(
              tx,
              sql`SELECT o.unit_id AS unit_id, o.type_json AS type_json FROM ${tt.observationUnits} o
                WHERE o.row_state = 'projected' AND o.type = 'digital-employee'
                  AND ${engine.likeCaseInsensitive(sql`o.type_json`, idLike.pattern, idLike.escape)}
                  AND (${engine.likeCaseInsensitive(sql`o.type_json`, revCommaLike.pattern, revCommaLike.escape)}
                    OR ${engine.likeCaseInsensitive(sql`o.type_json`, revEndLike.pattern, revEndLike.escape)})
                  ${cursorClause}
                ORDER BY o.unit_id ASC
                LIMIT ${PAGE_SIZE}`,
            ),
          )) as { unit_id?: unknown; type_json?: unknown }[]
          if (
            candidates.some((row) => {
              const parsed = parseJson(row.type_json) as {
                readonly typeId?: unknown
                readonly typeRevision?: unknown
              } | null
              return (
                parsed !== null &&
                typeof parsed === 'object' &&
                parsed.typeId === def.subjectId &&
                Number(parsed.typeRevision) === rev
              )
            })
          ) {
            referenced = true
            break
          }
          if (candidates.length < PAGE_SIZE) break
          afterId = String(candidates[candidates.length - 1]!.unit_id ?? '')
        }
      }
      if (referenced) continue
      await tx
        .delete(tt.observationDefinitions)
        .where(
          and(
            eq(tt.observationDefinitions.subjectKind, def.subjectKind),
            eq(tt.observationDefinitions.subjectId, def.subjectId),
            eq(tt.observationDefinitions.revision, def.revision),
          ),
        )
      removed++
    }
    return removed
  }

  return {
    async mark(marks, now, tx) {
      if (tx !== undefined) await markWith(tx, marks, now)
      else await session().transaction((inner) => markWith(inner, marks, now))
    },

    async claim(input) {
      return await session().transaction(async (tx) => {
        const t = tablesOf(tx)
        const engine = engineOf(tx)
        const claimed: ClaimedUnit[] = []
        const take = async (reasons: readonly ProjectionMarkReason[], limit: number) => {
          for (const reason of reasons) {
            const room = limit - claimed.length
            if (room <= 0) return
            const throttle =
              reason === 'transition'
                ? sql`1 = 1`
                : sql`(o.last_projected_at IS NULL OR o.last_projected_at <= ${input.now - input.throttleMs})`
            const rows = await Promise.resolve(
              rawRows(
                tx,
                sql`SELECT o.unit_id AS unit_id, o.unit_kind AS unit_kind, o.dirty_seq AS dirty_seq,
                    o.dirty_reason AS dirty_reason, o.row_state AS row_state,
                    o.last_projected_at AS last_projected_at, o.archived_at AS archived_at,
                    o.deleted_at AS deleted_at, o.has_archived_hosts AS has_archived_hosts,
                    o.failures AS failures
                  FROM ${t.observationUnits} o
                  WHERE o.dirty_seq > o.projected_seq AND o.dirty_reason = ${reason}
                    AND (o.claimed_until IS NULL OR o.claimed_until < ${input.now}) AND ${throttle}
                  ORDER BY o.dirty_first_at, o.unit_id
                  LIMIT ${room} ${engine.claimLockClause()}`,
              ),
            )
            for (const row of rows as Record<string, unknown>[]) {
              claimed.push({
                unitId: String(row.unit_id),
                unitKind: row.unit_kind === 'case' ? 'case' : 'task',
                claimedSeq: num(row.dirty_seq),
                claimedAt: input.now,
                reason: (row.dirty_reason ?? null) as ProjectionMarkReason | null,
                rowState: String(row.row_state) as ProjectionRowState,
                lastProjectedAt: numOrNull(row.last_projected_at),
                archivedAt: numOrNull(row.archived_at),
                deletedAt: numOrNull(row.deleted_at),
                hasArchivedHosts: Boolean(row.has_archived_hosts) && row.has_archived_hosts !== 0,
                failures: num(row.failures),
              })
            }
          }
        }
        // Live first (transition before live before sweep before review); the background share is
        // taken whatever the live backlog (design §5.2), and fills what live left over.
        const liveReasons = PROJECTION_MARK_REASONS.filter(
          (reason) => reason !== 'backfill' && reason !== 'archive',
        )
        await take(liveReasons, input.live)
        await take(['archive', 'backfill'], input.live + input.background)
        if (claimed.length === 0) return claimed
        const u = t.observationUnits
        for (const ids of chunk(sortIds(claimed.map((unit) => unit.unitId)))) {
          await tx
            .update(u)
            .set({ claimedBy: input.owner, claimedUntil: input.now + input.leaseMs })
            .where(inArray(u.unitId, ids))
        }
        return claimed
      })
    },

    async holders(taskIds, tx) {
      const handle = tx ?? db
      const t = tablesOf(handle)
      const f = t.observationUnitFacts
      const tasks = new Set<string>()
      const cases = new Set<string>()
      const orderedIds = sortIds(taskIds)
      for (const ids of chunk(orderedIds)) {
        const rows = await handle
          .select({ unitId: f.unitId, kind: f.kind })
          .from(f)
          .where(and(inArray(f.kind, ['invoked', 'host-ref']), inArray(f.kRef, ids)))
        for (const row of rows) (row.kind === 'host-ref' ? cases : tasks).add(row.unitId)
      }
      return { tasks: [...tasks], cases: [...cases] }
    },

    async existing(unitIds) {
      return await readExisting(db, unitIds)
    },

    async scopesOfTasks(taskIds) {
      const scopes = new Set<string>(['all'])
      if (taskIds.length === 0) return scopes
      const t = tablesOf(db)
      const u = t.observationUnits
      const f = t.observationUnitFacts
      for (const ids of chunk(sortIds(taskIds))) {
        const holders = await db
          .select({ unitId: f.unitId })
          .from(f)
          .where(and(inArray(f.kind, ['invoked', 'host-ref']), inArray(f.kRef, ids)))
        const unitIds = sortIds([...ids, ...holders.map((row) => row.unitId)])
        for (const part of chunk(unitIds)) {
          const rows = await db
            .select({ type: u.type, capability: u.capability })
            .from(u)
            .where(and(inArray(u.unitId, part), eq(u.rowState, 'projected')))
          for (const row of rows) scopesOfUnit(row).forEach((scope) => scopes.add(scope))
        }
      }
      return scopes
    },

    async write(outcomes, now) {
      if (outcomes.length === 0) return { changedScopes: new Set(), written: 0, failed: 0 }
      return await session().transaction(async (tx): Promise<ProjectionWriteResult> => {
        const t = tablesOf(tx)
        const u = t.observationUnits
        const engine = engineOf(tx)
        const changedScopes = new Set<string>()
        let written = 0
        let failed = 0
        // Pre-lock EVERY unit row touched by this batch (including failed & skip) in canonical
        // ascending `unit_id` order (PG: `ORDER BY unit_id ASC FOR UPDATE`) before any UPDATE so
        // concurrent `markWith` / `tombstoneInTx` / `markArchivedInTx` never AB/BA deadlock, and a
        // tombstone or archive mark committed since claim always wins (design §4 step 4.1, §7.2).
        const allLockIds = sortIds(outcomes.map((outcome) => outcome.claimed.unitId))
        for (const ids of chunk(allLockIds)) {
          await engine.lockAggregateRoot(tx, u, u.unitId, ids)
        }
        const writable = new Set(
          outcomes
            .filter((outcome) => outcome.kind !== 'skip' && outcome.kind !== 'failed')
            .map((outcome) => outcome.claimed.unitId),
        )
        const live = new Set<string>()
        const archivedHostUnits = new Set<string>()
        const projectedAtOf = new Map<string, number | null>()
        const rowStateOf = new Map<string, ProjectionRowState>()
        for (const ids of chunk(allLockIds)) {
          const rows = await tx
            .select({
              unitId: u.unitId,
              rowState: u.rowState,
              deletedAt: u.deletedAt,
              archivedAt: u.archivedAt,
              hasArchivedHosts: u.hasArchivedHosts,
              lastProjectedAt: u.lastProjectedAt,
            })
            .from(u)
            .where(inArray(u.unitId, ids))
          for (const row of rows) {
            projectedAtOf.set(row.unitId, numOrNull(row.lastProjectedAt))
            rowStateOf.set(row.unitId, String(row.rowState) as ProjectionRowState)
            if (!writable.has(row.unitId)) continue
            if (row.deletedAt === null && row.archivedAt === null) live.add(row.unitId)
            if (row.hasArchivedHosts) archivedHostUnits.add(row.unitId)
          }
        }
        // Design §4 step 1 — one writer per unit at a time. A claim whose lease ran out may have
        // been taken again while its slice was still working. What decides is whose read is newer:
        // a unit projected after this slice claimed it holds what someone read later, so the slice
        // writes nothing for it — not its rows, not its failure, not the mark. A slice that is
        // only late (nobody has written since) still writes: a unit that takes longer than a lease
        // to project would otherwise be claimed back and forth and never written at all.
        const superseded = (claimed: ClaimedUnit): boolean => {
          if (claimed.claimedAt === undefined) return false
          const projectedAt = projectedAtOf.get(claimed.unitId) ?? null
          return projectedAt !== null && projectedAt > claimed.claimedAt
        }
        // RFC-700 T3b: Initial-projection `placeholder` rows with `outcome.kind === 'projected'`
        // have no prior unit/fact/viewer/host rows (placeholders are created only by `markWith`
        // or `tombstoneInTx` pre-insert), so skip `readExisting` for them. Always read existing
        // rows for non-placeholder units AND for `tombstone`/`non-unit` outcomes (preserving
        // prior-scope `'all'` invalidation on tombstone/non-unit transitions).
        const needsExistingIds = new Set<string>()
        for (const outcome of outcomes) {
          const id = outcome.claimed.unitId
          if (!live.has(id) || superseded(outcome.claimed)) continue
          if (outcome.kind === 'projected' && rowStateOf.get(id) === 'placeholder') continue
          needsExistingIds.add(id)
        }
        const existing =
          needsExistingIds.size === 0
            ? new Map<string, ExistingProjection>()
            : await readExisting(tx, [...needsExistingIds])
        const batchFactInserts: Record<string, unknown>[] = []
        const batchViewerInserts: ProjectedViewerRow[] = []
        const batchDefinitions: ProjectedDefinitionRow[] = []
        const batchUnitUpserts: Record<string, unknown>[] = []

        for (const outcome of outcomes) {
          const id = outcome.claimed.unitId
          if (superseded(outcome.claimed)) continue
          if (outcome.kind === 'failed') {
            const failures = outcome.claimed.failures + 1
            const gaveUp = failures >= PROJECTION_FAILURE_LIMIT
            await tx
              .update(u)
              .set(
                gaveUp
                  ? {
                      failures,
                      failureState: 'failed',
                      failedAt: now,
                      finalAt: null,
                      ...clearMark(outcome.claimed, now),
                    }
                  : {
                      failures,
                      // Not at once again: what made it fail may pass (a row its facts wait for).
                      claimedBy: null,
                      claimedUntil: now + PROJECTION_FAILURE_BACKOFF_MS * failures,
                      updatedAt: now,
                    },
              )
              .where(eq(u.unitId, id))
            failed++
            continue
          }
          if (outcome.kind === 'skip' || !live.has(id)) {
            await tx.update(u).set(clearMark(outcome.claimed, now)).where(eq(u.unitId, id))
            continue
          }
          const before = existing.get(id)
          if (before?.unit !== null && before?.unit !== undefined)
            for (const scope of scopesOfUnit(before.unit)) changedScopes.add(scope)
          if (outcome.kind === 'tombstone') {
            await tx.delete(t.observationUnitFacts).where(eq(t.observationUnitFacts.unitId, id))
            await tx.delete(t.observationUnitViewers).where(eq(t.observationUnitViewers.unitId, id))
            await tx
              .update(u)
              .set({
                rowState: 'tombstone',
                deletedAt: sql`COALESCE(${u.deletedAt}, ${now})`,
                failures: 0,
                failureState: null,
                failedAt: null,
                ...clearMark(outcome.claimed, now),
              })
              .where(eq(u.unitId, id))
            written++
            continue
          }
          if (outcome.kind === 'non-unit') {
            await tx.delete(t.observationUnitFacts).where(eq(t.observationUnitFacts.unitId, id))
            await writeViewers(tx, id, outcome.viewers, before?.viewers ?? [], batchViewerInserts)
            await tx
              .update(u)
              .set({
                ...unitColumns(outcome.row),
                lastProjectedAt: now,
                finalAt: null,
                failures: 0,
                failureState: null,
                failedAt: null,
                ...clearMark(outcome.claimed, now),
              })
              .where(eq(u.unitId, id))
            written++
            continue
          }
          const { projected } = outcome
          // Detect any host task archived between `claim()` and `write()` so its kept facts are
          // never deleted and `has_archived_hosts` never regresses to false (design §7.3).
          const archivedInDb = new Set<string>()
          for (const [hostTaskId, state] of before?.hosts ?? []) {
            if (state === 'archived') archivedInDb.add(hostTaskId)
          }
          const newlyArchived = [...archivedInDb].some(
            (taskId) => !outcome.keepSourceTasks.has(taskId),
          )
          if (newlyArchived) {
            await tx
              .update(u)
              .set({ hasArchivedHosts: true, claimedBy: null, claimedUntil: null, updatedAt: now })
              .where(eq(u.unitId, id))
            continue
          }
          const keepSourceTasks = new Set<string>([...outcome.keepSourceTasks, ...archivedInDb])
          const hasArchivedHosts = keepSourceTasks.size > 0 || archivedHostUnits.has(id)
          await writeFacts(
            tx,
            id,
            projected.facts,
            before?.facts ?? [],
            keepSourceTasks,
            projected.unit.status,
            batchFactInserts,
          )
          await writeViewers(tx, id, projected.viewers, before?.viewers ?? [], batchViewerInserts)
          batchDefinitions.push(...projected.definitions)
          const seq = outcome.claimed.claimedSeq
          const carryAt = outcome.claimed.claimedAt ?? now
          batchUnitUpserts.push({
            ...unitColumns(projected.unit),
            dirtySeq: 0,
            projectedSeq: seq,
            dirtyFirstAt: carryAt,
            dirtyReason: null,
            claimedBy: null,
            claimedUntil: null,
            lastProjectedAt: outcome.snapshotAt,
            fingerprint: outcome.fingerprint,
            finalAt: outcome.final ? now : null,
            hasArchivedHosts,
            failures: 0,
            failureState: null,
            failedAt: null,
            updatedAt: now,
          })
          for (const scope of scopesOfUnit(projected.unit)) changedScopes.add(scope)
          written++
        }
        if (batchUnitUpserts.length > 0) {
          const excluded = (name: string) => sql`excluded.${sql.identifier(name)}`
          const dedupedUnitUpserts = lastPerKey(batchUnitUpserts, (row) => String(row.unitId))
          await insertInBatches(tx, u, dedupedUnitUpserts, (batch) =>
            tx
              .insert(u)
              .values([...batch] as never)
              .onConflictDoUpdate({
                target: u.unitId,
                set: {
                  rowState: excluded('row_state'),
                  unitKind: excluded('unit_kind'),
                  type: excluded('type'),
                  subjectId: excluded('subject_id'),
                  subjectRevision: excluded('subject_revision'),
                  subjectNameFrozen: excluded('subject_name_frozen'),
                  capability: excluded('capability'),
                  name: excluded('name'),
                  nameFolded: excluded('name_folded'),
                  origin: excluded('origin'),
                  ownerUserId: excluded('owner_user_id'),
                  status: excluded('status'),
                  outcome: excluded('outcome'),
                  terminalAt: excluded('terminal_at'),
                  startedAt: excluded('started_at'),
                  endedAt: excluded('ended_at'),
                  limitCanceled: excluded('limit_canceled'),
                  waiting: excluded('waiting'),
                  leadMs: excluded('lead_ms'),
                  autoMs: excluded('auto_ms'),
                  waitMs: excluded('wait_ms'),
                  otherMs: excluded('other_ms'),
                  autoRecordMs: excluded('auto_record_ms'),
                  hasUsageRecord: excluded('has_usage_record'),
                  tokenSample: excluded('token_sample'),
                  calls: excluded('calls'),
                  callsEnded: excluded('calls_ended'),
                  callsFailed: excluded('calls_failed'),
                  callsIncomplete: excluded('calls_incomplete'),
                  callsUnpriced: excluded('calls_unpriced'),
                  tokInput: excluded('tok_input'),
                  tokCacheRead: excluded('tok_cache_read'),
                  tokCacheWrite: excluded('tok_cache_write'),
                  tokOutput: excluded('tok_output'),
                  costNano: excluded('cost_nano'),
                  runs: excluded('runs'),
                  endedRuns: excluded('ended_runs'),
                  failedRuns: excluded('failed_runs'),
                  interruptedRuns: excluded('interrupted_runs'),
                  retryRuns: excluded('retry_runs'),
                  activeMs: excluded('active_ms'),
                  manualRetries: excluded('manual_retries'),
                  failedWrappers: excluded('failed_wrappers'),
                  runsWithoutCause: excluded('runs_without_cause'),
                  recoveries: excluded('recoveries'),
                  interventionOps: excluded('intervention_ops'),
                  repairOps: excluded('repair_ops'),
                  ownGateRounds: excluded('own_gate_rounds'),
                  interventions: excluded('interventions'),
                  firstPass: excluded('first_pass'),
                  workgroupMode: excluded('workgroup_mode'),
                  typeJson: excluded('type_json'),
                  lastProjectedAt: excluded('last_projected_at'),
                  fingerprint: excluded('fingerprint'),
                  finalAt: sql`CASE WHEN ${excluded('final_at')} IS NULL THEN NULL WHEN ${u.dirtySeq} = ${excluded('projected_seq')} THEN COALESCE(${u.finalAt}, ${excluded('final_at')}) ELSE NULL END`,
                  hasArchivedHosts: excluded('has_archived_hosts'),
                  failures: 0,
                  failureState: null,
                  failedAt: null,
                  projectedSeq: excluded('projected_seq'),
                  dirtyFirstAt: sql`CASE WHEN ${u.dirtySeq} = ${excluded('projected_seq')} THEN NULL ELSE ${excluded('dirty_first_at')} END`,
                  dirtyReason: sql`CASE WHEN ${u.dirtySeq} = ${excluded('projected_seq')} THEN NULL ELSE ${u.dirtyReason} END`,
                  claimedBy: null,
                  claimedUntil: null,
                  updatedAt: now,
                },
              }),
          )
        }
        await insertInBatches(tx, t.observationUnitFacts, batchFactInserts, (batch) =>
          tx.insert(t.observationUnitFacts).values(batch as never),
        )
        await insertInBatches(tx, t.observationUnitViewers, batchViewerInserts, (batch) =>
          tx.insert(t.observationUnitViewers).values([...batch]),
        )
        await writeDefinitions(tx, batchDefinitions, now)
        return { changedScopes, written, failed }
      })
    },

    async tombstoneInTx(tx, taskIds, now, extraMarks = []) {
      const t = tablesOf(tx)
      const u = t.observationUnits
      const f = t.observationUnitFacts
      const engine = engineOf(tx)
      const scopes = new Set<string>()
      const referencing = new Map<string, UnitMark>()
      const orderedIds = sortIds(taskIds)
      const deletedSet = new Set(orderedIds)
      const extraMap = new Map<string, UnitMark>()
      for (const mark of extraMarks) {
        if (deletedSet.has(mark.unitId)) continue
        const previous = extraMap.get(mark.unitId)
        if (
          previous === undefined ||
          PROJECTION_MARK_PRIORITY[mark.reason] < PROJECTION_MARK_PRIORITY[previous.reason]
        ) {
          extraMap.set(mark.unitId, mark)
        }
      }
      if (orderedIds.length === 0) {
        if (extraMap.size > 0) {
          const extraIds = sortIds(extraMap.keys())
          await insertInBatches(
            tx,
            u,
            extraIds.map((id) => ({
              unitId: id,
              rowState: 'placeholder' as const,
              unitKind: extraMap.get(id)!.unitKind,
              dirtySeq: 0,
              projectedSeq: 0,
              updatedAt: now,
            })),
            (batch) =>
              tx
                .insert(u)
                .values([...batch])
                .onConflictDoNothing(),
          )
          for (const ids of chunk(extraIds)) {
            await engine.lockAggregateRoot(tx, u, u.unitId, ids)
          }
          await markWith(tx, [...extraMap.values()], now)
        }
        return { referencingUnits: [], scopes, deferredMarks: [] }
      }
      // Discover referencing units first so tombstones, referencing units, and caller-expanded
      // ancestor/holder marks are all pre-inserted and locked in one canonical ascending `unit_id`
      // pass before any write to `observation_units` (prevents AB/BA deadlocks on PostgreSQL even
      // for unprojected ancestors that do not yet have a row).
      for (const ids of chunk(orderedIds)) {
        const refs = await tx
          .select({ unitId: f.unitId })
          .from(f)
          .where(and(inArray(f.kind, ['invoked', 'gate-round', 'host-ref']), inArray(f.kRef, ids)))
        for (const row of refs) {
          if (deletedSet.has(row.unitId)) continue
          referencing.set(row.unitId, {
            unitId: row.unitId,
            unitKind: 'task',
            reason: 'transition',
          })
        }
      }
      const allLockIds = sortIds([...orderedIds, ...referencing.keys(), ...extraMap.keys()])
      const lockedSet = new Set(allLockIds)
      await insertInBatches(
        tx,
        u,
        allLockIds.map((id) => ({
          unitId: id,
          rowState: 'placeholder' as const,
          unitKind:
            extraMap.get(id)?.unitKind ?? referencing.get(id)?.unitKind ?? ('task' as const),
          dirtySeq: 0,
          projectedSeq: 0,
          updatedAt: now,
        })),
        (batch) =>
          tx
            .insert(u)
            .values([...batch])
            .onConflictDoNothing(),
      )
      for (const ids of chunk(allLockIds)) {
        await engine.lockAggregateRoot(tx, u, u.unitId, ids)
      }
      for (const ids of chunk(orderedIds)) {
        const before = await tx
          .select({
            unitId: u.unitId,
            rowState: u.rowState,
            dirtySeq: u.dirtySeq,
            type: u.type,
            capability: u.capability,
          })
          .from(u)
          .where(inArray(u.unitId, ids))
        for (const row of before) {
          // Ignore brand-new `dirty_seq = 0` placeholders we just inserted for never-projected tasks.
          if (row.rowState === 'placeholder' && Number(row.dirtySeq) === 0) continue
          scopesOfUnit(row).forEach((scope) => scopes.add(scope))
        }
        // 1. The tombstone first: its row lock is what keeps a projection from writing it back.
        await insertInBatches(
          tx,
          u,
          ids.map((id) => ({
            unitId: id,
            rowState: 'tombstone' as const,
            unitKind: 'task' as const,
            deletedAt: now,
            failures: 0,
            failureState: null,
            failedAt: null,
            updatedAt: now,
          })),
          (batch) =>
            tx
              .insert(u)
              .values([...batch])
              .onConflictDoUpdate({
                target: u.unitId,
                set: {
                  rowState: 'tombstone',
                  deletedAt: sql`COALESCE(${u.deletedAt}, ${now})`,
                  failures: 0,
                  failureState: null,
                  failedAt: null,
                  updatedAt: now,
                },
              }),
        )
        // 2. Their own rows.
        await tx.delete(f).where(inArray(f.unitId, ids))
        await tx
          .delete(t.observationUnitViewers)
          .where(inArray(t.observationUnitViewers.unitId, ids))
        // 3. What other units hold of them: what they started, the rounds inherited from them,
        //    and, for a case, the rows its deleted host task produced.
        const refs = await tx
          .select({ unitId: f.unitId, kind: f.kind, kRef: f.kRef })
          .from(f)
          .where(and(inArray(f.kind, ['invoked', 'gate-round', 'host-ref']), inArray(f.kRef, ids)))
        for (const row of refs) {
          if (deletedSet.has(row.unitId)) continue
          referencing.set(row.unitId, {
            unitId: row.unitId,
            unitKind: 'task',
            reason: 'transition',
          })
        }
        await tx
          .delete(f)
          .where(and(inArray(f.kind, ['invoked', 'gate-round']), inArray(f.kRef, ids)))
        await tx
          .update(f)
          .set({ kStatus: 'deleted' })
          .where(and(eq(f.kind, 'host-ref'), inArray(f.kRef, ids)))
        await tx.delete(f).where(inArray(f.kSourceTask, ids))
      }
      // Resolve case unitKinds for every referencing and extra unit.
      const toResolve = sortIds([...referencing.keys(), ...extraMap.keys()])
      const caseUnitIds = new Set<string>()
      for (const ids of chunk(toResolve)) {
        const caseRows = await tx
          .select({ unitId: u.unitId, unitKind: u.unitKind })
          .from(u)
          .where(inArray(u.unitId, ids))
        for (const row of caseRows) if (row.unitKind === 'case') caseUnitIds.add(row.unitId)
      }
      for (const [id, mark] of referencing) {
        if (caseUnitIds.has(id)) referencing.set(id, { ...mark, unitKind: 'case' })
      }
      // Split marks: units already locked in `lockedSet` are marked atomically inside `tx`; any
      // late-arriving referencing unit discovered under PG `READ COMMITTED` after the lock pass is
      // returned in `deferredMarks` to be marked after commit without out-of-order locking.
      const inTxMap = new Map<string, UnitMark>()
      const deferredMarks: UnitMark[] = []
      const mergeInTx = (mark: UnitMark) => {
        const resolved = caseUnitIds.has(mark.unitId)
          ? { ...mark, unitKind: 'case' as const }
          : mark
        const previous = inTxMap.get(resolved.unitId)
        if (
          previous === undefined ||
          PROJECTION_MARK_PRIORITY[resolved.reason] < PROJECTION_MARK_PRIORITY[previous.reason]
        ) {
          inTxMap.set(resolved.unitId, resolved)
        }
      }
      for (const mark of extraMap.values()) mergeInTx(mark)
      for (const mark of referencing.values()) {
        if (lockedSet.has(mark.unitId)) mergeInTx(mark)
        else deferredMarks.push(mark)
      }
      await markWith(tx, [...inTxMap.values()], now)
      return { referencingUnits: [...referencing.values()], scopes, deferredMarks }
    },

    async markArchivedInTx(tx, taskIds, now) {
      if (taskIds.length === 0) return
      const t = tablesOf(tx)
      const u = t.observationUnits
      const f = t.observationUnitFacts
      const engine = engineOf(tx)
      const orderedIds = sortIds(taskIds)
      // Discover owning cases first so task rows and case rows are locked in one canonical
      // ascending `unit_id` pass before any write.
      const hostCases = new Set<string>()
      for (const ids of chunk(orderedIds)) {
        const hosts = await tx
          .select({ unitId: f.unitId })
          .from(f)
          .where(and(eq(f.kind, 'host-ref'), inArray(f.kRef, ids), eq(f.kStatus, 'present')))
        for (const row of hosts) hostCases.add(row.unitId)
      }
      const orderedCases = sortIds(hostCases)
      const allLockIds = sortIds([...orderedIds, ...orderedCases])
      for (const ids of chunk(allLockIds)) {
        await engine.lockAggregateRoot(tx, u, u.unitId, ids)
      }
      const scopes = new Set<string>()
      for (const ids of chunk(allLockIds)) {
        const rows = await tx
          .select({ type: u.type, capability: u.capability })
          .from(u)
          .where(and(inArray(u.unitId, ids), eq(u.rowState, 'projected')))
        for (const row of rows) scopesOfUnit(row).forEach((scope) => scopes.add(scope))
      }
      for (const ids of chunk(orderedIds)) {
        await tx
          .update(u)
          .set({ archivedAt: sql`COALESCE(${u.archivedAt}, ${now})`, updatedAt: now })
          .where(inArray(u.unitId, ids))
        await tx
          .update(f)
          .set({ kStatus: 'archived' })
          .where(and(eq(f.kind, 'host-ref'), inArray(f.kRef, ids), eq(f.kStatus, 'present')))
      }
      for (const part of chunk(orderedCases)) {
        await tx
          .update(u)
          .set({ hasArchivedHosts: true, updatedAt: now })
          .where(inArray(u.unitId, part))
      }
      // Design §8.10: archiving moves the versions of the scopes it touched, so open pages read
      // the archived marks (`observation-version-poller`). It does so once the archive transaction
      // has committed, in a transaction of its own: the versions row is the one every projection
      // slice moves, and the archive runs serializable — holding (and re-reading) that row inside
      // it would make the slices wait for the archive, and the archive replay for every slice.
      if (scopes.size > 0)
        queueAfterCommit(tx, () => {
          // The archive itself is committed. Should this write fail (or the maintenance Worker
          // that ran the archive end before it lands), open pages learn of the archive with the
          // scope's next change or the next slide of their window (30 seconds) — the lists read
          // it at once either way. The daemon's store reports the failure; the Worker's has
          // nobody to report to.
          const bump = () => session().transaction((own) => bumpVersionsInTx(own, scopes, now))
          if (afterCommitWork === undefined) {
            void bump().catch(report)
            return
          }
          // RFC-713: the daemon's archive bump is the application's admitted detached work.
          const launched = afterCommitWork.launch('observation-version-bump', bump)
          if (launched.admitted) void launched.settled.catch(report)
        })
    },

    async readiness(taskIds) {
      const t = tablesOf(db)
      const u = t.observationUnits
      const f = t.observationUnitFacts
      const rows = new Map<string, ArchiveReadinessRow>()
      const hostOf = new Map<string, string>()
      const invokedTasks = new Set<string>()
      const readRows = async (ids: readonly string[]) => {
        for (const part of chunk(ids)) {
          const found = await db
            .select({
              unitId: u.unitId,
              rowState: u.rowState,
              subjectId: u.subjectId,
              dirtySeq: u.dirtySeq,
              projectedSeq: u.projectedSeq,
              failureState: u.failureState,
              terminalAt: u.terminalAt,
              lastProjectedAt: u.lastProjectedAt,
            })
            .from(u)
            .where(inArray(u.unitId, part))
          for (const row of found) {
            rows.set(row.unitId, {
              unitId: row.unitId,
              rowState: row.rowState as ProjectionRowState,
              hostCaseId: row.rowState === 'non-unit' ? (row.subjectId ?? null) : null,
              current: Number(row.dirtySeq) === Number(row.projectedSeq),
              failed: row.failureState === 'failed',
              terminalAt: numOrNull(row.terminalAt),
              lastProjectedAt: numOrNull(row.lastProjectedAt),
            })
          }
        }
      }
      await readRows(taskIds)
      for (const part of chunk(taskIds)) {
        const [refs, invoked] = await Promise.all([
          db
            .select({ unitId: f.unitId, kRef: f.kRef })
            .from(f)
            .where(and(eq(f.kind, 'host-ref'), inArray(f.kRef, part))),
          db
            .select({ kRef: f.kRef })
            .from(f)
            .where(and(eq(f.kind, 'invoked'), inArray(f.kRef, part))),
        ])
        for (const row of refs) if (row.kRef !== null) hostOf.set(row.kRef, row.unitId)
        for (const row of invoked) if (row.kRef !== null) invokedTasks.add(row.kRef)
      }
      // The cases host and tool tasks name themselves (a task projected before its case wrote
      // its `host-ref` row is known by this alone, design §7.3).
      const named = [...rows.values()].flatMap((row) =>
        row.hostCaseId === null ? [] : [row.hostCaseId],
      )
      await readRows([...new Set([...hostOf.values(), ...named])].filter((id) => !rows.has(id)))
      return { rows, hostOf, invokedTasks }
    },

    async state<T>(key: string): Promise<T | null> {
      const t = tablesOf(db)
      const s = t.observationProjectionState
      const [row] = await db.select({ value: s.valueJson }).from(s).where(eq(s.key, key))
      return row === undefined ? null : (parseJson(row.value) as T)
    },

    async setState(key, value, now) {
      const t = tablesOf(db)
      const s = t.observationProjectionState
      const text = stableJson(value)
      await session().transaction(async (tx) => {
        await tx
          .insert(s)
          .values({ key, valueJson: text, updatedAt: now })
          .onConflictDoUpdate({ target: s.key, set: { valueJson: text, updatedAt: now } })
      })
    },

    async bumpVersions(scopes, now) {
      if (scopes.size === 0) return new Map()
      return await session().transaction((tx) => bumpVersionsInTx(tx, scopes, now))
    },

    async versions() {
      const t = tablesOf(db)
      const s = t.observationProjectionState
      const [row] = await db.select({ value: s.valueJson }).from(s).where(eq(s.key, VERSIONS_KEY))
      const versions = (parseJson(row?.value) ?? {}) as Record<string, number>
      return new Map(Object.entries(versions).map(([scope, version]) => [scope, Number(version)]))
    },

    async backlog(now) {
      const t = tablesOf(db)
      const rows = await Promise.resolve(
        rawRows(
          db,
          sql`SELECT o.dirty_reason AS reason, COUNT(*) AS units, MIN(o.dirty_first_at) AS first_at
            FROM ${t.observationUnits} o WHERE o.dirty_seq > o.projected_seq GROUP BY o.dirty_reason`,
        ),
      )
      const byReason = new Map<ProjectionMarkReason, number>()
      let oldestLive: number | null = null
      for (const row of rows as Record<string, unknown>[]) {
        const reason = String(row.reason) as ProjectionMarkReason
        byReason.set(reason, num(row.units))
        const firstAt = numOrNull(row.first_at)
        if (PROJECTION_LIVE_REASONS.includes(reason) && firstAt !== null)
          oldestLive = oldestLive === null ? firstAt : Math.min(oldestLive, firstAt)
      }
      const [failed] = (await Promise.resolve(
        rawRows(
          db,
          // Not the archived ones: their tasks are gone, nothing can compute them any more.
          sql`SELECT COUNT(*) AS units FROM ${t.observationUnits} o
            WHERE o.final_at IS NULL AND o.row_state <> 'tombstone' AND o.failure_state = 'failed'
              AND o.archived_at IS NULL`,
        ),
      )) as Record<string, unknown>[]
      return {
        lagMs: oldestLive === null ? null : Math.max(0, now - oldestLive),
        byReason,
        failedUnits: num(failed?.units),
      }
    },

    async purge(input) {
      const t = tablesOf(db)
      const u = t.observationUnits
      // Ended units past retention, and tombstones past it. Not an interrupted unit that is not
      // archived: it is still in "当前" and can be resumed (design §7.1). Guard NULL status on
      // `non-unit` rows (SQL `NOT (NULL = 'interrupted' AND ...)` evaluates to UNKNOWN).
      const rows = await Promise.resolve(
        rawRows(
          db,
          sql`SELECT o.unit_id AS unit_id FROM ${u} o
            WHERE (o.row_state IN ('projected', 'non-unit') AND o.terminal_at IS NOT NULL
                AND o.terminal_at < ${input.floor}
                AND (o.status IS NULL OR o.status <> 'interrupted' OR o.archived_at IS NOT NULL))
              OR (o.row_state = 'tombstone' AND o.deleted_at IS NOT NULL AND o.deleted_at < ${input.floor})
              OR (o.row_state = 'placeholder' AND o.failure_state = 'failed'
                AND o.failed_at IS NOT NULL AND o.failed_at < ${input.floor})
            LIMIT ${input.limit}`,
        ),
      )
      const ids = sortIds((rows as Record<string, unknown>[]).map((row) => String(row.unit_id)))
      await session().transaction(async (tx) => {
        const tt = tablesOf(tx)
        const engine = engineOf(tx)
        // Lock parent `observation_units` rows in canonical ascending `unit_id` order before
        // deleting facts/viewers/units so `purge()` never AB/BA deadlocks against concurrent
        // `write()` / `mark()` / `tombstoneInTx()`.
        for (const part of chunk(ids)) {
          await engine.lockAggregateRoot(tx, tt.observationUnits, tt.observationUnits.unitId, part)
        }
        for (const part of chunk(ids)) {
          await tx
            .delete(tt.observationUnitFacts)
            .where(inArray(tt.observationUnitFacts.unitId, part))
          await tx
            .delete(tt.observationUnitViewers)
            .where(inArray(tt.observationUnitViewers.unitId, part))
          await tx.delete(tt.observationUnits).where(inArray(tt.observationUnits.unitId, part))
        }
        // Only sweep unused definitions on the final (non-full) chunk so multi-chunk retention
        // loops do not re-check definitions on every 1,000-unit slice (design §7.1).
        if (ids.length < input.limit) {
          await purgeUnusedDefinitionsInTx(tx)
        }
      })
      return ids.length
    },

    async purgeUnusedDefinitions() {
      return await session().transaction((tx) => purgeUnusedDefinitionsInTx(tx))
    },

    async retryFailed(input) {
      const t = tablesOf(db)
      const u = t.observationUnits
      const rows = await Promise.resolve(
        rawRows(
          db,
          sql`SELECT o.unit_id AS unit_id FROM ${u} o
            WHERE o.final_at IS NULL AND o.row_state <> 'tombstone'
              AND o.archived_at IS NULL AND o.failure_state = 'failed'
              AND o.failed_at IS NOT NULL AND o.failed_at <= ${input.cutoff}
            ORDER BY o.unit_id
            LIMIT ${input.limit}`,
        ),
      )
      const ids = sortIds((rows as Record<string, unknown>[]).map((row) => String(row.unit_id)))
      if (ids.length === 0) return 0
      await session().transaction(async (tx) => {
        const tt = tablesOf(tx)
        const tu = tt.observationUnits
        const engine = engineOf(tx)
        for (const part of chunk(ids)) {
          await engine.lockAggregateRoot(tx, tu, tu.unitId, part)
          await tx
            .update(tu)
            .set({
              failures: 0,
              failureState: null,
              failedAt: null,
              dirtySeq: sql`${tu.dirtySeq} + 1`,
              dirtyFirstAt: sql`COALESCE(${tu.dirtyFirstAt}, ${input.now})`,
              dirtyReason: sql`CASE WHEN ${tu.dirtySeq} = ${tu.projectedSeq} THEN 'review'
                WHEN ${priorityOf(sql`'review'`)} < ${priorityOf(sql`${tu.dirtyReason}`)} THEN 'review'
                ELSE ${tu.dirtyReason} END`,
              claimedBy: null,
              claimedUntil: null,
              updatedAt: input.now,
            })
            .where(inArray(tu.unitId, part))
        }
      })
      return ids.length
    },

    async hasPendingLiveMarks(firstMarkedBy) {
      const t = tablesOf(db)
      const rows = (await Promise.resolve(
        rawRows(
          db,
          sql`SELECT 1 AS x FROM ${t.observationUnits} o
            WHERE o.dirty_seq > o.projected_seq
              AND o.dirty_reason IN ('transition', 'live', 'sweep', 'review')${
                firstMarkedBy === undefined ? sql`` : sql` AND o.dirty_first_at <= ${firstMarkedBy}`
              }
            LIMIT 1`,
        ),
      )) as Record<string, unknown>[]
      return rows.length > 0
    },

    async unclaim(unitIds, owner) {
      if (unitIds.length === 0) return
      const t = tablesOf(db)
      const u = t.observationUnits
      for (const ids of chunk(sortIds(unitIds))) {
        await db
          .update(u)
          .set({ claimedBy: null, claimedUntil: null })
          .where(and(inArray(u.unitId, ids), eq(u.claimedBy, owner)))
      }
    },

    async definitions(keys) {
      if (keys.length === 0) return []
      const t = tablesOf(db)
      const d = t.observationDefinitions
      const out: ProjectedDefinitionRow[] = []
      for (const part of chunk(keys, 200)) {
        const rows = await db
          .select()
          .from(d)
          .where(
            sql.join(
              part.map(
                (key) =>
                  sql`(${d.subjectKind} = ${key.subjectKind} AND ${d.subjectId} = ${key.subjectId} AND ${d.revision} = ${key.revision})`,
              ),
              sql.raw(' OR '),
            ),
          )
        for (const row of rows)
          out.push({
            subjectKind: row.subjectKind,
            subjectId: row.subjectId,
            revision: Number(row.revision),
            catalog: parseJson(row.catalogJson),
          })
      }
      return out
    },
  }
}
