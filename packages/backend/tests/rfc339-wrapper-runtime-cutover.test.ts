import { readDaemonGraphSource } from './helpers/daemonGraphSource'
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { WRAPPER_NODE_KINDS, type WorkflowDefinition } from '@agent-workflow/shared'
import type { WrapperRunLedgerPort } from '../src/modules/task-execution/application/ports/wrapperRunLedger'
import type { WrapperStatusPublisherPort } from '../src/modules/task-execution/application/ports/wrapperStatusPublisher'
import {
  createExecutionScopeIndex,
  InvalidExecutionScopeError,
} from '../src/modules/task-execution/domain/executionScope'
import type { NodeStepOutcome } from '../src/modules/task-execution/domain/nodeExecution'
import {
  WrapperFolderGone,
  WrapperSupersededSignal,
  type OpenWrapperGeneration,
  type WrapperExecutionRequest,
  type WrapperPreparation,
  type WrapperStrategyMap,
} from '../src/modules/task-execution/domain/wrapperExecution'
import { WrapperRuntime } from '../src/modules/task-execution/engine/wrapper/wrapperRuntime'
import { neverHandsOver, openedRun } from './helpers/wrapperGeneration'

const ROOT = resolve(import.meta.dir, '..', '..', '..')
const read = (path: string): string =>
  /(?:^|\/)bootstrap\/daemonStart\.ts$/.test(path)
    ? readDaemonGraphSource()
    : readFileSync(resolve(ROOT, path), 'utf8')
const ok: NodeStepOutcome = { kind: 'ok', summary: '', message: '' }

function tsFilesUnder(relativeDirectory: string): string[] {
  const files: string[] = []
  const visit = (relative: string): void => {
    for (const entry of readdirSync(resolve(ROOT, relative), { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`
      if (entry.isDirectory()) visit(child)
      else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(child)
    }
  }
  visit(relativeDirectory)
  return files.sort()
}

function workflow(nodes: unknown[]): WorkflowDefinition {
  return { version: 1, inputs: [], nodes, edges: [] } as unknown as WorkflowDefinition
}

function loopRequest(): WrapperExecutionRequest<'wrapper-loop'> {
  return {
    node: { id: 'loop', kind: 'wrapper-loop' } as WrapperExecutionRequest<'wrapper-loop'>['node'],
    task: { taskId: 'task' },
    scope: {
      wrapperId: 'loop',
      kind: 'wrapper-loop',
      parentScopeId: null,
      directNodeIds: [],
      path: [{ wrapperId: 'loop', kind: 'wrapper-loop' }],
    },
    containerRunId: null,
    iteration: 0,
    execution: {},
  }
}

function strategies(calls: string[] = []): WrapperStrategyMap {
  return {
    'wrapper-git': {
      kind: 'wrapper-git',
      async prepare() {
        return {
          kind: 'ready',
          async execute() {
            calls.push('wrapper-git')
            return { rowStatus: 'done', outcome: ok }
          },
          handOver: neverHandsOver,
        }
      },
    },
    'wrapper-loop': {
      kind: 'wrapper-loop',
      async prepare() {
        return {
          kind: 'ready',
          async execute() {
            calls.push('wrapper-loop')
            return { rowStatus: 'done', outcome: ok }
          },
          handOver: neverHandsOver,
        }
      },
    },
    'wrapper-fanout': {
      kind: 'wrapper-fanout',
      async prepare() {
        return {
          kind: 'ready',
          async execute() {
            calls.push('wrapper-fanout')
            return { rowStatus: 'done', outcome: ok }
          },
          handOver: neverHandsOver,
        }
      },
    },
  }
}

function lifecycle(events: string[] = []): {
  readonly ledger: WrapperRunLedgerPort
  readonly publisher: WrapperStatusPublisherPort
} {
  return {
    ledger: {
      async openGeneration(kind) {
        events.push('open')
        return openedRun(kind, 'run')
      },
      async settle(_generation, value) {
        events.push(`settle:${value.rowStatus}`)
      },
    },
    publisher: {
      publish(receipt) {
        events.push(`publish:${receipt.status}`)
      },
    },
  }
}

function wrapperRuntime(value: WrapperStrategyMap, events: string[] = []): WrapperRuntime {
  const ports = lifecycle(events)
  return new WrapperRuntime(value, ports.ledger, ports.publisher)
}

describe('RFC-339 WrapperRuntime cutover', () => {
  test('closed registry is exactly the shared wrapper catalog and rejects every drift shape', async () => {
    expect([...WRAPPER_NODE_KINDS].sort()).toEqual([
      'wrapper-fanout',
      'wrapper-git',
      'wrapper-loop',
    ])
    const calls: string[] = []
    const events: string[] = []
    const runtime = wrapperRuntime(strategies(calls), events)
    await runtime.execute('wrapper-loop', loopRequest())
    expect(calls).toEqual(['wrapper-loop'])
    expect(events).toEqual(['open', 'publish:running', 'settle:done', 'publish:done'])

    const all = strategies()
    const { 'wrapper-loop': _missing, ...missing } = all
    expect(() => wrapperRuntime(missing as WrapperStrategyMap)).toThrow(
      'wrapper-runtime-registry-mismatch',
    )
    expect(() =>
      wrapperRuntime({ ...all, unexpected: all['wrapper-loop'] } as WrapperStrategyMap),
    ).toThrow('wrapper-runtime-registry-mismatch')
    expect(() =>
      wrapperRuntime({
        ...all,
        'wrapper-loop': all['wrapper-git'],
      } as unknown as WrapperStrategyMap),
    ).toThrow('wrapper-runtime-strategy-kind-mismatch')
  })

  test('preparation rejection creates no durable generation or status publication', async () => {
    const events: string[] = []
    const rejected: NodeStepOutcome = {
      kind: 'failed',
      summary: '',
      message: 'wrapper-preflight-rejected',
    }
    const values = strategies()
    const runtime = wrapperRuntime(
      {
        ...values,
        'wrapper-loop': {
          kind: 'wrapper-loop',
          async prepare() {
            events.push('prepare')
            return { kind: 'rejected', outcome: rejected }
          },
        },
      },
      events,
    )

    await expect(runtime.execute('wrapper-loop', loopRequest())).resolves.toEqual(rejected)
    expect(events).toEqual(['prepare'])
  })

  test('resume, park and superseded settlement keep the common phase ordering', async () => {
    const events: string[] = []
    const values = strategies()
    const parked = new WrapperRuntime(
      {
        ...values,
        'wrapper-loop': {
          kind: 'wrapper-loop',
          async prepare() {
            return {
              kind: 'ready',
              async execute() {
                events.push('execute')
                return { rowStatus: 'awaiting_human', outcome: ok }
              },
              handOver: neverHandsOver,
            }
          },
        },
      },
      {
        async openGeneration(kind) {
          events.push('open:resumed-running')
          return openedRun(kind, 'run', { resumed: true, enteredRunning: false })
        },
        async settle(_generation, value) {
          events.push(`settle:${value.rowStatus}`)
        },
      },
      {
        publish(receipt) {
          events.push(`publish:${receipt.status}`)
        },
      },
    )
    await expect(parked.execute('wrapper-loop', loopRequest())).resolves.toEqual(ok)
    expect(events).toEqual([
      'open:resumed-running',
      'execute',
      'settle:awaiting_human',
      'publish:awaiting_human',
    ])

    events.length = 0
    const superseded: NodeStepOutcome = {
      kind: 'canceled',
      summary: '',
      message: 'wrapper-superseded-canceled',
    }
    const runtime = new WrapperRuntime(
      strategies(events),
      {
        async openGeneration(kind) {
          events.push('open')
          return openedRun(kind, 'run')
        },
        async settle() {
          events.push('settle:superseded')
          throw new WrapperSupersededSignal(superseded)
        },
      },
      {
        publish(receipt) {
          events.push(`publish:${receipt.status}`)
        },
      },
    )
    await expect(runtime.execute('wrapper-loop', loopRequest())).resolves.toEqual(superseded)
    expect(events).toEqual(['open', 'publish:running', 'wrapper-loop', 'settle:superseded'])
  })

  // RFC-751: a wrapper brings back what it has before a node in front of it runs again. It is written down like any other
  // end of its work, so whatever stops the service in between leaves a run that the task takes up.
  describe('bringing back what a run has', () => {
    const broken = new Error('the disk is full')
    /** Plays one start; each entry of `opened` is one opening of the ledger, in this order. */
    const start = async (
      opened: readonly Partial<OpenWrapperGeneration<'wrapper-loop'>>[],
      work: Pick<
        Extract<WrapperPreparation<'wrapper-loop'>, { kind: 'ready' }>,
        'execute' | 'handOver'
      >,
      handOver?: true,
    ) => {
      const events: string[] = []
      const rest = [...opened]
      const { ledger, publisher } = lifecycle(events)
      const told =
        (what: string, does: typeof work.execute): typeof work.execute =>
        async (generation) => {
          events.push(`${what} ${generation.runId}`)
          return does(generation)
        }
      const runtime = new WrapperRuntime(
        {
          ...strategies(),
          'wrapper-loop': {
            kind: 'wrapper-loop',
            prepare: async () => ({
              kind: 'ready',
              execute: told('drives', work.execute),
              handOver: told('brings back', work.handOver),
            }),
          },
        },
        {
          ...ledger,
          openGeneration: async (kind) => openedRun(kind, 'r1', rest.shift() as object),
        },
        publisher,
      )
      const outcome = await runtime
        .execute('wrapper-loop', { ...loopRequest(), handOver })
        .catch((error: unknown) => error)
      return { events: events.filter((event) => !event.startsWith('publish')), outcome }
    }
    const done = async () => ({ rowStatus: 'done', outcome: ok }) as const
    const aside = async () => ({ rowStatus: 'pending', outcome: ok }) as const

    test('that is all that it is started for: it does not go on by itself', async () => {
      expect(await start([{ resumed: true }], { execute: done, handOver: aside }, true)).toEqual({
        events: ['brings back r1', 'settle:pending'],
        outcome: ok,
      })
    })

    test('a conflict in it waits for a person', async () => {
      const waits = async () => ({ rowStatus: 'awaiting_human', outcome: ok }) as const
      expect(await start([{ resumed: true }], { execute: done, handOver: waits }, true)).toEqual({
        events: ['brings back r1', 'settle:awaiting_human'],
        outcome: ok,
      })
    })

    test.each<[string, true | undefined]>([
      ['it is driven', undefined],
      ['it brings back what it has', true],
    ])('an error while %s leaves the run open, and is told to the task', async (_, handOver) => {
      const breaks = () => Promise.reject(broken)
      const { events, outcome } = await start([{}], { execute: breaks, handOver: breaks }, handOver)
      expect(events.slice(1)).toEqual(['settle:interrupted'])
      expect(outcome).toBe(broken)
    })

    // The hourly clean-up takes the folders of ended tasks.
    test('its folder is gone: it starts anew, or has nothing to bring back', async () => {
      const gone = () => Promise.reject(new WrapperFolderGone('r1'))
      const first = async (generation: OpenWrapperGeneration<'wrapper-loop'>) =>
        generation.resumed ? gone() : done()
      expect(
        await start([{ resumed: true }, { runId: 'r2' }], { execute: first, handOver: gone }),
      ).toEqual({
        events: ['drives r1', 'settle:interrupted', 'drives r2', 'settle:done'],
        outcome: ok,
      })
      expect(
        await start([{ resumed: true }], { execute: first, handOver: gone }, true),
      ).toMatchObject({
        events: ['brings back r1', 'settle:interrupted'],
        outcome: { kind: 'ok' },
      })
    })
  })

  test('scope index owns direct membership and outer-to-inner paths', () => {
    const index = createExecutionScopeIndex(
      workflow([
        { id: 'outer', kind: 'wrapper-loop', nodeIds: ['inner', 'leaf-a'] },
        { id: 'inner', kind: 'wrapper-git', nodeIds: ['leaf-b'] },
        { id: 'leaf-a', kind: 'input' },
        { id: 'leaf-b', kind: 'output' },
        { id: 'root', kind: 'input' },
      ]),
    )
    expect([...index.rootNodeIds]).toEqual(['outer', 'root'])
    expect(index.wrapper('outer', 'wrapper-loop').directNodeIds).toEqual(['inner', 'leaf-a'])
    expect(index.wrapper('inner', 'wrapper-git').directNodeIds).toEqual(['leaf-b'])
    expect(index.wrapper('inner', 'wrapper-git').path).toEqual([
      { wrapperId: 'outer', kind: 'wrapper-loop' },
      { wrapperId: 'inner', kind: 'wrapper-git' },
    ])
    expect(index.parentOf.get('leaf-b')).toBe('inner')
    expect(Object.isFrozen(index)).toBe(true)
    expect(Object.isFrozen(index.wrapper('outer', 'wrapper-loop'))).toBe(true)
    expect(Object.isFrozen(index.wrapper('outer', 'wrapper-loop').directNodeIds)).toBe(true)
    expect(Object.isFrozen(index.wrapper('inner', 'wrapper-git').path)).toBe(true)
    expect(Object.isFrozen(index.wrapper('inner', 'wrapper-git').path[0])).toBe(true)
    expect('set' in index.parentOf).toBe(false)
    expect('add' in index.rootNodeIds).toBe(false)

    // RFC-395 II-a A3/A7: these exact query fields are run filters, not wrapper membership.
    const selectionFilters: Record<string, readonly [RegExp, number]> = {
      'packages/backend/src/modules/task-execution/infrastructure/nodeRunQueries.ts': [
        /\binput\.nodeIds\b/g,
        4,
      ],
    }
    const rawMembershipReaders = tsFilesUnder('packages/backend/src/modules/task-execution').filter(
      (file) => {
        if (file === 'packages/backend/src/modules/task-execution/domain/executionScope.ts')
          return false
        // Frozen conversion reconstructs historical containment; runtime queries only filter node IDs.
        if (
          file.includes('/infrastructure/migration/') ||
          file.endsWith('/domain/runSelection/legacyIdentity.ts')
        )
          return false
        let source = read(file).replace(/\bfamily\.nodeIds\b/g, '')
        const queryField = selectionFilters[file]
        if (queryField !== undefined) {
          const [field, count] = queryField
          expect(source.match(field)).toHaveLength(count)
          source = source.replace(field, '')
        }
        return source.includes('.nodeIds')
      },
    )
    expect(rawMembershipReaders).toEqual([])

    const runtimeFanoutSources = [
      read('packages/backend/src/modules/task-execution/domain/fanoutScope.ts'),
      read('packages/backend/src/modules/task-execution/engine/wrapper/fanoutStrategy.ts'),
    ].join('\n')
    expect(runtimeFanoutSources).toContain('findFanoutAggregatorInScope(')
    expect(runtimeFanoutSources).toContain('deriveWrapperFanoutOutputsInScope(')
    expect(runtimeFanoutSources).not.toMatch(/\bfindFanoutAggregator\(/)
    expect(runtimeFanoutSources).not.toMatch(/\bderiveWrapperFanoutOutputs\(/)
  })

  test('scope index rejects duplicate, multi-parent, missing and cyclic containment', () => {
    const invalid = [
      workflow([
        { id: 'w', kind: 'wrapper-loop', nodeIds: ['n', 'n'] },
        { id: 'n', kind: 'input' },
      ]),
      workflow([
        { id: 'a', kind: 'wrapper-loop', nodeIds: ['n'] },
        { id: 'b', kind: 'wrapper-git', nodeIds: ['n'] },
        { id: 'n', kind: 'input' },
      ]),
      workflow([{ id: 'w', kind: 'wrapper-loop', nodeIds: ['missing'] }]),
      workflow([
        { id: 'a', kind: 'wrapper-loop', nodeIds: ['b'] },
        { id: 'b', kind: 'wrapper-git', nodeIds: ['a'] },
      ]),
    ]
    for (const definition of invalid) {
      expect(() => createExecutionScopeIndex(definition)).toThrow(InvalidExecutionScopeError)
    }
  })

  test('legacy scheduler bridges and owners are extinct', () => {
    const nodeExecution = read(
      'packages/backend/src/modules/task-execution/composition/nodeExecution.ts',
    )
    const taskEngine = read(
      'packages/backend/src/modules/task-execution/composition/taskEngineApplication.ts',
    )
    const wrapperComposition = read(
      'packages/backend/src/modules/task-execution/composition/wrapperRuntime.ts',
    )
    expect(nodeExecution).not.toContain('composeWrapperRuntime')
    expect(nodeExecution).toContain('wrapperRuntimeFactory(state)')
    expect(wrapperComposition).toContain('new WrapperRuntime')
    expect(taskEngine).not.toMatch(/replay(?:PendingMerges|ConflictHumanResolutions).*scheduler/)
    expect(taskEngine).not.toContain('composeExecutionMergeRecovery')
    expect(taskEngine).toContain('runtimeComponents.mergeRecoveryFactory(state, log)')
    expect(taskEngine).toContain('recoverBeforeScope()')
  })

  test('bootstrap is the only runtime composer and every continuation caller receives a public driver', () => {
    const server = read('packages/backend/src/bootstrap/httpRoutes.ts')
    const http = read('packages/backend/src/bootstrap/daemonHttpComposition.ts')
    const cli = read('packages/backend/src/bootstrap/daemonStart.ts')
    const runtime = read(
      'packages/backend/src/modules/task-execution/composition/runtimeAssembly.ts',
    )
    expect(cli.match(/composeDaemonTaskExecutionModules\(/g)).toHaveLength(1)
    expect(server).not.toContain('composeTaskExecutionRuntime(')
    expect(cli).toContain('const taskExecutionProvider = taskExecutionModules')
    expect(cli).not.toContain('composeTaskExecutionRuntime(')
    expect(runtime.match(/export function composeTaskExecutionRuntime\(/g)).toHaveLength(1)
    expect(runtime).toContain('wrapperRuntimeFactory: composeWrapperRuntime')
    expect(runtime).toContain('mergeRecoveryFactory: composeExecutionMergeRecovery')
    expect(
      existsSync(resolve(ROOT, 'packages/backend/src/modules/task-execution/public/topology.ts')),
    ).toBe(false)
    expect(http).toContain('@/bootstrap/daemonModules/taskExecution')

    const callers = [
      // RFC-589: the agent and workgroup bindings moved into resource-catalog, their launch endpoints into task-execution.
      'packages/backend/src/modules/resource-catalog/inbound/http/agentRoutes.ts',
      'packages/backend/src/modules/task-execution/inbound/http/agentTaskLaunchRoutes.ts',
      'packages/backend/src/modules/collaboration/inbound/http/clarifyRoutes.ts',
      'packages/backend/src/modules/development-automation/inbound/http/developmentMissionRoutes.ts',
      'packages/backend/src/modules/knowledge-evolution/inbound/http/fusionRoutes.ts',
      'packages/backend/src/modules/collaboration/inbound/http/reviewRoutes.ts',
      'packages/backend/src/modules/integration/inbound/http/scheduledTaskRoutes.ts',
      'packages/backend/src/modules/collaboration/inbound/http/taskQuestionRoutes.ts',
      'packages/backend/src/modules/task-execution/inbound/http/taskRoutes.ts',
      // RFC-678: the room's binding moved into task-execution with the room.
      'packages/backend/src/modules/task-execution/inbound/http/workgroupTaskRoutes.ts',
      'packages/backend/src/modules/resource-catalog/inbound/http/workgroupRoutes.ts',
      'packages/backend/src/modules/task-execution/inbound/http/workgroupTaskLaunchRoutes.ts',
      'packages/backend/src/modules/integration/application/webhookDispatch.ts',
    ]
    for (const path of callers) {
      const source = read(path)
      expect(source, path).not.toContain('createLegacyTaskExecutionTopology')
    }
    expect(http).toContain('export interface ProviderAppOwnerInput<P extends DatabaseProvider>')
    expect(http).toContain('taskExecution: DaemonTaskExecutionModules<P>')
    expect(server).toContain('export interface ComposedAppDeps<')
    expect(cli).toContain('const http = composeProviderAppComposition({')
    expect(server).toContain('export function mountApiRoutes(')
    expect(server).toContain('deps: ComposedAppDeps')
    expect(http).toContain('const identityAccess = core.identityAccess')
    expect(http).toContain('taskLaunch: taskExecutionProvider.routeLaunch.agent')
    expect(http).toContain('taskLaunch: taskExecutionProvider.routeLaunch.workgroup')
    expect(http).toContain('taskExecutionReadModels: taskExecutionProvider.readModels')
    const bundle = read('packages/backend/src/bootstrap/daemonModules/taskExecution.ts')
    expect(bundle).toContain('schedulerDriver: input.testSeams?.schedulerDriver,')
    expect(cli).toContain('taskExecution: taskExecutionModules')

    const mcpServer = read('packages/backend/src/platform/mcp/server.ts')
    expect(mcpServer).toContain('export interface McpTransportDeps')
    expect(mcpServer).not.toContain("from '@/bootstrap/")

    // RFC-452: services/runLiveness.ts moved into task-execution application/recovery; RFC-453: the structural diff
    // service moved into workspace-insight, which still reaches task-execution through the public entrypoints only.
    for (const path of [
      'packages/backend/src/modules/workspace-insight/application/structuralDiff/taskStructuralDiff.ts',
    ]) {
      const source = read(path)
      expect(source, path).toContain('@/modules/task-execution/public/')
      expect(source, path).not.toMatch(
        /@\/modules\/task-execution\/(?:domain|application|engine|infrastructure|composition)\//,
      )
    }

    const publicTypes = read('packages/backend/src/modules/task-execution/public/types.ts')
    // RFC-412: the execution state type moved into task-execution composition.
    const taskMechanicsState = read(
      'packages/backend/src/modules/task-execution/composition/taskMechanicsState.ts',
    )
    // RFC-480: no other context named the wrapper-scope projection, so it left public/types; the execution state names
    // the read model its consumer (the wrapper-delegating node executors) owns. Neither carries the scope index or maps.
    expect(publicTypes).not.toContain('WrapperExecutionScopeReadModel')
    expect(publicTypes).not.toContain('ExecutionScopeIndex')
    expect(publicTypes).not.toContain('ReadonlyMap')
    expect(publicTypes).not.toContain('ReadonlySet')
    const wrapperExecutors = read(
      'packages/backend/src/modules/task-execution/engine/node/wrapperDelegatingNodeExecutors.ts',
    )
    expect(wrapperExecutors).toContain('export interface WrapperScopeReadModel {')
    expect(wrapperExecutors).not.toContain('ExecutionScopeIndex')
    expect(taskMechanicsState).toContain('readonly wrapperScopes: WrapperScopeReadModel')
    expect(taskMechanicsState).not.toContain('readonly scopeIndex:')

    const productionSources = tsFilesUnder('packages/backend/src')
    const containing = (needle: string): string[] =>
      productionSources.filter(
        (path) => !path.includes('/infrastructure/migration/') && read(path).includes(needle),
      )
    expect(containing('composeTaskExecutionRuntime(')).toEqual([
      'packages/backend/src/modules/task-execution/composition/providerRuntime.ts',
      'packages/backend/src/modules/task-execution/composition/runtimeAssembly.ts',
    ])
    expect(containing('composeWrapperRuntime')).toEqual([
      'packages/backend/src/modules/task-execution/composition/runtimeAssembly.ts',
      'packages/backend/src/modules/task-execution/composition/taskExecutionRuntimeParticipants.ts',
      'packages/backend/src/modules/task-execution/composition/wrapperRuntime.ts',
    ])
    // RFC-413: the binding moved with the recovery's ports into composition/isolationMechanicsBinding.ts.
    expect(containing('composeExecutionMergeRecovery')).toEqual([
      'packages/backend/src/modules/task-execution/composition/isolationMechanicsBinding.ts',
      'packages/backend/src/modules/task-execution/composition/runtimeAssembly.ts',
      'packages/backend/src/modules/task-execution/composition/taskExecutionRuntimeParticipants.ts',
    ])
    // RFC-408: the task control plane builds the scope index in engine/task/runTask.ts.
    expect(containing('createExecutionScopeIndex(')).toEqual([
      'packages/backend/src/modules/task-execution/domain/executionScope.ts',
      'packages/backend/src/modules/task-execution/engine/task/runTask.ts',
    ])
    expect(containing('createLegacyTaskExecutionTopology')).toEqual([])
  })

  test('recovery order and immutable wrapper membership stay single-owner', () => {
    // RFC-413: the pre-drive recovery is engine/kernel/mergeRecovery.ts; the top frame's merges (RFC-370's
    // completeFrameMerges, formerly replayPendingMerges) complete once every superseded row is out of the way, those
    // a person has resolved after the interrupted ones (in the same function since 2026-12, for every frame).
    const recovery = read(
      'packages/backend/src/modules/task-execution/engine/kernel/mergeRecovery.ts',
    )
    const taskEnginePorts = read(
      'packages/backend/src/modules/task-execution/application/ports/taskEngine.ts',
    )
    const topFrameMerges = recovery.indexOf(
      'await completeFrameMerges(ports, { containerRunId: null, iteration: 0 }, log)',
    )
    expect(topFrameMerges).toBeGreaterThan(-1)
    const superseded = recovery.indexOf("await abandonSupersededRuns(ports, 'conflict-human', log)")
    expect(superseded).toBeGreaterThan(-1)
    expect(superseded).toBeLessThan(topFrameMerges)
    const resolved = recovery.indexOf('await completeResolvedConflict(')
    expect(resolved).toBeGreaterThan(recovery.indexOf('await complete(ports, scope'))
    expect(resolved).toBeLessThan(topFrameMerges)
    expect(taskEnginePorts).not.toContain('TaskPreDriveReplayPort')
    expect(taskEnginePorts).not.toContain('TaskReplayRequest')
    expect(taskEnginePorts).not.toContain('replayPendingMerges')
    expect(taskEnginePorts).not.toContain('replayConflictHumanResolutions')
    const mechanics = read(
      'packages/backend/src/modules/task-execution/composition/wrapperMechanics.ts',
    )
    // RFC-413: the wrapper merge-back moved into engine/kernel/wrapperIsolation.ts.
    const wrapperIsolation = read(
      'packages/backend/src/modules/task-execution/engine/kernel/wrapperIsolation.ts',
    )
    const mergeHelperAt = wrapperIsolation.indexOf('export async function mergeBackWrapperIso(')
    expect(mergeHelperAt).toBeGreaterThan(-1)
    const mergeHelper = wrapperIsolation.slice(mergeHelperAt)
    expect(mergeHelper).toContain("event: { kind: 'park-conflict-human', via: 'live' }")
    expect(mergeHelper).not.toContain('transitionNodeRunStatus(')
    expect(mergeHelper).not.toContain('broadcastNodeStatus(')
    const strategies = ['loopStrategy.ts', 'gitStrategy.ts', 'fanoutStrategy.ts']
      .map((file) => read(`packages/backend/src/modules/task-execution/engine/wrapper/${file}`))
      .join('\n')
    expect(
      strategies.match(/(?:request\.)?scope\.directNodeIds/g)?.length ?? 0,
    ).toBeGreaterThanOrEqual(3)
    expect(mechanics).not.toContain("pickStringArray(node, 'nodeIds')")
    expect(strategies).not.toContain("pickStringArray(node, 'nodeIds')")
  })

  test('each strategy owns its business differences rather than forwarding to a generic shell', () => {
    const strategyMarkers = {
      'loopStrategy.ts': [
        'evaluateExitCondition(',
        // RFC-354 (schema v6): returns are the loop's `wrapper-output` edges.
        'wrapperOutputBindings(this.data.definition, node.id)',
        'this.scopeDriver.drive(',
        // RFC-751: what comes of the merge is one rule for both wrappers (strategySupport.ts).
        'mergeWrapper(this.workspace, {',
      ],
      'gitStrategy.ts': [
        'mergeWrapper(this.workspace, {',
        // RFC-751: its progress as it holds, that is with what has come out of its folder (domain/wrapperProgress.ts).
        'progressOf(',
        'this.workspace.captureGitEntry(',
        'this.workspace.changedFiles(',
        "portName: 'git_diff'",
      ],
      'fanoutStrategy.ts': [
        'estimateShardTotal(',
        'computeShardScope(',
        'this.attempts.dispatchShard(',
        'this.attempts.dispatchAggregator(',
      ],
    } as const
    for (const [file, markers] of Object.entries(strategyMarkers)) {
      const source = read(`packages/backend/src/modules/task-execution/engine/wrapper/${file}`)
      expect(source.split('\n').length, file).toBeGreaterThan(150)
      expect(source, file).toContain('private async executePrepared(')
      for (const marker of markers) expect(source, `${file}:${marker}`).toContain(marker)
    }
    expect(
      existsSync(
        resolve(
          ROOT,
          'packages/backend/src/modules/task-execution/engine/wrapper/wrapperStrategy.ts',
        ),
      ),
    ).toBe(false)
  })

  test('all six purpose-specific wrapper ports are explicit and wired without a capability bag', () => {
    const portFiles = [
      ['wrapperRunLedger.ts', 'WrapperRunLedgerPort'],
      ['wrapperScopeDriver.ts', 'WrapperScopeDriverPort'],
      ['wrapperWorkspace.ts', 'WrapperWorkspacePort'],
      ['wrapperData.ts', 'WrapperDataPort'],
      ['fanoutAttempt.ts', 'FanoutAttemptPort'],
      ['wrapperStatusPublisher.ts', 'WrapperStatusPublisherPort'],
    ] as const
    for (const [file, symbol] of portFiles) {
      const source = read(`packages/backend/src/modules/task-execution/application/ports/${file}`)
      expect(source, file).toContain(`export interface ${symbol}`)
      expect(source, file).not.toMatch(/\b(?:DbClient|SchedulerState|LegacyTaskMechanicsState)\b/)
    }
    const mechanics = read(
      'packages/backend/src/modules/task-execution/composition/wrapperMechanics.ts',
    )
    for (const symbol of [
      'WrapperScopeDriverPort',
      'WrapperWorkspacePort',
      'WrapperDataPort',
      'FanoutAttemptPort',
    ]) {
      expect(mechanics, symbol).toContain(symbol)
    }
    const runtime = read(
      'packages/backend/src/modules/task-execution/engine/wrapper/wrapperRuntime.ts',
    )
    expect(runtime).toContain('WrapperRunLedgerPort')
    expect(runtime).toContain('WrapperStatusPublisherPort')
    expect(runtime).not.toMatch(/Record<string,\s*unknown>/)
    expect(
      existsSync(
        resolve(
          ROOT,
          'packages/backend/src/modules/task-execution/engine/wrapper/wrapperStrategy.ts',
        ),
      ),
    ).toBe(false)
  })

  test('wrapper engine and domain stay free of infrastructure bags', () => {
    const paths = [
      'packages/backend/src/modules/task-execution/domain/wrapperExecution.ts',
      'packages/backend/src/modules/task-execution/domain/executionScope.ts',
      ...readdirSync(resolve(ROOT, 'packages/backend/src/modules/task-execution/engine/wrapper'))
        .filter((name) => name.endsWith('.ts'))
        .map((name) => `packages/backend/src/modules/task-execution/engine/wrapper/${name}`),
    ]
    for (const path of paths) {
      const source = read(path)
      expect(source, path).not.toMatch(
        /\b(?:DbClient|AppDeps|LegacyTaskMechanicsState)\b|from ['"]hono['"]|@\/platform\/websocket\//,
      )
    }
  })
})
