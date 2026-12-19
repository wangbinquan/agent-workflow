import { and, asc, desc, eq, inArray, isNull, lt, or } from 'drizzle-orm'
import type { ReviewTaskOption } from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import type { ReviewRunFacts } from '../application/ports/reviewRuns'
import type { TaskExecutionOutcomeReadModel } from '../public/types'
import { taskReadColumns } from './taskRepositorySql'
import { taskMountWorktreePath } from '../domain/taskMountPath'
import { storedWorkspaceRef } from '@/modules/source-control/public/types'
import { getExecutionOutcome } from './executionOutcome'
import { reviewDigest } from '../domain/reviewExperiment'

interface RepoIdentity {
  cachedRepoId: string | null
  repoUrl: string | null
  repoPath: string
  mountPath: string
}
function key(m: RepoIdentity) {
  return m.cachedRepoId ?? 'local-' + reviewDigest(m.repoUrl || m.repoPath)
}
function label(m: RepoIdentity) {
  return (
    m.mountPath ||
    m.repoPath.split(/[/\\]/u).filter(Boolean).at(-1) ||
    m.cachedRepoId ||
    'repository'
  )
}

export function createReviewRunFacts(
  db: PersistenceDb,
  outcome: TaskExecutionOutcomeReadModel,
): ReviewRunFacts {
  const {
    tasks,
    taskExecutionGenerations: generations,
    taskRepositoryMounts: mounts,
  } = tablesOf(db)
  const fields = taskReadColumns(db)
  return {
    async production(taskId) {
      const [row] = await db
        .select({ purpose: tasks.executionPurpose })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
      return !row || row.purpose === 'production'
    },
    async reviewCase(taskId) {
      const [row] = await db
        .select({
          name: tasks.name,
          startedAt: tasks.startedAt,
          caseId: fields.digitalEmployeeCaseId,
        })
        .from(tasks)
        .where(
          and(
            eq(tasks.id, taskId),
            eq(tasks.catalogVisibility, 'internal'),
            isNull(tasks.deletedAt),
          ),
        )
        .limit(1)
      return row?.caseId ? { ...row, caseId: row.caseId } : null
    },
    async choices(search) {
      const engine = engineOf(db)
      const term = search.q ? engine.likeEscape(search.q) : undefined
      const matching = await db
        .select({ id: tasks.id, name: tasks.name, startedAt: tasks.startedAt })
        .from(tasks)
        .where(
          and(
            eq(tasks.executionPurpose, 'production'),
            eq(tasks.catalogVisibility, 'public'),
            isNull(tasks.deletedAt),
            search.taskId ? eq(tasks.id, search.taskId) : undefined,
            search.taskIds ? inArray(tasks.id, search.taskIds) : undefined,
            search.repoId && !search.repoId.startsWith('local-')
              ? inArray(
                  tasks.id,
                  db
                    .select({ id: mounts.taskId })
                    .from(mounts)
                    .where(eq(mounts.cachedRepoId, search.repoId)),
                )
              : undefined,
            search.before ? lt(tasks.startedAt, search.before) : undefined,
            term && search.q
              ? or(
                  engine.likeCaseInsensitive(tasks.name, term.pattern, term.escape),
                  eq(tasks.id, search.q),
                )
              : undefined,
          ),
        )
        .orderBy(desc(tasks.startedAt), asc(tasks.id))
        .limit(60)
      if (!matching.length) return []
      const repos = await db
        .select({
          taskId: mounts.taskId,
          cachedRepoId: mounts.cachedRepoId,
          mountPath: mounts.mountPath,
          repoPath: mounts.repoPath,
          repoUrl: mounts.repoUrl,
        })
        .from(mounts)
        .where(
          inArray(
            mounts.taskId,
            matching.map((t) => t.id),
          ),
        )
        .orderBy(asc(mounts.ordinal))
      const results: ReviewTaskOption[] = []
      for (const task of matching) {
        const options = repos
          .filter(
            (r) =>
              r.taskId === task.id &&
              (r.cachedRepoId || r.repoUrl || r.repoPath) &&
              (!search.repoId || key(r) === search.repoId),
          )
          .map((r) => ({ id: key(r), name: label(r) }))
        if (options.length) results.push({ ...task, repos: options })
      }
      return results
    },
    source(taskId, repoId) {
      return databaseSessionFor(db).snapshotRead(async (tx) => {
        const [row] = await tx
          .select({
            id: tasks.id,
            name: tasks.name,
            input: fields.inputs,
            root: tasks.rootTaskId,
            parent: tasks.parentTaskId,
            relaunched: tasks.relaunchSourceTaskId,
            workspace: tasks.workspaceRootRef,
            caseId: fields.digitalEmployeeCaseId,
            termination: fields.sourceTerminationBinding,
            fireId: fields.webhookFireId,
          })
          .from(tasks)
          .where(
            and(
              eq(tasks.id, taskId),
              eq(tasks.catalogVisibility, 'public'),
              eq(tasks.executionPurpose, 'production'),
              isNull(tasks.deletedAt),
            ),
          )
          .limit(1)
        if (!row) return null
        const candidates = (
          await tx
            .select({
              cachedRepoId: mounts.cachedRepoId,
              repoUrl: mounts.repoUrl,
              repoPath: mounts.repoPath,
              mountPath: mounts.mountPath,
              baseCommit: mounts.baseCommit,
            })
            .from(mounts)
            .where(eq(mounts.taskId, taskId))
        ).filter((m) => key(m) === repoId)
        const mount = candidates[0]
        if (!mount || candidates.length !== 1) return null
        // A relaunch starts a new engine root. Keep its provenance separate from call depth
        // and walk both edges, including a relaunch of a child of another relaunch.
        const ancestry = new Set([taskId])
        // Engine roots are local to each launch. Use the unique originating
        // root (and its case or trigger) as the family across relaunches.
        type Lineage = Pick<
          typeof row,
          'id' | 'parent' | 'root' | 'relaunched' | 'caseId' | 'termination' | 'fireId'
        >
        const origins = new Map<string, Lineage>()
        const pending: (string | null)[] = []
        function follow(task: Lineage) {
          if (!task.parent && !task.relaunched && task.root === task.id) origins.set(task.id, task)
          pending.push(task.parent, task.root, task.relaunched)
        }
        follow(row)
        let complete = true
        while (pending.length) {
          const id = pending.pop()
          if (!id || ancestry.has(id)) continue
          if (ancestry.size >= 64) {
            complete = false
            break
          }
          ancestry.add(id)
          const [next] = await tx
            .select({
              id: tasks.id,
              parent: tasks.parentTaskId,
              root: tasks.rootTaskId,
              relaunched: tasks.relaunchSourceTaskId,
              caseId: fields.digitalEmployeeCaseId,
              termination: fields.sourceTerminationBinding,
              fireId: fields.webhookFireId,
            })
            .from(tasks)
            .where(eq(tasks.id, id))
            .limit(1)
          if (next) follow(next)
          else complete = false
        }
        let input: unknown = null
        try {
          input = JSON.parse(row.input)
        } catch {
          /* legacy unknown origin */
        }
        const origin = complete && origins.size === 1 ? origins.values().next().value : null
        const source =
          origin?.caseId ??
          origin?.termination ??
          origin?.fireId ??
          row.caseId ??
          row.termination ??
          row.fireId
        return {
          taskId,
          repoId,
          name: row.name,
          input,
          root: origin?.id ?? null,
          ancestry: [...ancestry],
          sourceRef: source ? reviewDigest(source) : null,
          baseline: mount.baseCommit,
          workspace:
            taskMountWorktreePath(storedWorkspaceRef(row.workspace), mount.mountPath) || null,
          mount: mount.mountPath,
        }
      })
    },
    async existing(taskId) {
      const [row] = await db
        .select({
          purpose: tasks.executionPurpose,
          owner: tasks.ownerUserId,
          status: tasks.status,
          startedAt: tasks.startedAt,
          finishedAt: tasks.finishedAt,
          summary: tasks.errorSummary,
          message: tasks.errorMessage,
        })
        .from(tasks)
        .where(eq(tasks.id, taskId))
        .limit(1)
      if (!row) return null
      const [selected] = await db
        .select({ generation: generations.generationSeq })
        .from(generations)
        .where(eq(generations.taskId, taskId))
        .orderBy(desc(generations.generationSeq))
        .limit(1)
      const port =
        row.status === 'done'
          ? (await getExecutionOutcome(outcome, taskId)).outputs.reviewResult
          : undefined
      return {
        ...row,
        error: [row.summary, row.message].filter(Boolean).join(' · ') || null,
        generation: selected?.generation ?? null,
        raw: port?.active === false ? null : (port?.content ?? null),
      }
    },
  }
}
