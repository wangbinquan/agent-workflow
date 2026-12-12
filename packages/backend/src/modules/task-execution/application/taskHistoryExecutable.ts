// RFC-694 (RFC-294 S15 batch 9) — the task history executable check, moved verbatim from
// `infrastructure/taskRecoveryOperations.ts` (HEAD c5d064a, `assertTaskHistoryExecutableInTx`) over the history fragment
// of a transaction's session (`application/ports/taskResume.ts`; one implementation of the statements,
// `infrastructure/taskHistoryExecutableSession.ts`, composed into the continuation admission session and into RFC-681's
// task route command session). The resume's admission and the node retry's snapshot read and admission call it.
import { ConflictError } from '@/platform/errors/domainErrors'
import type { TaskHistoryExecutableSession } from './ports/taskResume'

/** Admission covers the rows execution will use; recorded provenance is not an execution dependency. */
export async function assertTaskHistoryExecutable(
  session: TaskHistoryExecutableSession,
  action: 'resume' | 'retry',
  taskId: string,
  requestedRunIds: readonly string[] = [],
): Promise<void> {
  if (!session.historyRestrictionsBound())
    throw new Error('task-history-restriction-provider-required')
  const selected = await session.listSelectedRunIds(taskId)
  const held = await session.listLeasedRunIds(taskId)
  const ids = new Set([
    ...requestedRunIds,
    ...selected.flatMap((row) => (row.id === null ? [] : [row.id])),
    ...held.flatMap((row) => (row.id === null ? [] : [row.id])),
  ])
  const history = await session.taskRunHistory(taskId)
  const newestTopLevel = new Map<string, (typeof history)[number]>()
  const pendingSlots = new Map<string, (typeof history)[number]>()
  for (const row of history) {
    if (row.parentNodeRunId === null) newestTopLevel.set(row.nodeId, row)
    if (row.status !== 'pending') continue
    if (row.slot?.kind === 'workgroup-host') ids.add(row.id)
    if (row.slot?.kind === 'node' && !row.structurallySuperseded)
      pendingSlots.set(JSON.stringify(row.slot), row)
  }
  for (const row of newestTopLevel.values())
    if ((row.status === 'failed' || row.status === 'interrupted') && row.childTaskId === null)
      ids.add(row.id)
  for (const row of pendingSlots.values()) ids.add(row.id)
  const decision = await session.checkHistoryRestrictions({
    action,
    taskId,
    nodeRunIds: [...ids].sort(),
    gates: [],
  })
  if (!decision.allowed)
    throw new ConflictError(
      'history-only',
      `task ${taskId} has history-only ${action} dependencies`,
      { restrictions: decision.restrictions },
    )
  for (let offset = 0; offset < ids.size; offset += 400) {
    const batch = [...ids].slice(offset, offset + 400)
    const rows = await session.listRunRecordModes(taskId, batch)
    if (rows.length !== batch.length || rows.some((row) => row.recordMode !== 'executable'))
      throw new ConflictError(
        'history-only',
        `task ${taskId} has unresolved ${action} dependencies`,
      )
  }
}
