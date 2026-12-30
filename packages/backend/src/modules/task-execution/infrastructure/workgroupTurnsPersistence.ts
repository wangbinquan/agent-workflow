// RFC-411 — the workgroup turn engine's persistence adapter, moved from resource-catalog: it reads and writes
// task-execution's own workgroup tables and host ledger in task-execution transactions; member agents come
// through the resource catalog's public execution queries.
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
import { first, queryRows } from '@/platform/persistence/queryHelpers'
import {
  DwStateSchema,
  perCardInputDescriptionBudget,
  renderAgentCapabilityCard,
  type WorkgroupMessage,
} from '@agent-workflow/shared'
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm'

import type {
  WorkgroupHostLedgerOperation,
  WorkgroupHostLedgerParticipantInTx,
} from '../application/ports/workgroupTurnsOperations'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { databaseSessionFor, engineOf } from '@/platform/persistence/databaseTransaction'
import { retryingWriteTransaction } from '@/platform/persistence/retryingWriteTransaction'
import { runWorkgroupCommit } from './workgroupCommitQueue'
import { taskFactsChangedAfterCommit } from './taskFactChanges'
import {
  WORKGROUP_TURN_ASSIGNMENT_TRANSITIONS,
  WORKGROUP_TURN_GATE_TRANSITIONS,
} from '../domain/workgroup/turnTransitions'
import type {
  WorkgroupClarifyAllowedInput,
  WorkgroupClarifyAllowedPort,
  WorkgroupTurnAssignment,
  WorkgroupTurnGateOperation,
  WorkgroupTurnLedgerOperation,
  WorkgroupTurnMessageDraft,
  WorkgroupTurnMintedRun,
  WorkgroupTurnsLedgerCommitReceipt,
  WorkgroupTurnsPersistencePort,
  WorkgroupTurnsSnapshot,
} from '../application/ports/workgroupTurns'
import type { AgentExecutionQueriesFactory } from './executionResourceReads'
import type { PersistenceTx } from '@/platform/persistence/querySurface'

const ROSTER_CARD_PROMPT_BUDGET = 240
const ROSTER_INPUT_DESCRIPTION_TOTAL_BUDGET = 2_400
const ROSTER_CARD_INPUT_DESCRIPTION_MAX = 240

export interface WorkgroupHostLedgerParticipantFactory {
  inTransaction(transaction: PersistenceTx): WorkgroupHostLedgerParticipantInTx
}

export interface WorkgroupTurnsDependencies {
  readonly db: PersistenceDb
  /**
   * RFC-568: Resource Catalog's agent read factory — member agents are hydrated inside the snapshot read transaction, so
   * the call site passes that transaction handle (bootstrap hands the factory over).
   */
  readonly createAgentExecutionQueries: AgentExecutionQueriesFactory
  readonly hostLedgerFactory: WorkgroupHostLedgerParticipantFactory
  /** RFC-359 T7e：反问许可判定（RFC-207 §3.7.2 唯一判定点）——RC 自有端口，bootstrap 用 collaboration 的实现接上。 */
  readonly clarifyAskGate: WorkgroupClarifyAllowedPort
}

class WorkgroupLedgerConflict extends Error {
  constructor(readonly operationKey: string) {
    super(`workgroup ledger operation '${operationKey}' lost its fence`)
    this.name = 'WorkgroupLedgerConflict'
  }
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function stringArray(value: string): string[] {
  const parsed = parseJson(value)
  return Array.isArray(parsed)
    ? parsed.filter((entry): entry is string => typeof entry === 'string')
    : []
}

function recordJson(value: string | null): Readonly<Record<string, unknown>> | null {
  if (value === null) return null
  const parsed = parseJson(value)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  return Object.fromEntries(Object.entries(parsed))
}

/**
 * 「只读成员」判据：edit 与 write 均显式 'deny'。合一前这条住在
 * `legacy/workgroup/wake.ts` 的 `isReadonlyAgentPermission`；现在只有这一份。
 */
export function readonlyPermission(permission: unknown): boolean {
  if (typeof permission !== 'object' || permission === null || Array.isArray(permission)) {
    return false
  }
  return Reflect.get(permission, 'edit') === 'deny' && Reflect.get(permission, 'write') === 'deny'
}

function messageFromRow(
  row: PersistenceTables['workgroupMessages']['$inferSelect'],
): WorkgroupMessage {
  const templateParams = recordJson(row.templateParamsJson)
  const templateKey = templateParams === null ? null : row.templateKey
  return {
    id: row.id,
    taskId: row.taskId,
    round: row.round,
    authorKind: row.authorKind,
    authorMemberId: row.authorMemberId,
    authorUserId: row.authorUserId,
    kind: row.kind,
    bodyMd: row.bodyMd,
    templateKey,
    templateParams: templateKey === null ? null : templateParams,
    mentionMemberIds: stringArray(row.mentionsJson),
    assignmentId: row.assignmentId,
    triggerMessageId: row.triggerMessageId,
    createdAt: row.createdAt,
  }
}

function assignmentFromRow(
  row: PersistenceTables['workgroupAssignments']['$inferSelect'],
): WorkgroupTurnAssignment {
  return {
    id: row.id,
    taskId: row.taskId,
    round: row.round,
    source: row.source,
    createdByRunId: row.createdByRunId,
    createdByUserId: row.createdByUserId,
    assigneeMemberId: row.assigneeMemberId,
    title: row.title,
    briefMd: row.briefMd,
    status: row.status,
    nodeRunId: row.nodeRunId,
    resultMessageId: row.resultMessageId,
    dedupKey: row.dedupKey,
    attemptCount: row.attemptCount,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

async function loadSnapshot(
  transaction: PersistenceTx,
  hostLedger: WorkgroupHostLedgerParticipantInTx,
  taskId: string,
  createAgentExecutionQueries: AgentExecutionQueriesFactory,
): Promise<WorkgroupTurnsSnapshot | null> {
  const hostSnapshot = await hostLedger.load(taskId)
  if (hostSnapshot === null) return null
  const config = hostSnapshot.workgroupConfig?.runtime.config
  if (config == null) return null
  const { workgroupTaskState, workgroupAssignments, workgroupMessages, workgroupMemberCursors } =
    tablesOf(transaction)
  const [stateRow, assignmentRows, messageRows, cursorRows] = await Promise.all([
    first(
      transaction.select().from(workgroupTaskState).where(eq(workgroupTaskState.taskId, taskId)),
    ),
    queryRows(
      transaction
        .select()
        .from(workgroupAssignments)
        .where(eq(workgroupAssignments.taskId, taskId))
        .orderBy(asc(workgroupAssignments.id)),
    ),
    queryRows(
      transaction
        .select()
        .from(workgroupMessages)
        .where(eq(workgroupMessages.taskId, taskId))
        .orderBy(asc(workgroupMessages.id)),
    ),
    queryRows(
      transaction
        .select()
        .from(workgroupMemberCursors)
        .where(eq(workgroupMemberCursors.taskId, taskId)),
    ),
  ])
  const agentIds = [
    ...new Set(
      config.members.flatMap((member) =>
        member.memberType === 'agent' &&
        typeof member.agentId === 'string' &&
        member.agentId.length > 0
          ? [member.agentId]
          : [],
      ),
    ),
  ]
  // RFC-411: member agents come through the resource catalog's execution queries, in this read transaction (RFC-568:
  // the factory is handed over by bootstrap).
  const hydratedAgents = await createAgentExecutionQueries(transaction).readMany(agentIds)
  const agentById = new Map(hydratedAgents.map((agent) => [agent.id, agent]))
  const agentMemberCount = config.members.filter((member) => member.memberType === 'agent').length
  const inputDescriptionBudget = perCardInputDescriptionBudget(
    ROSTER_INPUT_DESCRIPTION_TOTAL_BUDGET,
    agentMemberCount,
    ROSTER_CARD_INPUT_DESCRIPTION_MAX,
  )
  const memberAgents = config.members.flatMap((member) => {
    if (
      member.memberType !== 'agent' ||
      typeof member.agentId !== 'string' ||
      member.agentId.length === 0
    ) {
      return []
    }
    const agent = agentById.get(member.agentId)
    if (agent === undefined) return []
    return [
      {
        memberId: member.id,
        agent,
        capabilityCard: renderAgentCapabilityCard(agent, {
          promptBudget: ROSTER_CARD_PROMPT_BUDGET,
          inputDescriptionBudget,
        }),
        readonly: readonlyPermission(agent.permission),
      },
    ]
  })
  const dw =
    stateRow?.dwStateJson === null || stateRow?.dwStateJson === undefined
      ? null
      : DwStateSchema.safeParse(parseJson(stateRow.dwStateJson))
  return {
    taskId,
    config,
    state: {
      gateStatus: stateRow?.gateStatus ?? 'idle',
      gateSummary: stateRow?.gateSummary ?? null,
      gateRejectedComment: stateRow?.gateRejectedComment ?? null,
      pauseReason: stateRow?.pauseReason ?? null,
      dynamicWorkflowState: dw !== null && dw.success ? dw.data : null,
      resultMessageId: stateRow?.resultMessageId ?? null,
    },
    assignments: assignmentRows.map(assignmentFromRow),
    messages: messageRows.map(messageFromRow),
    cursors: new Map(cursorRows.map((row) => [row.memberId, row.lastConsumedMessageId])),
    memberAgents,
    hostRuns: hostSnapshot.hostRuns,
    leaderClarifyParked: hostSnapshot.leaderClarifyParked,
    messageTurnAskerIds: hostSnapshot.messageTurnAskerIds,
  }
}

async function insertMessage(
  transaction: PersistenceTx,
  taskId: string,
  message: WorkgroupTurnMessageDraft,
): Promise<void> {
  const { workgroupMessages } = tablesOf(transaction)
  await insertOne(transaction, workgroupMessages, {
    id: message.id,
    taskId,
    round: message.round,
    authorKind: message.authorKind,
    authorMemberId: message.authorMemberId,
    authorUserId: message.authorUserId,
    kind: message.kind,
    bodyMd: message.bodyMd,
    templateKey: message.templateKey,
    templateParamsJson:
      message.templateParams === null ? null : JSON.stringify(message.templateParams),
    mentionsJson: JSON.stringify(message.mentionMemberIds),
    assignmentId: message.assignmentId,
    triggerMessageId: message.triggerMessageId,
    createdAt: message.createdAt,
  })
}

function assertAssignmentTransition(
  operation: Extract<WorkgroupTurnLedgerOperation, { readonly kind: 'transition-assignment' }>,
): void {
  if (!WORKGROUP_TURN_ASSIGNMENT_TRANSITIONS[operation.from].includes(operation.to)) {
    throw new Error(`illegal workgroup assignment transition ${operation.from} -> ${operation.to}`)
  }
}

function assertGateTransition(operation: WorkgroupTurnGateOperation): void {
  if (
    operation.from.length === 0 ||
    operation.from.some((from) => !WORKGROUP_TURN_GATE_TRANSITIONS[from].includes(operation.to))
  ) {
    throw new Error(
      `illegal workgroup gate transition ${operation.from.join('|')} -> ${operation.to}`,
    )
  }
}

function gatePatch(operation: WorkgroupTurnGateOperation): Readonly<{
  gateSummary?: string | null
  gateRejectedComment?: string | null
}> {
  if (operation.to === 'declared') {
    return { gateSummary: operation.summary ?? null, gateRejectedComment: null }
  }
  if (operation.to === 'rejected') {
    return { gateRejectedComment: operation.rejectedComment ?? '' }
  }
  if (operation.to === 'awaiting_confirmation' && operation.summary !== undefined) {
    return { gateSummary: operation.summary }
  }
  if (operation.to === 'idle') {
    return { gateSummary: null, gateRejectedComment: null }
  }
  return {}
}

type WorkgroupTurnResourceCatalogOperation = Exclude<
  WorkgroupTurnLedgerOperation,
  WorkgroupHostLedgerOperation
>

function isHostLedgerOperation(
  operation: WorkgroupTurnLedgerOperation,
): operation is WorkgroupHostLedgerOperation {
  return (
    operation.kind === 'mint-host-run' ||
    operation.kind === 'stamp-host-run-round' ||
    operation.kind === 'fail-host-run' ||
    operation.kind === 'take-host-answer'
  )
}

/**
 * 应用一条目录侧的账本操作；返回被**幂等跳过**的操作键（目前只有标题去重撞车的建卡），其余返回 null。
 * 跳过要报给调用方：合一前 SQLite 在写事务里当场往房间贴一条「N 条重复任务被丢弃」的系统消息，
 * 而并发的成员回合各拿同一份快照，去重只可能在提交这一刻定论（RFC-359 W4-D19c）。
 */
async function applyWorkgroupTurnOperation(
  transaction: PersistenceTx,
  taskId: string,
  operation: WorkgroupTurnResourceCatalogOperation,
): Promise<string | null> {
  // 成员游标的「只前进不后退」要按方言取 GREATEST / max（能力矩阵 `greatest`）。
  const engine = engineOf(transaction)
  const now = Date.now()
  if (operation.kind === 'ensure-task-state') {
    const { workgroupTaskState } = tablesOf(transaction)
    await transaction
      .insert(workgroupTaskState)
      .values({
        taskId,
        gateStatus: 'idle',
        dwStateJson:
          operation.dynamicWorkflowState === undefined || operation.dynamicWorkflowState === null
            ? null
            : JSON.stringify(DwStateSchema.parse(operation.dynamicWorkflowState)),
        updatedAt: now,
      })
      .onConflictDoNothing({ target: workgroupTaskState.taskId })
    return null
  }
  if (operation.kind === 'seed-goal-if-empty') {
    const { workgroupMessages } = tablesOf(transaction)
    const existing = await first(
      transaction
        .select({ id: workgroupMessages.id })
        .from(workgroupMessages)
        .where(eq(workgroupMessages.taskId, taskId))
        .limit(1),
    )
    if (existing === undefined) await insertMessage(transaction, taskId, operation.message)
    return null
  }
  if (operation.kind === 'transition-assignment') {
    assertAssignmentTransition(operation)
    const { workgroupAssignments } = tablesOf(transaction)
    const changed = await transaction
      .update(workgroupAssignments)
      .set({
        status: operation.to,
        updatedAt: now,
        ...(operation.set?.assigneeMemberId === undefined
          ? {}
          : { assigneeMemberId: operation.set.assigneeMemberId }),
        ...(operation.set?.nodeRunId === undefined ? {} : { nodeRunId: operation.set.nodeRunId }),
        ...(operation.set?.resultMessageId === undefined
          ? {}
          : { resultMessageId: operation.set.resultMessageId }),
        ...(operation.bumpAttempt === true
          ? { attemptCount: sql`${workgroupAssignments.attemptCount} + 1` }
          : {}),
      })
      .where(
        and(
          eq(workgroupAssignments.taskId, taskId),
          eq(workgroupAssignments.id, operation.assignmentId),
          eq(workgroupAssignments.status, operation.from),
        ),
      )
      .returning({ id: workgroupAssignments.id })
    if (changed.length !== 1) throw new WorkgroupLedgerConflict(operation.operationKey)
    return null
  }
  if (operation.kind === 'repoint-assignment-run') {
    const { workgroupAssignments } = tablesOf(transaction)
    const changed = await transaction
      .update(workgroupAssignments)
      .set({ nodeRunId: operation.nodeRunId, updatedAt: now })
      .where(
        and(
          eq(workgroupAssignments.taskId, taskId),
          eq(workgroupAssignments.id, operation.assignmentId),
          eq(workgroupAssignments.status, 'running'),
        ),
      )
      .returning({ id: workgroupAssignments.id })
    if (changed.length !== 1) throw new WorkgroupLedgerConflict(operation.operationKey)
    return null
  }
  if (operation.kind === 'create-assignment') {
    if (operation.assignment.dedupKey !== null) {
      const { workgroupAssignments } = tablesOf(transaction)
      const occupied = await first(
        transaction
          .select({ id: workgroupAssignments.id })
          .from(workgroupAssignments)
          .where(
            and(
              eq(workgroupAssignments.taskId, taskId),
              eq(workgroupAssignments.dedupKey, operation.assignment.dedupKey),
              ne(workgroupAssignments.status, 'canceled'),
            ),
          )
          .limit(1),
      )
      // 撞上还没取消的同名卡：这一条被丢弃，把键报给调用方去贴系统消息。
      if (occupied !== undefined) return operation.operationKey
    }
    const { workgroupAssignments } = tablesOf(transaction)
    await insertOne(transaction, workgroupAssignments, { ...operation.assignment, taskId })
    return null
  }
  if (operation.kind === 'create-message') {
    if (operation.message.kind === 'dispatch' && operation.message.assignmentId !== null) {
      const { workgroupAssignments } = tablesOf(transaction)
      const assignment = await first(
        transaction
          .select({ id: workgroupAssignments.id })
          .from(workgroupAssignments)
          .where(
            and(
              eq(workgroupAssignments.taskId, taskId),
              eq(workgroupAssignments.id, operation.message.assignmentId),
            ),
          ),
      )
      if (assignment === undefined) return null
    }
    await insertMessage(transaction, taskId, operation.message)
    return null
  }
  if (operation.kind === 'advance-member-cursor') {
    const { workgroupMemberCursors } = tablesOf(transaction)
    await transaction
      .insert(workgroupMemberCursors)
      .values({
        taskId,
        memberId: operation.memberId,
        lastConsumedMessageId: operation.messageId,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [workgroupMemberCursors.taskId, workgroupMemberCursors.memberId],
        set: {
          lastConsumedMessageId: engine.greatest(
            workgroupMemberCursors.lastConsumedMessageId,
            sql`excluded.last_consumed_message_id`,
          ),
          updatedAt: now,
        },
      })
    return null
  }
  if (operation.kind === 'transition-gate') {
    assertGateTransition(operation)
    const { workgroupTaskState } = tablesOf(transaction)
    const changed = await transaction
      .update(workgroupTaskState)
      .set({ gateStatus: operation.to, updatedAt: now, ...gatePatch(operation) })
      .where(
        and(
          eq(workgroupTaskState.taskId, taskId),
          inArray(workgroupTaskState.gateStatus, [...operation.from]),
        ),
      )
      .returning({ taskId: workgroupTaskState.taskId })
    if (changed.length !== 1) throw new WorkgroupLedgerConflict(operation.operationKey)
    return null
  }
  if (operation.kind === 'set-pause-reason') {
    const { workgroupTaskState } = tablesOf(transaction)
    const changed = await transaction
      .update(workgroupTaskState)
      .set({ pauseReason: operation.reason, updatedAt: now })
      .where(eq(workgroupTaskState.taskId, taskId))
      .returning({ taskId: workgroupTaskState.taskId })
    if (changed.length !== 1) throw new WorkgroupLedgerConflict(operation.operationKey)
    return null
  }
  if (operation.kind === 'set-dynamic-workflow-state') {
    const { workgroupTaskState } = tablesOf(transaction)
    const changed = await transaction
      .update(workgroupTaskState)
      .set({
        dwStateJson: JSON.stringify(DwStateSchema.parse(operation.state)),
        updatedAt: now,
      })
      .where(eq(workgroupTaskState.taskId, taskId))
      .returning({ taskId: workgroupTaskState.taskId })
    if (changed.length !== 1) throw new WorkgroupLedgerConflict(operation.operationKey)
    return null
  }
  const { workgroupTaskState } = tablesOf(transaction)
  const changed = await transaction
    .update(workgroupTaskState)
    .set({ resultMessageId: operation.messageId, updatedAt: now })
    .where(eq(workgroupTaskState.taskId, taskId))
    .returning({ taskId: workgroupTaskState.taskId })
  if (changed.length !== 1) throw new WorkgroupLedgerConflict(operation.operationKey)
  return null
}
/**
 * RFC-359 W4-D19c-tail：持久化面单独导出，供套件直接锁**生产**的账本写入判据
 * （派单卡 CAS、成员游标单调推进）。合一前这些判据只有 legacy 的
 * `casAssignmentStatus` / `advanceMemberCursor` 有具名形态，套件锁的是那份。
 */
export function createWorkgroupTurnsPersistence(
  dependencies: WorkgroupTurnsDependencies,
): WorkgroupTurnsPersistencePort {
  return Object.freeze({
    clarifyAllowed: (input: WorkgroupClarifyAllowedInput) =>
      dependencies.clarifyAskGate.allowed(input),
    async load(taskId: string): Promise<WorkgroupTurnsSnapshot | null> {
      const readAt = Date.now()
      const snapshot = await databaseSessionFor(dependencies.db).snapshotRead(
        async (transaction) =>
          await loadSnapshot(
            transaction,
            dependencies.hostLedgerFactory.inTransaction(transaction),
            taskId,
            dependencies.createAgentExecutionQueries,
          ),
      )
      return snapshot === null ? null : { ...snapshot, readAt }
    },
    loadLeftovers: (taskId: string) =>
      databaseSessionFor(dependencies.db).snapshotRead((transaction) =>
        dependencies.hostLedgerFactory.inTransaction(transaction).loadLeftovers(taskId),
      ),
    async commit(
      input: Parameters<WorkgroupTurnsPersistencePort['commit']>[0],
    ): Promise<WorkgroupTurnsLedgerCommitReceipt> {
      return await runWorkgroupCommit(dependencies.db, input.taskId, async () => {
        try {
          // This commit touches one task's ledger, unlike catalog-wide transactions.
          // Lock before every ledger read/write; a process-local queue alone cannot
          // serialize writers using another client or process.
          return await retryingWriteTransaction(dependencies.db, async (transaction) => {
            const hostLedger = dependencies.hostLedgerFactory.inTransaction(transaction)
            await hostLedger.lockTask(input.taskId)
            const mintedRuns: WorkgroupTurnMintedRun[] = []
            const skippedOperationKeys: string[] = []
            const failedRunIds: string[] = []
            for (const operation of input.operations) {
              if (isHostLedgerOperation(operation)) {
                const receipt = await hostLedger.apply({
                  taskId: input.taskId,
                  operations: [operation],
                })
                if (!receipt.committed) {
                  throw new WorkgroupLedgerConflict(receipt.conflictOperationKey)
                }
                mintedRuns.push(...receipt.mintedRuns)
                failedRunIds.push(...(receipt.failedRunIds ?? []))
                continue
              }
              const skipped = await applyWorkgroupTurnOperation(
                transaction,
                input.taskId,
                operation,
              )
              if (skipped !== null) skippedOperationKeys.push(skipped)
            }
            // RFC-633 §2.3 / D8: the room's messages, assignments and acknowledgements carry no
            // committed event; the change is announced once this ledger transaction commits.
            if (input.operations.length > 0)
              taskFactsChangedAfterCommit(transaction, [input.taskId])
            return { committed: true, mintedRuns, skippedOperationKeys, failedRunIds }
          })
        } catch (error) {
          if (error instanceof WorkgroupLedgerConflict) {
            return { committed: false, conflictOperationKey: error.operationKey }
          }
          throw error
        }
      })
    },
  })
}
