// RFC-633 §4–§7 — the projection's tables, written by one writer per unit at a time.
//
// - Marks are upserts that only ever move `dirty_seq` forward (design §5.1).
// - A claim takes units under a lease; PostgreSQL skips rows another slice holds.
// - A write takes the unit rows' locks first (`UPDATE … WHERE deleted_at IS NULL AND archived_at IS
//   NULL RETURNING`), so a deletion that wrote its tombstone first can never be undone by a
//   projection that read the task before it was deleted (design §4 step 4, §7.2), under
//   PostgreSQL's READ COMMITTED as under SQLite's exclusive transactions.
// - Only rows that changed are written (design §3.7); the mark is cleared by compare-and-set on
//   the sequence the claim saw, so a change made while the unit was projected is never lost.

import { and, eq, inArray, sql, type SQL } from 'drizzle-orm'
import { insertInBatches } from '@/platform/persistence/batchInsert'
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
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
  type ProjectionOutcome,
  type ProjectionStore,
  type ProjectionWriteResult,
  type UnitMark,
} from '../../application/projection/ports'

/** Ids bound in one statement. */
const ID_BATCH = 500
/** A failing unit is retried this many times before it is marked failed (design §4 step 7). */
export const PROJECTION_FAILURE_LIMIT = 5
const VERSIONS_KEY = 'versions'

const chunk = <T>(items: readonly T[], size = ID_BATCH): T[][] => {
  const out: T[][] = []
  for (let index = 0; index < items.length; index += size)
    out.push(items.slice(index, index + size))
  return out
}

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
    (reason) => sql`WHEN ${sql.raw(`'${reason}'`)} THEN ${sql.raw(String(PROJECTION_MARK_PRIORITY[reason]))}`,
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
  return { ...rest, typeJson: typeJson === null || typeJson === undefined ? null : stableJson(typeJson) }
}

function readUnit(row: Record<string, unknown>): ProjectedUnitRow {
  return {
    ...(row as unknown as ProjectedUnitRow),
    typeJson: parseJson(row.typeJson),
  }
}

export function createProjectionStore(db: PersistenceDb): ProjectionStore {
  const session = () => databaseSessionFor(db)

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
    const rows = [...byUnit.values()].map((mark) => ({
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
    return {
      projectedSeq: seq,
      dirtyFirstAt: sql`CASE WHEN ${u.dirtySeq} = ${seq} THEN NULL ELSE ${now} END`,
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
  ): Promise<boolean> {
    const t = tablesOf(tx)
    const f = t.observationUnitFacts
    // Rows of a case's archived host tasks stay as they are: nothing can rebuild them (§7.3).
    const kept = existing.filter(
      (row) =>
        (row.kSourceTask !== undefined && row.kSourceTask !== null && keepSourceTasks.has(row.kSourceTask)) ||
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
    await insertInBatches(tx, f, inserts, (batch) => tx.insert(f).values(batch as never))
    return inserts.length > 0 || diff.remove.length > 0
  }

  async function writeViewers(
    tx: PersistenceTx,
    unitId: string,
    next: readonly ProjectedViewerRow[],
    existing: readonly ProjectedViewerRow[],
  ): Promise<boolean> {
    const t = tablesOf(tx)
    const v = t.observationUnitViewers
    const diff = diffViewers(existing, next)
    for (const row of diff.remove) {
      await tx
        .delete(v)
        .where(and(eq(v.unitId, unitId), eq(v.userId, row.userId), eq(v.role, row.role)))
    }
    await insertInBatches(tx, v, diff.insert, (batch) => tx.insert(v).values([...batch]))
    return diff.insert.length > 0 || diff.remove.length > 0
  }

  async function writeDefinitions(
    tx: PersistenceTx,
    rows: readonly ProjectedDefinitionRow[],
    now: number,
  ): Promise<void> {
    if (rows.length === 0) return
    const t = tablesOf(tx)
    const d = t.observationDefinitions
    for (const row of rows) {
      await tx
        .insert(d)
        .values({
          subjectKind: row.subjectKind,
          subjectId: row.subjectId,
          revision: row.revision,
          catalogJson: stableJson(row.catalog),
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [d.subjectKind, d.subjectId, d.revision],
          set: { catalogJson: stableJson(row.catalog), updatedAt: now },
        })
    }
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
        for (const ids of chunk(claimed.map((unit) => unit.unitId))) {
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
      for (const ids of chunk(taskIds)) {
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
      for (const ids of chunk([...new Set(taskIds)])) {
        const holders = await db
          .select({ unitId: f.unitId })
          .from(f)
          .where(and(inArray(f.kind, ['invoked', 'host-ref']), inArray(f.kRef, ids)))
        const unitIds = [...new Set([...ids, ...holders.map((row) => row.unitId)])]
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
        const changedScopes = new Set<string>()
        let written = 0
        let failed = 0
        // Lock the rows of units that are still there: a tombstone or an archive mark written
        // since the claim wins (design §4 step 4.1).
        const lockIds = outcomes
          .filter((outcome) => outcome.kind !== 'skip' && outcome.kind !== 'failed')
          .map((outcome) => outcome.claimed.unitId)
        const live = new Set<string>()
        for (const ids of chunk(lockIds)) {
          const rows = await tx
            .update(u)
            .set({ updatedAt: now })
            .where(
              and(
                inArray(u.unitId, ids),
                sql`${u.deletedAt} IS NULL`,
                sql`${u.archivedAt} IS NULL`,
              ),
            )
            .returning({ unitId: u.unitId })
          for (const row of rows as { unitId: string }[]) live.add(row.unitId)
        }
        const existing = await readExisting(tx, [...live])

        for (const outcome of outcomes) {
          const id = outcome.claimed.unitId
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
                      ...clearMark(outcome.claimed, now),
                    }
                  : { failures, claimedBy: null, claimedUntil: null, updatedAt: now },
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
                ...clearMark(outcome.claimed, now),
              })
              .where(eq(u.unitId, id))
            written++
            continue
          }
          if (outcome.kind === 'non-unit') {
            await tx.delete(t.observationUnitFacts).where(eq(t.observationUnitFacts.unitId, id))
            await writeViewers(tx, id, outcome.viewers, before?.viewers ?? [])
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
          await writeFacts(tx, id, projected.facts, before?.facts ?? [], outcome.keepSourceTasks)
          await writeViewers(tx, id, projected.viewers, before?.viewers ?? [])
          await writeDefinitions(tx, projected.definitions, now)
          const seq = outcome.claimed.claimedSeq
          await tx
            .update(u)
            .set({
              ...unitColumns(projected.unit),
              lastProjectedAt: outcome.snapshotAt,
              fingerprint: outcome.fingerprint,
              finalAt: outcome.final
                ? sql`CASE WHEN ${u.dirtySeq} = ${seq} THEN COALESCE(${u.finalAt}, ${now}) ELSE NULL END`
                : null,
              hasArchivedHosts: outcome.keepSourceTasks.size > 0,
              failures: 0,
              failureState: null,
              failedAt: null,
              ...clearMark(outcome.claimed, now),
            })
            .where(eq(u.unitId, id))
          for (const scope of scopesOfUnit(projected.unit)) changedScopes.add(scope)
          written++
        }
        return { changedScopes, written, failed }
      })
    },

    async tombstoneInTx(tx, taskIds, now) {
      const t = tablesOf(tx)
      const u = t.observationUnits
      const f = t.observationUnitFacts
      const scopes = new Set<string>()
      const referencing = new Map<string, UnitMark>()
      if (taskIds.length === 0) return { referencingUnits: [], scopes }
      for (const ids of chunk(taskIds)) {
        const before = await tx
          .select({ unitId: u.unitId, type: u.type, capability: u.capability })
          .from(u)
          .where(inArray(u.unitId, ids))
        for (const row of before) scopesOfUnit(row).forEach((scope) => scopes.add(scope))
        // 1. The tombstone first: its row lock is what keeps a projection from writing it back.
        await insertInBatches(
          tx,
          u,
          ids.map((id) => ({
            unitId: id,
            rowState: 'tombstone' as const,
            unitKind: 'task' as const,
            deletedAt: now,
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
                  updatedAt: now,
                },
              }),
        )
        // 2. Their own rows.
        await tx.delete(f).where(inArray(f.unitId, ids))
        await tx.delete(t.observationUnitViewers).where(inArray(t.observationUnitViewers.unitId, ids))
        // 3. What other units hold of them: what they started, the rounds inherited from them,
        //    and, for a case, the rows its deleted host task produced.
        const refs = await tx
          .select({ unitId: f.unitId, kind: f.kind, kRef: f.kRef })
          .from(f)
          .where(and(inArray(f.kind, ['invoked', 'gate-round', 'host-ref']), inArray(f.kRef, ids)))
        for (const row of refs) referencing.set(row.unitId, { unitId: row.unitId, unitKind: 'task', reason: 'transition' })
        await tx
          .delete(f)
          .where(and(inArray(f.kind, ['invoked', 'gate-round']), inArray(f.kRef, ids)))
        await tx
          .update(f)
          .set({ kStatus: 'deleted' })
          .where(and(eq(f.kind, 'host-ref'), inArray(f.kRef, ids)))
        await tx.delete(f).where(inArray(f.kSourceTask, ids))
      }
      // Units that are cases are marked as cases.
      for (const ids of chunk([...referencing.keys()])) {
        const caseRows = await tx
          .select({ unitId: u.unitId, unitKind: u.unitKind })
          .from(u)
          .where(inArray(u.unitId, ids))
        for (const row of caseRows)
          if (row.unitKind === 'case')
            referencing.set(row.unitId, { unitId: row.unitId, unitKind: 'case', reason: 'transition' })
      }
      await markWith(tx, [...referencing.values()], now)
      return { referencingUnits: [...referencing.values()], scopes }
    },

    async markArchivedInTx(tx, taskIds, now) {
      const t = tablesOf(tx)
      const u = t.observationUnits
      const f = t.observationUnitFacts
      for (const ids of chunk(taskIds)) {
        await tx
          .update(u)
          .set({ archivedAt: sql`COALESCE(${u.archivedAt}, ${now})`, updatedAt: now })
          .where(inArray(u.unitId, ids))
        const hosts = await tx
          .update(f)
          .set({ kStatus: 'archived' })
          .where(and(eq(f.kind, 'host-ref'), inArray(f.kRef, ids), eq(f.kStatus, 'present')))
          .returning({ unitId: f.unitId })
        const cases = [...new Set((hosts as { unitId: string }[]).map((row) => row.unitId))]
        for (const part of chunk(cases)) {
          await tx
            .update(u)
            .set({ hasArchivedHosts: true, updatedAt: now })
            .where(inArray(u.unitId, part))
        }
      }
    },

    async readiness(taskIds) {
      const t = tablesOf(db)
      const u = t.observationUnits
      const f = t.observationUnitFacts
      const rows = new Map<string, ArchiveReadinessRow>()
      const hostOf = new Map<string, string>()
      const readRows = async (ids: readonly string[]) => {
        for (const part of chunk(ids)) {
          const found = await db
            .select({
              unitId: u.unitId,
              rowState: u.rowState,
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
        const refs = await db
          .select({ unitId: f.unitId, kRef: f.kRef })
          .from(f)
          .where(and(eq(f.kind, 'host-ref'), inArray(f.kRef, part)))
        for (const row of refs) if (row.kRef !== null) hostOf.set(row.kRef, row.unitId)
      }
      await readRows([...new Set(hostOf.values())].filter((id) => !rows.has(id)))
      return { rows, hostOf }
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
      return await session().transaction(async (tx) => {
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
      })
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
          sql`SELECT COUNT(*) AS units FROM ${t.observationUnits} o WHERE o.failure_state = 'failed'`,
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
      // archived: it is still in "当前" and can be resumed (design §7.1).
      const rows = await Promise.resolve(
        rawRows(
          db,
          sql`SELECT o.unit_id AS unit_id FROM ${u} o
            WHERE (o.row_state IN ('projected', 'non-unit') AND o.terminal_at IS NOT NULL
                AND o.terminal_at < ${input.floor}
                AND NOT (o.status = 'interrupted' AND o.archived_at IS NULL))
              OR (o.row_state = 'tombstone' AND o.deleted_at IS NOT NULL AND o.deleted_at < ${input.floor})
            LIMIT ${input.limit}`,
        ),
      )
      const ids = (rows as Record<string, unknown>[]).map((row) => String(row.unit_id))
      if (ids.length === 0) return 0
      await session().transaction(async (tx) => {
        const tt = tablesOf(tx)
        for (const part of chunk(ids)) {
          await tx.delete(tt.observationUnitFacts).where(inArray(tt.observationUnitFacts.unitId, part))
          await tx
            .delete(tt.observationUnitViewers)
            .where(inArray(tt.observationUnitViewers.unitId, part))
          await tx.delete(tt.observationUnits).where(inArray(tt.observationUnits.unitId, part))
        }
        // Catalogues no unit has written for a whole retention period.
        await tx
          .delete(tt.observationDefinitions)
          .where(sql`${tt.observationDefinitions.updatedAt} < ${input.floor}`)
      })
      return ids.length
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
