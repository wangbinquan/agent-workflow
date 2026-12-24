// RFC-737: rules of the resource catalog and of run observability that used to stand between the wires.
import { describe, expect, test } from 'bun:test'
import {
  joinResourceAclEndpoints,
  readVisibleResourceAcl,
} from '@/modules/resource-catalog/application/resourceAclEndpoints'
import { createMcpRuntimeTestsRealtimeTopic } from '@/modules/resource-catalog/composition'
import { resumedNativeSession } from '@/modules/resource-catalog/domain/mcps/runtimeDiagnostics'
import { createLocalMcpDiagnosticsEffects } from '@/modules/resource-catalog/infrastructure/local/mcpDiagnosticsEffects'
import { createScopeCoverage } from '@/modules/run-observability/application/projection/jobs'

test('a diagnostic turn goes on with the native session of the turns before it, if there is one', () => {
  const resumed = (runtimeSessionId: string | null, seq: number) =>
    resumedNativeSession({ runtimeSessionId }, { seq })
  expect(resumed('native', 2)).toEqual({ resumeSessionId: 'native' })
  // The first turn opens the session it was given; a later one without a session has nothing to go on with.
  for (const without of [resumed('native', 1), resumed(null, 2), resumed('', 2)])
    expect(Object.keys(without)).toEqual([])
})

test('the local run of a later turn and its observation are told the same native session', async () => {
  const told: unknown[] = []
  const effects = createLocalMcpDiagnosticsEffects(
    {
      configuration: { read: () => ({}) },
      appHome: '/unused',
      updates: createMcpRuntimeTestsRealtimeTopic(),
      loadRuntime: async () => ({ enabled: true, protocol: 'opencode' }) as never,
      isRuntimeEligible: () => true,
      observe: ({ resumed }) => void told.push(resumed) as undefined,
      execution: {
        supportsSession: () => true,
        createNativeSessionId: () => null,
        executable: () => '/bin/runtime',
        run: async ({ resumeSessionId }) => void told.push({ resumeSessionId }) as never,
      },
    },
    { applicationReceiver: () => null, persistence: {} as never },
  )
  const runtime = await effects.resolveRuntime(null)
  await effects.runTurn({
    session: { id: 's', scratchRoot: '/unused/s', runtimeSessionId: 'native' },
    turn: { id: 't', seq: 2, promptText: 'go on' },
    runtime,
    turnStart: effects.captureTurnStart({} as never),
  } as never)
  expect(told).toEqual([{ resumeSessionId: 'native' }, { resumeSessionId: 'native' }])
})

describe('the access list of a resource', () => {
  const actor = { user: { id: 'user-1' } } as never
  const row = { id: 'r-1' } as never

  test('one that cannot be seen is not read', async () => {
    const steps: unknown[] = []
    const read = readVisibleResourceAcl(
      {
        requireResourceView: async (_actor, type, asked) => {
          await Bun.sleep(1)
          steps.push(['view', type, asked.id])
          if (type === 'skill') throw new Error('skill-not-found')
        },
      } as Parameters<typeof readVisibleResourceAcl>[0],
      {
        getResourceAcl: async (_actor: unknown, type: unknown) => {
          steps.push(['read', type])
          return { type }
        },
      } as never,
    )
    expect((await read(actor, 'agent', row)) as unknown).toEqual({ type: 'agent' })
    await expect(read(actor, 'skill', row)).rejects.toThrow('skill-not-found')
    expect(steps).toEqual([
      ['view', 'agent', 'r-1'],
      ['read', 'agent'],
      ['view', 'skill', 'r-1'],
    ])
  })

  test('each type is answered by the context that owns its row', async () => {
    const asked: unknown[] = []
    const endpoints = (owner: string) =>
      ({
        getResourceAcl: async (_actor: unknown, type: string) => {
          asked.push([owner, 'read', type])
        },
        updateResourceAcl: async (...given: unknown[]) => {
          asked.push([owner, 'write', given[1], given[3], given[4]])
        },
      }) as never
    const joined = joinResourceAclEndpoints(endpoints('catalog'), {
      capability_template: endpoints('automation'),
      digital_employee: endpoints('employees'),
    } as never)
    const body = { visibility: 'public' } as never
    for (const type of ['agent', 'capability_template', 'digital_employee'] as const) {
      await joined.getResourceAcl(actor, type as never, row)
      await joined.updateResourceAcl(actor, type as never, row, body, { updatedAt: 5 })
    }
    const owners = {
      agent: 'catalog',
      capability_template: 'automation',
      digital_employee: 'employees',
    }
    expect(asked).toEqual(
      Object.entries(owners).flatMap(([type, owner]) => [
        [owner, 'read', type],
        [owner, 'write', type, body, { updatedAt: 5 }],
      ]),
    )
  })
})

test('a page is told how far the history goes and which version of its scope it sees; an unseen scope is version 0', async () => {
  const scope = createScopeCoverage({
    versions: async () => new Map([['workflow:1', 4]]),
    state: async () => null,
    backlog: async () => ({ lagMs: 12, failedUnits: 2 }),
  } as never)
  expect(await scope.versionOf('workflow:1')).toBe(4)
  expect(await scope.versionOf('workflow:2')).toBe(0)
  expect(await scope.coverage(1_000, 'workflow:1')).toMatchObject({ version: 4, complete: false })
  expect(await scope.coverage(1_000, 'workflow:2')).toMatchObject({ version: 0 })
})
