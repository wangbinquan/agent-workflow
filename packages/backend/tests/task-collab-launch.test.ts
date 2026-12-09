// RFC-395 II-pre：用户夹具改接生产 identity-access 运行时，保留原用例意图。
// RFC-036 PR4 launch-context test, rewritten for RFC-099 (D6/D10/D13):
// the node-level assignment mechanism is gone — task membership (owner +
// collaborators) is the answer-rights boundary. This file now locks:
//   - the answer-rights role snapshot and its precedence (owner → owner, collaborator → user, non-member admin →
//     admin, anyone else → none), as `CollaborationTaskAccessPort.resolveTask` decides it
//   - updateTaskMembers: owner/admin-only writes, full-replace semantics,
//     owner transfer keeps the previous owner as collaborator
// RFC-674: the use cases are called through the daemon's composition (`helpers/taskMembership.ts`); the test-only
// `recordLaunchContext` / `buildLaunchCollabRows` and the dead `requireTaskMember` left `src` (launch-time members are
// RFC-658's root admission, its own cases lock them), so the members are seeded as rows here.

import { readTaskFixtures, taskFixture, workflowFixture } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { buildActor, type Actor } from './helpers/auth/actor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { createUser } from './helpers/userFixture'
import { taskActorRole, taskMembershipFor } from './helpers/taskMembership'
import { ForbiddenError } from '../src/platform/errors/domainErrors'

function actorFor(id: string, role: 'admin' | 'user'): Actor {
  return buildActor({
    user: { id, username: `u-${id.slice(-4)}`, displayName: 'U', role, status: 'active' },
    source: 'session',
  })
}

describeEachProvider('taskCollab — RFC-099 membership model', (harness) => {
  let db: PersistenceDb
  let bob = ''
  let carol = ''
  let dave = ''
  let admin = ''

  async function seedTask(id: string, ownerId: string) {
    const wfId = `wf-${id}`
    await workflowFixture(db, {
      id: wfId,
      name: `wf-${id}`,
      description: '',
      definition: '{}',
    })
    await taskFixture(db, {
      name: 'fixture-task',
      id,
      workflowId: wfId,
      workflowSnapshot: '{}',
      repoPath: '/tmp/repo',
      repoUrl: null,
      worktreePath: '/tmp/wt',
      baseBranch: 'main',
      branch: `agent-workflow/${id}`,
      baseCommit: null,
      status: 'done',
      inputs: '{}',
      maxDurationMs: null,
      maxTotalTokens: null,
      startedAt: 0,
      finishedAt: 0,
      errorSummary: null,
      errorMessage: null,
      failedNodeId: null,
      expiresAt: null,
      deletedAt: null,
      schemaVersion: 1,
      ownerUserId: ownerId,
    })
  }

  /** The owner row and one collaborator row per other id, as a launch writes them. */
  async function seedMembers(taskId: string, ownerUserId: string, collaboratorUserIds: string[]) {
    const { taskCollaborators } = tablesOf(db)
    await db.insert(taskCollaborators).values([
      { taskId, userId: ownerUserId, role: 'owner', addedBy: ownerUserId, addedAt: 1_000 },
      ...collaboratorUserIds.map((userId) => ({
        taskId,
        userId,
        role: 'collaborator' as const,
        addedBy: ownerUserId,
        addedAt: 1_000,
      })),
    ])
  }

  beforeEach(async () => {
    db = harness.db
    bob = (
      await createUser(db, {
        username: 'bob',
        displayName: 'Bob',
        role: 'user',
        password: 'pw12345678',
      })
    ).id
    carol = (
      await createUser(db, {
        username: 'carol',
        displayName: 'Carol',
        role: 'user',
        password: 'pw12345678',
      })
    ).id
    dave = (
      await createUser(db, {
        username: 'dave',
        displayName: 'Dave',
        role: 'user',
        password: 'pw12345678',
      })
    ).id
    admin = (
      await createUser(db, {
        username: 'root',
        displayName: 'Root',
        role: 'admin',
        password: 'pw12345678',
      })
    ).id
  })

  test('answer-rights role: owner→owner, collaborator→user, non-member admin→admin, stranger→none', async () => {
    await seedTask('task-3', bob)
    await seedMembers('task-3', bob, [carol])
    expect(await taskActorRole(db, actorFor(bob, 'user'), 'task-3')).toBe('owner')
    expect(await taskActorRole(db, actorFor(carol, 'user'), 'task-3')).toBe('user')
    expect(await taskActorRole(db, actorFor(admin, 'admin'), 'task-3')).toBe('admin')
    const daveBase = actorFor(dave, 'user')
    const daveUsersWriter: Actor = {
      ...daveBase,
      permissions: new Set([...daveBase.permissions, 'users:write']),
    }
    expect(await taskActorRole(db, daveUsersWriter, 'task-3')).toBeNull()
    expect(await taskActorRole(db, actorFor(dave, 'user'), 'task-3')).toBeNull()
  })

  test('updateTaskMembers: full replace + owner transfer keeps previous owner as collaborator', async () => {
    await seedTask('task-4', bob)
    await seedMembers('task-4', bob, [carol])
    const task = { id: 'task-4', ownerUserId: bob }
    // carol (plain member) cannot manage members
    await expect(
      taskMembershipFor(db).updateTaskMembers(actorFor(carol, 'user'), task, {
        members: [{ userId: dave, role: 'collaborator' as const }],
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    // owner transfers to carol; bob auto-kept as collaborator
    const after = await taskMembershipFor(db).updateTaskMembers(actorFor(bob, 'user'), task, {
      ownerUserId: carol,
      members: [{ userId: dave, role: 'collaborator' as const }],
    })
    expect(after.ownerUserId).toBe(carol)
    expect(after.members.map((m) => m.user.id).sort()).toEqual([bob, dave].sort())
    const taskRow = (await readTaskFixtures(db, { id: 'task-4' }))[0]!
    expect(taskRow.ownerUserId).toBe(carol)
    // membership flipped: bob is now role 'user'
    expect(await taskActorRole(db, actorFor(bob, 'user'), 'task-4')).toBe('user')
  })

  test('updateTaskMembers: admin can manage; getTaskMembers reports canManage correctly', async () => {
    await seedTask('task-5', bob)
    await seedMembers('task-5', bob, [carol])
    const task = { id: 'task-5', ownerUserId: bob }
    const adminView = await taskMembershipFor(db).getTaskMembers(actorFor(admin, 'admin'), task)
    expect(adminView.canManage).toBe(true)
    const carolView = await taskMembershipFor(db).getTaskMembers(actorFor(carol, 'user'), task)
    expect(carolView.canManage).toBe(false)
    expect(carolView.members.map((m) => m.user.id)).toEqual([carol])
    const updated = await taskMembershipFor(db).updateTaskMembers(actorFor(admin, 'admin'), task, {
      members: [
        { userId: carol, role: 'collaborator' as const },
        { userId: dave, role: 'collaborator' as const },
      ],
    })
    expect(updated.members.map((m) => m.user.id).sort()).toEqual([carol, dave].sort())
  })

  test('member notification waits for revalidation and carries the before/after audience union', async () => {
    await seedTask('task-audience', bob)
    await seedMembers('task-audience', bob, [carol])
    let releaseRevalidation!: () => void
    const revalidation = new Promise<void>((resolve) => {
      releaseRevalidation = resolve
    })
    let markRevalidationStarted!: () => void
    const revalidationStarted = new Promise<void>((resolve) => {
      markRevalidationStarted = resolve
    })
    const order: string[] = []
    // RFC-649: collaboration awaits the port it is handed before the audience broadcast. RFC-671: the broadcast is the
    // same port's announcement (bootstrap binds it to the task list frame with this audience beside it).
    let announced:
      | { readonly taskId: string; readonly visibleUserIds: ReadonlySet<string> }
      | undefined
    const realtime = {
      async membersChanged() {
        order.push('revalidation-start')
        markRevalidationStarted()
        await revalidation
        order.push('revalidation-finished')
      },
      announceMembersChanged(taskId: string, visibleUserIds: ReadonlySet<string>) {
        order.push('broadcast')
        announced = { taskId, visibleUserIds }
      },
    }
    try {
      const update = taskMembershipFor(db, realtime).updateTaskMembers(
        actorFor(bob, 'user'),
        { id: 'task-audience', ownerUserId: bob },
        { ownerUserId: dave, members: [] },
      )
      await revalidationStarted
      expect(order).toEqual(['revalidation-start'])

      releaseRevalidation()
      await update

      expect(order).toEqual(['revalidation-start', 'revalidation-finished', 'broadcast'])
      expect(announced?.taskId).toBe('task-audience')
      expect([...(announced?.visibleUserIds ?? [])].sort()).toEqual([bob, carol, dave].sort())
    } finally {
      releaseRevalidation()
    }
  })

  test('updateTaskMembers rejects disabled / system users', async () => {
    await seedTask('task-6', bob)
    await seedMembers('task-6', bob, [])
    const { users } = tablesOf(db)
    await db.update(users).set({ status: 'disabled' }).where(eq(users.id, dave))
    const task = { id: 'task-6', ownerUserId: bob }
    await expect(
      taskMembershipFor(db).updateTaskMembers(actorFor(bob, 'user'), task, {
        members: [{ userId: dave, role: 'collaborator' as const }],
      }),
    ).rejects.toThrow(/not active/)
    await expect(
      taskMembershipFor(db).updateTaskMembers(actorFor(bob, 'user'), task, {
        members: [{ userId: '__system__', role: 'collaborator' as const }],
      }),
    ).rejects.toThrow(/not active/)
  })
})
