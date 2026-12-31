// RFC-411 — the workgroup turn engine (RFC-164 rounds / RFC-215 batches / fc claims): the round and
// assignment state machine and the drive loop behind `WorkgroupTurnsOperations`, moved verbatim from
// resource-catalog's application/workgroups/workgroupTurnsDriver.ts. Snapshot / ledger types are
// application/ports/workgroupTurns.ts, the transition tables domain/workgroup/turnTransitions.ts.
import { nodeRunAttemptIndex } from '../../../domain/nodeRunAttempt'
import {
  WORKGROUP_TURN_LEADER_NODE_ID,
  WORKGROUP_TURN_MEMBER_NODE_ID,
  DEFAULT_PROTOCOL_RETRY_BUDGET,
  fenceUntrusted,
  isDaemonInterruptionAbortReason,
  isTransientRuntimeFailure,
  WG_FC_CLAIM_BATCH_LIMIT,
  WG_LEADER_IDLE_NUDGE_LIMIT,
  WG_PORT_ASSIGNMENTS,
  WG_PORT_DECISION,
  WG_PORT_MESSAGES,
  WG_PORT_RESULT,
  WG_PORT_TASK_RESULTS,
  WG_PORT_TASKS_ADD,
  buildBatchShardKey,
  buildMsgShardKey,
  normalizeWgTaskTitle,
  parseBatchShardKey,
  parseMsgShardKey,
  parseWgAssignmentsPort,
  parseWgDecisionPort,
  parseWgMessagesPort,
  parseWgResultPort,
  parseWgTaskResultsPort,
  parseWgTasksAddPort,
  resolveCompletionGate,
  resolveWorkgroupOutputContract,
  resolveWorkgroupSwitches,
  type Agent,
  type WorkgroupAssignmentSource,
  type WorkgroupAssignmentStatus,
  type WorkgroupMessage,
  type WorkgroupMessageAuthorKind,
  type WorkgroupMessageKind,
  type WorkgroupRuntimeConfig,
  isClarifyRerunCause,
  NEW_CLARIFY_TRIGGER_CAUSES,
} from '@agent-workflow/shared'
import { nextRoomRowId, ulid } from '../../../application/workgroup/turnIds'
import type { TaskDagUnsentQuestion } from '../../../application/ports/taskDagCollaborationOperations'
import type {
  WorkgroupTurnHostOperations,
  WorkgroupTurnHostResult,
  WorkgroupTurnLogger,
  WorkgroupTurnsOperations,
} from '../../../application/ports/workgroupTurnsOperations'
import { isGateRun } from '../../../domain/nodeRunRole'
import { workgroupHasNoLeader } from '../../../domain/taskSubject'
import { renderWgProtocolBlock, wgHostRolePorts } from '../../../domain/workgroup/protocol'
import { deriveBudgetUsed, roundedModeOf } from '../../../domain/workgroup/roomProjection'
import { buildSystemMessage } from '../../../domain/workgroup/systemMessages'
import type { WorkgroupSystemTemplate } from '@agent-workflow/shared'
import {
  composeLeaderPrompt,
  composeMemberPrompt,
  followupForFailure,
  wgFollowupNotice,
} from './turnPrompts'
import type {
  WorkgroupTurnTaskState,
  WorkgroupTurnAssignment,
  WorkgroupTurnMemberAgent,
  WorkgroupTurnHostRun,
  WorkgroupTurnsSnapshot,
  WorkgroupTurnMessageDraft,
  WorkgroupTurnAssignmentDraft,
  WorkgroupTurnTransitionAssignmentOperation,
  WorkgroupTurnCreateMessageOperation,
  WorkgroupTurnAdvanceCursorOperation,
  WorkgroupTurnLedgerOperation,
  WorkgroupTurnMintedRun,
  WorkgroupTurnsLedgerCommitReceipt,
  WorkgroupTurnsPersistencePort,
} from '../../../application/ports/workgroupTurns'

type WorkgroupTurnsDriveOutcome = Awaited<ReturnType<WorkgroupTurnsOperations['drive']>>

// Domain operation keys are wire identifiers, not host PATH lists. Naming the
// separator keeps the Windows platform guard from treating this join as a
// platform path-list operation while preserving the persisted bytes exactly.
const WORKGROUP_OPERATION_KEY_SEPARATOR = ':'

interface ParsedTurn<T> {
  readonly ok: true
  readonly value: T
}

interface RejectedTurn {
  readonly ok: false
  readonly errors: readonly string[]
}

type TurnParse<T> = ParsedTurn<T> | RejectedTurn

/** 回合跑在什么上面：宿主的能力，加上“此刻是不是 daemon 自己在停”——用户取消任务不算。 */
interface TurnHost extends WorkgroupTurnHostOperations {
  daemonStopping(): boolean
}

type HostTurnOutcome<T> =
  | Readonly<{ kind: 'done'; value: T; runId: string }>
  | Readonly<{ kind: 'awaiting'; runId: string }>
  | Readonly<{ kind: 'canceled'; runId: string }>
  /**
   * daemon 在停，这一轮没有结束。等着它的东西（卡片、没读完的消息）一样都不动，留成崩溃时的样子：下次启动按
   * 这条 run 的下场决定——已经答完、只差合并的，答案还在库里，直接收下；没答完的，托管部署里它还在平台上跑、
   * 会被接回来，单机上它停了、重新做一遍。
   * 2026-12 以前这里与用户取消同路：卡片记成 canceled、消息记成已读，重启之后这份活再没有人做。
   */
  | Readonly<{ kind: 'interrupted'; runId: string }>
  | Readonly<{
      kind: 'failed'
      runId: string
      message: string
      /**
       * RFC-369 §4.4 —— 执行过程中**抛出**的内部错误（铸 run / 开跑提交 / 反问判定读 / runHost 在
       * assembly 之前抛出）转成的失败。`started`：本轮的开跑提交是否已落库——没落时卡片还停在派单前
       * 的状态，调用方必须按卡片**实际**状态落 failed。孤儿 run 已在返回前终结。
       */
      internal?: Readonly<{ started: boolean }>
    }>
  | Readonly<{ kind: 'protocol-exhausted'; runId: string; errors: readonly string[] }>
  | Readonly<{ kind: 'clarify-forbidden-exhausted'; runId: string; message: string }>
  | Readonly<{ kind: 'lost' }>

interface HostTurnSpec<T> {
  readonly taskId: string
  readonly snapshot: WorkgroupTurnsSnapshot
  readonly host: TurnHost
  readonly nodeId: string
  readonly agent: Agent
  readonly role: 'leader' | 'worker' | 'fc-member'
  readonly shardKey: string | null
  readonly wgRound: number | null
  readonly primaryCause: 'wg-leader-round' | 'wg-assignment' | 'wg-message-turn'
  readonly prompt: (envelopeNonce: string, errorNotice: string | null) => string
  readonly parse: (outputs: Readonly<Record<string, string>>) => TurnParse<T>
  readonly firstStartOperations: (runId: string) => readonly WorkgroupTurnLedgerOperation[]
  readonly retryStartOperations: (runId: string) => readonly WorkgroupTurnLedgerOperation[]
  readonly adoptedRun?: WorkgroupTurnHostRun
  readonly maxProtocolRetries?: number
  readonly registerMint?: (runId: string) => void
  /** RFC-215 §6.2：fc 任务批 run 的卡数（wg_task_results 逐卡数组端口）；消息/指派回合不带。 */
  readonly batchCount?: number
  /**
   * RFC-181 C —— 反问被硬压制（`clarify-forbidden`）时贴的角色化提示。空串表示这条路不可达
   * （单发回合 maxAttempts=1，只会走耗尽支）。
   */
  readonly clarifyForbiddenNotice?: string
}

function maxMessageId(messages: readonly WorkgroupMessage[]): string {
  let max = ''
  for (const message of messages) if (message.id > max) max = message.id
  return max
}

/**
 * 给出答案的那条 run 读到了房间里的哪一条。本次驱动里开跑的，提示词就是照这份快照写的，全部读过；接手来的不是——
 * 它的提示词早就写好了，读到的是这一轮头一条 run 铸出之前的消息（那条 run 的 id 取自读快照的时刻，见铸 run 处）。
 * 它干活期间人写进来的还没有人读过，算成已读就再也送不到了。
 */
function readPosition(
  snapshot: WorkgroupTurnsSnapshot,
  runId: string,
  adopted: WorkgroupTurnHostRun | undefined,
): string {
  if (adopted === undefined || adopted.id !== runId || adopted.startedAt === null)
    return maxMessageId(snapshot.messages)
  const starts = snapshot.hostRuns.filter(
    (run) =>
      run.nodeId === adopted.nodeId &&
      run.shardKey === adopted.shardKey &&
      run.rerunCause !== 'wg-protocol-retry' &&
      run.selection.sequence <= adopted.selection.sequence,
  )
  const first = starts.reduce(
    (left, right) => (right.selection.sequence > left.selection.sequence ? right : left),
    starts[0] ?? adopted,
  )
  return maxMessageId(snapshot.messages.filter((message) => message.id < first.id))
}

function memberAgent(
  snapshot: WorkgroupTurnsSnapshot,
  memberId: string,
): WorkgroupTurnMemberAgent | null {
  return snapshot.memberAgents.find((projection) => projection.memberId === memberId) ?? null
}

function memberName(config: WorkgroupRuntimeConfig, memberId: string): string {
  return config.members.find((member) => member.id === memberId)?.displayName ?? memberId
}

function rosterNames(config: WorkgroupRuntimeConfig): ReadonlySet<string> {
  return new Set(config.members.map((member) => member.displayName))
}

function gateDeclared(state: WorkgroupTurnTaskState): boolean {
  return (
    state.gateStatus === 'declared' ||
    state.gateStatus === 'awaiting_confirmation' ||
    state.gateStatus === 'approved'
  )
}

/** 与房间页显示的是同一个数。 */
function roundBudget(snapshot: WorkgroupTurnsSnapshot): number {
  return deriveBudgetUsed(roundedModeOf(snapshot.config.mode) ?? 'free_collab', snapshot.hostRuns)
}

function messageRound(snapshot: WorkgroupTurnsSnapshot): number {
  return snapshot.config.mode === 'leader_worker' ? roundBudget(snapshot) : 0
}

export function messageDraft(input: {
  readonly round: number
  readonly authorKind: WorkgroupMessageAuthorKind
  readonly authorMemberId?: string | null
  readonly kind: WorkgroupMessageKind
  readonly bodyMd: string
  readonly templateKey?: string
  readonly templateParams?: Readonly<Record<string, unknown>>
  /**
   * 系统署名但**正文是原文**（用户写的目标等）时的显式分类。它不落库，只是逼写入方表态：
   * 要么给模板 key（平台文案，可本地化），要么声明这是原文——见下面的判据。
   */
  readonly localization?: 'original'
  readonly mentionMemberIds?: readonly string[]
  readonly assignmentId?: string | null
  readonly triggerMessageId?: string | null
}): WorkgroupTurnMessageDraft {
  // 带模板的系统消息，正文一律由**模板渲染器**产出，不由调用点各写一句：
  // 房间里那条消息的英文兜底文案是用户可见的产品文案，合一前 SQLite 全走
  // `buildSystemMessage`，而中立驱动在 17 处各手写了一份、逐条与它不同
  // （例如「free-collab converged — N task(s) done」被写成「free_collab converged (N)」）。
  // 从这里统一取，就再也回不到两份（RFC-359 W4-D19c）。
  // RFC-274 / RFC-359 W4-D19c-tail：系统署名的消息要么带模板 key（平台文案，本地化由渲染器负责），
  // 要么显式声明 `localization: 'original'`（正文是用户原文，例如目标）。少了这条判据，平台自己
  // 手写的英文兜底文案会直接落进房间且无从本地化——合一前 `legacy/workgroup/messages.ts` 的行
  // 构造器正是靠它把关，中立驱动接手时把分类字段一起丢了，于是**两个 provider 都少了这道关**。
  if (
    input.authorKind === 'system' &&
    input.templateKey === undefined &&
    input.localization !== 'original'
  ) {
    throw new Error('workgroup-system-message-localization-unclassified')
  }
  const rendered =
    input.templateKey === undefined
      ? null
      : buildSystemMessage({
          key: input.templateKey,
          params: input.templateParams ?? {},
        } as WorkgroupSystemTemplate)
  return Object.freeze({
    id: nextRoomRowId(),
    round: input.round,
    authorKind: input.authorKind,
    authorMemberId: input.authorMemberId ?? null,
    authorUserId: null,
    kind: input.kind,
    bodyMd: rendered?.bodyMd ?? input.bodyMd,
    templateKey: input.templateKey ?? null,
    templateParams: input.templateParams ?? null,
    mentionMemberIds: Object.freeze([...(input.mentionMemberIds ?? [])]),
    assignmentId: input.assignmentId ?? null,
    triggerMessageId: input.triggerMessageId ?? null,
    createdAt: Date.now(),
  })
}

function createMessage(
  key: string,
  message: WorkgroupTurnMessageDraft,
): WorkgroupTurnCreateMessageOperation {
  return { kind: 'create-message', operationKey: key, message }
}

function assignmentDraft(input: {
  readonly round: number
  readonly source: WorkgroupAssignmentSource
  readonly createdByRunId?: string | null
  readonly assigneeMemberId?: string | null
  readonly title: string
  readonly briefMd: string
  readonly status: WorkgroupAssignmentStatus
  readonly dedupKey?: string | null
}): WorkgroupTurnAssignmentDraft {
  const now = Date.now()
  return Object.freeze({
    id: nextRoomRowId(),
    round: input.round,
    source: input.source,
    createdByRunId: input.createdByRunId ?? null,
    createdByUserId: null,
    assigneeMemberId: input.assigneeMemberId ?? null,
    title: input.title,
    briefMd: input.briefMd,
    status: input.status,
    nodeRunId: null,
    resultMessageId: null,
    dedupKey: input.dedupKey ?? null,
    attemptCount: 0,
    createdAt: now,
    updatedAt: now,
  })
}

async function commit(
  persistence: WorkgroupTurnsPersistencePort,
  taskId: string,
  operations: readonly WorkgroupTurnLedgerOperation[],
): Promise<WorkgroupTurnsLedgerCommitReceipt> {
  return await persistence.commit({ taskId, operations })
}

function mintedRun(
  receipt: WorkgroupTurnsLedgerCommitReceipt,
  operationKey: string,
): WorkgroupTurnMintedRun | null {
  if (!receipt.committed) return null
  return receipt.mintedRuns.find((run) => run.operationKey === operationKey) ?? null
}

/** 房间收下了这条 run 的答案，或者不再需要它。凡是给一轮收场的提交都带上这一笔，见 `take-host-answer`。 */
function takeAnswer(runId: string): WorkgroupTurnLedgerOperation {
  return { kind: 'take-host-answer', operationKey: `take-host-answer:${runId}`, runId }
}

/** 一次 executeHostTurn 的进度痕迹：出内部错误时据此决定卡片的起点状态与要终结的孤儿 run。 */
interface HostTurnTrace {
  started: boolean
  /** 本次铸出或采纳过的全部 run（铸出后立刻记下）；是否真是孤儿由 `fail-host-run` 按库里状态判。 */
  readonly runIds: string[]
}

/**
 * RFC-369 §4.4 —— 工作组一轮在 host 执行中遇到内部错误时，**按这一轮失败收场**，不再让驱动把它当作
 * 崩溃恢复：那样仍是 pending 的 run 会在下一圈被重新采纳、拿到一份全新的内存预算，「重试有上限」失效。
 * 孤儿 run（仍 pending）单独先提交一笔终结为 failed——与调用方随后落卡片失败的那笔分开，免得卡片 CAS
 * 不中把终结一起回滚。这两笔自身再抛错时仍走驱动既有 catch（库在持续故障，任务本就推进不了）。
 */
async function executeHostTurn<T>(
  persistence: WorkgroupTurnsPersistencePort,
  spec: HostTurnSpec<T>,
): Promise<HostTurnOutcome<T>> {
  const trace: HostTurnTrace = { started: false, runIds: [] }
  try {
    return await runHostTurnAttempts(persistence, spec, trace)
  } catch (error) {
    const message = `internal error: ${error instanceof Error ? error.message : String(error)}`
    await failPendingHostRuns(persistence, spec, trace.runIds, message)
    return {
      kind: 'failed',
      // 一条 run 都没铸出时用合成 id：只作为调用方账本操作的幂等键，不据此读写 node_runs。
      runId: trace.runIds.at(-1) ?? `internal:${ulid()}`,
      message,
      internal: { started: trace.started },
    }
  }
}

/** 把这些 run 里仍是 pending 的收成 failed；已经跑起来或收场了的不动。 */
async function failPendingHostRuns(
  persistence: WorkgroupTurnsPersistencePort,
  turn: Pick<HostTurnSpec<unknown>, 'taskId' | 'host' | 'nodeId'>,
  runIds: readonly string[],
  message: string,
): Promise<void> {
  if (runIds.length === 0) return
  const receipt = await commit(
    persistence,
    turn.taskId,
    runIds.map((runId) => ({
      kind: 'fail-host-run' as const,
      operationKey: `fail-host-run:${runId}`,
      runId,
      message,
    })),
  )
  if (!receipt.committed) return
  for (const runId of receipt.failedRunIds ?? []) {
    turn.host.broadcastNodeStatus?.(runId, turn.nodeId, 'failed')
  }
}

/** 接手来的 run 还有没有卡片在等。已经答完的那种只认当初派给它的卡：别的卡它没有做过。 */
function waitsForRun(card: WorkgroupTurnAssignment, run: WorkgroupTurnHostRun): boolean {
  return run.status === 'done'
    ? card.status === 'running' && card.nodeRunId === run.id
    : !CLOSED_CARD_STATUSES.has(card.status)
}

/** 接手来的 run 已经没有卡片在等它：收掉它。留着不收，驱动每一圈都会再捡到它，永远转下去。 */
async function endRunWithoutCard(
  persistence: WorkgroupTurnsPersistencePort,
  input: { readonly snapshot: WorkgroupTurnsSnapshot; readonly host: TurnHost },
  run: WorkgroupTurnHostRun,
): Promise<DriveStep> {
  if (run.status === 'done') {
    await commit(persistence, input.snapshot.taskId, [takeAnswer(run.id)])
    return { kind: 'progress' }
  }
  await failPendingHostRuns(
    persistence,
    { taskId: input.snapshot.taskId, host: input.host, nodeId: run.nodeId },
    [run.id],
    'no card waits for this run any more',
  )
  return { kind: 'progress' }
}

async function askHost<T>(
  persistence: WorkgroupTurnsPersistencePort,
  spec: HostTurnSpec<T>,
  run: WorkgroupTurnMintedRun,
  errorNotice: string | null,
): Promise<WorkgroupTurnHostResult> {
  // RFC-207 §3.7.2 — resolve ONCE per attempt and feed BOTH the protocol block (whether to
  // invite an ask-back) and clarifyEnabled (whether to accept one); split derivations invite
  // questions the gate then rejects. RFC-359 T7e：判定由 persistence 端口给出，两 provider 同一份。
  const clarifyAllowed = await persistence.clarifyAllowed({
    taskId: spec.taskId,
    nodeId: spec.nodeId,
    shardKey: spec.shardKey,
    members: spec.snapshot.config.members,
    clarifyBudget: spec.snapshot.config.clarifyBudget,
  })
  const protocolRole = spec.role === 'fc-member' ? 'fc_member' : spec.role
  const batch = spec.batchCount === undefined ? null : { count: spec.batchCount }
  return await spec.host.runHost({
    nodeRunId: run.runId,
    nodeId: spec.nodeId,
    agent: spec.agent,
    promptTemplate: spec.prompt(run.envelopeNonce, errorNotice),
    workgroupProtocolBlock: renderWgProtocolBlock(
      protocolRole,
      spec.snapshot.config,
      run.envelopeNonce,
      clarifyAllowed,
      batch,
    ),
    clarifyEnabled: clarifyAllowed,
    hostOutputPorts: wgHostRolePorts(protocolRole, batch),
  })
}

async function runHostTurnAttempts<T>(
  persistence: WorkgroupTurnsPersistencePort,
  spec: HostTurnSpec<T>,
  trace: HostTurnTrace,
): Promise<HostTurnOutcome<T>> {
  let adopted = spec.adoptedRun
  if (adopted !== undefined) trace.runIds.push(adopted.id)
  let errorNotice: string | null = null
  let lastRunId = adopted?.id ?? ''
  const retryBase = adopted?.retryIndex ?? 0
  const maxProtocolRetries = spec.maxProtocolRetries ?? DEFAULT_PROTOCOL_RETRY_BUDGET
  // 协议预算与「瞬时运行时故障」的重跑预算是**两份**，各记各的（与合一前 SQLite 同形）：
  // 换进程重跑一轮流中断，不该把模型的协议重试次数吃掉。
  let transientRetriesUsed = 0
  // 但「不吃协议预算」不等于「不进账本」：每条新铸的 run 都要**自己占一格 retryIndex**（重试产生
  // 按 retry_index 区分的独立 node_runs），并按 `wg-protocol-retry` 记账，好让轮次统计把它跳过。
  // 采纳来的那条已经占住 retryBase，因此偏移从 1 起。
  let freshMintOffset = adopted === undefined ? 0 : 1
  let transientRetryPending = false
  /** 答案不合协议、要重新问的那条 run：重试铸出来的同一笔提交里把它的答案收走。 */
  let rejectedRunId: string | null = null
  let attempt = 0
  while (attempt <= maxProtocolRetries) {
    let run: WorkgroupTurnMintedRun
    const ended = attempt === 0 && adopted?.status === 'done'
    if (adopted !== undefined && attempt === 0) {
      const prepared = await commit(persistence, spec.taskId, spec.firstStartOperations(adopted.id))
      if (!prepared.committed) return { kind: 'lost' }
      trace.started = true
      run = {
        operationKey: 'adopted-run',
        runId: adopted.id,
        envelopeNonce: adopted.envelopeNonce,
      }
    } else {
      // 瞬态重跑不增加协议 attempt，但卡片已处于 running；此时只改指新 run，不能重做派单认领。
      const isFirstStart = attempt === 0 && !transientRetryPending
      // 一轮的头一条 run 的 id 取自读快照的时刻：比它小的消息正是提示词里有的那些（`readPosition`）。
      const runId = isFirstStart ? ulid(spec.snapshot.readAt) : ulid()
      const operationKey = `mint-host-run:${runId}`
      const started = await commit(persistence, spec.taskId, [
        {
          kind: 'mint-host-run',
          operationKey,
          runId,
          nodeId: spec.nodeId,
          status: 'pending',
          cause: isFirstStart ? spec.primaryCause : 'wg-protocol-retry',
          retryIndex: nodeRunAttemptIndex({
            kind: 'offset',
            base: retryBase,
            offset: freshMintOffset,
          }),
          shardKey: spec.shardKey,
          agentOverrideName: spec.agent.name,
          agentOverrideId: spec.agent.id,
          wgRound: spec.wgRound,
          ...(isFirstStart ? {} : { repeatOf: lastRunId }),
        },
        ...(isFirstStart ? spec.firstStartOperations(runId) : spec.retryStartOperations(runId)),
        ...(rejectedRunId === null ? [] : [takeAnswer(rejectedRunId)]),
      ])
      const minted = mintedRun(started, operationKey)
      if (minted === null) return { kind: 'lost' }
      trace.runIds.push(minted.runId)
      if (isFirstStart) trace.started = true
      run = minted
      freshMintOffset += 1
      spec.registerMint?.(run.runId)
      spec.host.broadcastNodeStatus?.(run.runId, spec.nodeId, 'pending')
    }
    adopted = undefined
    transientRetryPending = false
    rejectedRunId = null
    lastRunId = run.runId
    const result = ended
      ? await spec.host.finishedTurn(run.runId)
      : await askHost(persistence, spec, run, errorNotice)
    if (result.status === 'canceled')
      return { kind: spec.host.daemonStopping() ? 'interrupted' : 'canceled', runId: run.runId }
    if (result.status === 'awaiting') return { kind: 'awaiting', runId: run.runId }
    if (result.status === 'failed') {
      const message = result.errorMessage ?? 'workgroup host run failed'
      if (result.processUnreaped === true) return { kind: 'failed', runId: run.runId, message }
      // ① 运行时瞬时故障（流中断等）不是模型的协议错误：整轮换个新进程重跑，**不消耗**协议预算、
      //    也不贴任何提示。单独一份预算，与合一前 SQLite 逐条同形。
      if (isTransientRuntimeFailure(result.failureCode)) {
        if (transientRetriesUsed < DEFAULT_PROTOCOL_RETRY_BUDGET) {
          transientRetriesUsed += 1
          transientRetryPending = true
          continue
        }
        return { kind: 'failed', runId: run.runId, message }
      }
      // ② RFC-181 C —— 反问被硬压制是可重试的协议轻推，提示按角色措辞；耗尽由调用方收场
      //    （领队：丢弃继续；成员：卡片浮成 failed）。
      if (result.failureCode === 'clarify-forbidden') {
        if (attempt < maxProtocolRetries) {
          errorNotice = spec.clarifyForbiddenNotice ?? ''
          attempt += 1
          continue
        }
        return { kind: 'clarify-forbidden-exhausted', runId: run.runId, message }
      }
      // ③ RFC-186 §2.2 —— 其余失败走**同一张** FOLLOWUP_POLICY 表：表里列出的码是模型的协议
      //    失误（换一轮 + 按原因裁剪的提示），其余是结构性失败、直接报出去。
      const followup = followupForFailure(result.failureCode)
      if (attempt >= maxProtocolRetries || !followup.retry) {
        return { kind: 'failed', runId: run.runId, message }
      }
      errorNotice = wgFollowupNotice(followup.reason)
      attempt += 1
      continue
    }
    const parsed = spec.parse(result.outputs)
    if (parsed.ok) return { kind: 'done', value: parsed.value, runId: run.runId }
    if (attempt === maxProtocolRetries) {
      return { kind: 'protocol-exhausted', runId: run.runId, errors: parsed.errors }
    }
    errorNotice = parsed.errors.map((error) => `- ${error}`).join('\n')
    rejectedRunId = run.runId
    attempt += 1
  }
  return { kind: 'failed', runId: lastRunId, message: 'workgroup turn retry budget exhausted' }
}

type DriveStep =
  | Readonly<{ kind: 'progress' }>
  | Readonly<{ kind: 'lost' }>
  | Readonly<{ kind: 'terminal'; outcome: WorkgroupTurnsDriveOutcome }>

function transitionAssignment(input: {
  readonly key: string
  readonly assignmentId: string
  readonly from: WorkgroupAssignmentStatus
  readonly to: WorkgroupAssignmentStatus
  readonly set?: WorkgroupTurnTransitionAssignmentOperation['set']
  readonly bumpAttempt?: boolean
}): WorkgroupTurnTransitionAssignmentOperation {
  return {
    kind: 'transition-assignment',
    operationKey: input.key,
    assignmentId: input.assignmentId,
    from: input.from,
    to: input.to,
    ...(input.set === undefined ? {} : { set: input.set }),
    ...(input.bumpAttempt === true ? { bumpAttempt: true } : {}),
  }
}

function cursorOperation(
  key: string,
  memberId: string,
  messageId: string,
): WorkgroupTurnAdvanceCursorOperation {
  return {
    kind: 'advance-member-cursor',
    operationKey: key,
    memberId,
    messageId,
  }
}

function memberOutputMessageOperations(input: {
  readonly snapshot: WorkgroupTurnsSnapshot
  readonly memberId: string
  readonly round: number
  readonly messages: readonly { readonly to: string | null; readonly body: string }[]
  readonly triggerMessageId: string | null
  readonly allowDirect: boolean
  readonly allowBlackboard: boolean
  readonly keyPrefix: string
}): readonly WorkgroupTurnCreateMessageOperation[] {
  const operations: WorkgroupTurnCreateMessageOperation[] = []
  let index = 0
  for (const output of input.messages) {
    if (output.to === null) {
      if (!input.allowBlackboard) continue
      operations.push(
        createMessage(
          `${input.keyPrefix}:message:${index++}`,
          messageDraft({
            round: input.round,
            authorKind: 'member',
            authorMemberId: input.memberId,
            kind: 'chat',
            bodyMd: output.body,
            triggerMessageId: input.triggerMessageId,
          }),
        ),
      )
      continue
    }
    if (!input.allowDirect) continue
    const target = input.snapshot.config.members.find((member) => member.displayName === output.to)
    if (target === undefined) continue
    operations.push(
      createMessage(
        `${input.keyPrefix}:message:${index++}`,
        messageDraft({
          round: input.round,
          authorKind: 'member',
          authorMemberId: input.memberId,
          kind: 'chat',
          bodyMd: `@${output.to} ${output.body}`,
          mentionMemberIds: [target.id],
          triggerMessageId: input.triggerMessageId,
        }),
      ),
    )
  }
  return operations
}

/**
 * 提交回执里被跳过的建卡（标题去重撞车）→ 往房间补一条系统告警。
 *
 * 为什么要在提交之后再补一笔：并发的成员回合各拿同一份快照，两个人同时提同名任务时，两边算出来的
 * 「重复条数」都是 0，只有提交这一刻才知道谁被丢了。合一前 SQLite 的写路径是顺序的、在写事务里当场
 * 就贴了这条消息（`duplicateTasksDropped`）；这里保住同一条用户可见行为。
 */
async function postDroppedDuplicateNotice(input: {
  readonly persistence: WorkgroupTurnsPersistencePort
  readonly snapshot: WorkgroupTurnsSnapshot
  readonly memberId: string
  readonly round: number
  readonly keyPrefix: string
  readonly receipt: WorkgroupTurnsLedgerCommitReceipt
}): Promise<void> {
  if (!input.receipt.committed) return
  const dropped = (input.receipt.skippedOperationKeys ?? []).filter((key) =>
    key.startsWith(`${input.keyPrefix}:task:`),
  ).length
  if (dropped === 0) return
  await commit(input.persistence, input.snapshot.taskId, [
    createMessage(
      `${input.keyPrefix}:tasks-add-dropped`,
      messageDraft({
        round: input.round,
        authorKind: 'system',
        kind: 'system',
        bodyMd: `${dropped} duplicate task(s) from @${memberName(input.snapshot.config, input.memberId)} dropped (title dedup)`,
        templateKey: 'duplicateTasksDropped',
        templateParams: {
          count: dropped,
          member: memberName(input.snapshot.config, input.memberId),
        },
      }),
    ),
  ])
}

function tasksAddOperations(input: {
  readonly snapshot: WorkgroupTurnsSnapshot
  readonly memberId: string
  readonly raw: string | undefined
  readonly round: number
  readonly keyPrefix: string
}): readonly WorkgroupTurnLedgerOperation[] {
  if (input.raw === undefined || input.snapshot.config.mode !== 'free_collab') return []
  const parsed = parseWgTasksAddPort(input.raw)
  if (!parsed.ok) {
    return [
      createMessage(
        `${input.keyPrefix}:tasks-add-rejected`,
        messageDraft({
          round: input.round,
          authorKind: 'system',
          kind: 'system',
          bodyMd: `wg_tasks_add from @${memberName(input.snapshot.config, input.memberId)} rejected: ${parsed.errors.join('; ')}`,
          templateKey: 'tasksAddRejected',
          templateParams: {
            member: memberName(input.snapshot.config, input.memberId),
            detail: parsed.errors.join('; '),
          },
        }),
      ),
    ]
  }
  // 去重**只在提交时**定论（`applyResourceCatalogOperation` 的 dedupKey 撞车检查）：并发的成员回合
  // 各拿同一份快照，在这里预判会漏掉对方刚落的卡；同一份载荷里的两条同名也由那一步接住（同一笔事务
  // 里第一条已经落库）。被丢的条数由回执带回来，`postDroppedDuplicateNotice` 补系统消息。
  const operations: WorkgroupTurnLedgerOperation[] = []
  let index = 0
  for (const item of parsed.value) {
    const dedupKey = normalizeWgTaskTitle(item.title)
    const assignment = assignmentDraft({
      round: input.round,
      source: 'self_claim',
      title: item.title,
      briefMd: item.brief,
      status: 'open',
      dedupKey,
    })
    operations.push({
      kind: 'create-assignment',
      operationKey: `${input.keyPrefix}:task:${index}`,
      assignment,
    })
    operations.push(
      createMessage(
        `${input.keyPrefix}:task-message:${index}`,
        messageDraft({
          round: input.round,
          authorKind: 'member',
          authorMemberId: input.memberId,
          kind: 'dispatch',
          bodyMd: `+ task: ${item.title}`,
          assignmentId: assignment.id,
        }),
      ),
    )
    index++
  }
  return operations
}

interface AssignmentTurnValue {
  readonly summary: string
  readonly messages: readonly { readonly to: string | null; readonly body: string }[]
  readonly tasksAddRaw: string | undefined
}

function assignmentStartOperations(
  assignment: WorkgroupTurnAssignment,
  runId: string,
): readonly WorkgroupTurnLedgerOperation[] {
  if (assignment.status === 'dispatched' || assignment.status === 'awaiting_human') {
    return [
      transitionAssignment({
        key: `assignment-start:${assignment.id}:${runId}`,
        assignmentId: assignment.id,
        from: assignment.status,
        to: 'running',
        set: { nodeRunId: runId },
      }),
    ]
  }
  if (assignment.status === 'running' && assignment.nodeRunId !== runId) {
    return [
      {
        kind: 'repoint-assignment-run',
        operationKey: `assignment-repoint:${assignment.id}:${runId}`,
        assignmentId: assignment.id,
        nodeRunId: runId,
      },
    ]
  }
  return []
}

function assignmentFailureOperations(input: {
  readonly snapshot: WorkgroupTurnsSnapshot
  readonly assignment: WorkgroupTurnAssignment
  readonly from: WorkgroupAssignmentStatus
  readonly detail: string
  readonly keyPrefix: string
  readonly effectiveAttemptCount?: number
  readonly protocolViolation?: boolean
  /** 成员**自报**失败（批回合的 `status:"failed"` 条目）时点名是谁报的——与合一前 SQLite 同一条模板。 */
  readonly reportedByMemberId?: string | null
}): readonly WorkgroupTurnLedgerOperation[] {
  const operations: WorkgroupTurnLedgerOperation[] = [
    transitionAssignment({
      key: `${input.keyPrefix}:failed`,
      assignmentId: input.assignment.id,
      from: input.from,
      to: 'failed',
    }),
    createMessage(
      `${input.keyPrefix}:message`,
      messageDraft({
        round: input.assignment.round,
        authorKind: 'system',
        kind: 'system',
        bodyMd: `assignment '${input.assignment.title}' failed: ${input.detail}`,
        templateKey:
          input.protocolViolation === true
            ? 'assignmentProtocolViolation'
            : input.reportedByMemberId !== undefined
              ? 'assignmentReportedFailed'
              : 'assignmentFailed',
        templateParams:
          input.reportedByMemberId === undefined || input.protocolViolation === true
            ? { title: input.assignment.title, detail: input.detail }
            : {
                title: input.assignment.title,
                member: memberName(input.snapshot.config, input.reportedByMemberId ?? ''),
                detail: input.detail,
              },
        assignmentId: input.assignment.id,
      }),
    ),
  ]
  const attempts = input.effectiveAttemptCount ?? input.assignment.attemptCount
  if (
    input.protocolViolation !== true &&
    input.snapshot.config.mode === 'free_collab' &&
    attempts < DEFAULT_PROTOCOL_RETRY_BUDGET
  ) {
    operations.push(
      transitionAssignment({
        key: `${input.keyPrefix}:reopen`,
        assignmentId: input.assignment.id,
        from: 'failed',
        to: 'open',
        set: { assigneeMemberId: null, nodeRunId: null },
      }),
    )
  }
  return operations
}

const CLOSED_CARD_STATUSES: ReadonlySet<WorkgroupAssignmentStatus> = new Set([
  'done',
  'failed',
  'canceled',
])

async function driveAssignmentTurn(input: {
  readonly persistence: WorkgroupTurnsPersistencePort
  readonly snapshot: WorkgroupTurnsSnapshot
  readonly host: TurnHost
  readonly assignment: WorkgroupTurnAssignment
  readonly adoptedRun?: WorkgroupTurnHostRun
  readonly registerMint?: (runId: string) => void
}): Promise<DriveStep> {
  if (input.adoptedRun !== undefined && !waitsForRun(input.assignment, input.adoptedRun))
    return await endRunWithoutCard(input.persistence, input, input.adoptedRun)
  const memberId = input.assignment.assigneeMemberId
  if (memberId === null) return { kind: 'lost' }
  const projection = memberAgent(input.snapshot, memberId)
  if (projection === null) {
    const receipt = await commit(
      input.persistence,
      input.snapshot.taskId,
      assignmentFailureOperations({
        snapshot: input.snapshot,
        assignment: input.assignment,
        from: input.assignment.status,
        detail: `agent for @${memberName(input.snapshot.config, memberId)} is not resolvable`,
        keyPrefix: `assignment-agent-missing:${input.assignment.id}`,
      }),
    )
    return receipt.committed ? { kind: 'progress' } : { kind: 'lost' }
  }
  const wgRound = input.snapshot.config.mode === 'leader_worker' ? input.assignment.round : null
  const outcome = await executeHostTurn<AssignmentTurnValue>(input.persistence, {
    taskId: input.snapshot.taskId,
    snapshot: input.snapshot,
    host: input.host,
    nodeId: WORKGROUP_TURN_MEMBER_NODE_ID,
    agent: projection.agent,
    role: input.snapshot.config.mode === 'free_collab' ? 'fc-member' : 'worker',
    shardKey: input.assignment.id,
    wgRound,
    primaryCause: 'wg-assignment',
    adoptedRun: input.adoptedRun,
    registerMint: input.registerMint,
    firstStartOperations: (runId) => assignmentStartOperations(input.assignment, runId),
    retryStartOperations: (runId) => [
      {
        kind: 'repoint-assignment-run',
        operationKey: `assignment-retry-repoint:${input.assignment.id}:${runId}`,
        assignmentId: input.assignment.id,
        nodeRunId: runId,
      },
    ],
    clarifyForbiddenNotice: CLARIFY_SUPPRESSED_ASSIGNMENT,
    prompt: (nonce, errorNotice) =>
      composeMemberPrompt(input.snapshot, memberId, [input.assignment], nonce, {
        singleCard: true,
      }) + (errorNotice === null ? '' : composeProtocolErrorReprompt(nonce, errorNotice)),
    parse: (outputs) => {
      const errors: string[] = []
      const resultRaw = outputs[WG_PORT_RESULT]
      const result = resultRaw === undefined ? null : parseWgResultPort(resultRaw)
      if (result === null) errors.push('missing required port wg_result')
      else if (!result.ok) errors.push(...result.errors.map((error) => `wg_result: ${error}`))
      const messagesRaw = outputs[WG_PORT_MESSAGES]
      const messages: ReturnType<typeof parseWgMessagesPort> =
        messagesRaw === undefined
          ? { ok: true, value: [] }
          : parseWgMessagesPort(messagesRaw, rosterNames(input.snapshot.config))
      if (!messages.ok) errors.push(...messages.errors.map((error) => `wg_messages: ${error}`))
      if (errors.length > 0 || result === null || !result.ok || !messages.ok) {
        return { ok: false, errors }
      }
      return {
        ok: true,
        value: {
          summary: result.value.summary,
          messages: messages.value,
          tasksAddRaw: outputs[WG_PORT_TASKS_ADD],
        },
      }
    },
  })
  if (outcome.kind === 'lost') return { kind: 'lost' }
  if (outcome.kind === 'interrupted') return { kind: 'progress' }
  if (outcome.kind === 'canceled') {
    const receipt = await commit(input.persistence, input.snapshot.taskId, [
      transitionAssignment({
        key: `assignment-canceled:${input.assignment.id}:${outcome.runId}`,
        assignmentId: input.assignment.id,
        from: 'running',
        to: 'canceled',
      }),
      takeAnswer(outcome.runId),
    ])
    return receipt.committed ? { kind: 'progress' } : { kind: 'lost' }
  }
  if (outcome.kind === 'awaiting') {
    const receipt = await commit(input.persistence, input.snapshot.taskId, [
      transitionAssignment({
        key: `assignment-awaiting:${input.assignment.id}:${outcome.runId}`,
        assignmentId: input.assignment.id,
        from: 'running',
        to: 'awaiting_human',
      }),
      takeAnswer(outcome.runId),
    ])
    return receipt.committed ? { kind: 'progress' } : { kind: 'lost' }
  }
  if (
    outcome.kind === 'failed' ||
    outcome.kind === 'clarify-forbidden-exhausted' ||
    outcome.kind === 'protocol-exhausted'
  ) {
    // RFC-181 C —— 被压制的反问耗尽后与普通失败同路：卡面浮出 failed，绝不 park。
    const detail =
      outcome.kind === 'protocol-exhausted' ? outcome.errors.join('; ') : outcome.message
    // RFC-369 §4.4 —— 开跑提交没落库的内部错误：卡片还停在派单时的状态（dispatched / awaiting_human，
    // 或 running 等待改指），按实际状态落 failed；其余出口卡片都已是 running。
    const from =
      outcome.kind === 'failed' && outcome.internal?.started === false
        ? input.assignment.status
        : 'running'
    const receipt = await commit(input.persistence, input.snapshot.taskId, [
      ...assignmentFailureOperations({
        snapshot: input.snapshot,
        assignment: input.assignment,
        from,
        detail,
        keyPrefix: `assignment-host-failed:${input.assignment.id}:${outcome.runId}`,
        ...(outcome.kind === 'protocol-exhausted' ? { protocolViolation: true } : {}),
      }),
      takeAnswer(outcome.runId),
    ])
    return receipt.committed ? { kind: 'progress' } : { kind: 'lost' }
  }
  const switches = resolveWorkgroupSwitches(
    input.snapshot.config.mode,
    input.snapshot.config.switches,
  )
  const resultMessage = messageDraft({
    round: input.assignment.round,
    authorKind: 'member',
    authorMemberId: memberId,
    kind: 'result',
    bodyMd: outcome.value.summary,
    assignmentId: input.assignment.id,
  })
  const operations: WorkgroupTurnLedgerOperation[] = [
    ...memberOutputMessageOperations({
      snapshot: input.snapshot,
      memberId,
      round: input.assignment.round,
      messages: outcome.value.messages,
      triggerMessageId: null,
      allowDirect: switches.directMessages,
      allowBlackboard: switches.blackboard,
      keyPrefix: `assignment-output:${outcome.runId}`,
    }),
    ...tasksAddOperations({
      snapshot: input.snapshot,
      memberId,
      raw: outcome.value.tasksAddRaw,
      round: input.assignment.round,
      keyPrefix: `assignment-tasks-add:${outcome.runId}`,
    }),
    createMessage(`assignment-result:${outcome.runId}`, resultMessage),
    transitionAssignment({
      key: `assignment-done:${input.assignment.id}:${outcome.runId}`,
      assignmentId: input.assignment.id,
      from: 'running',
      to: 'done',
      set: { resultMessageId: resultMessage.id },
    }),
    takeAnswer(outcome.runId),
  ]
  if (input.snapshot.config.mode === 'leader_worker') {
    operations.push(
      cursorOperation(
        `assignment-cursor:${outcome.runId}`,
        memberId,
        readPosition(input.snapshot, outcome.runId, input.adoptedRun),
      ),
    )
  }
  const receipt = await commit(input.persistence, input.snapshot.taskId, operations)
  await postDroppedDuplicateNotice({
    persistence: input.persistence,
    snapshot: input.snapshot,
    memberId: memberId,
    round: input.assignment.round,
    keyPrefix: `assignment-tasks-add:${outcome.runId}`,
    receipt,
  })
  return receipt.committed ? { kind: 'progress' } : { kind: 'lost' }
}

interface BatchReportedItem {
  readonly task: number
  readonly status: 'done' | 'failed'
  readonly summary: string
  readonly detail?: string
}

interface BatchTurnValue {
  readonly reported: readonly BatchReportedItem[]
  readonly messages: readonly { readonly to: string | null; readonly body: string }[]
  readonly tasksAddRaw: string | undefined
}

function batchStartOperations(
  cards: readonly WorkgroupTurnAssignment[],
  memberId: string,
  runId: string,
): readonly WorkgroupTurnLedgerOperation[] {
  const operations: WorkgroupTurnLedgerOperation[] = []
  for (const card of cards) {
    if (card.status === 'open') {
      operations.push(
        transitionAssignment({
          key: `batch-claim:${card.id}:${runId}`,
          assignmentId: card.id,
          from: 'open',
          to: 'dispatched',
          set: { assigneeMemberId: memberId },
          bumpAttempt: true,
        }),
        transitionAssignment({
          key: `batch-start:${card.id}:${runId}`,
          assignmentId: card.id,
          from: 'dispatched',
          to: 'running',
          set: { nodeRunId: runId },
        }),
      )
    } else if (card.status === 'dispatched' || card.status === 'awaiting_human') {
      operations.push(
        transitionAssignment({
          key: `batch-start:${card.id}:${runId}`,
          assignmentId: card.id,
          from: card.status,
          to: 'running',
          set: { nodeRunId: runId },
        }),
      )
    } else if (card.status === 'running' && card.nodeRunId !== runId) {
      operations.push({
        kind: 'repoint-assignment-run',
        operationKey: `batch-repoint:${card.id}:${runId}`,
        assignmentId: card.id,
        nodeRunId: runId,
      })
    }
  }
  return operations
}

function batchSettleOperations(input: {
  readonly snapshot: WorkgroupTurnsSnapshot
  readonly cards: readonly WorkgroupTurnAssignment[]
  readonly reported: readonly BatchReportedItem[]
  /** 跑这一批的成员。卡片是在**同一笔提交**里被认领的，快照里的 `assigneeMemberId` 还是认领前的值。 */
  readonly memberId: string
  readonly keyPrefix: string
}): readonly WorkgroupTurnLedgerOperation[] {
  const operations: WorkgroupTurnLedgerOperation[] = []
  for (const item of input.reported) {
    const card = input.cards[item.task - 1]
    if (card === undefined) continue
    if (item.status === 'done') {
      const result = messageDraft({
        round: card.round,
        authorKind: 'member',
        // 取本轮执行者，不取快照里的 `card.assigneeMemberId`——open 卡在这一笔提交里才被认领，
        // 快照上那一列还是 null，落进消息就成了「没有作者的结果」（e2e 业务场景实撞）。
        authorMemberId: card.assigneeMemberId ?? input.memberId,
        kind: 'result',
        bodyMd: item.summary,
        assignmentId: card.id,
      })
      operations.push(
        createMessage(`${input.keyPrefix}:result:${card.id}`, result),
        transitionAssignment({
          key: `${input.keyPrefix}:done:${card.id}`,
          assignmentId: card.id,
          from: 'running',
          to: 'done',
          set: { resultMessageId: result.id },
        }),
      )
    } else {
      operations.push(
        ...assignmentFailureOperations({
          snapshot: input.snapshot,
          assignment: card,
          from: 'running',
          detail: item.detail ?? item.summary,
          keyPrefix: `${input.keyPrefix}:reported-failed:${card.id}`,
          effectiveAttemptCount: card.attemptCount + (card.status === 'open' ? 1 : 0),
          reportedByMemberId: card.assigneeMemberId ?? input.memberId,
        }),
      )
    }
  }
  return operations
}

async function driveBatchTurn(input: {
  readonly persistence: WorkgroupTurnsPersistencePort
  readonly snapshot: WorkgroupTurnsSnapshot
  readonly host: TurnHost
  readonly memberId: string
  readonly candidateIds: readonly string[]
  readonly adoptedRun?: WorkgroupTurnHostRun
  readonly registerMint?: (runId: string) => void
}): Promise<DriveStep> {
  const cards = input.candidateIds.flatMap((id) => {
    const card = input.snapshot.assignments.find((candidate) => candidate.id === id)
    if (card === undefined) return []
    if (input.adoptedRun !== undefined && !waitsForRun(card, input.adoptedRun)) return []
    if (card.status === 'open') return [card]
    if (card.assigneeMemberId !== input.memberId) return []
    if (card.status === 'dispatched' || card.status === 'running') return [card]
    if (card.status === 'awaiting_human' && input.adoptedRun !== undefined) return [card]
    return []
  })
  if (cards.length === 0)
    return input.adoptedRun === undefined
      ? { kind: 'progress' }
      : await endRunWithoutCard(input.persistence, input, input.adoptedRun)
  const projection = memberAgent(input.snapshot, input.memberId)
  if (projection === null) {
    const operations: WorkgroupTurnLedgerOperation[] = [
      createMessage(
        `batch-agent-missing:${input.memberId}:${cards
          .map((card) => card.id)
          .join(WORKGROUP_OPERATION_KEY_SEPARATOR)}`,
        messageDraft({
          round: messageRound(input.snapshot),
          authorKind: 'system',
          kind: 'system',
          bodyMd: `batch agent @${memberName(input.snapshot.config, input.memberId)} is not resolvable`,
          templateKey: 'batchAgentUnresolvable',
          templateParams: { member: memberName(input.snapshot.config, input.memberId) },
        }),
      ),
    ]
    for (const card of cards) {
      let from = card.status
      let attempts = card.attemptCount
      if (card.status === 'open') {
        operations.push(
          transitionAssignment({
            key: `batch-agent-missing-claim:${card.id}`,
            assignmentId: card.id,
            from: 'open',
            to: 'dispatched',
            set: { assigneeMemberId: input.memberId },
            bumpAttempt: true,
          }),
        )
        from = 'dispatched'
        attempts++
      }
      operations.push(
        ...assignmentFailureOperations({
          snapshot: input.snapshot,
          assignment: card,
          from,
          detail: `agent for @${memberName(input.snapshot.config, input.memberId)} is not resolvable`,
          keyPrefix: `batch-agent-missing-card:${card.id}`,
          effectiveAttemptCount: attempts,
        }),
      )
    }
    const receipt = await commit(input.persistence, input.snapshot.taskId, operations)
    return receipt.committed ? { kind: 'progress' } : { kind: 'lost' }
  }
  const shardKey = buildBatchShardKey(
    input.memberId,
    cards.map((card) => card.id),
  )
  let lastReported: readonly BatchReportedItem[] = []
  let lastMissing = cards.map((_card, index) => index + 1)
  const outcome = await executeHostTurn<BatchTurnValue>(input.persistence, {
    taskId: input.snapshot.taskId,
    snapshot: input.snapshot,
    host: input.host,
    nodeId: WORKGROUP_TURN_MEMBER_NODE_ID,
    agent: projection.agent,
    role: 'fc-member',
    shardKey,
    wgRound: null,
    primaryCause: 'wg-assignment',
    adoptedRun: input.adoptedRun,
    registerMint: input.registerMint,
    batchCount: cards.length,
    firstStartOperations: (runId) => batchStartOperations(cards, input.memberId, runId),
    retryStartOperations: (runId) =>
      cards.map((card) => ({
        kind: 'repoint-assignment-run',
        operationKey: `batch-retry-repoint:${card.id}:${runId}`,
        assignmentId: card.id,
        nodeRunId: runId,
      })),
    clarifyForbiddenNotice: CLARIFY_SUPPRESSED_BATCH,
    prompt: (nonce, errorNotice) =>
      composeMemberPrompt(input.snapshot, input.memberId, cards, nonce) +
      (errorNotice === null ? '' : composeProtocolErrorReprompt(nonce, errorNotice)),
    parse: (outputs) => {
      const errors: string[] = []
      const resultsRaw = outputs[WG_PORT_TASK_RESULTS]
      const results =
        resultsRaw === undefined ? null : parseWgTaskResultsPort(resultsRaw, cards.length)
      if (results === null) {
        // 端口名要点清楚：批 run 用的是 wg_task_results，不是单卡的 wg_result——模型最常见的
        // 误发就是这一条，光说「缺端口」不足以让它改对（文案与合一前 SQLite 逐字相同）。
        errors.push(
          `missing required port ${WG_PORT_TASK_RESULTS} (this batch run does NOT use ${WG_PORT_RESULT})`,
        )
        lastReported = []
        lastMissing = cards.map((_card, index) => index + 1)
      } else if (!results.ok) {
        errors.push(...results.errors.map((error) => `${WG_PORT_TASK_RESULTS}: ${error}`))
        lastReported = []
        lastMissing = cards.map((_card, index) => index + 1)
      } else {
        lastReported = results.value
        lastMissing = results.missing
        if (results.missing.length > 0) {
          errors.push(
            `${WG_PORT_TASK_RESULTS}: missing entries for ${results.missing
              .map((index) => `Task ${index}`)
              .join(', ')} — EVERY task in the batch must be reported exactly once`,
          )
        }
      }
      const messagesRaw = outputs[WG_PORT_MESSAGES]
      const messages: ReturnType<typeof parseWgMessagesPort> =
        messagesRaw === undefined
          ? { ok: true, value: [] }
          : parseWgMessagesPort(messagesRaw, rosterNames(input.snapshot.config))
      if (!messages.ok) errors.push(...messages.errors.map((error) => `wg_messages: ${error}`))
      if (errors.length > 0 || results === null || !results.ok || !messages.ok) {
        return { ok: false, errors }
      }
      return {
        ok: true,
        value: {
          reported: results.value,
          messages: messages.value,
          tasksAddRaw: outputs[WG_PORT_TASKS_ADD],
        },
      }
    },
  })
  if (outcome.kind === 'lost') return { kind: 'lost' }
  if (outcome.kind === 'interrupted') return { kind: 'progress' }
  if (outcome.kind === 'canceled' || outcome.kind === 'awaiting') {
    const to = outcome.kind === 'canceled' ? 'canceled' : 'awaiting_human'
    const receipt = await commit(input.persistence, input.snapshot.taskId, [
      ...cards.map((card) =>
        transitionAssignment({
          key: `batch-${to}:${card.id}:${outcome.runId}`,
          assignmentId: card.id,
          from: 'running',
          to,
        }),
      ),
      takeAnswer(outcome.runId),
    ])
    return receipt.committed ? { kind: 'progress' } : { kind: 'lost' }
  }
  if (outcome.kind === 'failed' || outcome.kind === 'clarify-forbidden-exhausted') {
    // RFC-181 C —— 被压制的反问耗尽后与整轮失败同路：批里每张卡浮出 failed，绝不 park。
    const operations: WorkgroupTurnLedgerOperation[] = [
      createMessage(
        `batch-failed:${outcome.runId}`,
        messageDraft({
          round: messageRound(input.snapshot),
          authorKind: 'system',
          kind: 'system',
          bodyMd: `batch run for @${memberName(input.snapshot.config, input.memberId)} failed: ${outcome.message}`,
          templateKey: 'batchFailed',
          templateParams: {
            count: cards.length,
            member: memberName(input.snapshot.config, input.memberId),
            detail: outcome.message,
          },
        }),
      ),
      takeAnswer(outcome.runId),
    ]
    // RFC-369 §4.4 —— 开跑提交没落库的内部错误：卡片还停在认领前的状态，按实际状态落 failed。认领中的
    // open 卡先 `open → dispatched` 并 **bump** 尝试次数（与 agent-missing 分支同形）——不 bump 的话
    // free_collab 按 `attempts < budget` 把卡重开，稳定的内部错误会变成无界循环。
    const notStarted = outcome.kind === 'failed' && outcome.internal?.started === false
    for (const card of cards) {
      let from: WorkgroupAssignmentStatus = 'running'
      if (notStarted) {
        from = card.status
        if (card.status === 'open') {
          operations.push(
            transitionAssignment({
              key: `batch-failed-claim:${outcome.runId}:${card.id}`,
              assignmentId: card.id,
              from: 'open',
              to: 'dispatched',
              set: { assigneeMemberId: input.memberId },
              bumpAttempt: true,
            }),
          )
          from = 'dispatched'
        }
      }
      operations.push(
        ...assignmentFailureOperations({
          snapshot: input.snapshot,
          assignment: card,
          from,
          detail: outcome.message,
          keyPrefix: `batch-failed-card:${outcome.runId}:${card.id}`,
          effectiveAttemptCount: card.attemptCount + (card.status === 'open' ? 1 : 0),
        }),
      )
    }
    const receipt = await commit(input.persistence, input.snapshot.taskId, operations)
    return receipt.committed ? { kind: 'progress' } : { kind: 'lost' }
  }
  const switches = resolveWorkgroupSwitches(
    input.snapshot.config.mode,
    input.snapshot.config.switches,
  )
  const operations: WorkgroupTurnLedgerOperation[] = [takeAnswer(outcome.runId)]
  if (outcome.kind === 'protocol-exhausted') {
    operations.push(
      ...batchSettleOperations({
        snapshot: input.snapshot,
        cards,
        reported: lastReported,
        memberId: input.memberId,
        keyPrefix: `batch-partial:${outcome.runId}`,
      }),
      createMessage(
        `batch-protocol:${outcome.runId}`,
        messageDraft({
          round: messageRound(input.snapshot),
          authorKind: 'system',
          kind: 'system',
          bodyMd: `batch output protocol failed for @${memberName(input.snapshot.config, input.memberId)}: ${outcome.errors.join('; ')}`,
          templateKey: 'batchProtocolViolation',
          templateParams: {
            member: memberName(input.snapshot.config, input.memberId),
            detail: outcome.errors.join('; '),
          },
        }),
      ),
    )
    for (const index of lastMissing) {
      const card = cards[index - 1]
      if (card === undefined) continue
      operations.push(
        ...assignmentFailureOperations({
          snapshot: input.snapshot,
          assignment: card,
          from: 'running',
          detail: 'missing batch result',
          keyPrefix: `batch-missing:${outcome.runId}:${card.id}`,
          effectiveAttemptCount: card.attemptCount + (card.status === 'open' ? 1 : 0),
        }),
      )
    }
  } else {
    operations.push(
      ...memberOutputMessageOperations({
        snapshot: input.snapshot,
        memberId: input.memberId,
        round: cards[0]?.round ?? 0,
        messages: outcome.value.messages,
        triggerMessageId: null,
        allowDirect: switches.directMessages,
        allowBlackboard: switches.blackboard,
        keyPrefix: `batch-output:${outcome.runId}`,
      }),
      ...tasksAddOperations({
        snapshot: input.snapshot,
        memberId: input.memberId,
        raw: outcome.value.tasksAddRaw,
        round: cards[0]?.round ?? 0,
        keyPrefix: `batch-tasks-add:${outcome.runId}`,
      }),
      ...batchSettleOperations({
        snapshot: input.snapshot,
        cards,
        reported: outcome.value.reported,
        memberId: input.memberId,
        keyPrefix: `batch-settle:${outcome.runId}`,
      }),
    )
  }
  const receipt = await commit(input.persistence, input.snapshot.taskId, operations)
  await postDroppedDuplicateNotice({
    persistence: input.persistence,
    snapshot: input.snapshot,
    memberId: input.memberId,
    round: cards[0]?.round ?? 0,
    keyPrefix: `batch-tasks-add:${outcome.runId}`,
    receipt,
  })
  return receipt.committed ? { kind: 'progress' } : { kind: 'lost' }
}

interface MessageTurnValue {
  readonly messages: ReturnType<typeof parseWgMessagesPort>
  readonly resultRaw: string | undefined
  readonly tasksAddRaw: string | undefined
}

/**
 * 一次消息回合的边界：这一轮看到哪条为止（`maxId`），以及是哪条 @ 触发的（`triggerId`）。
 *
 * 采纳既有 run 时 `maxId` 取该 run 分片键里冻结的那个上限——RFC-229：采纳的回合必须停在它当初
 * 冻结的水位，否则会把之后新到的消息一并算进这一轮。
 *
 * RFC-359 W4-D19c-tail：合一前 legacy 的 `resolveMessageTurnTrigger` 在「分片键畸形 / 属于别的
 * 成员」时返回 null 走**失败关闭**。这条在中立驱动里结构上不可达——采纳分支的 `memberId` 就是从
 * 同一个分片键里解出来的（`parseMsgShardKey(run.shardKey).memberId`），解不出来根本不会进这里。
 */
export function messageTurnBoundary(
  snapshot: WorkgroupTurnsSnapshot,
  memberId: string,
  adoptedRun: WorkgroupTurnHostRun | undefined,
): { readonly maxId: string; readonly triggerId: string | null } {
  const parsed =
    adoptedRun?.shardKey === null || adoptedRun?.shardKey === undefined
      ? null
      : parseMsgShardKey(adoptedRun.shardKey)
  const maxId =
    parsed !== null && parsed.memberId === memberId
      ? parsed.maxMessageId
      : maxMessageId(snapshot.messages)
  let triggerId: string | null = null
  for (const message of snapshot.messages) {
    if (message.id > maxId || message.authorMemberId === memberId) continue
    if (message.mentionMemberIds.includes(memberId)) triggerId = message.id
  }
  return { maxId, triggerId }
}

async function driveMessageTurn(input: {
  readonly persistence: WorkgroupTurnsPersistencePort
  readonly snapshot: WorkgroupTurnsSnapshot
  readonly host: TurnHost
  readonly memberId: string
  readonly initial: boolean
  readonly adoptedRun?: WorkgroupTurnHostRun
  readonly registerMint?: (runId: string) => void
}): Promise<DriveStep> {
  const projection = memberAgent(input.snapshot, input.memberId)
  const boundary = messageTurnBoundary(input.snapshot, input.memberId, input.adoptedRun)
  if (projection === null) {
    const receipt = await commit(input.persistence, input.snapshot.taskId, [
      createMessage(
        `message-agent-missing:${input.memberId}:${boundary.maxId}`,
        messageDraft({
          round: messageRound(input.snapshot),
          authorKind: 'system',
          kind: 'system',
          bodyMd: `message turn skipped because @${memberName(input.snapshot.config, input.memberId)} has no resolvable agent`,
          templateKey: 'messageTurnFailed',
          templateParams: {
            member: memberName(input.snapshot.config, input.memberId),
            detail: 'agent unresolvable',
          },
        }),
      ),
      cursorOperation(
        `message-agent-missing-cursor:${input.memberId}:${boundary.maxId}`,
        input.memberId,
        boundary.maxId,
      ),
    ])
    if (input.adoptedRun !== undefined)
      return await endRunWithoutCard(input.persistence, input, input.adoptedRun)
    return receipt.committed ? { kind: 'progress' } : { kind: 'lost' }
  }
  const round = messageRound(input.snapshot)
  const stamp: readonly WorkgroupTurnLedgerOperation[] =
    input.adoptedRun !== undefined &&
    input.adoptedRun.wgRound === null &&
    input.snapshot.config.mode === 'leader_worker'
      ? [
          {
            kind: 'stamp-host-run-round',
            operationKey: `stamp-message-round:${input.adoptedRun.id}`,
            runId: input.adoptedRun.id,
            wgRound: round,
          },
        ]
      : []
  const outcome = await executeHostTurn<MessageTurnValue>(input.persistence, {
    taskId: input.snapshot.taskId,
    snapshot: input.snapshot,
    host: input.host,
    nodeId: WORKGROUP_TURN_MEMBER_NODE_ID,
    agent: projection.agent,
    role: input.snapshot.config.mode === 'free_collab' ? 'fc-member' : 'worker',
    shardKey: buildMsgShardKey(input.memberId, boundary.maxId || '0'),
    wgRound: input.snapshot.config.mode === 'leader_worker' ? round : null,
    primaryCause: 'wg-message-turn',
    adoptedRun: input.adoptedRun,
    registerMint: input.registerMint,
    maxProtocolRetries: 0,
    firstStartOperations: () => stamp,
    retryStartOperations: () => [],
    prompt: (nonce) =>
      composeMemberPrompt(input.snapshot, input.memberId, null, nonce) +
      (input.initial ? `\n\n${initialPlanningBlock(input.snapshot)}` : ''),
    parse: (outputs) => {
      const raw = outputs[WG_PORT_MESSAGES]
      const messages: ReturnType<typeof parseWgMessagesPort> =
        raw === undefined
          ? { ok: true, value: [] }
          : parseWgMessagesPort(raw, rosterNames(input.snapshot.config))
      return {
        ok: true,
        value: {
          messages,
          resultRaw: outputs[WG_PORT_RESULT],
          tasksAddRaw: outputs[WG_PORT_TASKS_ADD],
        },
      }
    },
  })
  if (outcome.kind === 'lost') return { kind: 'lost' }
  if (outcome.kind === 'interrupted') return { kind: 'progress' }
  const operations: WorkgroupTurnLedgerOperation[] = [
    cursorOperation(
      `message-cursor:${input.memberId}:${boundary.maxId}:${outcome.runId}`,
      input.memberId,
      boundary.maxId,
    ),
    takeAnswer(outcome.runId),
  ]
  if (
    outcome.kind === 'failed' ||
    outcome.kind === 'clarify-forbidden-exhausted' ||
    outcome.kind === 'protocol-exhausted'
  ) {
    // RFC-181 C —— 被压制的反问耗尽后与普通失败同路：卡面浮出 failed，绝不 park。
    const detail =
      outcome.kind === 'protocol-exhausted' ? outcome.errors.join('; ') : outcome.message
    operations.push(
      createMessage(
        `message-failed:${outcome.runId}`,
        messageDraft({
          round,
          authorKind: 'system',
          kind: 'system',
          bodyMd: `message turn for @${memberName(input.snapshot.config, input.memberId)} failed: ${detail}`,
          templateKey: 'messageTurnFailed',
          templateParams: {
            member: memberName(input.snapshot.config, input.memberId),
            detail,
          },
        }),
      ),
    )
  } else if (outcome.kind === 'done') {
    const switches = resolveWorkgroupSwitches(
      input.snapshot.config.mode,
      input.snapshot.config.switches,
    )
    if (outcome.value.messages.ok) {
      operations.push(
        ...memberOutputMessageOperations({
          snapshot: input.snapshot,
          memberId: input.memberId,
          round,
          messages: outcome.value.messages.value,
          triggerMessageId: boundary.triggerId,
          allowDirect: switches.directMessages,
          allowBlackboard: switches.blackboard,
          keyPrefix: `message-output:${outcome.runId}`,
        }),
      )
    }
    if (outcome.value.resultRaw !== undefined) {
      const result = parseWgResultPort(outcome.value.resultRaw)
      if (result.ok) {
        operations.push(
          createMessage(
            `message-result:${outcome.runId}`,
            messageDraft({
              round,
              authorKind: 'member',
              authorMemberId: input.memberId,
              kind: 'chat',
              bodyMd: result.value.summary,
              triggerMessageId: boundary.triggerId,
            }),
          ),
        )
      }
    }
    operations.push(
      ...tasksAddOperations({
        snapshot: input.snapshot,
        memberId: input.memberId,
        raw: outcome.value.tasksAddRaw,
        round,
        keyPrefix: `message-tasks-add:${outcome.runId}`,
      }),
    )
  }
  const receipt = await commit(input.persistence, input.snapshot.taskId, operations)
  await postDroppedDuplicateNotice({
    persistence: input.persistence,
    snapshot: input.snapshot,
    memberId: input.memberId,
    round: round,
    keyPrefix: `message-tasks-add:${outcome.runId}`,
    receipt,
  })
  return receipt.committed ? { kind: 'progress' } : { kind: 'lost' }
}

export type WakeItem =
  | Readonly<{
      kind: 'leader'
      reason: 'initial' | 'new-content' | 'gate-rejected' | 'wrap-up'
    }>
  | Readonly<{ kind: 'assignment'; assignmentId: string }>
  | Readonly<{ kind: 'message-turn'; memberId: string }>
  | Readonly<{ kind: 'fc-initial'; memberId: string }>
  | Readonly<{ kind: 'fc-claim'; memberId: string; assignmentIds: readonly string[] }>

export interface InflightTurns {
  leaderRunning: boolean
  readonly runningAssignmentIds: Set<string>
  readonly messageTurnMemberIds: Set<string>
  readonly initialPlanningMemberIds: Set<string>
  readonly taskTurnMemberIds: Set<string>
}

export interface WakeSet {
  readonly items: readonly WakeItem[]
  readonly capExceeded: boolean
}

export type WorkgroupOutcome =
  | Readonly<{ kind: 'running' }>
  | Readonly<{ kind: 'done' }>
  | Readonly<{ kind: 'awaiting-gate' }>
  | Readonly<{
      kind: 'awaiting-human'
      reason:
        | 'clarify-or-delivery'
        | 'leader-idle'
        | 'leader-clarify'
        | 'max-rounds-wrapup'
        | 'unsent-question'
    }>
  | Readonly<{ kind: 'leader-nudge' }>
  | Readonly<{ kind: 'failed'; reason: 'max-rounds' | 'fc-deadlock' }>

function agentMemberIds(snapshot: WorkgroupTurnsSnapshot): readonly string[] {
  return snapshot.config.members
    .filter((member) => member.memberType === 'agent')
    .map((member) => member.id)
}

function isInGroup(snapshot: WorkgroupTurnsSnapshot, memberId: string): boolean {
  return snapshot.config.members.some((member) => member.id === memberId)
}

/**
 * Whom a group without a leader still owes an answer that no card shows: the members whose question from a message turn
 * has no answer yet, or one that has not been sent. Until they have it, the group neither ends nor asks for the
 * confirmation, and it does not give up over used-up rounds. Nobody takes the answer for somebody who has left the
 * group, so the group does not wait for them. Where there is a leader, the leader says when the work is done.
 */
function membersOwedAnAnswer(snapshot: WorkgroupTurnsSnapshot): readonly string[] {
  if (!workgroupHasNoLeader(snapshot.config.mode)) return []
  return snapshot.messageTurnAskerIds.filter((memberId) => isInGroup(snapshot, memberId))
}

function agentAssignee(
  snapshot: WorkgroupTurnsSnapshot,
  assignment: WorkgroupTurnAssignment,
): boolean {
  if (assignment.assigneeMemberId === null) return false
  return snapshot.config.members.some(
    (member) => member.id === assignment.assigneeMemberId && member.memberType === 'agent',
  )
}

function hasUnconsumed(snapshot: WorkgroupTurnsSnapshot, memberId: string): boolean {
  const cursor = snapshot.cursors.get(memberId) ?? ''
  return snapshot.messages.some(
    (message) => message.id > cursor && message.authorMemberId !== memberId,
  )
}

/**
 * Something came of a card after the leader had declared the work done: a member went on with an answer that had waited on
 * the board meanwhile, or was still at work. The leader reads it before the group ends, or its summary would not know.
 */
function cardNewsSinceDeclared(snapshot: WorkgroupTurnsSnapshot, leaderId: string): boolean {
  const read = snapshot.cursors.get(leaderId) ?? ''
  return (
    snapshot.state.gateStatus === 'declared' &&
    snapshot.messages.some(
      (message) =>
        message.id > read && message.assignmentId !== null && message.authorMemberId !== leaderId,
    )
  )
}

function hasUnconsumedMention(snapshot: WorkgroupTurnsSnapshot, memberId: string): boolean {
  const cursor = snapshot.cursors.get(memberId) ?? ''
  return snapshot.messages.some(
    (message) =>
      message.id > cursor &&
      message.authorMemberId !== memberId &&
      message.mentionMemberIds.includes(memberId),
  )
}

function cardBusyMemberIds(snapshot: WorkgroupTurnsSnapshot): Set<string> {
  const busy = new Set<string>()
  for (const assignment of snapshot.assignments) {
    if (assignment.assigneeMemberId === null) continue
    if (
      assignment.status === 'dispatched' ||
      assignment.status === 'running' ||
      assignment.status === 'awaiting_human'
    ) {
      busy.add(assignment.assigneeMemberId)
    }
  }
  return busy
}

function hasSalvageableWork(snapshot: WorkgroupTurnsSnapshot): boolean {
  return snapshot.assignments.some(
    (assignment) => assignment.status === 'done' || assignment.status === 'delivered',
  )
}

function trailingNudgeCount(messages: readonly WorkgroupMessage[]): number {
  let count = 0
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message?.kind !== 'nudge') break
    count++
  }
  return count
}

/**
 * 自由协作组里，规划到一半被重启打断的成员：别人的计划已经在了，他的还没有。断流之后引擎自己重跑、重跑的那一次被打断的
 * 也算，所以失败过的那一次，只要同一轮里后面还有一次，就不看它。规划一直到有人领第一张卡为止——全员先规划完才开始领卡，
 * 所以那之后不会再有欠着的规划。
 */
function interruptedPlanners(
  snapshot: WorkgroupTurnsSnapshot,
  inflight: InflightTurns,
): readonly string[] {
  const turns = new Map<string, WorkgroupTurnHostRun[]>()
  for (const run of snapshot.hostRuns) {
    if (run.nodeId !== WORKGROUP_TURN_MEMBER_NODE_ID) continue
    const message = run.shardKey === null ? null : parseMsgShardKey(run.shardKey)
    if (message === null) return []
    const known = turns.get(message.memberId)
    if (known === undefined) turns.set(message.memberId, [run])
    else known.push(run)
  }
  return agentMemberIds(snapshot).filter((memberId) => {
    const own = turns.get(memberId)
    return (
      own !== undefined &&
      own.every(
        (run) => run.status === 'interrupted' || (run.status === 'failed' && repeated(run, own)),
      ) &&
      !inflight.messageTurnMemberIds.has(memberId)
    )
  })
}

/** Whether the same turn has a later run. */
function repeated(run: WorkgroupTurnHostRun, among: readonly WorkgroupTurnHostRun[]): boolean {
  return among.some(
    (other) => other.shardKey === run.shardKey && other.selection.sequence > run.selection.sequence,
  )
}

export function deriveWakeSet(snapshot: WorkgroupTurnsSnapshot, inflight: InflightTurns): WakeSet {
  if (snapshot.state.gateStatus === 'awaiting_confirmation') {
    return { items: [], capExceeded: false }
  }
  const switches = resolveWorkgroupSwitches(snapshot.config.mode, snapshot.config.switches)
  const budgetUsed = roundBudget(snapshot)
  const items: WakeItem[] = []
  let capExceeded = false
  if (snapshot.config.mode === 'leader_worker') {
    for (const assignment of snapshot.assignments) {
      if (
        assignment.status === 'dispatched' &&
        agentAssignee(snapshot, assignment) &&
        !inflight.runningAssignmentIds.has(assignment.id)
      ) {
        items.push({ kind: 'assignment', assignmentId: assignment.id })
      }
    }
    if (switches.directMessages) {
      const busy = cardBusyMemberIds(snapshot)
      for (const memberId of inflight.messageTurnMemberIds) busy.add(memberId)
      for (const memberId of agentMemberIds(snapshot)) {
        if (memberId === snapshot.config.leaderMemberId) continue
        if (busy.has(memberId) || !hasUnconsumedMention(snapshot, memberId)) continue
        items.push({ kind: 'message-turn', memberId })
      }
    }
    const leaderId = snapshot.config.leaderMemberId
    if (leaderId !== null && !inflight.leaderRunning && !snapshot.leaderClarifyParked) {
      const blocking = snapshot.assignments.some(
        (assignment) =>
          agentAssignee(snapshot, assignment) &&
          (assignment.status === 'dispatched' || assignment.status === 'running'),
      )
      const pendingAssignment = items.some((item) => item.kind === 'assignment')
      const goesOn =
        !gateDeclared(snapshot.state) ||
        (budgetUsed < snapshot.config.maxRounds && cardNewsSinceDeclared(snapshot, leaderId))
      if (!blocking && !pendingAssignment && goesOn) {
        const reason =
          budgetUsed === 0
            ? 'initial'
            : snapshot.state.gateStatus === 'rejected'
              ? 'gate-rejected'
              : hasUnconsumed(snapshot, leaderId)
                ? 'new-content'
                : null
        if (reason !== null) {
          if (budgetUsed >= snapshot.config.maxRounds) {
            if (budgetUsed === snapshot.config.maxRounds && hasSalvageableWork(snapshot)) {
              items.push({ kind: 'leader', reason: 'wrap-up' })
            } else {
              capExceeded = true
            }
          } else {
            items.push({ kind: 'leader', reason })
          }
        }
      }
    }
    return { items, capExceeded }
  }
  if (snapshot.config.mode !== 'free_collab') return { items: [], capExceeded: false }
  const nothingStarted =
    budgetUsed === 0 &&
    snapshot.assignments.length === 0 &&
    inflight.runningAssignmentIds.size === 0 &&
    inflight.messageTurnMemberIds.size === 0
  if (nothingStarted) {
    for (const memberId of agentMemberIds(snapshot)) {
      if (budgetUsed + items.length >= snapshot.config.maxRounds) {
        capExceeded = true
        break
      }
      items.push({ kind: 'fc-initial', memberId })
    }
    return { items, capExceeded }
  }
  for (const memberId of interruptedPlanners(snapshot, inflight)) {
    if (budgetUsed + items.length >= snapshot.config.maxRounds) break
    items.push({ kind: 'fc-initial', memberId })
  }
  if (items.length > 0) return { items, capExceeded: false }
  if (inflight.initialPlanningMemberIds.size > 0) {
    return { items: [], capExceeded: false }
  }
  const claimedThisWake = new Set<string>()
  const orphaned = new Map<string, string[]>()
  for (const assignment of snapshot.assignments) {
    if (
      assignment.status !== 'dispatched' ||
      !agentAssignee(snapshot, assignment) ||
      assignment.assigneeMemberId === null ||
      inflight.runningAssignmentIds.has(assignment.id) ||
      inflight.taskTurnMemberIds.has(assignment.assigneeMemberId)
    ) {
      continue
    }
    const current = orphaned.get(assignment.assigneeMemberId)
    if (current === undefined) orphaned.set(assignment.assigneeMemberId, [assignment.id])
    else current.push(assignment.id)
  }
  for (const [memberId, assignmentIds] of orphaned) {
    if (budgetUsed + items.length >= snapshot.config.maxRounds) {
      capExceeded = true
      break
    }
    claimedThisWake.add(memberId)
    items.push({
      kind: 'fc-claim',
      memberId,
      assignmentIds: assignmentIds.slice(0, WG_FC_CLAIM_BATCH_LIMIT),
    })
  }
  if (!capExceeded) {
    const busy = cardBusyMemberIds(snapshot)
    for (const memberId of inflight.taskTurnMemberIds) busy.add(memberId)
    const open = snapshot.assignments
      .filter((assignment) => assignment.status === 'open')
      .map((assignment) => assignment.id)
    const idleAll = agentMemberIds(snapshot).filter(
      (memberId) => !busy.has(memberId) && !claimedThisWake.has(memberId),
    )
    const readonly = new Set(
      snapshot.memberAgents.filter((member) => member.readonly).map((member) => member.memberId),
    )
    const rosterHasWritable = agentMemberIds(snapshot).some((memberId) => !readonly.has(memberId))
    const idle = rosterHasWritable ? idleAll.filter((memberId) => !readonly.has(memberId)) : idleAll
    if (open.length > 0 && idle.length > 0) {
      const batchSize = Math.min(WG_FC_CLAIM_BATCH_LIMIT, Math.ceil(open.length / idle.length))
      for (let index = 0; index < idle.length; index++) {
        const memberId = idle[index]
        if (memberId === undefined) continue
        const assignmentIds = open.slice(index * batchSize, (index + 1) * batchSize)
        if (assignmentIds.length === 0) break
        if (budgetUsed + items.length >= snapshot.config.maxRounds) {
          capExceeded = true
          break
        }
        items.push({ kind: 'fc-claim', memberId, assignmentIds })
      }
    }
  }
  if (switches.directMessages) {
    for (const memberId of agentMemberIds(snapshot)) {
      if (
        inflight.messageTurnMemberIds.has(memberId) ||
        !hasUnconsumedMention(snapshot, memberId)
      ) {
        continue
      }
      if (budgetUsed + items.length >= snapshot.config.maxRounds) {
        capExceeded = true
        continue
      }
      items.push({ kind: 'message-turn', memberId })
    }
  }
  return { items, capExceeded }
}

export function decideWorkgroupOutcome(
  snapshot: WorkgroupTurnsSnapshot,
  inflight: InflightTurns,
  wake: WakeSet,
): WorkgroupOutcome {
  if (
    wake.items.length > 0 ||
    inflight.leaderRunning ||
    inflight.runningAssignmentIds.size > 0 ||
    inflight.messageTurnMemberIds.size > 0 ||
    inflight.initialPlanningMemberIds.size > 0
  ) {
    return { kind: 'running' }
  }
  if (snapshot.leaderClarifyParked) {
    return { kind: 'awaiting-human', reason: 'leader-clarify' }
  }
  if (snapshot.state.gateStatus === 'awaiting_confirmation') {
    return { kind: 'awaiting-gate' }
  }
  if (membersOwedAnAnswer(snapshot).length > 0) {
    return { kind: 'awaiting-human', reason: 'clarify-or-delivery' }
  }
  if (wake.capExceeded) {
    return hasSalvageableWork(snapshot)
      ? { kind: 'awaiting-human', reason: 'max-rounds-wrapup' }
      : { kind: 'failed', reason: 'max-rounds' }
  }
  const humanPending = snapshot.assignments.some(
    (assignment) =>
      assignment.status === 'awaiting_human' ||
      (assignment.status === 'dispatched' && !agentAssignee(snapshot, assignment)),
  )
  if (snapshot.config.mode === 'leader_worker') {
    if (gateDeclared(snapshot.state)) {
      return resolveCompletionGate(snapshot.config.members, snapshot.config.completionGate)
        ? { kind: 'awaiting-gate' }
        : { kind: 'done' }
    }
    if (humanPending) return { kind: 'awaiting-human', reason: 'clarify-or-delivery' }
    return trailingNudgeCount(snapshot.messages) < WG_LEADER_IDLE_NUDGE_LIMIT
      ? { kind: 'leader-nudge' }
      : { kind: 'awaiting-human', reason: 'leader-idle' }
  }
  const openOrActive = snapshot.assignments.some(
    (assignment) =>
      assignment.status === 'open' ||
      assignment.status === 'dispatched' ||
      assignment.status === 'running' ||
      assignment.status === 'awaiting_human' ||
      assignment.status === 'delivered',
  )
  if (!openOrActive) return { kind: 'done' }
  if (humanPending) return { kind: 'awaiting-human', reason: 'clarify-or-delivery' }
  return snapshot.assignments.some((assignment) => assignment.status === 'open')
    ? { kind: 'failed', reason: 'fc-deadlock' }
    : { kind: 'awaiting-human', reason: 'clarify-or-delivery' }
}

function wakeKey(item: WakeItem): string {
  if (item.kind === 'leader') return 'leader'
  if (item.kind === 'assignment') return `assignment:${item.assignmentId}`
  if (item.kind === 'message-turn') return `message:${item.memberId}`
  if (item.kind === 'fc-initial') return `initial:${item.memberId}`
  return `claim:${item.memberId}`
}

function markWake(inflight: InflightTurns, item: WakeItem, active: boolean): void {
  const update = (set: Set<string>, value: string): void => {
    if (active) set.add(value)
    else set.delete(value)
  }
  if (item.kind === 'leader') {
    inflight.leaderRunning = active
  } else if (item.kind === 'assignment') {
    update(inflight.runningAssignmentIds, item.assignmentId)
  } else if (item.kind === 'message-turn') {
    update(inflight.messageTurnMemberIds, item.memberId)
  } else if (item.kind === 'fc-initial') {
    update(inflight.messageTurnMemberIds, item.memberId)
    update(inflight.initialPlanningMemberIds, item.memberId)
  } else {
    for (const assignmentId of item.assignmentIds) {
      update(inflight.runningAssignmentIds, assignmentId)
    }
    update(inflight.taskTurnMemberIds, item.memberId)
  }
}

function markAdoptedRun(
  inflight: InflightTurns,
  snapshot: WorkgroupTurnsSnapshot,
  run: WorkgroupTurnHostRun,
  active: boolean,
): void {
  if (run.nodeId === WORKGROUP_TURN_LEADER_NODE_ID) {
    inflight.leaderRunning = active
    return
  }
  if (run.shardKey === null) return
  const message = parseMsgShardKey(run.shardKey)
  if (message !== null) {
    if (active) inflight.messageTurnMemberIds.add(message.memberId)
    else inflight.messageTurnMemberIds.delete(message.memberId)
    return
  }
  const batch = parseBatchShardKey(run.shardKey)
  if (batch !== null) {
    for (const assignmentId of batch.assignmentIds) {
      if (active) inflight.runningAssignmentIds.add(assignmentId)
      else inflight.runningAssignmentIds.delete(assignmentId)
    }
    if (active) inflight.taskTurnMemberIds.add(batch.memberId)
    else inflight.taskTurnMemberIds.delete(batch.memberId)
    return
  }
  if (active) inflight.runningAssignmentIds.add(run.shardKey)
  else inflight.runningAssignmentIds.delete(run.shardKey)
  const assignment = snapshot.assignments.find((candidate) => candidate.id === run.shardKey)
  if (assignment?.assigneeMemberId !== null && assignment?.assigneeMemberId !== undefined) {
    if (active) inflight.taskTurnMemberIds.add(assignment.assigneeMemberId)
    else inflight.taskTurnMemberIds.delete(assignment.assigneeMemberId)
  }
}

async function driveWakeItem(input: {
  readonly persistence: WorkgroupTurnsPersistencePort
  readonly snapshot: WorkgroupTurnsSnapshot
  readonly host: TurnHost
  readonly item: WakeItem
  readonly registerMint: (runId: string) => void
}): Promise<DriveStep> {
  if (input.item.kind === 'leader') {
    return await driveLeaderTurn({
      persistence: input.persistence,
      snapshot: input.snapshot,
      host: input.host,
      wrapUp: input.item.reason === 'wrap-up',
      registerMint: input.registerMint,
    })
  }
  if (input.item.kind === 'assignment') {
    const assignmentId = input.item.assignmentId
    const assignment = input.snapshot.assignments.find((candidate) => candidate.id === assignmentId)
    if (assignment === undefined) return { kind: 'lost' }
    return await driveAssignmentTurn({
      persistence: input.persistence,
      snapshot: input.snapshot,
      host: input.host,
      assignment,
      registerMint: input.registerMint,
    })
  }
  if (input.item.kind === 'fc-claim') {
    return await driveBatchTurn({
      persistence: input.persistence,
      snapshot: input.snapshot,
      host: input.host,
      memberId: input.item.memberId,
      candidateIds: input.item.assignmentIds,
      registerMint: input.registerMint,
    })
  }
  return await driveMessageTurn({
    persistence: input.persistence,
    snapshot: input.snapshot,
    host: input.host,
    memberId: input.item.memberId,
    initial: input.item.kind === 'fc-initial',
    registerMint: input.registerMint,
  })
}

/**
 * RFC-187 §3-7 —— 采纳一个既有领队 run 时，它算不算**收尾轮**（带 FINAL 指令、禁止新派单）。
 *
 * 注意这与「要不要叫醒领队开一轮收尾」是两个问题：叫醒那边用 `=== maxRounds`（只给一轮宽限，
 * 超了就 capExceeded 转停人），这里用 `>= maxRounds`——宽限轮自己也计数，采纳它时当然仍是收尾。
 *
 * RFC-359 W4-D19c-tail：合一前这条在 `legacy/workgroup/strategies/leaderWorker.ts` 有具名形态，
 * 中立驱动接手时写成了内联条件；抽回具名，供锁。
 */
export function isLeaderWrapUpContinuation(snapshot: WorkgroupTurnsSnapshot): boolean {
  return (
    snapshot.config.mode === 'leader_worker' &&
    roundBudget(snapshot) >= snapshot.config.maxRounds &&
    hasSalvageableWork(snapshot)
  )
}

/** 接手来的领队 run 算不算收尾轮：盖过轮次的看它自己是第几轮——封顶那一轮不是收尾，它派出的活有效。 */
function adoptedRunWrapsUp(snapshot: WorkgroupTurnsSnapshot, run: WorkgroupTurnHostRun): boolean {
  return run.wgRound === null
    ? isLeaderWrapUpContinuation(snapshot)
    : run.wgRound > snapshot.config.maxRounds && hasSalvageableWork(snapshot)
}

async function driveAdoptedRun(input: {
  readonly persistence: WorkgroupTurnsPersistencePort
  readonly snapshot: WorkgroupTurnsSnapshot
  readonly host: TurnHost
  readonly run: WorkgroupTurnHostRun
  readonly registerMint: (runId: string) => void
}): Promise<DriveStep> {
  if (input.run.nodeId === WORKGROUP_TURN_LEADER_NODE_ID) {
    return await driveLeaderTurn({
      persistence: input.persistence,
      snapshot: input.snapshot,
      host: input.host,
      adoptedRun: input.run,
      wrapUp: adoptedRunWrapsUp(input.snapshot, input.run),
      registerMint: input.registerMint,
    })
  }
  if (input.run.shardKey === null) return { kind: 'lost' }
  const message = parseMsgShardKey(input.run.shardKey)
  if (message !== null) {
    return await driveMessageTurn({
      persistence: input.persistence,
      snapshot: input.snapshot,
      host: input.host,
      memberId: message.memberId,
      // 自由协作组的消息回合只有两种来历：被人点名，或者开局规划。
      initial:
        input.snapshot.config.mode === 'free_collab' &&
        messageTurnBoundary(input.snapshot, message.memberId, input.run).triggerId === null,
      adoptedRun: input.run,
      registerMint: input.registerMint,
    })
  }
  const batch = parseBatchShardKey(input.run.shardKey)
  if (batch !== null) {
    return await driveBatchTurn({
      persistence: input.persistence,
      snapshot: input.snapshot,
      host: input.host,
      memberId: batch.memberId,
      candidateIds: batch.assignmentIds,
      adoptedRun: input.run,
      registerMint: input.registerMint,
    })
  }
  const assignment = input.snapshot.assignments.find(
    (candidate) => candidate.id === input.run.shardKey,
  )
  if (assignment === undefined) return { kind: 'lost' }
  return await driveAssignmentTurn({
    persistence: input.persistence,
    snapshot: input.snapshot,
    host: input.host,
    assignment,
    adoptedRun: input.run,
    registerMint: input.registerMint,
  })
}

function cancelLeftovers(
  snapshot: WorkgroupTurnsSnapshot,
): readonly WorkgroupTurnLedgerOperation[] {
  return snapshot.assignments.flatMap((assignment) => {
    if (
      assignment.status !== 'open' &&
      assignment.status !== 'dispatched' &&
      assignment.status !== 'awaiting_human' &&
      assignment.status !== 'delivered'
    ) {
      return []
    }
    return [
      transitionAssignment({
        key: `cancel-leftover:${assignment.id}`,
        assignmentId: assignment.id,
        from: assignment.status,
        to: 'canceled',
      }),
    ]
  })
}

async function openCompletionGate(input: {
  readonly persistence: WorkgroupTurnsPersistencePort
  readonly snapshot: WorkgroupTurnsSnapshot
  readonly host: WorkgroupTurnHostOperations
}): Promise<boolean> {
  const runId = ulid()
  const operations: WorkgroupTurnLedgerOperation[] = []
  if (
    input.snapshot.state.gateStatus === 'idle' ||
    input.snapshot.state.gateStatus === 'rejected'
  ) {
    // leader_worker 在 wg_decision 那一步就已经把闸门推到 declared（连同领队给的收敛说明）；
    // 走到这里还在 idle 的只有 free_collab——它是机械收敛、没有领队回合能推这一步，所以要在这里
    // 补上它自己的说明。合一前中立驱动把 `summary` 原样传成快照里的旧值（fc 恒为 null），
    // 于是房间与确认端点上都拿不到「收敛了什么」。
    const declaredSummary =
      input.snapshot.state.gateSummary ??
      (input.snapshot.config.mode === 'free_collab' ? FREE_COLLAB_CONVERGED_SUMMARY : null)
    operations.push({
      kind: 'transition-gate',
      operationKey: `gate-declare:${runId}`,
      from: [input.snapshot.state.gateStatus],
      to: 'declared',
      ...(declaredSummary === null ? {} : { summary: declaredSummary }),
    })
  }
  operations.push(
    {
      kind: 'mint-host-run',
      operationKey: `gate-mint:${runId}`,
      runId,
      nodeId: WORKGROUP_TURN_LEADER_NODE_ID,
      status: 'awaiting_review',
      cause: 'wg-gate',
      retryIndex: nodeRunAttemptIndex({ kind: 'explicit' }),
      shardKey: null,
      agentOverrideName: null,
      agentOverrideId: null,
      wgRound: messageRound(input.snapshot),
    },
    {
      kind: 'transition-gate',
      operationKey: `gate-await:${runId}`,
      from: ['declared'],
      to: 'awaiting_confirmation',
    },
    createMessage(
      `gate-message:${runId}`,
      messageDraft({
        round: messageRound(input.snapshot),
        authorKind: 'system',
        kind: 'system',
        bodyMd: `completion gate: waiting for human confirmation${input.snapshot.state.gateSummary === null ? '' : ` — ${input.snapshot.state.gateSummary}`}`,
        templateKey: 'completionGateWaiting',
        templateParams: { summary: input.snapshot.state.gateSummary ?? '' },
      }),
    ),
  )
  const receipt = await commit(input.persistence, input.snapshot.taskId, operations)
  if (!receipt.committed) return false
  input.host.broadcastNodeStatus?.(runId, WORKGROUP_TURN_LEADER_NODE_ID, 'awaiting_review')
  return true
}

/**
 * RFC-187 §4 —— 收场时「零 canonical 增量却有完成的卡」是可疑的：产物做出来了却没并回 canonical
 * （探针 A：fan-out 的写手写到了自己 iso 之外，merge-back 什么都没并）。`doneAssignmentCount` 保证
 * 「确实有完成的活」才提示——纯协调型小队正常收场为零文件，只该拿到一条不阻断的提醒。
 *
 * RFC-359 W4-D19c-tail：合一前这条判据在 `legacy/workgroup/strategies/leaderWorker.ts` 里有具名
 * 形态（`detectZeroDeltaDone`），中立驱动接手时写成了内联条件；抽回具名，供锁。
 */
export function detectZeroDeltaDone(filesChanged: number, doneAssignmentCount: number): boolean {
  return filesChanged === 0 && doneAssignmentCount > 0
}

export async function warnIfZeroDelta(input: {
  readonly persistence: WorkgroupTurnsPersistencePort
  readonly snapshot: WorkgroupTurnsSnapshot
  readonly host: WorkgroupTurnHostOperations
  readonly log: WorkgroupTurnLogger
}): Promise<void> {
  if (resolveWorkgroupOutputContract(input.snapshot.config.outputContract) !== 'files') return
  const doneCount = input.snapshot.assignments.filter(
    (assignment) => assignment.status === 'done',
  ).length
  if (doneCount === 0 || input.host.getCanonicalFilesChanged === undefined) return
  let changed: number
  try {
    changed = await input.host.getCanonicalFilesChanged()
  } catch {
    return
  }
  if (!detectZeroDeltaDone(changed, doneCount)) return
  await commit(input.persistence, input.snapshot.taskId, [
    createMessage(
      `zero-delta:${ulid()}`,
      messageDraft({
        round: messageRound(input.snapshot),
        authorKind: 'system',
        kind: 'decision',
        bodyMd: `workgroup completed ${doneCount} assignment(s) without a canonical file delta`,
        templateKey: 'zeroDeltaDone',
        templateParams: { count: doneCount },
      }),
    ),
  ])
  input.log.warn('workgroup done with zero canonical delta despite completed work', {
    taskId: input.snapshot.taskId,
    doneAssignmentCount: doneCount,
  })
}

/**
 * RFC-186 —— daemon 崩溃后，一张还停在 `running` 的派单卡该怎么收：看它那条执行 run 的最终状态。
 *
 * - run 压根没铸出来（`undefined`）⇒ 重派：这轮什么都没发生。
 * - run 已 `done`（产出并合回）⇒ 直接结卡：活是耐久的。
 * - run 还 `pending` / `running` ⇒ 不动：仍有活着的驱动方持有它（新引擎本不该看到这种）。
 * - `interrupted` / `failed` / `canceled` ⇒ 重派，让它干净地重跑一次。
 *
 * RFC-359 W4-D19c-tail：合一前这条在 `legacy/workgroup/engine.ts` 有具名形态，中立驱动接手时
 * 写成了内联条件；抽回具名，供锁。
 */
export function decideAssignmentReconcile(
  latestWorkerRunStatus: string | undefined,
): 'done' | 'redispatch' | 'none' {
  if (latestWorkerRunStatus === undefined) return 'redispatch'
  if (latestWorkerRunStatus === 'done') return 'done'
  if (latestWorkerRunStatus === 'pending' || latestWorkerRunStatus === 'running') return 'none'
  return 'redispatch'
}

/**
 * RFC-187 T13 —— 这一行宿主 run 是不是「被重启杀掉的、已回答澄清的续跑」？
 *
 * 提问被回答时会 commit（session→answered）并铸一条 pending 续跑行，随后 `resumeTask` 是
 * fire-and-forget；这个窗口里崩一次，开机 reaper 把那条 pending 翻成 `interrupted`，而任务本身
 * 停在 `awaiting_human`（reaper 只收 pending/running 的**任务**）。`interrupted` 是终态、没有回到
 * pending 的转移，采纳又只取 pending —— 于是那条已回答的续跑永远卡住，人的回答静默丢失。
 *
 * RFC-359 W4-D19c-tail：合一前这条判据 + 复活在 legacy engine 里（`isKilledClarifyContinuation`
 * / `reviveKilledClarifyContinuations`），中立驱动接手时**两样都没带过来**——auto-resume 那一半
 * 还在（任务会被唤醒），但唤醒后驱动只会铸一条普通的 `wg-leader-round`，而 Q&A 的注入恰恰只在
 * 澄清血缘的 rerun 上发生（`nodeMechanics` 的 buildClarifyQueueContext：非 answer 轮拿到空队列）。
 * 结果就是 RFC-187 T13 修掉的那个故障原样回来：领队再也看不到它问来的答案。这里把它补回。
 */
export function isKilledClarifyContinuation(
  run: Readonly<{ status: string; rerunCause: string | null }>,
): boolean {
  return run.status === 'interrupted' && isClarifyRerunCause(run.rerunCause)
}

/**
 * The leader's last turn ended without an answer: the service stopped meanwhile, or the turn failed and the group stopped
 * for a question that is still on the board. What a person had sent to the leader is then unheard, and once the leader
 * has declared the end nothing else wakes it: the group would end past the question. The run's own cause does not tell,
 * it may have been a retry.
 */
async function leaderHasNotHeard(
  host: TurnHost,
  latest: Readonly<{ nodeId: string; status: string }>,
): Promise<boolean> {
  return (
    latest.nodeId === WORKGROUP_TURN_LEADER_NODE_ID &&
    ['interrupted', 'failed', 'canceled'].includes(latest.status) &&
    (await host.owesAnswer(WORKGROUP_TURN_LEADER_NODE_ID))
  )
}

/**
 * Whether somebody in the group would hear it if it were sent now: the leader, if there is one, or the member whose turn
 * asked, as long as its card is open (`waitsForRun`). A message turn has no card: its member hears it while it is in the
 * group. An answer for the members that names none of them cannot be sent (`workgroup-member-shardless-dispatch`).
 */
export function wouldStillBeHeard(
  snapshot: WorkgroupTurnsSnapshot,
  { nodeId, shardKey }: TaskDagUnsentQuestion,
): boolean {
  if (nodeId === WORKGROUP_TURN_LEADER_NODE_ID) return !workgroupHasNoLeader(snapshot.config.mode)
  if (nodeId !== WORKGROUP_TURN_MEMBER_NODE_ID || shardKey === null) return false
  const messageTurn = parseMsgShardKey(shardKey)
  if (messageTurn !== null) return isInGroup(snapshot, messageTurn.memberId)
  const cardIds = parseBatchShardKey(shardKey)?.assignmentIds ?? [shardKey]
  return snapshot.assignments.some(
    (card) => cardIds.includes(card.id) && !CLOSED_CARD_STATUSES.has(card.status),
  )
}

/** A question or an answer that somebody in the group would still hear was not sent. */
async function hasUnsentQuestion(
  host: Pick<TurnHost, 'unsentQuestions'>,
  snapshot: WorkgroupTurnsSnapshot,
): Promise<boolean> {
  return (await host.unsentQuestions()).some((unsent) => wouldStillBeHeard(snapshot, unsent))
}

/**
 * 把每个 (nodeId, shardKey) 分组里**最新**那条被杀的澄清续跑按原样血缘重铸成 pending，
 * 交给正常的 pending 采纳去驱动。只复活最新一条——更早的 interrupted 续跑已被后来的行取代，
 * 属于历史。幂等：重铸之后该分组最新的是 pending，再跑一次就不再命中。
 * The same for a leader that still has a question to hear (`leaderHasNotHeard`).
 * The engine repeats a turn under a cause of its own, so what the turn was for is read from the run it began with.
 */
async function reviveKilledClarifyContinuations(
  persistence: WorkgroupTurnsPersistencePort,
  snapshot: WorkgroupTurnsSnapshot,
  host: TurnHost,
  log: WorkgroupTurnLogger,
): Promise<void> {
  const groups = new Map<string, WorkgroupTurnHostRun[]>()
  for (const run of snapshot.hostRuns) {
    if (isGateRun(run)) continue
    const key = `${run.nodeId}\u0000${run.shardKey ?? ''}`
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [run])
    else group.push(run)
  }
  const operations: WorkgroupTurnLedgerOperation[] = []
  for (const group of groups.values()) {
    // Explicit mint order also covers snapshots supplied in a different order.
    const latest = group.sort((a, b) => a.selection.sequence - b.selection.sequence).at(-1)
    if (latest === undefined) continue
    const rerunCause =
      group.filter((run) => run.rerunCause !== 'wg-protocol-retry').at(-1)?.rerunCause ?? null
    if (
      !isKilledClarifyContinuation({ status: latest.status, rerunCause }) &&
      !(await leaderHasNotHeard(host, latest))
    )
      continue
    const runId = ulid()
    operations.push({
      kind: 'mint-host-run',
      operationKey: `revive-clarify-continuation:${latest.id}`,
      runId,
      nodeId: latest.nodeId,
      status: 'pending',
      // 保住澄清血缘：正是它让人回答过的 Q&A 重新注回提示词。
      cause:
        NEW_CLARIFY_TRIGGER_CAUSES.find((cause) => cause === rerunCause) ?? 'cross-clarify-answer',
      retryIndex: nodeRunAttemptIndex({ kind: 'workgroup-revival', rows: group }),
      shardKey: latest.shardKey,
      agentOverrideName: null,
      agentOverrideId: null,
      wgRound: null,
    })
  }
  if (operations.length === 0) return
  const receipt = await commit(persistence, snapshot.taskId, operations)
  if (receipt.committed) {
    log.info('workgroup revived clarify continuations killed by a restart', {
      taskId: snapshot.taskId,
      revived: operations.length,
    })
  }
}

async function reconcileRunningAssignments(
  persistence: WorkgroupTurnsPersistencePort,
  snapshot: WorkgroupTurnsSnapshot,
  /** 已经答完、答案还没有人收的 run：它们的卡由驱动接着收场，这里不动。 */
  untakenRunIds: ReadonlySet<string>,
  /** 问了人、还在等回答的 run。 */
  askingRunIds: ReadonlySet<string>,
): Promise<void> {
  const operations: WorkgroupTurnLedgerOperation[] = []
  for (const assignment of snapshot.assignments) {
    if (assignment.status !== 'running') continue
    const direct =
      assignment.nodeRunId === null
        ? undefined
        : snapshot.hostRuns.find((run) => run.id === assignment.nodeRunId)
    if (direct !== undefined && untakenRunIds.has(direct.id)) continue
    if (direct !== undefined && askingRunIds.has(direct.id)) {
      operations.push(
        transitionAssignment({
          key: `reconcile-asking:${assignment.id}`,
          assignmentId: assignment.id,
          from: 'running',
          to: 'awaiting_human',
        }),
      )
      continue
    }
    const shardKey = direct?.shardKey ?? assignment.id
    const onShard = snapshot.hostRuns.filter(
      (run) => run.nodeId === WORKGROUP_TURN_MEMBER_NODE_ID && run.shardKey === shardKey,
    )
    // 回答铸出来的续跑不改卡上的指向，但接着做这张卡的是它。
    const latest = onShard.find((run) => run.selection.legacyGroupCurrent) ?? direct
    const verdict = decideAssignmentReconcile(latest?.status)
    if (verdict === 'none') continue
    operations.push(
      transitionAssignment({
        key: `reconcile-running:${assignment.id}`,
        assignmentId: assignment.id,
        from: 'running',
        to: verdict === 'done' ? 'done' : 'dispatched',
      }),
    )
  }
  if (operations.length > 0) {
    await commit(persistence, snapshot.taskId, operations)
  }
}

async function finalizeDone(input: {
  readonly persistence: WorkgroupTurnsPersistencePort
  readonly snapshot: WorkgroupTurnsSnapshot
  readonly host: WorkgroupTurnHostOperations
  readonly log: WorkgroupTurnLogger
}): Promise<WorkgroupTurnsDriveOutcome | null> {
  const operations: WorkgroupTurnLedgerOperation[] = [...cancelLeftovers(input.snapshot)]
  if (
    input.snapshot.config.mode === 'free_collab' &&
    input.snapshot.state.resultMessageId === null
  ) {
    const doneCards = input.snapshot.assignments.filter(
      (assignment) => assignment.status === 'done',
    )
    const lines = doneCards.map((assignment) => {
      const result =
        assignment.resultMessageId === null
          ? undefined
          : input.snapshot.messages.find((message) => message.id === assignment.resultMessageId)
              ?.bodyMd
      return `- ${assignment.title}${result === undefined ? '' : `: ${result}`}`
    })
    const summary = messageDraft({
      round: messageRound(input.snapshot),
      authorKind: 'system',
      kind: 'decision',
      bodyMd:
        lines.length === 0
          ? 'free_collab converged with no completed assignment'
          : `free_collab converged (${doneCards.length})\n${lines.join('\n')}`,
      templateKey: lines.length === 0 ? 'freeCollabConvergedEmpty' : 'freeCollabConverged',
      templateParams:
        lines.length === 0 ? {} : { count: doneCards.length, details: lines.join('\n') },
    })
    operations.push(createMessage(`free-collab-summary:${summary.id}`, summary), {
      kind: 'stamp-result-anchor',
      operationKey: `free-collab-anchor:${summary.id}`,
      messageId: summary.id,
    })
  }
  if (operations.length > 0) {
    const receipt = await commit(input.persistence, input.snapshot.taskId, operations)
    if (!receipt.committed) return null
  }
  const completionGate = resolveCompletionGate(
    input.snapshot.config.members,
    input.snapshot.config.completionGate,
  )
  if (
    completionGate &&
    input.snapshot.state.gateStatus !== 'approved' &&
    input.snapshot.state.gateStatus !== 'awaiting_confirmation'
  ) {
    const opened = await openCompletionGate(input)
    return opened
      ? {
          kind: 'awaiting_review',
          detail: { summary: 'workgroup completion gate', message: 'wg-gate' },
        }
      : null
  }
  if (input.snapshot.state.gateStatus === 'awaiting_confirmation') {
    return {
      kind: 'awaiting_review',
      detail: { summary: 'workgroup completion gate', message: 'wg-gate' },
    }
  }
  await warnIfZeroDelta(input)
  return { kind: 'ok' }
}

/**
 * Provider-neutral workgroup turn loop. All durable reads and transitions are
 * expressed through the closed ledger port; providers own transactionality.
 */
/**
 * RFC-217 G6 单一定义点 —— 协议出错后的重提示块。
 *
 * 文案与围栏形态与合一前 SQLite 的 `turnExecution.composeProtocolErrorReprompt` 逐字相同：
 * 错误正文进 untrusted 围栏（带 envelope nonce），末尾一句「重发一个正确的信封」。合一时中立驱动
 * 一度写成了另一套更短的 `## Protocol correction`——那是 agent 实际看到的提示词，属用户可见行为，
 * 正典取合一前 SQLite 这一份（RFC-359 W4-D19c）。
 */
/** fc 首轮规划的附加块——与合一前 SQLite 的 `memberTurns.fcAddendum` 逐字相同。 */
const FC_INITIAL_PLANNING_BLOCK = [
  '## Initial planning turn',
  '',
  'The shared task list is empty. Break the group goal into concrete',
  'tasks (wg_tasks_add) — check the blackboard first to avoid duplicating',
  'what teammates already proposed. You may also record findings via',
  'wg_result.',
].join('\n')

/** 被重启打断、晚一步规划的成员：任务单上已经有别人的计划，不能再说它是空的。 */
const FC_LATE_PLANNING_BLOCK = [
  '## Initial planning turn',
  '',
  'Teammates have already added tasks to the shared task list. Break what',
  'is still missing from the group goal into concrete tasks (wg_tasks_add)',
  '— check the blackboard first to avoid duplicating what they proposed.',
  'You may also record findings via wg_result.',
].join('\n')

function initialPlanningBlock(snapshot: WorkgroupTurnsSnapshot): string {
  return snapshot.assignments.length === 0 ? FC_INITIAL_PLANNING_BLOCK : FC_LATE_PLANNING_BLOCK
}

/** 触顶那一轮的领队块——与合一前 SQLite 的 `leaderWorker` 逐字相同。 */
const LEADER_WRAP_UP_BLOCK =
  '\n\n## FINAL round — the round cap has been reached\n\nThis is your LAST turn. Do NOT dispatch new work (there are no rounds left to run it). ' +
  'Aggregate the completed results and emit `wg_decision` with action `done`. Any `wg_assignments` you emit now will be ignored.'

/**
 * RFC-181 C —— 反问被硬压制时的角色化提示，三份文案与合一前 SQLite 逐字相同
 * （leaderWorker / memberTurns / freeCollab 各一份，差别只在末尾让它继续发哪个端口）。
 */
const CLARIFY_SUPPRESSED_PREFIX =
  '- Ask-back is OFF in this autonomous group. Do NOT emit <workflow-clarify>.\n' +
  '  Proceed with your best judgment and emit '
const CLARIFY_SUPPRESSED_LEADER = `${CLARIFY_SUPPRESSED_PREFIX}wg_decision / wg_assignments as usual.`
const CLARIFY_SUPPRESSED_ASSIGNMENT = `${CLARIFY_SUPPRESSED_PREFIX}wg_result as usual.`
const CLARIFY_SUPPRESSED_BATCH = `${CLARIFY_SUPPRESSED_PREFIX}wg_task_results as usual.`

/** fc 机械收敛时闸门上写的说明——与合一前 SQLite 逐字相同。 */
const FREE_COLLAB_CONVERGED_SUMMARY = 'free-collab converged'

export function composeProtocolErrorReprompt(envelopeNonce: string, errorNotice: string): string {
  return `\n\n## Protocol errors in your previous reply\n\n${fenceUntrusted(
    'protocol-error',
    errorNotice,
    envelopeNonce,
  )}\n\nRe-emit a CORRECT envelope.`
}

export function createWorkgroupTurnsOperations(
  persistence: WorkgroupTurnsPersistencePort,
): WorkgroupTurnsOperations {
  return Object.freeze({
    async drive(
      input: Parameters<WorkgroupTurnsOperations['drive']>[0],
    ): Promise<WorkgroupTurnsDriveOutcome> {
      let fatalOutcome: WorkgroupTurnsDriveOutcome | null = null
      // 任务目录锁到这一趟结束为止：再起哪一轮都没有用，手上的几轮收场之后这一趟就停。
      const endsWith = (result: WorkgroupTurnHostResult): WorkgroupTurnHostResult => {
        if (result.brokeOff === true)
          fatalOutcome ??= {
            kind: 'failed',
            detail: {
              summary: 'workgroup member turn failed',
              message: result.errorMessage ?? '',
            },
          }
        return result
      }
      const host: TurnHost = {
        ...input.host,
        runHost: async (request) => endsWith(await input.host.runHost(request)),
        finishedTurn: async (nodeRunId) => endsWith(await input.host.finishedTurn(nodeRunId)),
        daemonStopping: () => isDaemonInterruptionAbortReason(input.signal?.reason),
      }
      // 先读它，再读快照：两次读之间人回答了问题，快照里就有那条续跑，卡片照常交给它。
      const leftovers = await persistence.loadLeftovers(input.taskId)
      const first = await persistence.load(input.taskId)
      if (first === null || first.config.mode === 'dynamic_workflow') {
        return {
          kind: 'failed',
          detail: {
            summary: 'workgroup config missing or invalid',
            message: 'workgroup_config_json unreadable',
          },
        }
      }
      const initialOperations: WorkgroupTurnLedgerOperation[] = [
        { kind: 'ensure-task-state', operationKey: 'ensure-task-state' },
      ]
      if (
        roundBudget(first) === 0 &&
        first.messages.length === 0 &&
        first.config.goal.trim().length > 0
      ) {
        const directed =
          first.config.mode === 'leader_worker' && first.config.leaderMemberId !== null
        initialOperations.push({
          kind: 'seed-goal-if-empty',
          operationKey: 'seed-goal',
          message: messageDraft({
            round: 0,
            authorKind: 'system',
            kind: 'chat',
            // 目标是用户写的原文，不是平台文案。
            localization: 'original',
            bodyMd: first.config.goal.trim(),
            mentionMemberIds:
              directed && first.config.leaderMemberId !== null ? [first.config.leaderMemberId] : [],
          }),
        })
      }
      // 没有人收的答案里，只有每一轮最新的那条还有用。
      const untaken = new Set(
        first.hostRuns
          .filter((run) => leftovers.untakenRunIds.has(run.id) && run.selection.legacyGroupCurrent)
          .map((run) => run.id),
      )
      for (const runId of leftovers.untakenRunIds)
        if (!untaken.has(runId)) initialOperations.push(takeAnswer(runId))
      await commit(persistence, input.taskId, initialOperations)
      // RFC-187 T13：先把重启杀掉的已回答澄清续跑复活，再收 running 卡——两者都是「进门先收拾
      // 上一轮的残局」，顺序与合一前 legacy engine 的入口一致。
      await reviveKilledClarifyContinuations(persistence, first, host, input.log)
      await reconcileRunningAssignments(persistence, first, untaken, leftovers.askingRunIds)

      const inflightState: InflightTurns = {
        leaderRunning: false,
        runningAssignmentIds: new Set(),
        messageTurnMemberIds: new Set(),
        initialPlanningMemberIds: new Set(),
        taskTurnMemberIds: new Set(),
      }
      const inflight = new Map<string, Promise<DriveStep>>()
      const mintedHere = new Set<string>()
      const registerMint = (runId: string): void => {
        mintedHere.add(runId)
      }

      for (;;) {
        if (input.signal?.aborted === true) {
          await Promise.allSettled(inflight.values())
          return { kind: 'canceled' }
        }
        if (fatalOutcome !== null) {
          await Promise.allSettled(inflight.values())
          return fatalOutcome
        }
        const inflightCountBeforeLoad = inflight.size
        const snapshot = await persistence.load(input.taskId)
        // Cancellation can arrive while the snapshot read is in flight.
        if (input.signal?.aborted) {
          await Promise.allSettled(inflight.values())
          return { kind: 'canceled' }
        }
        // Only this loop adds turns; their finally handlers can remove them
        // during load. Reload after a completion so cleared busy markers are
        // never combined with an earlier cursor/assignment snapshot.
        if (inflight.size !== inflightCountBeforeLoad) continue
        if (snapshot === null || snapshot.config.mode === 'dynamic_workflow') {
          return {
            kind: 'failed',
            detail: {
              summary: 'workgroup config missing or invalid',
              message: 'workgroup_config_json unreadable',
            },
          }
        }
        const adoptable = snapshot.hostRuns.filter((run) =>
          run.status === 'pending'
            ? !inflight.has(`run:${run.id}`) && !mintedHere.has(run.id)
            : untaken.has(run.id),
        )
        // 上一次驱动留下的答案只在第一圈收；收不下的（提交落空）留给下一次驱动。
        untaken.clear()
        for (const run of adoptable) {
          const key = `run:${run.id}`
          markAdoptedRun(inflightState, snapshot, run, true)
          const pending = driveAdoptedRun({
            persistence,
            snapshot,
            host,
            run,
            registerMint,
          })
            .then((step) => {
              if (step.kind === 'terminal') fatalOutcome = step.outcome
              return step
            })
            .catch((error: unknown): DriveStep => {
              const message = error instanceof Error ? error.message : String(error)
              input.log.error('adopted workgroup turn threw', {
                taskId: input.taskId,
                runId: run.id,
                error: message,
              })
              if (run.nodeId === WORKGROUP_TURN_LEADER_NODE_ID) {
                fatalOutcome = {
                  kind: 'failed',
                  detail: { summary: 'workgroup leader turn failed', message },
                }
              }
              return { kind: 'lost' }
            })
            .finally(() => {
              inflight.delete(key)
              markAdoptedRun(inflightState, snapshot, run, false)
            })
          inflight.set(key, pending)
        }

        const wake = deriveWakeSet(snapshot, inflightState)
        for (const item of wake.items) {
          const key = wakeKey(item)
          if (inflight.has(key)) continue
          markWake(inflightState, item, true)
          const pending = driveWakeItem({
            persistence,
            snapshot,
            host,
            item,
            registerMint,
          })
            .then((step) => {
              if (step.kind === 'terminal') fatalOutcome = step.outcome
              return step
            })
            .catch(async (error: unknown): Promise<DriveStep> => {
              const message = error instanceof Error ? error.message : String(error)
              input.log.error('workgroup turn threw', {
                taskId: input.taskId,
                item: key,
                error: message,
              })
              await commit(persistence, input.taskId, [
                createMessage(
                  `internal-error:${ulid()}`,
                  messageDraft({
                    round: messageRound(snapshot),
                    authorKind: 'system',
                    kind: 'system',
                    bodyMd: `workgroup turn ${key} failed internally: ${message}`,
                    templateKey: 'internalDriveError',
                    templateParams: { item: key, detail: message },
                  }),
                ),
              ])
              if (item.kind === 'leader') {
                fatalOutcome = {
                  kind: 'failed',
                  detail: { summary: 'workgroup leader turn failed', message },
                }
              }
              return { kind: 'lost' }
            })
            .finally(() => {
              inflight.delete(key)
              markWake(inflightState, item, false)
            })
          inflight.set(key, pending)
        }

        if (inflight.size > 0) {
          await Promise.race(inflight.values())
          continue
        }
        let outcome = decideWorkgroupOutcome(snapshot, inflightState, wake)
        // A group ends no more than an ordinary node does while a question or an answer waits to be sent: nobody could
        // send it afterwards. It goes before the gate opens, so that a person confirms what came of it. Under an open
        // gate the decision comes first (a waiting review takes no question), and then the group stops here.
        // The room names what is not sent also when the group waits for the answer to a message turn: once that answer
        // lies on the board, the list of open questions may be empty. Every other stop (a card, the leader, the used-up
        // rounds) keeps its own reason.
        if (
          (outcome.kind === 'done' ||
            outcome.kind === 'awaiting-gate' ||
            (outcome.kind === 'awaiting-human' &&
              outcome.reason === 'clarify-or-delivery' &&
              membersOwedAnAnswer(snapshot).length > 0)) &&
          snapshot.state.gateStatus !== 'awaiting_confirmation' &&
          (await hasUnsentQuestion(input.host, snapshot))
        ) {
          outcome = { kind: 'awaiting-human', reason: 'unsent-question' }
        }
        if (outcome.kind === 'running') {
          await commit(persistence, input.taskId, [
            {
              kind: 'set-pause-reason',
              operationKey: 'pause-engine-stall',
              reason: 'engine-stall',
            },
          ])
          return { kind: 'awaiting_human' }
        }
        if (outcome.kind === 'done') {
          const finalized = await finalizeDone({
            persistence,
            snapshot,
            host: input.host,
            log: input.log,
          })
          if (finalized !== null) return finalized
          continue
        }
        if (outcome.kind === 'awaiting-gate') {
          if (snapshot.state.gateStatus === 'approved') {
            await warnIfZeroDelta({
              persistence,
              snapshot,
              host: input.host,
              log: input.log,
            })
            return { kind: 'ok' }
          }
          if (snapshot.state.gateStatus !== 'awaiting_confirmation') {
            const opened = await openCompletionGate({
              persistence,
              snapshot,
              host: input.host,
            })
            if (!opened) continue
          }
          return {
            kind: 'awaiting_review',
            detail: { summary: 'workgroup completion gate', message: 'wg-gate' },
          }
        }
        if (outcome.kind === 'leader-nudge') {
          const leaderId = snapshot.config.leaderMemberId
          const receipt = await commit(persistence, input.taskId, [
            createMessage(
              `leader-nudge:${ulid()}`,
              messageDraft({
                round: messageRound(snapshot),
                authorKind: 'system',
                kind: 'nudge',
                bodyMd:
                  'Autonomous mode: declare done if the goal is complete; otherwise dispatch the next work or report what is blocking.',
                templateKey: 'leaderNudge',
                templateParams: {},
                mentionMemberIds: leaderId === null ? [] : [leaderId],
              }),
            ),
          ])
          if (!receipt.committed) continue
          continue
        }
        if (outcome.kind === 'awaiting-human') {
          const receipt = await commit(persistence, input.taskId, [
            {
              kind: 'set-pause-reason',
              operationKey: `pause:${outcome.reason}`,
              reason: outcome.reason,
            },
          ])
          if (!receipt.committed) continue
          const summary =
            outcome.reason === 'leader-idle'
              ? 'workgroup idle — waiting for human input'
              : outcome.reason === 'leader-clarify'
                ? 'workgroup leader is waiting on a human answer to its clarify'
                : outcome.reason === 'max-rounds-wrapup'
                  ? 'workgroup hit max_rounds with completed work — review the deliverable'
                  : outcome.reason === 'unsent-question'
                    ? 'a question or an answer on the board waits to be sent'
                    : 'workgroup waiting on clarify answers / human delivery'
          return {
            kind: 'awaiting_human',
            detail: { summary, message: outcome.reason },
          }
        }
        const failureMessage =
          outcome.reason === 'max-rounds'
            ? `workgroup hit max_rounds (${snapshot.config.maxRounds})`
            : 'free_collab deadlock: open tasks but no claimable agent member'
        const receipt = await commit(persistence, input.taskId, [
          createMessage(
            `workgroup-failed:${ulid()}`,
            messageDraft({
              round: messageRound(snapshot),
              authorKind: 'system',
              kind: 'system',
              bodyMd: failureMessage,
              templateKey:
                outcome.reason === 'max-rounds' ? 'maxRoundsFailed' : 'freeCollabDeadlock',
              templateParams:
                outcome.reason === 'max-rounds' ? { maxRounds: snapshot.config.maxRounds } : {},
            }),
          ),
          ...cancelLeftovers(snapshot),
        ])
        if (!receipt.committed) continue
        return {
          kind: 'failed',
          detail: { summary: failureMessage, message: outcome.reason },
        }
      }
    },
  })
}

interface LeaderTurnValue {
  readonly action: 'continue' | 'done'
  readonly summary: string | undefined
  readonly assignments: readonly {
    readonly member: string
    readonly title: string
    readonly brief: string
  }[]
  /** RFC-187 §3-7：收尾轮把新派单丢掉了，房间要留一条说明。 */
  readonly wrapUpDroppedDispatch: boolean
  readonly messages: readonly { readonly to: string | null; readonly body: string }[]
}

async function driveLeaderTurn(input: {
  readonly persistence: WorkgroupTurnsPersistencePort
  readonly snapshot: WorkgroupTurnsSnapshot
  readonly host: TurnHost
  readonly adoptedRun?: WorkgroupTurnHostRun
  readonly wrapUp: boolean
  readonly registerMint?: (runId: string) => void
}): Promise<DriveStep> {
  const leaderId = input.snapshot.config.leaderMemberId
  if (leaderId === null) {
    return {
      kind: 'terminal',
      outcome: {
        kind: 'failed',
        detail: {
          summary: 'workgroup leader is missing',
          message: 'workgroup-leader-missing',
        },
      },
    }
  }
  const projection = memberAgent(input.snapshot, leaderId)
  if (projection === null) {
    const note = messageDraft({
      round: messageRound(input.snapshot),
      authorKind: 'system',
      kind: 'system',
      bodyMd: `leader agent unresolvable (${memberName(input.snapshot.config, leaderId)}) — failing task`,
      templateKey: 'leaderAgentUnresolvable',
      templateParams: { member: memberName(input.snapshot.config, leaderId) },
    })
    await commit(input.persistence, input.snapshot.taskId, [createMessage('leader-missing', note)])
    return {
      kind: 'terminal',
      outcome: {
        kind: 'failed',
        detail: {
          summary: 'workgroup leader agent unresolvable',
          message: 'workgroup-leader-agent-unresolvable',
        },
      },
    }
  }
  const round =
    input.adoptedRun === undefined
      ? roundBudget(input.snapshot) + 1
      : (input.adoptedRun.wgRound ?? roundBudget(input.snapshot))
  const stamp: readonly WorkgroupTurnLedgerOperation[] =
    input.adoptedRun !== undefined && input.adoptedRun.wgRound === null
      ? [
          {
            kind: 'stamp-host-run-round',
            operationKey: `stamp-leader-round:${input.adoptedRun.id}`,
            runId: input.adoptedRun.id,
            wgRound: round,
          },
        ]
      : []
  const outcome = await executeHostTurn<LeaderTurnValue>(input.persistence, {
    taskId: input.snapshot.taskId,
    snapshot: input.snapshot,
    host: input.host,
    nodeId: WORKGROUP_TURN_LEADER_NODE_ID,
    agent: projection.agent,
    role: 'leader',
    shardKey: null,
    wgRound: round,
    primaryCause: 'wg-leader-round',
    adoptedRun: input.adoptedRun,
    registerMint: input.registerMint,
    firstStartOperations: () => stamp,
    retryStartOperations: () => [],
    clarifyForbiddenNotice: CLARIFY_SUPPRESSED_LEADER,
    prompt: (nonce, errorNotice) =>
      composeLeaderPrompt(input.snapshot, nonce) +
      (input.wrapUp ? LEADER_WRAP_UP_BLOCK : '') +
      (errorNotice === null ? '' : composeProtocolErrorReprompt(nonce, errorNotice)),
    parse: (outputs) => {
      const errors: string[] = []
      const decisionRaw = outputs[WG_PORT_DECISION]
      const decision = decisionRaw === undefined ? null : parseWgDecisionPort(decisionRaw)
      if (decision === null) errors.push('missing required port wg_decision')
      else if (!decision.ok) errors.push(...decision.errors.map((error) => `wg_decision: ${error}`))
      const assignmentsRaw = outputs[WG_PORT_ASSIGNMENTS]
      const assignments: ReturnType<typeof parseWgAssignmentsPort> =
        assignmentsRaw === undefined
          ? { ok: true, value: [] }
          : parseWgAssignmentsPort(assignmentsRaw, rosterNames(input.snapshot.config), {
              allowSameMemberFanOut: input.snapshot.config.fanOut === true,
            })
      if (!assignments.ok) {
        errors.push(...assignments.errors.map((error) => `wg_assignments: ${error}`))
      }
      const messagesRaw = outputs[WG_PORT_MESSAGES]
      const messages: ReturnType<typeof parseWgMessagesPort> =
        messagesRaw === undefined
          ? { ok: true, value: [] }
          : parseWgMessagesPort(messagesRaw, rosterNames(input.snapshot.config))
      if (!messages.ok) errors.push(...messages.errors.map((error) => `wg_messages: ${error}`))
      if (
        decision !== null &&
        decision.ok &&
        decision.value.action === 'done' &&
        assignments.ok &&
        assignments.value.length > 0
      ) {
        errors.push('wg_decision done cannot be combined with wg_assignments')
      }
      if (
        errors.length > 0 ||
        decision === null ||
        !decision.ok ||
        !assignments.ok ||
        !messages.ok
      ) {
        return { ok: false, errors }
      }
      return {
        ok: true,
        value: {
          action: decision.value.action,
          summary: decision.value.summary,
          assignments: input.wrapUp ? [] : assignments.value,
          // RFC-187 §3-7：收尾轮丢掉的新派单要在房间里留一条说明（合一前 SQLite 的
          // `wrapUpDroppedDispatch` → `roundCapDispatchIgnored`）。中立驱动接手时只保留了
          // 「丢」、丢了「说明」，房间里于是静默少掉一批卡——两个 provider 都是。补回。
          wrapUpDroppedDispatch: input.wrapUp && assignments.value.length > 0,
          messages: messages.value,
        },
      }
    },
  })
  if (outcome.kind === 'lost') return { kind: 'lost' }
  if (outcome.kind === 'canceled' || outcome.kind === 'interrupted') {
    return { kind: 'terminal', outcome: { kind: 'canceled' } }
  }
  if (outcome.kind === 'awaiting') return { kind: 'progress' }
  if (outcome.kind === 'clarify-forbidden-exhausted') {
    // RFC-181 C —— 领队被压制到耗尽：推掉游标、丢弃这一轮继续跑，不失败任务
    // （与合一前 SQLite 的 leaderWorker 同形：`advanceMemberCursor` 后 return）。
    const receipt = await commit(input.persistence, input.snapshot.taskId, [
      cursorOperation(
        `leader-clarify-suppressed:${outcome.runId}`,
        leaderId,
        readPosition(input.snapshot, outcome.runId, input.adoptedRun),
      ),
      takeAnswer(outcome.runId),
    ])
    return receipt.committed ? { kind: 'progress' } : { kind: 'lost' }
  }
  if (outcome.kind === 'failed' || outcome.kind === 'protocol-exhausted') {
    const detail =
      outcome.kind === 'failed' ? outcome.message : `protocol: ${outcome.errors.join('; ')}`
    await commit(input.persistence, input.snapshot.taskId, [
      // RFC-369 §4.4 —— 领队内部错误：房间里补一条内部错误消息（与驱动 catch 分支同一模板），再让任务失败。
      ...(outcome.kind === 'failed' && outcome.internal !== undefined
        ? [
            createMessage(
              `internal-error:leader:${outcome.runId}`,
              messageDraft({
                round: messageRound(input.snapshot),
                authorKind: 'system',
                kind: 'system',
                bodyMd: `workgroup turn leader failed internally: ${outcome.message}`,
                templateKey: 'internalDriveError',
                templateParams: { item: 'leader', detail: outcome.message },
              }),
            ),
          ]
        : []),
      // 收不进来的答案不能留着：任务恢复之后会把它当成没人收的，再失败一次。
      takeAnswer(outcome.runId),
    ])
    return {
      kind: 'terminal',
      outcome: {
        kind: 'failed',
        detail: { summary: 'workgroup leader turn failed', message: detail },
      },
    }
  }
  const operations: WorkgroupTurnLedgerOperation[] = [
    ...memberOutputMessageOperations({
      snapshot: input.snapshot,
      memberId: leaderId,
      round,
      messages: outcome.value.messages,
      triggerMessageId: null,
      allowDirect: true,
      allowBlackboard: true,
      keyPrefix: `leader:${outcome.runId}`,
    }),
  ]
  if (outcome.value.wrapUpDroppedDispatch) {
    operations.push(
      createMessage(
        `leader-wrapup-dispatch-dropped:${outcome.runId}`,
        messageDraft({
          round,
          authorKind: 'system',
          kind: 'system',
          bodyMd: 'new dispatches were ignored: the round cap has been reached',
          templateKey: 'roundCapDispatchIgnored',
          templateParams: {},
        }),
      ),
    )
  }
  let dispatchIndex = 0
  for (const dispatch of outcome.value.assignments) {
    const member = input.snapshot.config.members.find(
      (candidate) => candidate.displayName === dispatch.member,
    )
    if (member === undefined) continue
    const assignment = assignmentDraft({
      round,
      source: 'leader',
      createdByRunId: outcome.runId,
      assigneeMemberId: member.id,
      title: dispatch.title,
      briefMd: dispatch.brief,
      status: 'dispatched',
    })
    operations.push({
      kind: 'create-assignment',
      operationKey: `leader-assignment:${outcome.runId}:${dispatchIndex}`,
      assignment,
    })
    operations.push(
      createMessage(
        `leader-dispatch:${outcome.runId}:${dispatchIndex}`,
        messageDraft({
          round,
          authorKind: 'member',
          authorMemberId: leaderId,
          kind: 'dispatch',
          bodyMd: `@${dispatch.member} ${dispatch.title}`,
          mentionMemberIds: [member.id],
          assignmentId: assignment.id,
        }),
      ),
    )
    dispatchIndex++
  }
  const readTo = readPosition(input.snapshot, outcome.runId, input.adoptedRun)
  for (const assignment of input.snapshot.assignments) {
    // 接手来的那一轮只看过它的提示词里有的交付；之后交的留给下一轮。
    if (
      assignment.status === 'delivered' &&
      (assignment.resultMessageId === null || assignment.resultMessageId <= readTo)
    ) {
      operations.push(
        transitionAssignment({
          key: `leader-consume-delivery:${assignment.id}`,
          assignmentId: assignment.id,
          from: 'delivered',
          to: 'done',
        }),
      )
    }
  }
  const { gateStatus } = input.snapshot.state
  if (outcome.value.action === 'done') {
    const decision = messageDraft({
      round,
      authorKind: 'member',
      authorMemberId: leaderId,
      kind: 'decision',
      bodyMd: outcome.value.summary ?? '',
    })
    operations.push(createMessage(`leader-decision:${outcome.runId}`, decision))
    operations.push({
      kind: 'stamp-result-anchor',
      operationKey: `leader-result-anchor:${outcome.runId}`,
      messageId: decision.id,
    })
    // A question sent to a leader that had declared the work done brings it back: its new summary replaces the old one,
    // also under a gate that is open. After the approval no gate is left to restate.
    if (gateStatus !== 'approved') {
      operations.push({
        kind: 'transition-gate',
        operationKey: `leader-declare:${outcome.runId}`,
        from: [gateStatus],
        to: gateStatus === 'awaiting_confirmation' ? gateStatus : 'declared',
        ...(outcome.value.summary === undefined ? {} : { summary: outcome.value.summary }),
      })
    }
  } else if (gateStatus === 'rejected' || gateStatus === 'declared') {
    operations.push({
      kind: 'transition-gate',
      operationKey: `leader-goes-on:${outcome.runId}`,
      from: [gateStatus],
      to: 'idle',
    })
  }
  operations.push(
    cursorOperation(`leader-cursor:${outcome.runId}`, leaderId, readTo),
    takeAnswer(outcome.runId),
  )
  const receipt = await commit(input.persistence, input.snapshot.taskId, operations)
  return receipt.committed ? { kind: 'progress' } : { kind: 'lost' }
}
