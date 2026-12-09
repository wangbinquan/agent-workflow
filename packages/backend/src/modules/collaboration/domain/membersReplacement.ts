// RFC-674 (RFC-294 S15 batch 1) — the member replacement rule tasks and digital-employee cases share, moved verbatim from
// `infrastructure/taskCollab.ts` (RFC-330). Pure: the task transaction plans with it after reading the rows it replaces,
// and the employee case route plans with it before its own write (bootstrap takes it through `composition.ts`).
import { SYSTEM_USER_ID, type AssignableTaskMemberRole } from '@agent-workflow/shared'

/**
 * RFC-330 —— 任务与数字员工案例共用的成员替换规则（纯函数）：
 *   - `members` 给了就全量替换，没给就沿用现状；同一用户出现两次取**最后**一条
 *     （与旧 `new Set(userIds)` 的去重一致；PK 含 role，写两档会出现两行）；
 *   - owner 转移时，前任（非 null、非系统、未另列）自动降为 collaborator，
 *     不让人丢掉自己任务的控制权（镜像资源 ACL 保留前任 grant 的规则）；
 *   - owner 永远不是成员行。
 */
export function planMembersReplacement(input: {
  readonly prevOwner: string | null
  readonly requestedOwner: string | undefined
  readonly requestedMembers:
    | ReadonlyArray<{ readonly userId: string; readonly role: AssignableTaskMemberRole }>
    | undefined
  readonly currentMembers: ReadonlyArray<{
    readonly userId: string
    readonly role: AssignableTaskMemberRole
  }>
}): { nextOwner: string | null; nextMembers: Map<string, AssignableTaskMemberRole> } {
  const nextOwner = input.requestedOwner !== undefined ? input.requestedOwner : input.prevOwner
  const nextMembers = new Map<string, AssignableTaskMemberRole>(
    (input.requestedMembers ?? input.currentMembers).map((m) => [m.userId, m.role] as const),
  )
  if (
    nextOwner !== input.prevOwner &&
    input.prevOwner !== null &&
    input.prevOwner !== SYSTEM_USER_ID &&
    !nextMembers.has(input.prevOwner)
  ) {
    nextMembers.set(input.prevOwner, 'collaborator')
  }
  if (nextOwner !== null) nextMembers.delete(nextOwner)
  return { nextOwner, nextMembers }
}
