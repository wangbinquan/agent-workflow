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
  WrapperSupersededSignal,
  type WrapperExecutionRequest,
  type WrapperStrategyMap,
} from '../src/modules/task-execution/domain/wrapperExecution'
import { WrapperRuntime } from '../src/modules/task-execution/engine/wrapper/wrapperRuntime'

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
        return {
          kind,
          runId: 'run',
          resumed: false,
          enteredRunning: true,
          previous: null,
        }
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
            }
          },
        },
      },
      {
        async openGeneration(kind) {
          events.push('open:resumed-running')
          return {
            kind,
            runId: 'run',
            resumed: true,
            enteredRunning: false,
            previous: null,
          }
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
          return {
            kind,
            runId: 'run',
            resumed: false,
            enteredRunning: true,
            previous: null,
          }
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
    expect(index.pathOf('leaf-b')).toEqual([
      { wrapperId: 'outer', kind: 'wrapper-loop' },
      { wrapperId: 'inner', kind: 'wrapper-git' },
    ])
    expect(index.scopeOf('leaf-b')).toBe('inner')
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
    // RFC-412: services/scheduler.ts is deleted.
    expect(() => read('packages/backend/src/services/scheduler.ts')).toThrow()
    const scheduler = ''
    const nodeExecution = read(
      'packages/backend/src/modules/task-execution/composition/nodeExecution.ts',
    )
    const taskEngine = read(
      'packages/backend/src/modules/task-execution/composition/taskEngineApplication.ts',
    )
    const wrapperComposition = read(
      'packages/backend/src/modules/task-execution/composition/wrapperRuntime.ts',
    )
    const startDeps = read('packages/backend/tests/helpers/startTaskDeps.ts')
    const legacySymbols = [
      'dispatchFanoutAggregator',
      'dispatchFanoutShard',
      'replayConflictHumanResolutions',
      'replayPendingMerges',
      'runGitWrapperNode',
      'runLoopWrapperNode',
      'runWrapperFanoutNode',
      'runWrapperGitNode',
      'runWrapperLoopNode',
      'runWrapperNode',
    ]
    for (const symbol of legacySymbols) expect(scheduler).not.toContain(symbol)
    expect(scheduler).not.toContain('@/modules/task-execution/composition/nodeMechanics')
    expect(scheduler).not.toMatch(
      /@\/modules\/task-execution\/(?:application|domain|engine|infrastructure|composition)\//,
    )
    expect(nodeExecution).not.toContain('@/services/scheduler')
    expect(nodeExecution).not.toContain('composeWrapperRuntime')
    expect(nodeExecution).toContain('wrapperRuntimeFactory(state)')
    expect(wrapperComposition).toContain('new WrapperRuntime')
    expect(taskEngine).not.toMatch(/replay(?:PendingMerges|ConflictHumanResolutions).*scheduler/)
    expect(taskEngine).not.toContain('composeExecutionMergeRecovery')
    expect(taskEngine).toContain('runtimeComponents.mergeRecoveryFactory(state, log)')
    expect(taskEngine).toContain('recoverBeforeScope()')
    expect(startDeps).not.toContain('createLegacyTaskExecutionTopology')
    expect(startDeps).not.toContain('taskEngineApplication')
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
    expect(cli).not.toContain('@/modules/task-execution/public/topology')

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
      'packages/backend/tests/helpers/startTaskDeps.ts',
      'packages/backend/src/modules/integration/application/webhookDispatch.ts',
    ]
    for (const path of callers) {
      const source = read(path)
      expect(source, path).not.toContain(
        '@/modules/task-execution/composition/taskExecutionRuntime',
      )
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
    expect(existsSync(resolve(ROOT, 'packages/backend/src/mcp/dispatch.ts'))).toBe(false)
    expect(mcpServer).toContain('export interface McpTransportDeps')
    expect(mcpServer).not.toContain("from '@/bootstrap/")

    // RFC-409: services/dispatchFrontier.ts left services/ for task-execution engine/scope and domain.
    expect(existsSync(resolve(ROOT, 'packages/backend/src/services/dispatchFrontier.ts'))).toBe(
      false,
    )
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
      'packages/backend/src/modules/task-execution/composition/wrapperRuntime.ts',
      'packages/backend/src/modules/task-execution/infrastructure/taskExecutionRuntimeParticipants.ts',
    ])
    // RFC-413: the binding moved with the recovery's ports into composition/isolationMechanicsBinding.ts.
    expect(containing('composeExecutionMergeRecovery')).toEqual([
      'packages/backend/src/modules/task-execution/composition/isolationMechanicsBinding.ts',
      'packages/backend/src/modules/task-execution/composition/runtimeAssembly.ts',
      'packages/backend/src/modules/task-execution/infrastructure/taskExecutionRuntimeParticipants.ts',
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
    // completeFrameMerges, formerly replayPendingMerges) still complete before the human-conflict replay.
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
    expect(topFrameMerges).toBeLessThan(
      recovery.indexOf('await replayConflictHumanResolutions(ports, log)'),
    )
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
        'this.workspace.merge(',
      ],
      'gitStrategy.ts': [
        'decodeWrapperProgress(',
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
        /@\/services\/scheduler|@\/db\/schema|\b(?:DbClient|AppDeps|LegacyTaskMechanicsState)\b|from ['"]hono['"]|@\/ws\/|@\/platform\/websocket\//,
      )
    }
    expect(existsSync(resolve(ROOT, 'packages/backend/src/services/wrapperProgress.ts'))).toBe(
      false,
    )
    expect(existsSync(resolve(ROOT, 'packages/backend/src/services/fanout.ts'))).toBe(false)
  })
})
