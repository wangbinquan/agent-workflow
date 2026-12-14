import { and, eq, asc, desc } from 'drizzle-orm'
import type { CapabilityGroupSummary } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { engineOf, databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { ConflictError } from '@/platform/errors/domainErrors'
import type { CapabilityStore } from '../application/ports/evaluationFacts'
import { groupSummary, groupVersions, type GroupRecord } from '../domain/capabilityGroups'

const decode = (v: { snapshotJson: string } | undefined) =>
  v ? (JSON.parse(v.snapshotJson) as GroupRecord) : null
const changed = () =>
  new ConflictError('capability-group-changed', 'Check the current group revisions before saving')
export function createCapabilityGroupStore(db: PersistenceDb): CapabilityStore {
  const { capabilityGroups: t } = tablesOf(db)
  const visible = (user: string, scope: string) =>
    and(eq(t.ownerUserId, user), eq(t.scopeKey, scope))
  const read = (v: { summary: string }) => JSON.parse(v.summary) as CapabilityGroupSummary
  return {
    async list(user, scope) {
      return (
        await db
          .select({ summary: t.summaryJson })
          .from(t)
          .where(visible(user, scope))
          .orderBy(desc(t.updatedAt), asc(t.id))
      ).map(read)
    },
    async get(user, scope, id) {
      return decode(
        (
          await db
            .select({ snapshotJson: t.snapshotJson })
            .from(t)
            .where(and(visible(user, scope), eq(t.id, id)))
            .limit(1)
        )[0],
      )
    },
    async save(value, expectedVersion, key, digest, priorGroups) {
      const { author: user, scope, id, version, savedAt } = value
      return databaseSessionFor(db).transaction(async (tx) => {
        await engineOf(tx).advisoryLock(tx, 'capability-groups/' + user + '/' + scope)
        const row: GroupRecord = decode(
          (
            await tx
              .select({ snapshotJson: t.snapshotJson })
              .from(t)
              .where(and(visible(user, scope), eq(t.id, id)))
              .limit(1)
          )[0],
        ) ?? { id, scope, user, versions: [], requests: {} }
        const prior = row.requests[key]
        if (prior) {
          if (prior.digest !== digest) throw changed()
          return row.versions[prior.version - 1]!
        }
        const all = (
          await tx.select({ summary: t.summaryJson }).from(t).where(visible(user, scope))
        ).map(read)
        if (
          groupVersions(all) !== priorGroups ||
          row.versions.length !== expectedVersion ||
          version !== expectedVersion + 1
        )
          throw changed()
        row.requests[key] = { digest, version }
        row.versions.push(value)
        const fields = {
          name: value.name,
          version,
          summaryJson: JSON.stringify(groupSummary(row)),
          snapshotJson: JSON.stringify(row),
          updatedAt: savedAt,
        }
        if (!expectedVersion)
          await tx
            .insert(t)
            .values({ id, scopeKey: scope, ownerUserId: user, createdAt: savedAt, ...fields })
        else {
          const rows = await tx
            .update(t)
            .set(fields)
            .where(and(visible(user, scope), eq(t.id, id), eq(t.version, expectedVersion)))
            .returning({ id: t.id })
          if (!rows.length) throw changed()
        }
        return value
      })
    },
  }
}
