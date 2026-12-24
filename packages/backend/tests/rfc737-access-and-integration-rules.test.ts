// RFC-737: rules of identity access and of integration that used to stand between the wires of their compositions.
import { describe, expect, test } from 'bun:test'
import type { Actor } from '@/modules/integration/application/ports/actor'
import { createScheduledTaskOverview } from '@/modules/integration/application/scheduledTasks'
import { repositoryEndpointConnections } from '@/modules/integration/infrastructure/codeHost/repositoryEndpointDiscovery'
import { endAccessOfDisabledUser } from '@/modules/identity-access/application/userOperationDescriptors'
import {
  durableWorkOwnerActor,
  requireDaemonActor,
  type DirectAuthorityAdmissionRuntime,
} from '@/modules/identity-access/infrastructure/local/localCredentialAdmission'

describe('in whose name durable work goes on', () => {
  const admitting = (accounts: Readonly<Record<string, object>>) => {
    const asked: string[] = []
    const admit = async (userId: string) => {
      asked.push(userId)
      return accounts[userId] ?? null
    }
    return {
      asked,
      runtime: {
        directAuthority: {
          fromSession: ({ userId }: { userId: string }) => admit(userId),
          fromDaemon: () => admit('the daemon'),
        },
      } as unknown as DirectAuthorityAdmissionRuntime,
    }
  }

  test("the owner's registered actor, or nobody when the account cannot act any more", async () => {
    const actor = { user: { id: 'user-1' } }
    const { runtime } = admitting({ 'user-1': { authority: {}, actor } })
    expect(await durableWorkOwnerActor(runtime, 'user-1')).toBe(actor as never)
    expect(await durableWorkOwnerActor(runtime, 'user-gone')).toBeNull()
  })

  test('the daemon is admitted again on every call, and a refusal names what could not go on', async () => {
    const actor = { user: { id: '__system__' } }
    const { runtime, asked } = admitting({ 'the daemon': { authority: {}, actor } })
    expect(await requireDaemonActor(runtime, 'x')).toBe(actor as never)
    expect(await requireDaemonActor(runtime, 'x')).toBe(actor as never)
    expect(asked).toEqual(['the daemon', 'the daemon'])
    await expect(requireDaemonActor(admitting({}).runtime, 'boot-resume-refused')).rejects.toThrow(
      'boot-resume-refused',
    )
  })
})

test('a disabled account loses its sessions before anything else of it is ended', async () => {
  const steps: unknown[] = []
  const end = endAccessOfDisabledUser({
    sessions: {
      async revokeAllSessionsForUser(userId, at) {
        await Bun.sleep(1)
        steps.push(['sessions', userId, at])
      },
    },
    afterRevoked: async (userId) => void steps.push(['the rest', userId]),
  })
  await end({ userId: 'user-1', at: 7 })
  expect(steps).toEqual([
    ['sessions', 'user-1', 7],
    ['the rest', 'user-1'],
  ])
  const failing = endAccessOfDisabledUser({
    sessions: {
      revokeAllSessionsForUser: async () => {
        throw new Error('database is busy')
      },
    },
    afterRevoked: async () => void steps.push('too early'),
  })
  await expect(failing({ userId: 'user-1', at: 8 })).rejects.toThrow('database is busy')
  expect(steps).not.toContain('too early')
})

test('a code host connection a candidate cannot be bound to is no connection', async () => {
  const stored = {
    provider: 'gitlab',
    baseUrl: 'https://git.example.test/api/v4',
    token: 'secret',
    rejectUnauthorized: false,
    origin: 'not for the query',
  }
  const resolving = (connection: object | null) =>
    repositoryEndpointConnections({ resolve: async () => connection } as never)('gitlab')
  expect(await resolving(null)).toBeNull()
  expect(await resolving(stored)).toBeNull()
  expect(await resolving({ ...stored, connectionGeneration: 'g-1' })).toEqual({
    provider: 'gitlab',
    apiBaseUrl: 'https://git.example.test/api/v4',
    connectionGeneration: 'g-1',
    token: 'secret',
    rejectUnauthorized: false,
  })
})

test('the number of schedules is not told, not even as 0, to someone who may not read them', async () => {
  const counted: unknown[] = []
  const overview = createScheduledTaskOverview({
    countVisible: async (actor: Actor) => {
      counted.push(actor.user.id)
      return 0
    },
  } as Parameters<typeof createScheduledTaskOverview>[0])
  const actor = (permissions: readonly string[]) =>
    ({ user: { id: 'user-1' }, permissions: new Set(permissions) }) as unknown as Actor
  expect(await overview.countScheduled(actor(['tasks:read']))).toBeNull()
  expect(counted).toEqual([])
  expect(await overview.countScheduled(actor(['scheduled-tasks:read']))).toBe(0)
  expect(counted).toEqual(['user-1'])
})
