// RFC-674 (RFC-294 S15 batch 1) — task membership use cases and gates (RFC-099 D10 members panel, RFC-324 grades,
// RFC-248 H9 replay gate), moved from `infrastructure/taskCollab.ts`. The orchestration and the error paths are the
// former ones; persistence is the `TaskMembershipStore` port (its replacement is one transaction behind one call), the
// accounts are identity-access's reads (bootstrap binds them, RFC-659), and the review FIFO, the WebSocket revalidation
// and the task list announcement are the ports they were. Task membership (owner + collaborators) is the answer-rights
// boundary for reviews and clarifications; task users hold the owner's operational rights (cancel / resume / retry),
// while member management and owner transfer stay with the owner or `resource-acl:bypass`.
import {
  SYSTEM_USER_ID,
  type AssignableTaskMemberRole,
  type TaskMembers,
  type UserPublic,
} from '@agent-workflow/shared'
import { ForbiddenError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import type { Actor } from './ports/actor'
import type { CollaborationTaskRolePolicy } from './ports/collaborationTaskRolePolicy'
import type { ReviewerAccountReads } from './ports/reviewerAccountReads'
import type { TaskMembershipRealtimeRevalidation } from './ports/taskMembershipRealtime'
import type {
  TaskMembersReplacement,
  TaskMembershipStore,
  TaskRowForVisibility,
} from './ports/taskMembershipStore'
import type { TaskReviewMutationLock } from './ports/taskReviewMutationLock'

export interface TaskMembershipDependencies {
  readonly store: TaskMembershipStore
  /** Identity-access's account reads on the root handle. */
  readonly accounts: ReviewerAccountReads
  readonly policy: CollaborationTaskRolePolicy
  /** RFC-649: awaited after a committed change; RFC-671: then announces it on the task list. */
  readonly realtime: TaskMembershipRealtimeRevalidation
  /** RFC-326 P13: membership changes join the task's review mutation FIFO. */
  readonly lock: TaskReviewMutationLock
}

/**
 * Pure read: is the actor allowed to see this task?
 * - actors with `tasks:read:all` see everything;
 * - owner sees their own;
 * - any collaborator role sees the task;
 * - daemon-token actor (__system__) sees everything via `tasks:read:all`.
 */
export async function canViewTask(
  deps: Pick<TaskMembershipDependencies, 'store'>,
  actor: Actor,
  task: TaskRowForVisibility,
): Promise<boolean> {
  if (actor.permissions.has('tasks:read:all')) return true
  if (task.ownerUserId && task.ownerUserId === actor.user.id) return true
  if (task.ownerUserId === SYSTEM_USER_ID && actor.user.id === SYSTEM_USER_ID) return true
  return deps.store.hasMembership(task.id, actor.user.id)
}

/**
 * RFC-248 H9（实现门 P1）—— 用 `sourceTaskId` 重放前，先确认调用方**看得见**那个
 * 任务。
 *
 * `sourceTaskId` 完全由调用方控制。不设这道门的话，一个「能启动某工作流、但看
 * 不见任务 X」的用户可以传 X 的 id，让服务端读出 X 冻结的 `task_repos` 并按它
 * 物化——泄漏的是私有 / 已撤权任务的仓库构成（哪几个仓、什么 ref、什么布局），
 * 而且泄漏形式还是「任务成功启动」，完全不像一次越权。
 *
 * 与任务读取共用 `canViewTask`，且**不可见与不存在同形**（都 404），不让调用方
 * 靠错误码区分「有这个任务但你没权限」与「没有这个任务」。
 */
export async function assertCanReplaySourceTask(
  deps: Pick<TaskMembershipDependencies, 'store'>,
  actor: Actor,
  sourceTaskId: string,
): Promise<void> {
  const row = await deps.store.findTask(sourceTaskId)
  if (row === undefined || !(await canViewTask(deps, actor, row))) {
    throw new NotFoundError('task-not-found', `task ${sourceTaskId} not found`)
  }
}

/**
 * RFC-324 —— 操作面的门：cancel / resume / diagnose / retry / repair /
 * change-narrative 生成。owner / collaborator / 全局任务权限放行，observer 拿只读文案。
 * （回答权——评审与反问——走同一判据的 `CollaborationTaskAccessPort.resolveTask` 的 `actorRole`。）
 */
export async function requireTaskOperator(
  deps: Pick<TaskMembershipDependencies, 'store' | 'policy'>,
  actor: Actor,
  task: TaskRowForVisibility,
): Promise<void> {
  const member = await deps.store.hasActingMembership(task.id, actor.user.id)
  if (deps.policy.resolveTaskRole(actor, task.ownerUserId ?? null, member) !== null) return
  throw new ForbiddenError(
    'task-observer-read-only',
    'you are an observer on this task; cancelling, resuming and retrying are reserved for its members',
  )
}

// ---------------------------------------------------------------------------
// RFC-099 (D10) — task member management (GET/PUT /api/tasks/:id/members)
// ---------------------------------------------------------------------------

/** The five public fields, whatever else an account read carries (the wire shape stays the panel's). */
function toUserPublic(row: UserPublic): UserPublic {
  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    role: row.role,
    status: row.status,
  }
}

export async function getTaskMembers(
  deps: Pick<TaskMembershipDependencies, 'store' | 'accounts' | 'policy'>,
  actor: Actor,
  task: TaskRowForVisibility,
): Promise<TaskMembers> {
  const collabRows = await deps.store.listCollaborators(task.id)
  // RFC-324 —— 面板列出两档成员；owner 行由 ownerUserId 表达，不进列表。
  const memberRows = collabRows.filter((r) => r.role === 'collaborator' || r.role === 'observer')
  const collaboratorIds = memberRows.map((r) => r.userId)
  const wanted = [...new Set([...(task.ownerUserId ? [task.ownerUserId] : []), ...collaboratorIds])]
  // RFC-674: the accounts by id through identity-access (the system user and disabled accounts included, as before).
  const userRows = await deps.accounts.publicUsers(wanted)
  const byId = new Map(userRows.map((u) => [u.id, u]))
  const ownerRow =
    task.ownerUserId != null && task.ownerUserId !== SYSTEM_USER_ID
      ? (byId.get(task.ownerUserId) ?? null)
      : null
  const members = memberRows
    .map((r) => ({ user: byId.get(r.userId), role: r.role }))
    .filter(
      (m): m is { user: UserPublic; role: 'collaborator' | 'observer' } =>
        m.user !== undefined && m.role !== 'owner',
    )
    .map((m) => ({ user: toUserPublic(m.user), role: m.role }))
  const isOwner = task.ownerUserId != null && task.ownerUserId === actor.user.id
  const canManage = deps.policy.hasResourceAclBypass(actor) || isOwner
  // RFC-324 —— 面板据此禁用 cancel / resume / 回答控件，而不是让点击撞上 403。
  const canOperate =
    canManage || memberRows.some((r) => r.role === 'collaborator' && r.userId === actor.user.id)
  return {
    taskId: task.id,
    ownerUserId: task.ownerUserId ?? null,
    owner: ownerRow ? toUserPublic(ownerRow) : null,
    members,
    canManage,
    canOperate,
  }
}

/** RFC-330 —— 引用的用户必须 active 且非系统用户（422 `members-user-invalid`）。 */
async function assertMembersUsersActive(
  accounts: ReviewerAccountReads,
  body: {
    readonly ownerUserId?: string
    readonly members?: ReadonlyArray<{ readonly userId: string }>
  },
): Promise<void> {
  const referenced = new Set<string>((body.members ?? []).map((m) => m.userId))
  if (body.ownerUserId !== undefined) referenced.add(body.ownerUserId)
  if (referenced.size === 0) return
  const active = new Set(await accounts.activeUserIds([...referenced]))
  const bad = [...referenced].filter((id) => id === SYSTEM_USER_ID || !active.has(id))
  if (bad.length > 0) {
    throw new ValidationError('members-user-invalid', 'referenced user(s) not active', {
      userIds: bad,
    })
  }
}

/**
 * PUT members — task owner or `resource-acl:bypass`. `members` is full-replace of
 * the non-owner member set, each entry carrying its RFC-324 grade. On owner
 * transfer the previous human owner is kept as a COLLABORATOR so they don't lose
 * their own task's controls (mirror of the resource-ACL rule, which keeps the
 * previous owner as a grantee).
 */
export async function updateTaskMembers(
  deps: TaskMembershipDependencies,
  actor: Actor,
  task: TaskRowForVisibility,
  body: {
    ownerUserId?: string
    members?: Array<{ userId: string; role: AssignableTaskMemberRole }>
  },
): Promise<TaskMembers> {
  const { lock, store, realtime } = deps
  // RFC-326 P13 — membership changes and review writes share the task's FIFO
  // lock (`reviewMutationCoordinator`). Inside the lock the task row is re-read:
  // the row the route loaded may be stale by the time this request reaches the
  // front of the queue (owner transferred, member removed), and the authorization
  // + prevOwner below must come from the fresh row, not the queued snapshot.
  // The WS revalidation wait and the broadcast stay OUTSIDE the lock — they can
  // take arbitrarily long and must not stall reviews / cancels on the same task.
  const commit = await lock.serialize(task.id, async () => {
    const fresh = await store.findTask(task.id)
    if (fresh === undefined)
      throw new NotFoundError('task-not-found', `task '${task.id}' not found`)
    const committed = await updateTaskMembersLocked(deps, actor, fresh, body)
    // The response is the state THIS commit produced, read while the lock still
    // excludes the next writer — composing it after the (lock-free) revalidation
    // wait from a fresh member query would pair this commit's owner with rows a
    // later commit wrote (RFC-326 impl-gate P2).
    const members = await getTaskMembers(deps, actor, {
      id: task.id,
      ownerUserId: committed.nextOwner,
    })
    return { ...committed, members }
  })
  const { prevOwner, nextOwner, beforeCollaborators, nextMembers } = commit

  // RFC-212 — AFTER the transaction commits: a member just lost access, so any
  // WS they have open on this task must be re-checked. Triggering inside/before
  // the tx would let the rescan read the pre-change membership and never close.
  await realtime.membersChanged()

  const visibleUserIds = new Set<string>()
  if (prevOwner !== null) visibleUserIds.add(prevOwner)
  if (nextOwner !== null) visibleUserIds.add(nextOwner)
  for (const row of beforeCollaborators) visibleUserIds.add(row.userId)
  for (const userId of nextMembers.keys()) visibleUserIds.add(userId)
  // RFC-671: the task list frame goes out through the same port, after the awaited revalidation above (RFC-244).
  realtime.announceMembersChanged(task.id, visibleUserIds)

  return commit.members
}

/** The locked section's gate and check, then the one transaction (`TaskMembershipStore.replaceMembers`). */
async function updateTaskMembersLocked(
  deps: Pick<TaskMembershipDependencies, 'store' | 'accounts' | 'policy'>,
  actor: Actor,
  task: TaskRowForVisibility,
  body: {
    ownerUserId?: string
    members?: Array<{ userId: string; role: AssignableTaskMemberRole }>
  },
): Promise<TaskMembersReplacement> {
  const canManage =
    deps.policy.hasResourceAclBypass(actor) ||
    (task.ownerUserId != null && task.ownerUserId === actor.user.id)
  if (!canManage) {
    throw new ForbiddenError(
      'forbidden',
      'only the task owner or an actor with resource-acl:bypass can manage members',
    )
  }

  await assertMembersUsersActive(deps.accounts, body)

  return await deps.store.replaceMembers({ task, addedBy: actor.user.id, body })
}
