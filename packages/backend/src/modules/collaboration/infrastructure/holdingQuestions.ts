// What holds a node back until a person has acted: it does not count as done, and nothing behind it goes on. The scheduler
// asks at every step (`taskDagCollaborationOperations.ts`); the board says beforehand what comes of sending a question.
import { and, eq, inArray, isNotNull, isNull, ne, or } from 'drizzle-orm'
import type { TaskDagOpenClarifyEvidence } from '@/modules/task-execution/public/types'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { HoldingQuestions } from '../application/ports/taskQuestionBoard'
import type { TaskDagParkEntry } from './taskDagCollaborationReads'

export async function loadOpenClarifyEvidence(
  db: PersistenceDb,
  taskId: string,
): Promise<TaskDagOpenClarifyEvidence> {
  const { clarifyRounds } = tablesOf(db)
  const rows = await db
    .select({
      nodeId: clarifyRounds.intermediaryNodeId,
      askingRunId: clarifyRounds.askingNodeRunId,
    })
    .from(clarifyRounds)
    .where(
      and(
        eq(clarifyRounds.taskId, taskId),
        eq(clarifyRounds.status, 'awaiting_human'),
        inArray(clarifyRounds.kind, ['self', 'cross']),
      ),
    )
  return Object.freeze({
    clarifyNodeIds: new Set(rows.map((row) => row.nodeId)),
    askingRunIds: new Set(
      rows.flatMap((row) =>
        row.askingRunId === null || row.askingRunId.length === 0 ? [] : [row.askingRunId],
      ),
    ),
  })
}

/**
 * The runs that have asked and have not been told yet. The answer may still be missing; it may be written and not sent; or it
 * is sent and has to wait until another node has run. A run whose questions have all gone to other nodes, and one whose round
 * was called off, wait for nothing.
 */
export async function loadRunsWaitingForAnswers(
  db: PersistenceDb,
  taskId: string,
): Promise<ReadonlySet<string>> {
  const { taskQuestions, clarifyRounds } = tablesOf(db)
  const { askingRunIds } = await loadOpenClarifyEvidence(db, taskId)
  const untold = await db
    .select({ askingRunId: clarifyRounds.askingNodeRunId })
    .from(taskQuestions)
    .innerJoin(
      clarifyRounds,
      eq(taskQuestions.originNodeRunId, clarifyRounds.intermediaryNodeRunId),
    )
    .where(
      and(
        eq(taskQuestions.taskId, taskId),
        eq(clarifyRounds.status, 'answered'),
        inArray(taskQuestions.roleKind, ['self', 'questioner']),
        isNotNull(taskQuestions.sealedAt),
        isNull(taskQuestions.triggerRunId),
        ne(taskQuestions.confirmation, 'confirmed'),
        or(
          isNull(taskQuestions.overrideTargetNodeId),
          eq(taskQuestions.overrideTargetNodeId, taskQuestions.defaultTargetNodeId),
        ),
      ),
    )
  return new Set([
    ...askingRunIds,
    ...untold.flatMap(({ askingRunId }) => (askingRunId === null ? [] : [askingRunId])),
  ])
}

const parkEntryOf = (taskQuestions: ReturnType<typeof tablesOf>['taskQuestions']) => ({
  id: taskQuestions.id,
  dispatchedAt: taskQuestions.dispatchedAt,
  stagedAt: taskQuestions.stagedAt,
  autoDispatchDeferredAt: taskQuestions.autoDispatchDeferredAt,
  triggerRunId: taskQuestions.triggerRunId,
  defaultTargetNodeId: taskQuestions.defaultTargetNodeId,
  overrideTargetNodeId: taskQuestions.overrideTargetNodeId,
})

/** Of `loadParkEntries`, the questions that go to a node that did not ask them. */
export async function loadDesignerParkEntries(
  db: PersistenceDb,
  taskId: string,
): Promise<readonly (TaskDagParkEntry & { readonly id: string })[]> {
  const { taskQuestions, clarifyRounds } = tablesOf(db)
  // RFC-120 T9 (Codex H2): a directive='stop' round skips the designer rerun — never park on it. Somebody may still send
  // it on the board, and from then on its node owes the rerun like any other.
  const clarifyDesigner = await db
    .select(parkEntryOf(taskQuestions))
    .from(taskQuestions)
    .innerJoin(
      clarifyRounds,
      eq(taskQuestions.originNodeRunId, clarifyRounds.intermediaryNodeRunId),
    )
    .where(
      and(
        eq(taskQuestions.taskId, taskId),
        eq(taskQuestions.roleKind, 'designer'),
        ne(taskQuestions.confirmation, 'confirmed'),
        eq(clarifyRounds.status, 'answered'),
        or(eq(clarifyRounds.directive, 'continue'), isNotNull(taskQuestions.dispatchedAt)),
      ),
    )
  // RFC-120 §15 (Codex impl-gate H1): a MANUAL designer row has a synthetic origin with NO clarify
  // round, so the INNER JOIN above misses it — yet an undispatched manual row with a handler MUST
  // park its node exactly like a clarify designer row.
  const manualDesigner = await db
    .select(parkEntryOf(taskQuestions))
    .from(taskQuestions)
    .where(
      and(
        eq(taskQuestions.taskId, taskId),
        eq(taskQuestions.roleKind, 'designer'),
        eq(taskQuestions.sourceKind, 'manual'),
        ne(taskQuestions.confirmation, 'confirmed'),
      ),
    )
  return [...clarifyDesigner, ...manualDesigner]
}

/** The questions and answers that hold their node back as long as they are not sent, sent ones included. */
export async function loadParkEntries(
  db: PersistenceDb,
  taskId: string,
): Promise<readonly (TaskDagParkEntry & { readonly id: string })[]> {
  const { taskQuestions } = tablesOf(db)
  const designer = await loadDesignerParkEntries(db, taskId)
  const selfQuestioner = await db
    .select(parkEntryOf(taskQuestions))
    .from(taskQuestions)
    .where(
      and(
        eq(taskQuestions.taskId, taskId),
        inArray(taskQuestions.roleKind, ['self', 'questioner']),
        ne(taskQuestions.confirmation, 'confirmed'),
        isNotNull(taskQuestions.sealedAt),
      ),
    )
  return Object.freeze([...designer, ...selfQuestioner])
}

export async function readHoldingQuestions(
  db: PersistenceDb,
  taskId: string,
): Promise<HoldingQuestions> {
  const [entries, { askingRunIds }] = await Promise.all([
    loadParkEntries(db, taskId),
    loadOpenClarifyEvidence(db, taskId),
  ])
  return { entryIds: new Set(entries.map((entry) => entry.id)), askingRunIds }
}
