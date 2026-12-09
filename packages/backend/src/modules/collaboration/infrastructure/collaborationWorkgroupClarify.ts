import type { TaskExecutionParticipantBindings } from './taskExecutionParticipantBindings'
import { createClarifyAnswerWritePort } from './clarifyAnswerWrite'

import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  type WorkgroupAssignmentStatus,
  parseBatchShardKey,
  parseMsgShardKey,
  resolveClarifyBudget,
  wgClarifyAskerKey,
  workgroupHasHumanMember,
  WORKGROUP_TURN_LEADER_NODE_ID as WG_LEADER_NODE_ID,
  type TaskWsMessage,
} from '@agent-workflow/shared'

import { and, eq, inArray } from 'drizzle-orm'

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { RealtimeTopicFamily } from '@/platform/websocket/broadcaster'
import type {
  CollaborationAutonomousDismissalInput,
  CollaborationAutonomousDismissalResult,
  CollaborationClarifySuppressionInput,
} from '@/modules/task-execution/public/types'
import { createClarifyDirectiveStore } from './clarifyDirectiveStore'

function canRequeueAssignment(
  from: WorkgroupAssignmentStatus,
  to: WorkgroupAssignmentStatus,
): boolean {
  return from === 'awaiting_human' && (to === 'open' || to === 'dispatched')
}

async function countClarifyAsks(
  db: PersistenceDb,
  taskId: string,
  askerKey: string,
): Promise<number> {
  const { clarifyRounds } = tablesOf(db)
  const rows = await db
    .select({ nodeId: clarifyRounds.askingNodeId, shardKey: clarifyRounds.askingShardKey })
    .from(clarifyRounds)
    .where(and(eq(clarifyRounds.kind, 'self'), eq(clarifyRounds.taskId, taskId)))
  return rows.filter(
    (row) => wgClarifyAskerKey(row.nodeId, row.shardKey, WG_LEADER_NODE_ID) === askerKey,
  ).length
}

/** 实时反问许可（预算 / 已问次数 / stop 指令）：一份实现，两个 provider 共用。 */
export async function isTaskClarifySuppressed(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  input: CollaborationClarifySuppressionInput,
): Promise<boolean> {
  const row = (
    await taskExecutionParticipants
      .createTaskGateQueries(db)
      .listDispatchContexts([input.taskId])
      .then((rows) => rows.map((row) => ({ config: row.workgroupConfig })))
  )[0]
  if (row?.config === null || row?.config === undefined) return false
  try {
    const parsed = row.config.runtime.raw as { members?: unknown; clarifyBudget?: number }
    if (!Array.isArray(parsed.members)) return false
    const members = parsed.members.filter(
      (member): member is { memberType: 'agent' | 'human' } =>
        typeof member === 'object' && member !== null && 'memberType' in member,
    )
    if (!workgroupHasHumanMember(members)) return true
    if (input.nodeId === undefined) return false
    const budget = resolveClarifyBudget({ clarifyBudget: parsed.clarifyBudget })
    if (budget <= 0) return true
    const askerKey = wgClarifyAskerKey(input.nodeId, input.shardKey ?? null, WG_LEADER_NODE_ID)
    const directive = await createClarifyDirectiveStore(
      taskExecutionParticipants.createTaskClarifyDirectivePersistence(db),
    ).get({
      taskId: input.taskId,
      nodeId: input.nodeId,
      shardKey: askerKey,
    })
    if (directive?.directive === 'stop') return true
    return (await countClarifyAsks(db, input.taskId, askerKey)) >= budget
  } catch {
    return false
  }
}

/**
 * Atomically closes every open self-clarify park and requeues its workgroup
 * assignment. Broadcasts are emitted only after the transaction lands (RFC-669: on the application's task topic).
 */
export async function dismissOpenClarifyParksForAutonomous(
  db: PersistenceDb,
  taskExecutionParticipants: TaskExecutionParticipantBindings,
  input: CollaborationAutonomousDismissalInput,
  realtime: RealtimeTopicFamily<TaskWsMessage>,
): Promise<CollaborationAutonomousDismissalResult> {
  const resolvedMode =
    input.mode ??
    (await (async () => {
      const row = (
        await taskExecutionParticipants
          .createTaskGateQueries(db)
          .listDispatchContexts([input.taskId])
          .then((rows) => rows.map((row) => ({ config: row.workgroupConfig })))
      )[0]
      if (row?.config === null || row?.config === undefined) return 'leader_worker'
      return row.config.launch.mode ?? 'leader_worker'
    })())

  const result = await databaseSessionFor(db).transaction(async (tx) => {
    let dismissedSessionCount = 0
    const dismissedSessions: Array<{ nodeRunId: string; nodeId: string }> = []
    const requeuedAssignments: Array<{ id: string; to: WorkgroupAssignmentStatus }> = []
    const { workgroupAssignments } = tablesOf(tx)
    const { clarifyRounds } = tablesOf(tx)
    const open = await tx
      .select({
        id: clarifyRounds.id,
        nodeRunId: clarifyRounds.intermediaryNodeRunId,
        nodeId: clarifyRounds.intermediaryNodeId,
        shardKey: clarifyRounds.askingShardKey,
      })
      .from(clarifyRounds)
      .where(
        and(
          eq(clarifyRounds.kind, 'self'),
          eq(clarifyRounds.taskId, input.taskId),
          eq(clarifyRounds.status, 'awaiting_human'),
        ),
      )

    for (const round of open) {
      dismissedSessionCount += 1
      const parked = await taskExecutionParticipants
        .createNodeRunQueries(tx)
        .readFields(round.nodeRunId, ['status'])
      if (parked?.status === 'awaiting_human') {
        await taskExecutionParticipants
          .createHumanGateNodeRunStateParticipantInTx(tx)
          .setNodeRunStatus({
            nodeRunId: round.nodeRunId,
            to: 'canceled',
            allowedFrom: ['awaiting_human'],
            extra: {
              identity: {
                finishedAt: Date.now(),
                errorMessage: 'wg-clarify-disabled',
              },
            },
            reason: 'wg-clarify-disabled',
          })
        dismissedSessions.push({ nodeRunId: round.nodeRunId, nodeId: round.nodeId })
      }
      await createClarifyAnswerWritePort(db).transition(
        {
          roundId: round.id,
          kind: 'cancel',
          expectedStatus: 'awaiting_human',
        },
        tx,
      )

      const shard = round.shardKey
      if (shard === null || parseMsgShardKey(shard) !== null) continue
      const batch = parseBatchShardKey(shard)
      const assignmentIds = batch === null ? [shard] : batch.assignmentIds
      const to: WorkgroupAssignmentStatus = resolvedMode === 'free_collab' ? 'open' : 'dispatched'
      if (!canRequeueAssignment('awaiting_human', to)) {
        throw new Error(`illegal workgroup assignment transition awaiting_human -> ${to}`)
      }
      const requeued = await tx
        .update(workgroupAssignments)
        .set({
          status: to,
          nodeRunId: null,
          ...(resolvedMode === 'free_collab' ? { assigneeMemberId: null } : {}),
          updatedAt: Date.now(),
        })
        .where(
          and(
            inArray(workgroupAssignments.id, assignmentIds),
            eq(workgroupAssignments.taskId, input.taskId),
            eq(workgroupAssignments.status, 'awaiting_human'),
          ),
        )
        .returning({ id: workgroupAssignments.id })
      for (const assignment of requeued) requeuedAssignments.push({ id: assignment.id, to })
    }

    return {
      dismissedSessions: dismissedSessionCount,
      canceledParkRuns: dismissedSessions,
      requeuedAssignments,
    }
  })

  for (const run of result.canceledParkRuns) {
    realtime.publish(input.taskId, {
      id: -1,
      type: 'node.status',
      nodeRunId: run.nodeRunId,
      nodeId: run.nodeId,
      status: 'canceled',
    })
  }
  for (const assignment of result.requeuedAssignments) {
    realtime.publish(input.taskId, {
      id: -1,
      type: 'wg.assignment.updated',
      assignmentId: assignment.id,
      status: assignment.to,
    })
  }
  return result
}
