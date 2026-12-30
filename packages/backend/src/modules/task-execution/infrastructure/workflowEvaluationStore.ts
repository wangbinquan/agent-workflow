import { and, asc, count, desc, eq, gte, lt, or } from 'drizzle-orm'
import {
  cleanTextValues,
  type EvaluationSummary,
  type EvaluationSpec,
} from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import { ConflictError, NotFoundError } from '@/platform/errors/domainErrors'
import type {
  EvaluationHistoryScope,
  EvaluationStore,
} from '../application/ports/workflowEvaluations'
import type { EvaluationPackage, EvaluationSeries } from '../domain/evaluationPreview'
import {
  evaluationPending,
  evaluationSummary,
  type EvaluationRecord,
} from '../domain/workflowEvaluation'

function decode(row: { snapshotJson: string } | undefined): EvaluationRecord | null {
  return row ? (JSON.parse(row.snapshotJson) as EvaluationRecord) : null
}
const missing = () => new NotFoundError('evaluation-unavailable', 'Evaluation unavailable')
function projection(row: EvaluationRecord) {
  return {
    version: row.version,
    status: row.status,
    updatedAt: row.updatedAt,
    pending: evaluationPending(row),
    summaryJson: JSON.stringify({ ...evaluationSummary(row), origin: row.spec.origin }),
    // It holds what the judging model wrote, and the lists read members of it in SQL.
    snapshotJson: JSON.stringify(cleanTextValues(row)),
  }
}
export function createWorkflowEvaluationStore(db: PersistenceDb): EvaluationStore {
  const { workflowEvaluations: t } = tablesOf(db)
  const session = databaseSessionFor(db)
  const fields = { snapshotJson: t.snapshotJson }
  // Keep the original workflow lineage, plus the author's dataset across
  // baseline changes. Dataset names alone are not globally unique.
  const seriesFields = { workflowId: t.workflowId, seriesJson: t.seriesJson }
  const scopeFilter = (scope: EvaluationHistoryScope) =>
    or(eq(t.workflowId, scope.workflowId), eq(t.ownerUserId, scope.owner))
  const history = (
    scope: EvaluationHistoryScope,
    rows: { workflowId: string; seriesJson: string }[],
  ) =>
    rows.flatMap(({ workflowId, seriesJson }) => {
      const series = JSON.parse(seriesJson) as EvaluationSeries
      return workflowId === scope.workflowId || series.datasetId === scope.datasetId ? [series] : []
    })
  return {
    async get(id) {
      return decode((await db.select(fields).from(t).where(eq(t.id, id)).limit(1))[0])
    },
    async existing(key) {
      return decode((await db.select(fields).from(t).where(eq(t.requestDigest, key)).limit(1))[0])
    },
    async packages(id) {
      const [row] = await db
        .select({ packageJson: t.packageJson })
        .from(t)
        .where(eq(t.id, id))
        .limit(1)
      if (!row) throw missing()
      return JSON.parse(row.packageJson) as EvaluationPackage
    },
    async series(scope) {
      return history(scope, await db.select(seriesFields).from(t).where(scopeFilter(scope)))
    },
    async open(scope, request, create) {
      const { workflowId, owner, datasetId } = scope
      return session.transaction(async (tx) => {
        // The first batch has no row to lock. Serialize both predicates in a
        // fixed order and re-read the same history used for the preview.
        await engineOf(tx).advisoryLock(tx, 'evaluation/series/' + workflowId)
        await engineOf(tx).advisoryLock(
          tx,
          'evaluation/dataset/' + JSON.stringify([owner, datasetId]),
        )
        const current = decode(
          (await tx.select(fields).from(t).where(eq(t.requestDigest, request)).limit(1))[0],
        )
        if (current) return current
        const old = history(scope, await tx.select(seriesFields).from(t).where(scopeFilter(scope)))
        const { row, packages } = create(old)
        await tx
          .insert(t)
          .values({
            id: row.id,
            ownerUserId: row.owner,
            workflowId,
            workflowRevision: row.preview.variants[0]!.method.revision,
            reviewerUserId: row.spec.reviewerId,
            requestDigest: request,
            seriesJson: JSON.stringify(row.series),
            packageJson: JSON.stringify(packages),
            createdAt: row.createdAt,
            ...projection(row),
          })
          .onConflictDoNothing()
        const recorded = decode(
          (await tx.select(fields).from(t).where(eq(t.requestDigest, request)).limit(1))[0],
        )
        if (!recorded) throw new ConflictError('evaluation-insert', 'Could not reserve evaluation')
        return recorded
      })
    },
    async update(id, apply) {
      return session.transaction(async (tx) => {
        await engineOf(tx).lockAggregateRoot(tx, t, t.id, id)
        const row = decode((await tx.select(fields).from(t).where(eq(t.id, id)).limit(1))[0])
        if (!row) throw missing()
        const before = row.version
        const result = apply(row)
        if (before !== row.version) {
          const changed = await tx
            .update(t)
            .set(projection(row))
            .where(and(eq(t.id, id), eq(t.version, before)))
            .returning({ id: t.id })
          if (!changed.length)
            throw new ConflictError('evaluation-changed', 'Reload the evaluation')
        }
        return result
      })
    },
    async list(user, query) {
      const scoped = query.groupId || query.originId || query.originType || query.checkId
      const path = (...keys: string[]) =>
        engineOf(db).jsonPathText(t.snapshotJson, ['spec', ...keys])
      const filter = and(
        query.groupId ? eq(path('origin', 'groupId'), query.groupId) : undefined,
        query.originId ? eq(path('origin', 'subjectId'), query.originId) : undefined,
        query.originType ? eq(path('origin', 'type'), query.originType) : undefined,
        scoped || query.workflowId || query.revision
          ? eq(t.ownerUserId, user)
          : or(eq(t.ownerUserId, user), eq(t.reviewerUserId, user)),
        query.workflowId ? eq(t.workflowId, query.workflowId) : undefined,
        query.revision ? eq(t.workflowRevision, query.revision) : undefined,
        query.status ? eq(t.status, query.status) : undefined,
        query.from !== undefined ? gte(t.createdAt, query.from) : undefined,
        query.to !== undefined ? lt(t.createdAt, query.to) : undefined,
      )
      return session.snapshotRead(async (tx) => {
        if (query.checkId) {
          // Check references can occur on any case, including a historical trial.
          // Scan compact batches before pagination. Never read run receipts or packages.
          const items: EvaluationSummary[] = []
          let total = 0
          for (let offset = 0; ; offset += 40) {
            const page = await tx
              .select({
                summary: t.summaryJson,
                cases: engineOf(db).jsonPathArray(t.snapshotJson, ['spec', 'cases']),
              })
              .from(t)
              .where(filter)
              .orderBy(desc(t.updatedAt), asc(t.id))
              .offset(offset)
              .limit(40)
            for (const r of page) {
              const cases = JSON.parse(String(r.cases)) as EvaluationSpec['cases']
              if (!cases.some((c) => c.checkRef?.id === query.checkId)) continue
              if (Math.floor(total / query.size) === query.page - 1)
                items.push(JSON.parse(r.summary) as EvaluationSummary)
              total++
            }
            if (page.length < 40) break
          }
          return { items, total }
        }
        const [n] = await tx.select({ n: count() }).from(t).where(filter)
        const rows = await tx
          .select({ summary: t.summaryJson })
          .from(t)
          .where(filter)
          .orderBy(desc(t.updatedAt), asc(t.id))
          .offset((query.page - 1) * query.size)
          .limit(query.size)
        return {
          items: rows.map((r) => JSON.parse(r.summary) as EvaluationSummary),
          total: n?.n ?? 0,
        }
      })
    },
    async pending() {
      return (
        await db
          .select({ id: t.id })
          .from(t)
          .where(eq(t.pending, true))
          .orderBy(asc(t.updatedAt), asc(t.id))
      ).map((r) => r.id)
    },
  }
}
