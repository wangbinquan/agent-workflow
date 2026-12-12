// RFC-172 / RFC-181 — the workgroup's live clarify permit and the autonomous dismissal of open clarify parks. RFC-684
// (RFC-294 S15 batch 5b): moved from HEAD 752ef5deb's `infrastructure/collaborationWorkgroupClarify.ts`; the reads go
// through the clarify round read port, the dismissal's one transaction is the clarify round runner's `dismissal`
// (`application/ports/clarifyRounds.ts`), whose session members are HEAD's calls one by one — the callback below is
// HEAD's transaction body, the illegal transition still thrown inside it — and the frames go through the broadcast
// dependency after the runner returns.
import {
  parseBatchShardKey,
  parseMsgShardKey,
  resolveClarifyBudget,
  wgClarifyAskerKey,
  workgroupHasHumanMember,
  WORKGROUP_TURN_LEADER_NODE_ID as WG_LEADER_NODE_ID,
  type WorkgroupAssignmentStatus,
} from '@agent-workflow/shared'
// RFC-693: the ask gate's rule keeps HEAD's leader node id import (task-execution's public commands consume it).
import { WORKGROUP_TURN_LEADER_NODE_ID } from '@/modules/task-execution/public/commands'
import type {
  CollaborationAutonomousDismissalInput,
  CollaborationAutonomousDismissalResult,
  CollaborationClarifySuppressionInput,
} from '@/modules/task-execution/public/types'
import type {
  ClarifyRoundReads,
  WorkgroupClarifyAskInput,
  WorkgroupClarifyDependencies,
} from '../ports/clarifyRounds'

function canRequeueAssignment(
  from: WorkgroupAssignmentStatus,
  to: WorkgroupAssignmentStatus,
): boolean {
  return from === 'awaiting_human' && (to === 'open' || to === 'dispatched')
}

async function countClarifyAsks(
  reads: Pick<ClarifyRoundReads, 'selfRoundAskers'>,
  taskId: string,
  askerKey: string,
): Promise<number> {
  const rows = await reads.selfRoundAskers(taskId)
  return rows.filter(
    (row) => wgClarifyAskerKey(row.nodeId, row.shardKey, WG_LEADER_NODE_ID) === askerKey,
  ).length
}

/** 实时反问许可（预算 / 已问次数 / stop 指令）：一份实现，两个 provider 共用。 */
export async function isTaskClarifySuppressed(
  reads: Pick<ClarifyRoundReads, 'dispatchContexts' | 'askerDirective' | 'selfRoundAskers'>,
  input: CollaborationClarifySuppressionInput,
): Promise<boolean> {
  const row = (await reads.dispatchContexts(input.taskId))[0]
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
    const directive = await reads.askerDirective({
      taskId: input.taskId,
      nodeId: input.nodeId,
      shardKey: askerKey,
    })
    if (directive?.directive === 'stop') return true
    return (await countClarifyAsks(reads, input.taskId, askerKey)) >= budget
  } catch {
    return false
  }
}

/**
 * RFC-359 W1-T7e —— 「这个工作组 asker 此刻能否向人反问」的**一份**判定，两个引擎共用（RFC-207 §1.3 / §3.7.2：唯一的
 * 判定点——派发侧把它同时喂给协议块与 `clarifyEnabled`）。RFC-693 (RFC-294 S15 batch 11): moved verbatim from HEAD
 * fccd590's `infrastructure/workgroupClarifyAskGate.ts` (`resolveWorkgroupClarifyAllowed`); the directive read and the
 * ask count go through the round read port (`askGateDirective`, `selfRoundAskers` — the same statement HEAD's
 * `countWorkgroupClarifyAsks` issued). Not merged with `isTaskClarifySuppressed`: the inputs and the error handling differ.
 */
export async function isWorkgroupClarifyAskAllowed(
  reads: Pick<ClarifyRoundReads, 'askGateDirective' | 'selfRoundAskers'>,
  input: WorkgroupClarifyAskInput,
): Promise<boolean> {
  if (!workgroupHasHumanMember(input.members)) return false
  const budget = resolveClarifyBudget({ clarifyBudget: input.clarifyBudget })
  if (budget <= 0) return false
  const askerKey = wgClarifyAskerKey(input.nodeId, input.shardKey, WORKGROUP_TURN_LEADER_NODE_ID)
  // 人类明确让这个 asker 停下——优先于任何剩余预算。
  const directive = await reads.askGateDirective(input.taskId, input.nodeId, askerKey)
  if (directive === 'stop') {
    return false
  }
  return (await countClarifyAsks(reads, input.taskId, askerKey)) < budget
}

/**
 * Atomically closes every open self-clarify park and requeues its workgroup
 * assignment. Broadcasts are emitted only after the transaction lands (RFC-669: on the application's task topic).
 * RFC-677: the requeue is task-execution's participant, called on this transaction after the round's cancel.
 */
export async function dismissOpenClarifyParksForAutonomous(
  dependencies: WorkgroupClarifyDependencies,
  input: CollaborationAutonomousDismissalInput,
): Promise<CollaborationAutonomousDismissalResult> {
  const resolvedMode =
    input.mode ??
    (await (async () => {
      const row = (await dependencies.reads.dispatchContexts(input.taskId))[0]
      if (row?.config === null || row?.config === undefined) return 'leader_worker'
      return row.config.launch.mode ?? 'leader_worker'
    })())

  const result = await dependencies.transactions.dismissal(async (session) => {
    let dismissedSessionCount = 0
    const dismissedSessions: Array<{ nodeRunId: string; nodeId: string }> = []
    const requeuedAssignments: Array<{ id: string; to: WorkgroupAssignmentStatus }> = []
    const open = await session.openSelfRounds(input.taskId)

    for (const round of open) {
      dismissedSessionCount += 1
      const parked = await session.parkRunStatus(round.nodeRunId)
      if (parked?.status === 'awaiting_human') {
        await session.setNodeRunStatus({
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
      await session.cancelRound(round.id)

      const shard = round.shardKey
      if (shard === null || parseMsgShardKey(shard) !== null) continue
      const batch = parseBatchShardKey(shard)
      const assignmentIds = batch === null ? [shard] : batch.assignmentIds
      const to: WorkgroupAssignmentStatus = resolvedMode === 'free_collab' ? 'open' : 'dispatched'
      if (!canRequeueAssignment('awaiting_human', to)) {
        throw new Error(`illegal workgroup assignment transition awaiting_human -> ${to}`)
      }
      // RFC-677: task-execution owns the assignments; its participant runs the same UPDATE on this transaction.
      const requeued = await session.requeueAssignments({
        taskId: input.taskId,
        assignmentIds,
        to,
        clearAssignee: resolvedMode === 'free_collab',
        updatedAt: Date.now(),
      })
      for (const id of requeued) requeuedAssignments.push({ id, to })
    }

    return {
      dismissedSessions: dismissedSessionCount,
      canceledParkRuns: dismissedSessions,
      requeuedAssignments,
    }
  })

  for (const run of result.canceledParkRuns) {
    dependencies.broadcast(input.taskId, {
      id: -1,
      type: 'node.status',
      nodeRunId: run.nodeRunId,
      nodeId: run.nodeId,
      status: 'canceled',
    })
  }
  for (const assignment of result.requeuedAssignments) {
    dependencies.broadcast(input.taskId, {
      id: -1,
      type: 'wg.assignment.updated',
      assignmentId: assignment.id,
      status: assignment.to,
    })
  }
  return result
}
