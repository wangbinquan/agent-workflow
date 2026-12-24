// RFC-737: rules of intent and of collaboration that used to stand between the wires of their compositions.
import { describe, expect, test } from 'bun:test'
import { roundDetailWithFollowup } from '@/modules/collaboration/application/clarifyFollowup'
import { supersededPreparationInspector } from '@/modules/collaboration/application/recoverHumanGateOperations'
import {
  createIntentDumpAuxiliaryQueries,
  createIntentTurnRuntimeResolver,
} from '@/modules/intent/application/auxiliaryQueries'
import { reportFailedResumption } from '@/modules/intent/application/queuedResumption'

describe('the runtime of an intent turn', () => {
  const persistence = (asked: string[] = []) =>
    ({
      resolveIntentRuntime: async (name: string) => {
        asked.push(name)
        return { name, protocol: name === 'cc' ? 'claude-code' : 'opencode', binaryPath: '/b' }
      },
      listIntentRuntimeInventory: async () => ['inventory'],
      loadIntentAgentPortNames: async (ids: readonly string[]) => ids.map((id) => `ports of ${id}`),
    }) as never

  test("the turn's own runtime, else the configured default, else opencode; its agents fall back to the default", async () => {
    const asked: string[] = []
    const resolver = createIntentTurnRuntimeResolver(persistence(asked), (runtime) => runtime.name)
    const resolve = async (config: object) => await resolver.resolve(config as never)
    expect(await resolve({ runtimeName: 'cc', defaultRuntime: 'oc' })).toEqual({
      runtime: 'cc',
      effectiveDefaultRuntime: { name: 'oc', protocol: 'opencode' },
    })
    expect(await resolve({ runtimeName: null, defaultRuntime: 'cc' })).toEqual({
      runtime: 'cc',
      effectiveDefaultRuntime: { name: 'cc', protocol: 'claude-code' },
    })
    expect(await resolve({})).toEqual({
      runtime: 'opencode',
      effectiveDefaultRuntime: { name: 'opencode', protocol: 'opencode' },
    })
    expect(asked).toEqual(['cc', 'oc', 'cc', 'cc', 'opencode', 'opencode'])
  })

  test('the dump names the default runtime of the moment it is written', async () => {
    const configured: { defaultRuntime?: string } = {}
    const platformInventory = { name: 'inventory of the platform' } as never
    const dump = createIntentDumpAuxiliaryQueries({
      persistence: persistence(),
      configuration: { read: () => ({ ...configured }) as never },
      platformInventory,
    })
    expect(await dump.runtimeInventory.resolveDefault()).toEqual({
      name: 'opencode',
      protocol: 'opencode',
    })
    configured.defaultRuntime = 'cc'
    expect(await dump.runtimeInventory.resolveDefault()).toEqual({
      name: 'cc',
      protocol: 'claude-code',
    })
    expect((await dump.runtimeInventory.list()) as unknown).toEqual(['inventory'])
    expect((await dump.loadAgentPorts(['a'])) as unknown).toEqual(['ports of a'])
    expect(dump.platformInventory).toBe(platformInventory)
  })
})

test('a round of queued sessions that failed is told, not raised', async () => {
  const warned: unknown[] = []
  const report = reportFailedResumption({ warn: (...given) => void warned.push(given) })
  await report(new Error('no runtime'))
  await report('odd')
  expect(warned).toEqual([
    ['queued intent working-set admission failed', { error: 'no runtime' }],
    ['queued intent working-set admission failed', { error: 'odd' }],
  ])
})

test('a round shows its follow-up generation while there is one, and has no such field otherwise', async () => {
  const round = { id: 'round-1', questions: [] }
  const status = { requestId: 'request-1', state: 'running' }
  const detail = roundDetailWithFollowup(async (id) => ({ ...round, asked: id }) as never, {
    status: (id) => (id === 'asking' ? (status as never) : undefined),
  })
  expect((await detail('asking')) as unknown).toEqual({
    ...round,
    asked: 'asking',
    followup: status,
  })
  expect(Object.hasOwn(await detail('quiet'), 'followup')).toBe(false)
})

test('only a committed successor makes the preparation of a gate stale', async () => {
  const asked: unknown[] = []
  const inspect = (latest: number) =>
    supersededPreparationInspector({
      latestGateRevision: async (gate: unknown) => {
        asked.push(gate)
        return latest
      },
    } as never).inspectPreparedOperation({
      gateKind: 'review',
      gateRef: 'gate-1',
      expectedGateRevision: 4,
      createdAt: 0,
    } as never)
  expect(await inspect(5)).toBe('cleanup-stale')
  expect(await inspect(4)).toBe('retain-for-owner-retry')
  expect(await inspect(3)).toBe('retain-for-owner-retry')
  expect(asked[0]).toEqual({ gateKind: 'review', gateRef: 'gate-1' })
})
