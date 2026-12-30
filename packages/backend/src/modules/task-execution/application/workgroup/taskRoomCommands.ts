// RFC-679 (RFC-294 S15 batch 3) — the workgroup task room's seven commands, moved from
// `infrastructure/workgroupTaskRoomCommands.ts` (HEAD 0f5f7719). Each body is HEAD's: the same transaction, the same
// order of reads, checks, clock and id draws and writes, the same errors; every statement over the room's own rows is a
// call on the transaction's room session (`application/ports/workgroupTaskRoom.ts`). After commit: fact change → frames →
// drive (→ the dismissed-humans kicks), as before.
import {
  WorkflowDefinitionSchema,
  migrateWorkflowDefinitionToLatest,
  workgroupHasHumanMember,
  type WorkgroupAssignmentStatus,
} from '@agent-workflow/shared'
import { waitOrAborted } from '@/platform/background/interruptibleWait'
import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import { createLogger } from '@/platform/logging/logger'
import { applicationWorkAbortCause } from '@/platform/contracts/applicationWork'
import { workgroupHasNoLeader } from '../../domain/taskSubject'
import {
  ConfigPatchSchema,
  ConfirmSchema,
  DeliverSchema,
  PostMessageSchema,
  SaveAsWorkflowSchema,
  dismissedAssignmentIds,
  firstLine,
  isResumable,
  mentions,
  requeuedAssignment,
} from '../../domain/workgroup/roomRules'
import type {
  WorkgroupTaskRoomCommandDependencies,
  WorkgroupTaskRoomTaskParticipantInTx,
  WorkgroupTaskRoomTaskSnapshot,
  WorkgroupTaskRoomTransactionRunner,
} from '../ports/workgroupTaskRoom'
import type { TaskCommandContext } from '../ports/taskCommandContext'
import { loggedTaskCommand, taskCommandLog } from '../taskCommandContext'
import { TaskExecutionError } from '../taskExecutionError'
import type { WorkgroupTaskRoomCommands } from './taskRoomContracts'
import {
  identity,
  loadVisibleTask,
  messageRound,
  workgroupTaskSubmissionBody as inputBody,
} from './taskRoomLoad'
import { nextRoomRowId } from './turnIds'

/** 事务里认领到的继续意图 id；没有继续执行就是 null。 */
type AdmittedContinuation = string | null

/** RFC-713: the application work admission's kind for the late dismissed-humans kick. */
export const WORKGROUP_LATE_KICK_WORK_KIND = 'workgroup-late-kick'
/** The late kick's wait (the shape the pre-merge SQLite configActions had). */
const LATE_KICK_DELAY_MS = 2_500

const log = createLogger('workgroup-room')

/** The engine has not let go of the task yet, so nobody else may continue it, although its status already says it stopped. */
const isStillDriven = (error: unknown): boolean =>
  error instanceof TaskExecutionError && error.code === 'task-execution-stale-owner'

export function createWorkgroupTaskRoomCommands(
  dependencies: WorkgroupTaskRoomCommandDependencies,
  withTransaction: WorkgroupTaskRoomTransactionRunner,
): WorkgroupTaskRoomCommands {
  const now = dependencies.now ?? Date.now
  const nextId = dependencies.id ?? nextRoomRowId
  const factChanges = dependencies.processFactChanges
  /**
   * RFC-633 §2.3: a committed room write changed the task's facts (messages, assignments, gates,
   * roster); none of them carries a committed event, so the statistics hear it here — after the
   * room's transaction committed, before its frames go out.
   */
  const factsChanged = (taskId: string): void => {
    factChanges.changed({ taskIds: [taskId] })
  }
  /**
   * 提交之后驱动那条已准入的继续意图。放在事务外、广播之后：事务里驱动会把调度器的整段执行
   * 拖进写锁，广播之前驱动则会让实时订阅看到「先动起来、后收到消息」的倒序。
   */
  const drive = async (taskId: string, continuation: AdmittedContinuation): Promise<void> => {
    if (continuation === null) return
    await dependencies.continuation.driveAfterCommit({ taskId, intentId: continuation })
  }
  /**
   * RFC-187 F2: wakes a parked or interrupted task after a room change. The change stays saved whatever the answer: a
   * task that cannot run again (its folder is gone, its workspace was reclaimed, its source ended) keeps its status and
   * its reason, as it did when this went through the ordinary resume. The admission's facts are drawn only for a task
   * that is asked to continue.
   */
  const wake = async (
    participant: WorkgroupTaskRoomTaskParticipantInTx,
    task: Pick<WorkgroupTaskRoomTaskSnapshot, 'id' | 'status'>,
    admission: () => Pick<
      Parameters<WorkgroupTaskRoomTaskParticipantInTx['continueTask']>[0],
      'actorUserId' | 'occurredAt' | 'identity'
    >,
  ): Promise<AdmittedContinuation> => {
    if (!isResumable(task.status)) return null
    if (!(await dependencies.continuation.canResume(task.id))) return null
    const continued = await participant.continueTask({
      taskId: task.id,
      expectedStatus: task.status,
      ...admission(),
    })
    return continued?.intentId ?? null
  }
  /**
   * 「还停着就补一次续跑」：自己开一笔短事务重读**新鲜**状态，可恢复才准入 + 驱动。
   *
   * 用途只有一个——配置更新移走了引擎可能还在等的人之后：最后一个人类成员，或自由协作里的智能体成员
   * （他在消息轮提的反问会让任务停下）。引擎可能带着**移走前**的快照，慢一拍才把任务提交成
   * `awaiting_human`；那一拍落在配置更新的事务之后，上面那条 `isResumable(loaded.task.status)` 看不到它，
   * 任务就会永远停在等一个已经不在组里的人。
   * 合一前 SQLite 的 configActions 用「立刻重读一次 + 2.5s 后再重读一次」兜这个窗口
   * （`kickIfParked` / `lateKick.unref()`），这里是同一条，只是准入换成房间的继续意图。
   *
   * 任务刚停下、引擎还没放手的那一瞬，准入会拒绝。这一次就当没叫成，不抛给调用方：名单早已提交，
   * 移走成员的请求不能因此失败；立刻的那一次留给 2.5s 后的那一次。
   */
  const continueIfStillParked = async (
    taskId: string,
    context: TaskCommandContext,
  ): Promise<void> => {
    const continuation = await withTransaction(async (_room, participant) => {
      // 任务行归 TaskExecution，房间只能通过参与者读它（rfc345 的边界锁：房间不得 import `tasks`）。
      const fresh = await participant.load(taskId)
      if (fresh === null) return null
      return wake(participant, fresh, () => ({
        actorUserId: dependencies.systemUserId,
        occurredAt: now(),
        identity: identity('workgroup-task-room.dismissed-humans-kick.v1', nextId, context),
      }))
    }).catch((refusal: unknown): AdmittedContinuation => {
      if (!isStillDriven(refusal)) throw refusal
      log.info('the task is still driven — not continued after the roster change', { taskId })
      return null
    })
    await drive(taskId, continuation)
  }
  const commands = Object.freeze<WorkgroupTaskRoomCommands>({
    async postMessage(authority, input, context) {
      const result = await withTransaction(async (room, participant) => {
        const loaded = await loadVisibleTask(room, participant, authority, input.taskId)
        const parsed = PostMessageSchema.safeParse(inputBody(input.submission))
        if (!parsed.success) {
          throw new ValidationError('workgroup-message-invalid', 'invalid message payload', {
            issues: parsed.error.issues,
          })
        }
        if (['done', 'failed', 'canceled'].includes(loaded.task.status)) {
          throw new ConflictError(
            'workgroup-task-terminal',
            'cannot message a finished workgroup task',
          )
        }
        const at = now()
        const round = await messageRound(participant, input.taskId, loaded.config.mode)
        const mentioned = mentions(parsed.data.body, loaded.config)
        const assignmentIds: string[] = []
        for (const member of mentioned) {
          const assignmentId = nextId()
          await room.insertAssignment({
            id: assignmentId,
            taskId: input.taskId,
            round,
            source: 'human',
            createdByUserId: authority.user.id,
            assigneeMemberId: member.id,
            title: firstLine(parsed.data.body),
            briefMd: parsed.data.body,
            status: 'dispatched',
            createdAt: at,
            updatedAt: at,
          })
          assignmentIds.push(assignmentId)
        }
        const messageId = nextId()
        await room.insertMessage({
          id: messageId,
          taskId: input.taskId,
          round,
          authorKind: 'human',
          authorUserId: authority.user.id,
          kind: mentioned.length > 0 ? 'dispatch' : 'chat',
          bodyMd: parsed.data.body,
          mentionsJson: JSON.stringify(mentioned.map((member) => member.id)),
          assignmentId: assignmentIds[0] ?? null,
          createdAt: at,
        })
        const continuation = await wake(participant, loaded.task, () => ({
          actorUserId: authority.user.id,
          occurredAt: at,
          identity: identity('workgroup-task-room.post-message.v1', nextId, context),
        }))
        return {
          continuation,
          receipt: { messageId, assignmentIds: Object.freeze(assignmentIds) },
          events: [
            ...assignmentIds.map((assignmentId) => ({
              type: 'wg.assignment.updated' as const,
              assignmentId,
              status: 'dispatched',
            })),
            {
              type: 'wg.message.created' as const,
              messageId,
              kind: mentioned.length > 0 ? 'dispatch' : 'chat',
            },
          ],
        }
      })
      factsChanged(input.taskId)
      for (const event of result.events) dependencies.broadcast(input.taskId, event)
      await drive(input.taskId, result.continuation)
      return result.receipt
    },
    async deliverAssignment(authority, input, context) {
      const result = await withTransaction(async (room, participant) => {
        const loaded = await loadVisibleTask(room, participant, authority, input.taskId)
        const parsed = DeliverSchema.safeParse(inputBody(input.submission))
        if (!parsed.success) {
          throw new ValidationError('workgroup-delivery-invalid', 'invalid delivery payload', {
            issues: parsed.error.issues,
          })
        }
        const assignment = (await room.findAssignment(input.taskId, input.assignmentId))[0]
        if (assignment === undefined) {
          throw new NotFoundError('workgroup-assignment-not-found', 'assignment not found')
        }
        const member = loaded.config.members.find(
          (candidate) => candidate.id === assignment.assigneeMemberId,
        )
        if (member?.memberType !== 'human') {
          throw new ValidationError(
            'workgroup-delivery-not-human',
            'only human-member assignments accept deliveries',
          )
        }
        const messageId = nextId()
        const at = now()
        const delivered = await room.transitionAssignment({
          id: input.assignmentId,
          taskId: input.taskId,
          from: 'dispatched',
          to: 'delivered',
          now: at,
          patch: { resultMessageId: messageId },
        })
        if (!delivered) {
          throw new ConflictError(
            'workgroup-delivery-conflict',
            `assignment is '${assignment.status}' — only dispatched human cards accept delivery`,
          )
        }
        const bodyMd =
          parsed.data.body ??
          `${parsed.data.summary ?? ''}${parsed.data.detail ? `\n\n${parsed.data.detail}` : ''}`
        await room.insertMessage({
          id: messageId,
          taskId: input.taskId,
          round: assignment.round,
          authorKind: 'human',
          authorMemberId: member.id,
          authorUserId: authority.user.id,
          kind: 'delivery',
          bodyMd,
          mentionsJson: '[]',
          assignmentId: input.assignmentId,
          createdAt: at,
        })
        const continuation = await wake(participant, loaded.task, () => ({
          actorUserId: authority.user.id,
          occurredAt: at,
          identity: identity('workgroup-task-room.deliver-assignment.v1', nextId, context),
        }))
        return { messageId, continuation }
      })
      factsChanged(input.taskId)
      dependencies.broadcast(input.taskId, {
        type: 'wg.assignment.updated',
        assignmentId: input.assignmentId,
        status: 'delivered',
      })
      dependencies.broadcast(input.taskId, {
        type: 'wg.message.created',
        messageId: result.messageId,
        kind: 'delivery',
      })
      await drive(input.taskId, result.continuation)
      return { messageId: result.messageId }
    },
    async confirmGate(authority, input, context) {
      const result = await withTransaction(async (room, participant) => {
        const loaded = await loadVisibleTask(room, participant, authority, input.taskId)
        const parsed = ConfirmSchema.safeParse(inputBody(input.submission))
        if (!parsed.success) {
          throw new ValidationError('workgroup-confirm-invalid', 'invalid confirm payload', {
            issues: parsed.error.issues,
          })
        }
        if (
          loaded.state.gateStatus !== 'awaiting_confirmation' ||
          loaded.task.status !== 'awaiting_review'
        ) {
          throw new ConflictError(
            'workgroup-gate-not-open',
            'the completion gate is not awaiting confirmation',
          )
        }
        // 预检放在所有写之前：不可恢复就整笔回滚，门与消息一行都不落，用户可重试同一决策
        // （rfc164「confirm 恢复失败时全部保持可重试」）。
        await dependencies.continuation.assertResumable(input.taskId, 'resume')
        const at = now()
        const nextGate = parsed.data.decision === 'approve' ? 'approved' : 'rejected'
        const changed = await room.decideGate({
          taskId: input.taskId,
          gateStatus: nextGate,
          gateRejectedComment:
            parsed.data.decision === 'reject' ? (parsed.data.comment ?? '') : null,
          now: at,
        })
        if (!changed) {
          throw new ConflictError(
            'workgroup-gate-not-open',
            'the completion gate is not awaiting confirmation',
          )
        }
        const continued = await participant.continueTask({
          taskId: input.taskId,
          expectedStatus: 'awaiting_review',
          actorUserId: authority.user.id,
          occurredAt: at,
          identity: identity('workgroup-task-room.confirm-gate.v1', nextId, context),
          closeHolder: {
            rerunCause: 'wg-gate',
            reason: parsed.data.decision === 'approve' ? 'wg-gate-approved' : 'wg-gate-rejected',
          },
        })
        if (continued === null) {
          throw new ConflictError(
            'workgroup-gate-not-open',
            'the completion gate is not awaiting confirmation',
          )
        }
        const messageId = nextId()
        await room.insertMessage({
          id: messageId,
          taskId: input.taskId,
          round: await messageRound(participant, input.taskId, loaded.config.mode),
          authorKind: 'human',
          authorUserId: authority.user.id,
          kind: 'system',
          bodyMd:
            parsed.data.decision === 'approve'
              ? 'completion gate APPROVED'
              : `completion gate REJECTED: ${parsed.data.comment ?? ''}`,
          mentionsJson: '[]',
          createdAt: at,
        })
        return {
          decision: parsed.data.decision,
          messageId,
          closed: continued.closedHolderIds,
          continuation: continued.intentId,
        }
      })
      factsChanged(input.taskId)
      for (const nodeRunId of result.closed) {
        dependencies.broadcast(input.taskId, {
          type: 'node.status',
          nodeRunId,
          nodeId: '__wg_leader__',
          status: 'done',
        })
      }
      dependencies.broadcast(input.taskId, {
        type: 'wg.message.created',
        messageId: result.messageId,
        kind: 'system',
      })
      dependencies.broadcast(input.taskId, {
        type: 'wg.gate.updated',
        awaitingConfirmation: false,
      })
      await drive(input.taskId, result.continuation)
      return { decision: result.decision }
    },
    async confirmDynamicWorkflow(authority, input, context) {
      const result = await withTransaction(async (room, participant) => {
        const loaded = await loadVisibleTask(room, participant, authority, input.taskId)
        const parsed = ConfirmSchema.safeParse(inputBody(input.submission))
        if (!parsed.success) {
          throw new ValidationError('workgroup-confirm-invalid', 'invalid confirm payload', {
            issues: parsed.error.issues,
          })
        }
        const dw = loaded.state.dw
        if (
          loaded.config.mode !== 'dynamic_workflow' ||
          dw === null ||
          dw.phase !== 'awaiting_confirm' ||
          loaded.task.status !== 'awaiting_review'
        ) {
          throw new ConflictError(
            'workgroup-dw-gate-not-open',
            'the dynamic workflow confirm gate is not awaiting confirmation',
          )
        }
        const at = now()
        if (parsed.data.decision === 'approve') {
          const stored = WorkflowDefinitionSchema.safeParse(dw.generatedDef)
          if (!stored.success) {
            throw new ConflictError(
              'dw-generated-def-invalid',
              'the stored generated workflow is unreadable — reject with feedback to regenerate',
            )
          }
          const definition = await dependencies.dynamicWorkflow.validateGenerated(authority, {
            definition: migrateWorkflowDefinitionToLatest(stored.data),
            triggerContextJson: loaded.task.triggerContextJson,
            poolAgentIds: loaded.config.members.flatMap((member) =>
              member.memberType === 'agent' && typeof member.agentId === 'string'
                ? [member.agentId]
                : [],
            ),
          })
          // 预检排在复核之后：提案本身不合法要以 409 打回（rfc167「不再通过当前池校验 → 409」），
          // 工作树没了才是 410。顺序与合一前的 dwActions（先 validate，再 resumeDynamicWorkflowExecution
          // 里做 worktreePreflight）一致。
          await dependencies.continuation.assertResumable(input.taskId, 'resume')
          const { rejectionComment: _rejectionComment, ...rest } = dw
          await room.writeDynamicWorkflowState({
            taskId: input.taskId,
            dwStateJson: JSON.stringify({ ...rest, phase: 'executing' }),
            now: at,
          })
          const continued = await participant.continueTask({
            taskId: input.taskId,
            expectedStatus: 'awaiting_review',
            actorUserId: authority.user.id,
            occurredAt: at,
            workflowSnapshot: JSON.stringify(definition),
            identity: identity('workgroup-task-room.confirm-dynamic-workflow.v1', nextId, context),
            closeHolder: { rerunCause: 'dw-gate', reason: 'dw-gate-approved' },
          })
          if (continued === null) {
            throw new ConflictError(
              'workgroup-dw-gate-not-open',
              'the dynamic workflow confirm gate is not awaiting confirmation',
            )
          }
          return { decision: 'approve' as const, continuation: continued.intentId }
        }
        const rejectRounds = dw.rejectRounds + 1
        const comment = parsed.data.comment ?? ''
        if (rejectRounds >= 10) {
          const nextDw = {
            ...dw,
            phase: 'rejected' as const,
            rejectRounds,
            rejectionComment: comment,
          }
          await room.writeDynamicWorkflowState({
            taskId: input.taskId,
            dwStateJson: JSON.stringify(nextDw),
            now: at,
          })
          const failed = await participant.failTask({
            taskId: input.taskId,
            expectedStatus: 'awaiting_review',
            errorSummary: 'dw-reject-exhausted',
            errorMessage: `dynamic workflow rejected ${rejectRounds} time(s) — DW_MAX_REJECT_ROUNDS reached`,
            occurredAt: at,
            identity: identity('workgroup-task-room.reject-dynamic-workflow.v1', nextId, context),
            closeHolder: { rerunCause: 'dw-gate', reason: 'dw-gate-rejected' },
          })
          if (failed === null) {
            throw new ConflictError(
              'workgroup-dw-gate-not-open',
              'the dynamic workflow confirm gate is not awaiting confirmation',
            )
          }
          return { decision: 'reject' as const, exhausted: true as const, continuation: null }
        }
        // 落到这里就是「打回并重新生成」，要恢复执行，所以要预检；上面「打回次数耗尽」那支是判失败
        // 收场、不恢复，已经 return 掉了。
        await dependencies.continuation.assertResumable(input.taskId, 'resume')
        const { generatedDef: _generatedDef, ...rest } = dw
        const nextDw = {
          ...rest,
          phase: 'generating' as const,
          generateAttempts: 0,
          rejectRounds,
          rejectionComment: comment,
        }
        await room.writeDynamicWorkflowState({
          taskId: input.taskId,
          dwStateJson: JSON.stringify(nextDw),
          now: at,
        })
        const continued = await participant.continueTask({
          taskId: input.taskId,
          expectedStatus: 'awaiting_review',
          actorUserId: authority.user.id,
          occurredAt: at,
          identity: identity('workgroup-task-room.reject-dynamic-workflow.v1', nextId, context),
          closeHolder: { rerunCause: 'dw-gate', reason: 'dw-gate-rejected' },
        })
        if (continued === null) {
          throw new ConflictError(
            'workgroup-dw-gate-not-open',
            'the dynamic workflow confirm gate is not awaiting confirmation',
          )
        }
        return { decision: 'reject' as const, continuation: continued.intentId }
      })
      factsChanged(input.taskId)
      await drive(input.taskId, result.continuation)
      const { continuation: _continuation, ...outcome } = result
      return outcome
    },
    async saveDynamicWorkflow(authority, input) {
      const prepared = await withTransaction(async (room, participant) => {
        const loaded = await loadVisibleTask(room, participant, authority, input.taskId)
        const parsed = SaveAsWorkflowSchema.safeParse(inputBody(input.submission))
        if (!parsed.success) {
          throw new ValidationError('workgroup-save-as-invalid', 'invalid save-as-workflow body', {
            issues: parsed.error.issues,
          })
        }
        const definition = WorkflowDefinitionSchema.safeParse(loaded.state.dw?.generatedDef)
        if (
          loaded.config.mode !== 'dynamic_workflow' ||
          loaded.state.dw === null ||
          !definition.success
        ) {
          throw new ConflictError(
            'dw-no-generated-workflow',
            'this task has no generated workflow to save',
          )
        }
        return {
          name: parsed.data.name,
          description: parsed.data.description ?? '',
          definition: migrateWorkflowDefinitionToLatest(definition.data),
        }
      })
      return dependencies.dynamicWorkflow.create(authority, prepared)
    },
    async updateConfig(authority, input, context) {
      const result = await withTransaction(async (room, participant) => {
        const loaded = await loadVisibleTask(room, participant, authority, input.taskId)
        if (['done', 'failed', 'canceled'].includes(loaded.task.status)) {
          throw new ConflictError(
            'workgroup-task-terminal',
            'cannot edit a finished workgroup task',
          )
        }
        const parsed = ConfigPatchSchema.safeParse(inputBody(input.submission))
        if (!parsed.success) {
          throw new ValidationError('workgroup-config-invalid', 'invalid config patch', {
            issues: parsed.error.issues,
          })
        }
        const patch = parsed.data
        const addedAgentIds = [
          ...new Set(
            (patch.addMembers ?? []).flatMap((member) =>
              member.memberType === 'agent' && member.agentId ? [member.agentId] : [],
            ),
          ),
        ]
        // 中途加成员和编辑工作组资源一样是「新增引用」：看不到的、解析不到的 id 一律以 `acl-missing-refs` 报出（先看不到、
        // 后解析不到；RFC-359 W4-D19b 合一时这里一度改成了 `workgroup-config-agent-missing`，与合一前 SQLite 的
        // `resolveRefsUsableById` + `assertNoMissingRefs` 不同码）。RFC-678: the check is Resource Catalog's, bound to
        // this transaction (RFC-679: by the room session).
        const addedAgents = await room.resolveAddedAgents(authority, addedAgentIds)
        const changes: string[] = []
        let members = [...loaded.config.members]
        const hadHumanMember = workgroupHasHumanMember(members)
        // The engine reads the roster before it stops for somebody, so it may stop for one who has just left.
        let mayStopForALeaver = false
        const removing = new Set(patch.removeMemberIds ?? [])
        if (removing.size > 0) {
          if (loaded.config.leaderMemberId !== null && removing.has(loaded.config.leaderMemberId)) {
            throw new ValidationError(
              'workgroup-config-leader-immutable',
              'cannot remove the leader',
            )
          }
          const removed = members.filter((member) => removing.has(member.id))
          members = members.filter((member) => !removing.has(member.id))
          if (!members.some((member) => member.memberType === 'agent')) {
            throw new ValidationError(
              'workgroup-config-no-agents',
              'removing these members would leave no agent member',
            )
          }
          for (const member of removed) changes.push(`removed @${member.displayName}`)
          // A group without a leader stops for the question a member asked in a message turn.
          mayStopForALeaver =
            workgroupHasNoLeader(loaded.config.mode) &&
            removed.some((member) => member.memberType === 'agent')
        }
        const latestMessageId = (await room.listMessageIds(input.taskId)).at(-1)?.id
        const humanIds: string[] = []
        const joinCursors: Array<{ memberId: string; messageId: string }> = []
        const names = new Set(members.map((member) => member.displayName))
        for (const submitted of patch.addMembers ?? []) {
          if (names.has(submitted.displayName)) {
            throw new ValidationError(
              'workgroup-config-duplicate-member',
              `displayName '${submitted.displayName}' already exists in the group`,
            )
          }
          if (submitted.memberType === 'human' && submitted.userId === dependencies.systemUserId) {
            throw new ValidationError(
              'workgroup-config-invalid',
              'cannot add the system user as a member',
            )
          }
          const memberId = nextId()
          const agent =
            submitted.memberType === 'agent' && submitted.agentId
              ? addedAgents.get(submitted.agentId)
              : undefined
          members.push({
            id: memberId,
            memberType: submitted.memberType,
            agentName: agent?.name ?? null,
            agentId: agent?.id ?? null,
            userId: submitted.memberType === 'human' ? (submitted.userId ?? null) : null,
            displayName: submitted.displayName,
            roleDesc: submitted.roleDesc,
          })
          if (
            submitted.memberType === 'human' &&
            submitted.userId !== undefined &&
            submitted.userId !== loaded.task.ownerUserId &&
            !humanIds.includes(submitted.userId)
          ) {
            humanIds.push(submitted.userId)
          }
          if (latestMessageId !== undefined) {
            joinCursors.push({ memberId, messageId: latestMessageId })
          }
          names.add(submitted.displayName)
          changes.push(`added @${submitted.displayName} (${submitted.memberType})`)
        }
        if (humanIds.length > 0) {
          const active = await dependencies.activeUsers.findActiveUserIds(humanIds)
          const inactive = humanIds.find((id) => !active.has(id))
          if (inactive !== undefined) {
            throw new ValidationError(
              'workgroup-config-invalid',
              `human member '${inactive}' is not an active user`,
            )
          }
        }
        if (patch.switches !== undefined) changes.push('switches updated')
        if (patch.maxRounds !== undefined) changes.push(`maxRounds → ${patch.maxRounds}`)
        if (patch.completionGate !== undefined) {
          changes.push(`completionGate → ${patch.completionGate}`)
        }
        if (patch.clarifyBudget !== undefined) {
          changes.push(`clarifyBudget → ${patch.clarifyBudget}`)
        }
        if (patch.fanOut !== undefined) changes.push(`fanOut → ${patch.fanOut}`)
        if (patch.outputContract !== undefined) {
          changes.push(`outputContract → ${patch.outputContract}`)
        }
        if (changes.length === 0) {
          throw new ValidationError('workgroup-config-empty', 'nothing to change')
        }
        const nextConfig = {
          ...loaded.raw,
          members,
          ...(patch.switches === undefined ? {} : { switches: patch.switches }),
          ...(patch.maxRounds === undefined ? {} : { maxRounds: patch.maxRounds }),
          ...(patch.completionGate === undefined ? {} : { completionGate: patch.completionGate }),
          ...(patch.clarifyBudget === undefined ? {} : { clarifyBudget: patch.clarifyBudget }),
          ...(patch.fanOut === undefined ? {} : { fanOut: patch.fanOut }),
          ...(patch.outputContract === undefined ? {} : { outputContract: patch.outputContract }),
        }
        const at = now()
        const replaced = await participant.replaceConfig({
          taskId: input.taskId,
          expectedConfigJson: loaded.task.workgroupConfig?.runtime.revision ?? '',
          nextConfigJson: JSON.stringify(nextConfig),
          newCollaborators: humanIds.map((userId) => ({
            userId,
            addedBy: authority.user.id,
            addedAt: at,
          })),
        })
        if (!replaced) {
          throw new ConflictError(
            'workgroup-config-conflict',
            'the workgroup roster changed while editing; reload and retry',
          )
        }
        const assignmentEvents: Array<{ assignmentId: string; status: WorkgroupAssignmentStatus }> =
          []
        if (removing.size > 0) {
          const assignments = await room.listAssignments(input.taskId)
          for (const assignment of assignments) {
            if (
              assignment.assigneeMemberId === null ||
              !removing.has(assignment.assigneeMemberId) ||
              !['open', 'dispatched', 'awaiting_human', 'running'].includes(assignment.status)
            ) {
              continue
            }
            if (assignment.status === 'running') {
              throw new ConflictError(
                'workgroup-member-running',
                `member '${assignment.assigneeMemberId}' still owns a running assignment`,
              )
            }
            if (loaded.config.mode === 'free_collab') {
              if (assignment.status === 'dispatched') {
                if (
                  !(await room.transitionAssignment({
                    id: assignment.id,
                    taskId: input.taskId,
                    from: 'dispatched',
                    to: 'failed',
                    now: at,
                  })) ||
                  !(await room.transitionAssignment({
                    id: assignment.id,
                    taskId: input.taskId,
                    from: 'failed',
                    to: 'open',
                    now: at,
                    patch: { assigneeMemberId: null, nodeRunId: null },
                  }))
                ) {
                  throw new ConflictError(
                    'workgroup-config-conflict',
                    `assignment '${assignment.id}' changed while editing the roster`,
                  )
                }
                assignmentEvents.push({ assignmentId: assignment.id, status: 'open' })
              } else if (assignment.status === 'awaiting_human') {
                if (
                  !(await room.transitionAssignment({
                    id: assignment.id,
                    taskId: input.taskId,
                    from: 'awaiting_human',
                    to: 'open',
                    now: at,
                    patch: { assigneeMemberId: null, nodeRunId: null },
                  }))
                ) {
                  throw new ConflictError(
                    'workgroup-config-conflict',
                    `assignment '${assignment.id}' changed while editing the roster`,
                  )
                }
                assignmentEvents.push({ assignmentId: assignment.id, status: 'open' })
              }
            } else if (
              await room.transitionAssignment({
                id: assignment.id,
                taskId: input.taskId,
                from: assignment.status,
                to: 'canceled',
                now: at,
              })
            ) {
              assignmentEvents.push({ assignmentId: assignment.id, status: 'canceled' })
            } else {
              throw new ConflictError(
                'workgroup-config-conflict',
                `assignment '${assignment.id}' changed while editing the roster`,
              )
            }
          }
        }
        for (const cursor of joinCursors) {
          await room.insertJoinCursor({
            taskId: input.taskId,
            memberId: cursor.memberId,
            messageId: cursor.messageId,
            now: at,
          })
        }
        if (
          hadHumanMember &&
          !workgroupHasHumanMember(members) &&
          loaded.config.mode !== 'dynamic_workflow'
        ) {
          const dismissed = await participant.dismissOpenClarifyParksForAutonomous({
            taskId: input.taskId,
            occurredAt: at,
          })
          // The cards the dismissal's assignment / batch shards name are requeued (none named: no statement).
          const requeued = dismissedAssignmentIds(dismissed.assignmentShardKeys)
          if (requeued.length > 0) {
            const target = requeuedAssignment(loaded.config.mode)
            const moved = await room.requeueAwaitingHuman({
              taskId: input.taskId,
              assignmentIds: requeued,
              status: target.status,
              clearAssignee: target.clearAssignee,
              now: at,
            })
            assignmentEvents.push(
              ...moved.map((assignmentId) => ({ assignmentId, status: target.status })),
            )
          }
          if (dismissed.dismissedSessions > 0) {
            changes.push(
              `dismissed ${dismissed.dismissedSessions} open clarify session(s) (no human member left)`,
            )
          }
          mayStopForALeaver = true
        }
        const messageId = nextId()
        await room.insertMessage({
          id: messageId,
          taskId: input.taskId,
          round: await messageRound(participant, input.taskId, loaded.config.mode),
          authorKind: 'human',
          authorUserId: authority.user.id,
          kind: 'system',
          bodyMd: `config updated: ${changes.join('; ')}`,
          mentionsJson: '[]',
          createdAt: at,
        })
        const continuation = await wake(participant, loaded.task, () => ({
          actorUserId: authority.user.id,
          occurredAt: at,
          identity: identity('workgroup-task-room.update-config.v1', nextId, context),
        }))
        return { changes, assignmentEvents, messageId, continuation, mayStopForALeaver }
      })
      factsChanged(input.taskId)
      for (const event of result.assignmentEvents) {
        dependencies.broadcast(input.taskId, {
          type: 'wg.assignment.updated',
          assignmentId: event.assignmentId,
          status: event.status,
        })
      }
      dependencies.broadcast(input.taskId, {
        type: 'wg.message.created',
        messageId: result.messageId,
        kind: 'system',
      })
      await drive(input.taskId, result.continuation)
      if (result.mayStopForALeaver) {
        // 紧接着一次，外加 2.5s 后一次：慢一拍才提交的 park 也能被接住（形态同合一前）。
        await continueIfStillParked(input.taskId, context)
        // RFC-713: the second beat runs as the application's admitted work — a provider switch's freeze cuts the wait
        // short and kicks at once, so the kick lands before the freeze completes instead of after it (in the frozen
        // source). A daemon shutdown skips it (the process exits before the beat, as the unref'd timer did). Refused
        // while closed: no second beat (the immediate one above already ran).
        const lateKick = dependencies.work.launch(
          WORKGROUP_LATE_KICK_WORK_KIND,
          async (signal) => {
            await waitOrAborted(LATE_KICK_DELAY_MS, signal)
            if (applicationWorkAbortCause(signal) === 'daemon-shutdown') return
            await continueIfStillParked(input.taskId, context)
          },
          { abortOnClose: true },
        )
        // 这一拍是**尽力而为**的补偿，不是请求的一部分：它在应答之后 2.5s 才跑，失败了也
        // 没有人在等它的返回。因此必须自己吃掉 rejection——`void` 一个会 reject 的 promise
        // 会变成进程级 unhandled rejection（daemon 里是一次没人接的崩溃面；测试里 bun 报
        // 「Unhandled error between tests」，而且**用例计数仍然全绿**、只把退出码变成 1，
        // RFC-359 AC-6 双引擎化之后当场在 CI 上撞到：SQLite 那半排下的这一拍，等它真的
        // 跑起来时引擎已经切到 PostgreSQL 了）。
        if (lateKick.admitted) {
          void lateKick.settled.catch((error: unknown) => {
            log.warn('late dismissed-humans continuation failed (best-effort)', {
              taskId: input.taskId,
              error: error instanceof Error ? error.message : String(error),
            })
          })
        }
      }
      return { changes: result.changes }
    },
    async cancelAssignment(authority, input) {
      const messageId = await withTransaction(async (room, participant) => {
        await loadVisibleTask(room, participant, authority, input.taskId)
        const assignment = (await room.findAssignment(input.taskId, input.assignmentId))[0]
        if (assignment === undefined) {
          throw new NotFoundError('workgroup-assignment-not-found', 'assignment not found')
        }
        const at = now()
        const canceled = await room.cancelOpenAssignment({
          id: input.assignmentId,
          taskId: input.taskId,
          now: at,
        })
        if (!canceled) {
          throw new ConflictError(
            'workgroup-assignment-not-cancelable',
            `assignment is '${assignment.status}' — only open/dispatched cards can be canceled`,
          )
        }
        const id = nextId()
        await room.insertMessage({
          id,
          taskId: input.taskId,
          round: assignment.round,
          authorKind: 'system',
          kind: 'system',
          bodyMd: `assignment '${assignment.title}' canceled by a task member`,
          templateKey: 'assignmentCanceledByMember',
          templateParamsJson: JSON.stringify({ title: assignment.title }),
          mentionsJson: '[]',
          assignmentId: input.assignmentId,
          createdAt: at,
        })
        return id
      })
      factsChanged(input.taskId)
      dependencies.broadcast(input.taskId, {
        type: 'wg.assignment.updated',
        assignmentId: input.assignmentId,
        status: 'canceled',
      })
      dependencies.broadcast(input.taskId, {
        type: 'wg.message.created',
        messageId,
        kind: 'system',
      })
    },
  })
  // RFC-722 (RFC-663's convention): each room command writes one `task command` line with its context's ids — on
  // success, and on failure with the error code. The name is the route's process-metrics action where it has one.
  const logged = <T>(
    command: string,
    context: TaskCommandContext,
    taskId: string,
    run: () => Promise<T>,
  ): Promise<T> => loggedTaskCommand(taskCommandLog, command, context, taskId, run)
  return Object.freeze<WorkgroupTaskRoomCommands>({
    postMessage: (authority, input, context) =>
      logged('workgroup.message', context, input.taskId, () =>
        commands.postMessage(authority, input, context),
      ),
    deliverAssignment: (authority, input, context) =>
      logged('workgroup.deliver', context, input.taskId, () =>
        commands.deliverAssignment(authority, input, context),
      ),
    confirmGate: (authority, input, context) =>
      logged('workgroup.confirm', context, input.taskId, () =>
        commands.confirmGate(authority, input, context),
      ),
    confirmDynamicWorkflow: (authority, input, context) =>
      logged('workgroup.plan-confirm', context, input.taskId, () =>
        commands.confirmDynamicWorkflow(authority, input, context),
      ),
    saveDynamicWorkflow: (authority, input, context) =>
      logged('workgroup.save-as-workflow', context, input.taskId, () =>
        commands.saveDynamicWorkflow(authority, input, context),
      ),
    updateConfig: (authority, input, context) =>
      logged('workgroup.config', context, input.taskId, () =>
        commands.updateConfig(authority, input, context),
      ),
    cancelAssignment: (authority, input, context) =>
      logged('workgroup.cancel-assignment', context, input.taskId, () =>
        commands.cancelAssignment(authority, input, context),
      ),
  })
}
