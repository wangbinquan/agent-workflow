// RFC-739 (design §2.2, §2.7): two answers about people that the assembly root used to put together itself — who a local
// command acts as when it is told a username, and whether somebody may ask for more on a task.
import { describe, expect, test } from 'bun:test'
import type { CollaborationCommandContext } from '@/modules/collaboration/public/types'
import type { CollaborationCommandDependencies } from '@/modules/collaboration/application/commandContext'
import { createCollaborationCommandContextFromPersistence } from '@/modules/collaboration/application/commandContext'
import { requireCollaborationTaskMember } from '@/modules/collaboration/public/queries'
import type { PublicUserRecord } from '@/modules/identity-access/application/ports/userAccessRepository'
import {
  LocalOperatorContextFactory,
  type DirectOperationContextFactory,
} from '@/modules/identity-access/application/operationContext'
import { DomainError, ForbiddenError, NotFoundError } from '@/platform/errors/domainErrors'
import { describeEachProvider } from './helpers/eachProvider'
import { composeTestIdentityAccess } from './helpers/identityAccessRuntime'
import { author } from './helpers/reviewExperiment'
import { createUser, disableUser } from './helpers/userFixture'

describeEachProvider('RFC-739 the person a local command names', (harness) => {
  test('nobody by that name, somebody who may not act, and somebody who may', async () => {
    const { db } = harness
    const minted: [unknown, string][] = []
    const heard = (authority: unknown, actor: { readonly user: { readonly id: string } }) =>
      void minted.push([authority, actor.user.id])
    const person = await createUser(db, {
      username: 'ann',
      displayName: 'Ann',
      role: 'user',
      password: 'longenough',
    })
    const gone = await createUser(db, {
      username: 'bob',
      displayName: 'Bob',
      role: 'user',
      password: 'longenough',
    })
    await disableUser(db, gone.id)
    const { localOperator } = composeTestIdentityAccess(db)

    expect(await localOperator.forUsername('nobody', heard)).toBeNull()
    expect(await localOperator.forUsername('bob', heard)).toEqual({
      status: 'disabled',
      identity: null,
    })
    expect(minted).toEqual([])

    const found = await localOperator.forUsername('ann', heard)
    expect(found?.status).toBe('active')
    expect(found?.identity?.actor.user.id).toBe(person.id)
    // Whoever checks the authority has heard of it by the time a context is handed out, for commands and queries alike.
    const command = found!.identity!.commandContext()
    const query = found!.identity!.queryContext()
    expect(minted).toEqual([
      [command.authority, person.id],
      [query.authority, person.id],
    ])
  })

  test("the installation's own operator", async () => {
    const { localOperator } = composeTestIdentityAccess(harness.db)
    expect((await localOperator.forSystem()).actor.user.username).toBe('__system__')
  })
})

test('no local command acts for the installation while its own operator may not act', async () => {
  const asked: string[] = []
  const localOperator = new LocalOperatorContextFactory(
    {
      resolveCurrentSubject: async (userId) => {
        asked.push(userId)
        return null
      },
    },
    {} as DirectOperationContextFactory,
    { findByUsername: async () => null },
  )
  await expect(localOperator.forSystem()).rejects.toThrow('local-system-operator-not-active')
  expect(asked).toEqual(['__system__'])
})

test('somebody whose rights are gone by the time they are read has no identity to act with', async () => {
  const minted: unknown[] = []
  const localOperator = new LocalOperatorContextFactory(
    { resolveCurrentSubject: async () => null },
    {} as DirectOperationContextFactory,
    {
      findByUsername: async (username) =>
        ({ id: 'user-1', username, status: 'active' }) as PublicUserRecord,
    },
  )
  expect(
    await localOperator.forUsername('ann', (authority) => void minted.push(authority)),
  ).toEqual({
    status: 'active',
    identity: null,
  })
  expect(minted).toEqual([])
})

describe('somebody who asks for more on a task', () => {
  function contextWith(access: {
    readonly task: object | null
    readonly actorRole: string | null
  }) {
    return createCollaborationCommandContextFromPersistence({
      persistence: {},
      reviewTaskAccess: {},
      taskAccess: { resolveTask: async () => ({ visible: access.task !== null, ...access }) },
    } as unknown as CollaborationCommandDependencies) as CollaborationCommandContext
  }
  const refusal = async (
    access: Parameters<typeof contextWith>[0],
  ): Promise<DomainError | null> => {
    try {
      await requireCollaborationTaskMember(contextWith(access), { actor: author, taskId: 'task-1' })
      return null
    } catch (error) {
      if (error instanceof DomainError) return error
      throw error
    }
  }

  test('takes part when they have a role in the task', async () => {
    for (const actorRole of ['owner', 'user', 'admin'])
      expect(await refusal({ task: { id: 'task-1' }, actorRole })).toBeNull()
  })

  test('is told that the task does not exist when there is none', async () => {
    const error = await refusal({ task: null, actorRole: null })
    expect(error).toBeInstanceOf(NotFoundError)
    expect(error).toMatchObject({ code: 'task-not-found', message: "task 'task-1' not found" })
  })

  test('is refused when they only see it', async () => {
    const error = await refusal({ task: { id: 'task-1' }, actorRole: null })
    expect(error).toBeInstanceOf(ForbiddenError)
    expect(error).toMatchObject({
      code: 'not-task-member',
      message: 'only task members or an actor with the required global task authority can do this',
    })
  })
})
