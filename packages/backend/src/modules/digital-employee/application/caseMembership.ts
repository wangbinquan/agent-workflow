// RFC-720 (RFC-294 S21 step 2) — the employee case membership use cases (RFC-330 D19 / D20), moved verbatim from the
// composition root (`bootstrap/daemonModules/digitalEmployee.ts`, the route persistence and the graph design's "case
// changed" callback), the mirror of Collaboration's task membership (`collaboration/application/taskMembership.ts`,
// RFC-674):
//   - every referenced member and owner is an active account and not the system user (422 `members-user-invalid`);
//   - the members panel: the owner, the member rows the directory knows, `canManage` (owner or bypass) and
//     `canOperate` (`canManage` or a collaborator);
//   - the replacement: owner or bypass only, the active check, the planner over the current rows, one
//     `replaceCaseMembers`, the before ∪ after audience announced at once (nothing awaits the subscribers), then the new
//     panel;
//   - the graph design's "case changed": the case's members ∪ owner hear it; the reads run unawaited and a failure is
//     only logged.
// The accounts, the replacement rule and the announcements are this context's ports (`./ports/caseMembership.ts`),
// bound by the composition root; the case runtime is the caller's, as for the case access rules (`./caseAccess.ts`).
import { SYSTEM_USER_ID, type CaseMembers, type UpdateMembersBody } from '@agent-workflow/shared'
import { ForbiddenError, ValidationError } from '@/platform/errors/domainErrors'
import type { Logger } from '@/platform/logging/logger'
import {
  canManageCaseMembers,
  type CaseAclRow,
  type EmployeeCaseRuntime,
  type EmployeeCaseViewer,
} from './caseAccess'
import type {
  CaseMemberDirectory,
  CaseMembersPlanner,
  CaseMembershipAnnouncements,
} from './ports/caseMembership'

export interface CaseMembershipDependencies {
  readonly directory: CaseMemberDirectory
  readonly planner: CaseMembersPlanner
  readonly announcements: CaseMembershipAnnouncements
  readonly log: Pick<Logger, 'warn'>
}

/** The references a members write names: its members and, when given, its owner. */
export interface CaseMemberReferences {
  readonly ownerUserId?: string
  readonly members?: readonly { readonly userId: string }[]
}

export function createCaseMembership(deps: CaseMembershipDependencies) {
  async function assertActiveMembers(subject: CaseMemberReferences): Promise<void> {
    const referenced = new Set((subject.members ?? []).map((member) => member.userId))
    if (subject.ownerUserId !== undefined) referenced.add(subject.ownerUserId)
    if (referenced.size === 0) return
    const people = await deps.directory.lookup([...referenced])
    const active = new Set(
      people.filter((person) => person.status === 'active').map((person) => person.id),
    )
    const invalid = [...referenced].filter(
      (userId) => userId === SYSTEM_USER_ID || !active.has(userId),
    )
    if (invalid.length === 0) return
    throw new ValidationError('members-user-invalid', 'referenced user(s) not active', {
      userIds: invalid,
    })
  }

  async function getCaseMembers(
    viewer: EmployeeCaseViewer,
    runtime: EmployeeCaseRuntime,
    row: CaseAclRow,
  ): Promise<CaseMembers> {
    const memberRows = await runtime.queries.listCaseMembers(row.id)
    const wanted = [
      ...new Set([
        ...(row.ownerUserId === null ? [] : [row.ownerUserId]),
        ...memberRows.map((member) => member.userId),
      ]),
    ]
    const people = wanted.length === 0 ? [] : await deps.directory.lookup(wanted)
    const byId = new Map(people.map((person) => [person.id, person]))
    const owner =
      row.ownerUserId === null || row.ownerUserId === SYSTEM_USER_ID
        ? null
        : (byId.get(row.ownerUserId) ?? null)
    const members = memberRows.flatMap((member) => {
      const user = byId.get(member.userId)
      return user === undefined ? [] : [{ user, role: member.role }]
    })
    const canManage = canManageCaseMembers(viewer, row)
    return {
      caseId: row.id,
      ownerUserId: row.ownerUserId,
      owner,
      members,
      canManage,
      canOperate:
        canManage ||
        memberRows.some(
          (member) => member.role === 'collaborator' && member.userId === viewer.user.id,
        ),
    }
  }

  async function updateCaseMembers(
    viewer: EmployeeCaseViewer,
    runtime: EmployeeCaseRuntime,
    row: CaseAclRow,
    body: UpdateMembersBody,
  ): Promise<CaseMembers> {
    if (!canManageCaseMembers(viewer, row)) {
      throw new ForbiddenError(
        'forbidden',
        'only the employee case owner or an actor with resource-acl:bypass can manage members',
      )
    }
    await assertActiveMembers(body)
    const current = await runtime.queries.listCaseMembers(row.id)
    const plan = deps.planner({
      prevOwner: row.ownerUserId,
      requestedOwner: body.ownerUserId,
      requestedMembers: body.members,
      currentMembers: current,
    })
    const committed = await runtime.commands.replaceCaseMembers({
      caseId: row.id,
      ownerUserId: plan.nextOwner,
      members: [...plan.nextMembers].map(([userId, role]) => ({ userId, role })),
      addedBy: viewer.user.id,
      now: Date.now(),
    })
    const visibleUserIds = new Set<string>()
    if (committed.previousOwnerUserId !== null) {
      visibleUserIds.add(committed.previousOwnerUserId)
    }
    if (plan.nextOwner !== null) visibleUserIds.add(plan.nextOwner)
    for (const userId of committed.previousMemberUserIds) visibleUserIds.add(userId)
    for (const userId of plan.nextMembers.keys()) visibleUserIds.add(userId)
    deps.announcements.membersChanged(row.id, visibleUserIds)
    return await getCaseMembers(viewer, runtime, { ...row, ownerUserId: plan.nextOwner })
  }

  /** The graph design's "case changed" callback: fire and forget, as the graph's writers expect. */
  function announceCaseChanged(
    runtime: {
      readonly queries: Pick<EmployeeCaseRuntime['queries'], 'getCaseAcl' | 'listCaseMembers'>
    },
    caseId: string,
  ): void {
    void Promise.all([runtime.queries.getCaseAcl(caseId), runtime.queries.listCaseMembers(caseId)])
      .then(([owner, members]) => {
        const visibleUserIds = new Set(members.map((member) => member.userId))
        if (owner?.ownerUserId) visibleUserIds.add(owner.ownerUserId)
        deps.announcements.caseChanged(caseId, visibleUserIds)
      })
      .catch((error) =>
        deps.log.warn('graph design refresh unavailable', { caseId, error: String(error) }),
      )
  }

  return Object.freeze({
    assertActiveMembers,
    getCaseMembers,
    updateCaseMembers,
    announceCaseChanged,
  })
}

export type CaseMembership = ReturnType<typeof createCaseMembership>
