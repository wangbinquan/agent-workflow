// RFC-720 (RFC-294 S21 step 2) — the employee case membership use case (`modules/digital-employee/application/
// caseMembership.ts`) on fake ports: the rules that left bootstrap, one by one — the active-account check, the members
// panel (`canManage` / `canOperate`), the replacement (gate first, the planner's result written verbatim, the before ∪
// after audience announced once after the write and before the panel read) and the graph design's "case changed"
// audience (unawaited; a failing read is logged, never thrown). The HTTP and frame behaviour on both engines is pinned by
// `rfc720-employee-case-members-behaviour.test.ts`.
import { describe, expect, test } from 'bun:test'
import { SYSTEM_USER_ID, type UserPublic } from '@agent-workflow/shared'
import { planMembersReplacement } from '@/modules/collaboration/composition'
import { createCaseMembership } from '@/modules/digital-employee/application/caseMembership'
import type {
  CaseAclRow,
  CaseMemberRow,
  EmployeeCaseRuntime,
  EmployeeCaseViewer,
} from '@/modules/digital-employee/application/caseAccess'
import { ForbiddenError, ValidationError } from '@/platform/errors/domainErrors'

const person = (id: string, status: UserPublic['status'] = 'active'): UserPublic => ({
  id,
  username: id,
  displayName: id.toUpperCase(),
  role: 'user',
  status,
})
const viewer = (id: string, bypass = false): EmployeeCaseViewer => ({
  user: { id },
  permissions: new Set(bypass ? ['resource-acl:bypass' as const] : []),
})
const row = (ownerUserId: string | null): CaseAclRow => ({
  id: 'case-1',
  ownerUserId,
  employeeId: 'employee-1',
})

interface Harness {
  readonly events: string[]
  readonly announced: { kind: 'members' | 'case'; caseId: string; audience: string[] }[]
  readonly warnings: { message: string; fields: Record<string, unknown> | undefined }[]
  readonly lookups: string[][]
  readonly writes: unknown[]
  readonly plans: unknown[]
  membership: ReturnType<typeof createCaseMembership>
  runtime(members: CaseMemberRow[], previousOwner?: string | null): EmployeeCaseRuntime
}

function harness(directory: readonly UserPublic[]): Harness {
  const events: string[] = []
  const announced: Harness['announced'] = []
  const warnings: Harness['warnings'] = []
  const lookups: string[][] = []
  const writes: unknown[] = []
  const plans: unknown[] = []
  const membership = createCaseMembership({
    directory: {
      async lookup(ids) {
        events.push('lookup')
        lookups.push([...ids])
        return directory.filter((p) => ids.includes(p.id))
      },
    },
    planner: (input) => {
      events.push('plan')
      plans.push(input)
      return planMembersReplacement(input)
    },
    announcements: {
      membersChanged(caseId, visibleUserIds) {
        events.push('announce members')
        announced.push({ kind: 'members', caseId, audience: [...visibleUserIds] })
      },
      caseChanged(caseId, visibleUserIds) {
        events.push('announce case')
        announced.push({ kind: 'case', caseId, audience: [...visibleUserIds] })
      },
    },
    log: {
      warn(message, fields) {
        warnings.push({ message, fields })
      },
    },
  })
  return {
    events,
    announced,
    warnings,
    lookups,
    writes,
    plans,
    membership,
    runtime(members, previousOwner = null) {
      let current = members
      return {
        queries: {
          async getCaseAcl() {
            return row(previousOwner)
          },
          async getCaseMemberRole() {
            return null
          },
          async listCaseMembers() {
            events.push('list')
            return current
          },
        },
        commands: {
          async replaceCaseMembers(input) {
            events.push('write')
            writes.push(input)
            const previousMemberUserIds = current.map((m) => m.userId)
            current = [...input.members]
            return { previousOwnerUserId: previousOwner, previousMemberUserIds }
          },
        },
      }
    },
  }
}

describe('RFC-720 assertActiveMembers', () => {
  test('no reference: nothing is looked up', async () => {
    const h = harness([])
    await h.membership.assertActiveMembers({ members: [] })
    await h.membership.assertActiveMembers({})
    expect(h.lookups).toEqual([])
  })

  test('inactive, unknown and system references are listed in reference order (members, then the owner)', async () => {
    const h = harness([
      person('alice'),
      person('dora', 'disabled'),
      person('ivy', 'invited'),
      person(SYSTEM_USER_ID),
    ])
    const error = await h.membership
      .assertActiveMembers({
        ownerUserId: 'dora',
        members: [
          { userId: 'ghost' },
          { userId: 'alice' },
          { userId: 'ivy' },
          { userId: SYSTEM_USER_ID },
          { userId: 'ghost' },
        ],
      })
      .then(
        () => null,
        (e: unknown) => e,
      )
    expect(error).toBeInstanceOf(ValidationError)
    expect(error).toMatchObject({
      code: 'members-user-invalid',
      message: 'referenced user(s) not active',
      details: { userIds: ['ghost', 'ivy', SYSTEM_USER_ID, 'dora'] },
    })
    // One lookup of the distinct references; the system user is refused even when a directory knows it as active.
    expect(h.lookups).toEqual([['ghost', 'alice', 'ivy', SYSTEM_USER_ID, 'dora']])
  })

  test('active references pass', async () => {
    const h = harness([person('alice'), person('bob')])
    await h.membership.assertActiveMembers({ ownerUserId: 'bob', members: [{ userId: 'alice' }] })
    expect(h.lookups).toEqual([['alice', 'bob']])
  })
})

describe('RFC-720 getCaseMembers', () => {
  const members: CaseMemberRow[] = [
    { userId: 'carol', role: 'collaborator' },
    { userId: 'olga', role: 'observer' },
    { userId: 'gone', role: 'observer' },
  ]
  const directory = [person('owen'), person('carol'), person('olga', 'disabled')]

  test('the panel: the owner, the members the directory knows (in row order), the two grades', async () => {
    const h = harness(directory)
    const panel = await h.membership.getCaseMembers(
      viewer('carol'),
      h.runtime(members),
      row('owen'),
    )
    expect(JSON.stringify(panel)).toBe(
      JSON.stringify({
        caseId: 'case-1',
        ownerUserId: 'owen',
        owner: person('owen'),
        members: [
          { user: person('carol'), role: 'collaborator' },
          { user: person('olga', 'disabled'), role: 'observer' },
        ],
        canManage: false,
        canOperate: true,
      }),
    )
    expect(h.lookups).toEqual([['owen', 'carol', 'olga', 'gone']])
  })

  test('canManage: owner or bypass; canOperate: those or a collaborator — never an observer or a stranger', async () => {
    const h = harness(directory)
    const grades = async (who: EmployeeCaseViewer) => {
      const panel = await h.membership.getCaseMembers(who, h.runtime(members), row('owen'))
      return [panel.canManage, panel.canOperate]
    }
    expect(await grades(viewer('owen'))).toEqual([true, true])
    expect(await grades(viewer('root', true))).toEqual([true, true])
    expect(await grades(viewer('carol'))).toEqual([false, true])
    expect(await grades(viewer('olga'))).toEqual([false, false])
    expect(await grades(viewer('stranger'))).toEqual([false, false])
  })

  test('no owner or the system user as owner: owner is null; nothing to look up skips the directory', async () => {
    // Even a directory that knows the system user never makes it the panel's owner.
    const h = harness([...directory, person(SYSTEM_USER_ID)])
    const systemOwned = await h.membership.getCaseMembers(
      viewer('carol'),
      h.runtime(members),
      row(SYSTEM_USER_ID),
    )
    expect(systemOwned.ownerUserId).toBe(SYSTEM_USER_ID)
    expect(systemOwned.owner).toBeNull()
    expect(h.lookups[0]).toEqual([SYSTEM_USER_ID, 'carol', 'olga', 'gone'])
    const empty = await h.membership.getCaseMembers(viewer('root', true), h.runtime([]), row(null))
    expect(empty).toEqual({
      caseId: 'case-1',
      ownerUserId: null,
      owner: null,
      members: [],
      canManage: true,
      canOperate: true,
    })
    expect(h.lookups).toHaveLength(1)
  })
})

describe('RFC-720 updateCaseMembers', () => {
  const directory = [person('owen'), person('carol'), person('olga'), person('dora', 'disabled')]
  const members: CaseMemberRow[] = [
    { userId: 'carol', role: 'collaborator' },
    { userId: 'olga', role: 'observer' },
  ]

  test('only the owner or bypass: anyone else is refused before any read, write or announcement', async () => {
    const h = harness(directory)
    const error = await h.membership
      .updateCaseMembers(viewer('carol'), h.runtime(members), row('owen'), { members: [] })
      .then(
        () => null,
        (e: unknown) => e,
      )
    expect(error).toBeInstanceOf(ForbiddenError)
    expect(error).toMatchObject({
      code: 'forbidden',
      message:
        'only the employee case owner or an actor with resource-acl:bypass can manage members',
    })
    expect(h.events).toEqual([])
  })

  test('an inactive reference stops the replacement before the planner: no write, no announcement', async () => {
    const h = harness(directory)
    await expect(
      h.membership.updateCaseMembers(viewer('owen'), h.runtime(members), row('owen'), {
        members: [{ userId: 'dora', role: 'observer' }],
      }),
    ).rejects.toMatchObject({ code: 'members-user-invalid', details: { userIds: ['dora'] } })
    expect(h.events).toEqual(['lookup'])
  })

  test('owner transfer: the planner sees the request and the current rows, its result is written verbatim, the before ∪ after audience is announced once after the write and before the panel read', async () => {
    const h = harness(directory)
    const panel = await h.membership.updateCaseMembers(
      viewer('owen'),
      h.runtime(members, 'owen'),
      row('owen'),
      { ownerUserId: 'carol' },
    )
    expect(h.plans).toEqual([
      {
        prevOwner: 'owen',
        requestedOwner: 'carol',
        requestedMembers: undefined,
        currentMembers: members,
      },
    ])
    expect(h.writes).toEqual([
      {
        caseId: 'case-1',
        ownerUserId: 'carol',
        // The planner's map in its order: current rows minus the new owner, the former owner kept as collaborator.
        members: [
          { userId: 'olga', role: 'observer' },
          { userId: 'owen', role: 'collaborator' },
        ],
        addedBy: 'owen',
        now: expect.any(Number),
      },
    ])
    expect(h.events).toEqual([
      'lookup',
      'list',
      'plan',
      'write',
      'announce members',
      'list',
      'lookup',
    ])
    // previous owner, next owner, previous members, next members — in that order, each once.
    expect(h.announced).toEqual([
      { kind: 'members', caseId: 'case-1', audience: ['owen', 'carol', 'olga'] },
    ])
    expect(panel.ownerUserId).toBe('carol')
    expect(panel.canManage).toBe(false)
    expect(panel.canOperate).toBe(true)
    expect(panel.members.map((m) => [m.user.id, m.role])).toEqual([
      ['olga', 'observer'],
      ['owen', 'collaborator'],
    ])
  })

  test('bypass replaces the members of a case without an owner; the audience has no null owner', async () => {
    const h = harness(directory)
    const panel = await h.membership.updateCaseMembers(
      viewer('root', true),
      h.runtime(members, null),
      row(null),
      {
        members: [
          { userId: 'olga', role: 'collaborator' },
          { userId: 'olga', role: 'observer' },
        ],
      },
    )
    expect(h.announced).toEqual([
      { kind: 'members', caseId: 'case-1', audience: ['carol', 'olga'] },
    ])
    expect(panel.members.map((m) => [m.user.id, m.role])).toEqual([['olga', 'observer']])
    expect([panel.canManage, panel.canOperate]).toEqual([true, true])
  })
})

describe('RFC-720 updateCaseMembers — the writer', () => {
  test('a bypass actor replacing the members of an owned case is recorded as the writer, the owner unchanged', async () => {
    const h = harness([person('owen'), person('olga')])
    await h.membership.updateCaseMembers(
      viewer('root', true),
      h.runtime([{ userId: 'olga', role: 'collaborator' }], 'owen'),
      row('owen'),
      { members: [{ userId: 'olga', role: 'observer' }] },
    )
    expect(h.writes).toEqual([
      {
        caseId: 'case-1',
        ownerUserId: 'owen',
        members: [{ userId: 'olga', role: 'observer' }],
        addedBy: 'root',
        now: expect.any(Number),
      },
    ])
    expect(h.announced).toEqual([{ kind: 'members', caseId: 'case-1', audience: ['owen', 'olga'] }])
  })
})

describe('RFC-720 announceCaseChanged', () => {
  test('returns at once; the members ∪ owner hear it after both reads', async () => {
    const h = harness([])
    const runtime = h.runtime(
      [
        { userId: 'carol', role: 'collaborator' },
        { userId: 'olga', role: 'observer' },
      ],
      'owen',
    )
    expect(h.membership.announceCaseChanged(runtime, 'case-1')).toBeUndefined()
    expect(h.announced).toEqual([])
    await Bun.sleep(0)
    expect(h.announced).toEqual([
      { kind: 'case', caseId: 'case-1', audience: ['carol', 'olga', 'owen'] },
    ])
    expect(h.warnings).toEqual([])
  })

  test('no owner: the members only', async () => {
    const h = harness([])
    h.membership.announceCaseChanged(h.runtime([{ userId: 'olga', role: 'observer' }]), 'case-2')
    await Bun.sleep(0)
    expect(h.announced).toEqual([{ kind: 'case', caseId: 'case-2', audience: ['olga'] }])
  })

  test('a failing read or announcement is logged as `graph design refresh unavailable`, never thrown', async () => {
    const h = harness([])
    const failing: Pick<EmployeeCaseRuntime, 'queries'> = {
      queries: {
        async getCaseAcl() {
          return row('owen')
        },
        async getCaseMemberRole() {
          return null
        },
        async listCaseMembers() {
          throw new Error('employee case not found: case-3')
        },
      },
    }
    h.membership.announceCaseChanged(failing, 'case-3')
    await Bun.sleep(0)
    expect(h.announced).toEqual([])
    expect(h.warnings).toEqual([
      {
        message: 'graph design refresh unavailable',
        fields: { caseId: 'case-3', error: 'Error: employee case not found: case-3' },
      },
    ])
    const loud = createCaseMembership({
      directory: { lookup: async () => [] },
      planner: planMembersReplacement,
      announcements: {
        membersChanged() {},
        caseChanged() {
          throw new Error('subscriber down')
        },
      },
      log: {
        warn(message, fields) {
          h.warnings.push({ message, fields })
        },
      },
    })
    loud.announceCaseChanged(h.runtime([]), 'case-4')
    await Bun.sleep(0)
    expect(h.warnings.at(-1)).toEqual({
      message: 'graph design refresh unavailable',
      fields: { caseId: 'case-4', error: 'Error: subscriber down' },
    })
  })

  // Implementation gate (2026-12-18): a failing ACL read must not degrade into a members-only announcement — the
  // owner would miss the refresh and nothing would be logged (mutant `getCaseAcl(caseId).catch(() => null)`).
  test('a failing ACL read is logged and announces nothing (no members-only partial audience)', async () => {
    const h = harness([])
    const aclDown: Pick<EmployeeCaseRuntime, 'queries'> = {
      queries: {
        async getCaseAcl() {
          throw new Error('case acl unavailable: case-5')
        },
        async getCaseMemberRole() {
          return null
        },
        async listCaseMembers() {
          return [{ userId: 'olga', role: 'observer' }]
        },
      },
    }
    h.membership.announceCaseChanged(aclDown, 'case-5')
    await Bun.sleep(0)
    expect(h.announced).toEqual([])
    expect(h.warnings).toEqual([
      {
        message: 'graph design refresh unavailable',
        fields: { caseId: 'case-5', error: 'Error: case acl unavailable: case-5' },
      },
    ])
  })
})
