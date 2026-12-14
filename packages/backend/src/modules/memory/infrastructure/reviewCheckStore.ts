import { asc, and, desc, eq, or } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import { ConflictError, NotFoundError } from '@/platform/errors/domainErrors'
import type { CheckStore } from '../application/ports/reviewChecks'
import { sourceKey, type CheckRecord } from '../domain/reviewCheck'

function decode(row: { snapshotJson: string } | undefined): CheckRecord | null {
  return row ? (JSON.parse(row.snapshotJson) as CheckRecord) : null
}
function projection(row: CheckRecord) {
  return {
    status: row.status,
    editHead: row.editHead,
    activeRevision: row.activeRevision,
    pending: row.pending,
    updatedAt: row.updatedAt,
    // The indexed primary comment remains stable across merges. Supplementary
    // aliases are exact source digests, scoped to the same repository.
    snapshotJson: JSON.stringify({ ...row, sourceAliases: row.sources.slice(1).map(sourceKey) }),
  }
}
export function createReviewCheckStore(db: PersistenceDb): CheckStore {
  const { reviewChecks: t } = tablesOf(db)
  const session = databaseSessionFor(db)
  return {
    async byId(id) {
      return decode(
        (await db.select({ snapshotJson: t.snapshotJson }).from(t).where(eq(t.id, id)).limit(1))[0],
      )
    },
    async bySource(key, repoId) {
      const [primary] = await db
        .select({ snapshotJson: t.snapshotJson })
        .from(t)
        .where(eq(t.sourceDigest, key))
        .limit(1)
      const direct = decode(primary)
      if (direct) return direct
      // Limit candidate reads by the serialized digest. The decoded source identity below
      // remains the exact match, including the case of every original identifier.
      const engine = engineOf(db)
      const { pattern, escape } = engine.likeEscape(key)
      const aliases = await db
        .select({ snapshotJson: t.snapshotJson })
        .from(t)
        .where(
          and(eq(t.repoId, repoId), engine.likeCaseInsensitive(t.snapshotJson, pattern, escape)),
        )
      return (
        aliases.map(decode).find((row) => row?.sources.some((s) => sourceKey(s) === key)) ?? null
      )
    },
    async open(record, request) {
      const sourceDigest = sourceKey(record.sources[0]!)
      return session.transaction(async (tx) => {
        await tx
          .insert(t)
          .values({
            id: record.id,
            sourceDigest,
            openingRequest: request,
            version: 1,
            repoId: record.repoId,
            createdAt: record.createdAt,
            ...projection(record),
          })
          .onConflictDoNothing()
        const rows = await tx
          .select({ source: t.sourceDigest, snapshotJson: t.snapshotJson })
          .from(t)
          .where(or(eq(t.sourceDigest, sourceDigest), eq(t.openingRequest, request)))
        if (rows.length !== 1 || rows[0]?.source !== sourceDigest)
          throw new ConflictError('review-request-reused', 'Request belongs to another source')
        return decode(rows[0])!
      })
    },
    async list(repoId) {
      return (
        await db
          .select({ snapshotJson: t.snapshotJson })
          .from(t)
          .where(eq(t.repoId, repoId))
          .orderBy(desc(t.updatedAt), asc(t.id))
      ).map((row) => decode(row)!)
    },
    async pending() {
      return (
        await db
          .select({ id: t.id })
          .from(t)
          .where(eq(t.pending, true))
          .orderBy(asc(t.updatedAt), asc(t.id))
      ).map((row) => row.id)
    },
    async update(id, apply, lockOther) {
      return session.transaction(async (tx) => {
        const keys = lockOther && lockOther !== id ? [id, lockOther].sort() : [id]
        for (const key of keys) await engineOf(tx).lockAggregateRoot(tx, t, t.id, key)
        const [current] = await tx
          .select({ version: t.version, snapshotJson: t.snapshotJson })
          .from(t)
          .where(eq(t.id, id))
          .limit(1)
        const value = decode(current)
        if (!value || !current)
          throw new NotFoundError('review-check-not-found', 'Check unavailable')
        const priorOther = lockOther
          ? (
              await tx
                .select({ version: t.version, snapshotJson: t.snapshotJson })
                .from(t)
                .where(eq(t.id, lockOther))
                .limit(1)
            )[0]
          : undefined
        const other = decode(priorOther)
        const result = apply(value, other)
        const save = async (
          row: CheckRecord,
          before: { snapshotJson: string; version: number },
        ) => {
          const next = projection(row)
          if (before.snapshotJson === next.snapshotJson) return
          const changed = await tx
            .update(t)
            .set({ ...next, version: before.version + 1 })
            .where(and(eq(t.id, row.id), eq(t.version, before.version)))
            .returning({ id: t.id })
          if (!changed.length)
            throw new ConflictError('review-check-changed', 'Reload the current revision')
        }
        await save(value, current)
        if (other && priorOther && other.id !== id) await save(other, priorOther)
        return result
      })
    },
  }
}
