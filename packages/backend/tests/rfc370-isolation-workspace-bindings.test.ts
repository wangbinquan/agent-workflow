import { bindIsolationCleanup } from '@/modules/task-execution/infrastructure/executionKernelBinding'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-370: selected scopes must reach real Task receipts, wrappers and replay.
// The logical transport has no files; runtime execution is outside this A4 fixture.
import {
  type NodeRunFixtureSpec,
  nodeRunFixture,
  nodeRunOutputFixture,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { sha256Hex } from '@/platform/contracts/hash'
import {
  createProviderTaskExecutionModule,
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import {
  createTaskExecutionContext,
  runWithTaskExecutionContext,
} from '@/modules/task-execution/application/taskExecutionContext'
import { canonicalJson } from '@/modules/task-execution/domain/executionIntent'
import { createLocalEffectAttemptObserver } from '@/modules/task-execution/application/localEffectObserver'
import type { TaskMechanicsState } from '@/modules/task-execution/composition/taskMechanicsState'
import { createAgentNodeExecutionPorts } from '@/modules/task-execution/composition/agentNodeExecution'
import { runWorkgroupHost } from '@/modules/task-execution/engine/node/agent-single/runWorkgroupHost'
import { isolatedRunBinding } from '@/modules/task-execution/composition/executionMechanismBindings'
import { createWrapperMechanicsPorts } from '@/modules/task-execution/composition/wrapperMechanics'
// RFC-413: the merge recovery moved into engine/kernel/mergeRecovery.ts on the isolation mechanics ports; the
// composition binding builds the ports over a frame's execution state.
import { completeFrameMerges as completeFrameMergesOnPorts } from '@/modules/task-execution/engine/kernel/mergeRecovery'
import {
  composeExecutionMergeRecovery,
  createIsolationMechanicsPorts,
} from '@/modules/task-execution/composition/isolationMechanicsBinding'
const completeFrameMerges = (
  state: Parameters<typeof createIsolationMechanicsPorts>[0],
  ...rest: Parameters<typeof completeFrameMergesOnPorts> extends [unknown, ...infer R] ? R : never
) => completeFrameMergesOnPorts(createIsolationMechanicsPorts(state), ...rest)
import {
  createIsoUnderLock,
  persistIsoBase,
} from '@/modules/task-execution/engine/kernel/isolation'
import { takeOverNodeIso } from '@/modules/task-execution/engine/kernel/isolationTakeover'
import { mergeBackAndSettle } from '@/modules/task-execution/engine/kernel/merge'
import { discardNodeIso } from '@/modules/task-execution/engine/kernel/isolationCleanup'
import {
  workspaceRecord,
  snapshotIsolatedWorkspace,
  mergeIsolatedWorkspace,
  resolveIsolatedConflict,
} from '@/modules/task-execution/infrastructure/isolationWorkspaceView'
import { buildMergeAgent } from '@/modules/source-control/domain/mergeConflictResolution'
import { resolveSyntheticTaskAgentInjection } from '@/modules/task-execution/infrastructure/taskExecutionResources'
import { composeLocalTaskAgentRunFamily } from '@/modules/task-execution/composition/localTaskAgentRunFamily'
import { localTaskAgentRunProviders } from '@/bootstrap/runFamilyProviders'
import { composeRuntimeRegistryOperations } from './helpers/runtimeRegistryComposition'
import type { Logger } from '@/platform/logging/logger'
import { Semaphore } from '@/platform/contracts/semaphore'
import { describeEachProvider } from './helpers/eachProvider'
import { held } from './helpers/portArtifactContent'
import { composeNodeRunRuntimePersistence } from './helpers/nodeRunRuntime'
import {
  MemoryIsolationFactory,
  MemoryIsolationStore,
  unprintableErrors,
} from './helpers/isolationWorkspace'
import { testTaskRealtimeTopic } from './helpers/realtimeTopics'
import { createNodeStatusEvents } from '@/modules/task-execution/infrastructure/nodeStatusEvents'
import { submitIntent } from './helpers/continuationAdmission'
import { forgetAttachedDrivers } from './helpers/taskExecutionModule'
import { openedRun } from './helpers/wrapperGeneration'

const EMPTY = { $schema_version: 6 as const, inputs: [], nodes: [], edges: [] }
const TIMEOUT = 30_000

async function fixture(db: PersistenceDb, mounts = ['']) {
  const taskId = ulid(),
    workflowId = ulid(),
    intentId = ulid()
  const path = [{ stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: 1 }]
  const slotPathJson = canonicalJson(path)
  const { taskExecutionEffects, taskExecutionEffectAttempts } = tablesOf(db)
  await workflowFixture(db, {
    id: workflowId,
    name: taskId,
    definition: JSON.stringify(EMPTY),
    version: 1,
    schemaVersion: 6,
  })
  await taskFixture(db, {
    id: taskId,
    name: taskId,
    workflowId,
    workflowSnapshot: JSON.stringify(EMPTY),
    workflowVersion: 1,
    repoPath: `memory:repository:${taskId}`,
    worktreePath: `memory:canonical:${taskId}`,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    startedAt: Date.now(),
    inputs: '{}',
    executionLineageId: taskId,
    lineageSlotPathJson: slotPathJson,
    // RFC-395 II-a: checkpoint decoding reads persisted mounts, not the in-memory mechanics state.
    repos: mounts.map((mountPath, repoIndex) => ({
      repoIndex,
      mountPath,
      repoPath: `memory:repository:${taskId}:${mountPath}`,
      worktreePath: `memory:canonical:${taskId}:${mountPath}`,
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
    })),
  })
  const original = createTaskExecutionPersistence(db, {
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    collaborationReads: o2Ports(db).collaborationReads,
    activeUsers: o2Ports(db).memberAdmission.activeUsers,
    recoveryEvents: o2Ports(db).recoveryEvents,
  })
  const module = createProviderTaskExecutionModule({
    daemonGeneration: 'scope-' + ulid(),
    persistence: original,
  })
  await submitIntent(db, {
    intentId,
    request: {
      taskId,
      kind: 'launch',
      source: 'rest',
      actorUserId: 'scope-actor',
      expectedTaskRevision: 1,
      scope: {
        executionLineageId: taskId,
        continuationSlotKey: taskId + ':root',
        slotPath: path,
        operationGeneration: 0,
      },
      payload: { v: 1 },
    },
  })
  const claimed = await module.claimPersisted({ intentId })
  module.claimGate.leave(claimed.permit)
  let afterSettle: () => void | Promise<void> = () => {}
  const effects = new Proxy(original.effects, {
    get(target, key) {
      if (key === 'settle')
        return async (input: Parameters<typeof target.settle>[0]) => {
          const result = await target.settle(input)
          await afterSettle()
          return result
        }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const persistence = { ...original, effects }
  const context = createTaskExecutionContext({
    intentId,
    token: claimed.token,
    persistence,
    legacyConnection: db,
    compatibility: { db },
  })
  const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = []
  const log: Logger = {
    debug() {},
    info() {},
    error() {},
    warn(message, fields) {
      warnings.push({ message, fields })
    },
    child() {
      return log
    },
  }
  const store = new MemoryIsolationStore(),
    factory = Object.freeze(new MemoryIsolationFactory(store))
  const agent = { ...buildMergeAgent(), id: 'scope-worker' }
  // RFC-669: the drive's node status port (the agent node ports read it from the drive options).
  const nodeStatus = createNodeStatusEvents(testTaskRealtimeTopic())
  const runOptions = {
    appHome: `memory:home:${taskId}`,
    nodeStatus,
    persistence,
    executionContext: context,
    isolationWorkspaces: factory,
    taskDagCollaboration: { loadRunsWaitingForAnswers: async () => new Set<string>() },
    nodeRunRuntime: new Proxy(composeNodeRunRuntimePersistence(db), {
      get(target, key) {
        if (key === 'withSelection')
          return async () => {
            throw new Error('fixture stopped before runtime execution')
          }
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }),
    defaultNodeRetries: 0,
    operationConfiguration: {
      readBinaryPaths() {
        throw new Error('fixture stopped before runtime execution')
      },
      readCommitExcludePatterns() {
        return []
      },
    },
  }
  const unselectedContent = (): never => {
    throw new Error('isolation fixture unexpectedly reached agent content')
  }
  const taskAgentRuns = composeLocalTaskAgentRunFamily(
    {
      appHome: runOptions.appHome,
      nodeRunRuntime: runOptions.nodeRunRuntime,
      operationConfiguration: runOptions.operationConfiguration,
      runtimeRegistry: composeRuntimeRegistryOperations(db),
      nodeRunPrompts: { store: unselectedContent, read: unselectedContent },
      portArtifacts: { archive: unselectedContent, read: unselectedContent },
      nodeStatus,
    },
    localTaskAgentRunProviders,
  )
  const state = {
    taskId,
    task: {
      id: taskId,
      repoCount: mounts.length,
      baseBranch: 'main',
      worktreePath: `memory:canonical:${taskId}`,
      repoPath: `memory:repository:${taskId}`,
    },
    definition: EMPTY,
    log,
    opts: { ...runOptions, taskAgentRuns },
    taskExecutionResources: {
      async injection() {
        return resolveSyntheticTaskAgentInjection(agent, taskAgentRuns.materialReferences)
      },
    },
    repos: mounts.map((mount, repoIndex) => ({
      repoIndex,
      repoPath: `memory:repository:${taskId}:${mount}`,
      worktreePath: `memory:canonical:${taskId}:${mount}`,
      worktreeDirName: mount,
      mountPath: mount,
      readonly: false,
      baseBranch: 'main',
      baseCommit: null,
    })),
    scopeRoot: `memory:canonical:${taskId}`,
    agentSem: new Semaphore(1),
    subprocessSem: new Semaphore(2),
    writeSem: new Semaphore(1),
    async driveScope() {
      throw new Error('unexpected nested drive')
    },
  } as unknown as TaskMechanicsState
  async function row(nodeId = 'worker', extra: Partial<NodeRunFixtureSpec> = {}) {
    const id = ulid()
    await nodeRunFixture(db, {
      id,
      taskId,
      nodeId,
      status: 'running',
      iteration: 0,
      retryIndex: 0,
      continuationSlotKey: `${taskId}:${id}`,
      lineageSlotPathJson: slotPathJson,
      ...extra,
    })
    return id
  }
  const read = async (id: string) => {
    return (await readNodeRunFixtures(db, { id }))[0]!
  }
  const ledger = async () => {
    const records = await db
      .select()
      .from(taskExecutionEffects)
      .where(eq(taskExecutionEffects.taskId, taskId))
    const attempts = await db.select().from(taskExecutionEffectAttempts)
    return records.map((record) => ({
      ...record,
      attempts: attempts.filter((attempt) => attempt.effectId === record.id),
    }))
  }
  return {
    db,
    taskId,
    state,
    context,
    persistence,
    store,
    factory,
    warnings,
    agent,
    row,
    read,
    ledger,
    afterSettle(fn: typeof afterSettle) {
      afterSettle = fn
    },
    reset: () => forgetAttachedDrivers(module),
  }
}

async function create(f: Awaited<ReturnType<typeof fixture>>, id: string, state = f.state) {
  return await createIsoUnderLock({
    writeSem: state.writeSem,
    taskId: f.taskId,
    isoKeyRunId: id,
    binding: isolatedRunBinding(state),
    log: state.log,
  })
}

describeEachProvider('RFC-370 complete isolation scope in real Task mechanics', (harness) => {
  test(
    'held generation is before the durable fence; held create and settlement ACK are before base persistence',
    async () => {
      const f = await fixture(harness.db),
        id = await f.row()
      const bindEntered = held<void>(),
        bindAck = held<void>(),
        generationEntered = held<void>(),
        generationAck = held<void>(),
        createEntered = held<void>(),
        createAck = held<void>(),
        settleEntered = held<void>(),
        settleAck = held<void>()
      try {
        f.store.before = async (call) => {
          if (call.method === 'bind') {
            bindEntered.resolve()
            await bindAck.promise
          }
          if (call.method === 'chooseGeneration') {
            generationEntered.resolve()
            await generationAck.promise
          }
          if (call.method === 'create') {
            createEntered.resolve()
            await createAck.promise
          }
        }
        f.afterSettle(async () => {
          settleEntered.resolve()
          await settleAck.promise
        })
        const pending = runWithTaskExecutionContext(f.context, async () => {
          const handle = await create(f, id)
          await persistIsoBase(isolatedRunBinding(f.state), id, handle)
          return handle
        })
        await bindEntered.promise
        expect(f.store.calls.map((call) => call.method)).toEqual(['bind'])
        expect(await f.ledger()).toEqual([])
        bindAck.resolve()
        await generationEntered.promise
        expect(await f.ledger()).toEqual([])
        generationAck.resolve()
        await createEntered.promise
        expect((await f.ledger())[0]!.attempts[0]!.state).toBe('acting')
        expect((await f.read(id)).isoWorktreePath).toBeNull()
        createAck.resolve()
        await settleEntered.promise
        expect((await f.ledger())[0]!.attempts[0]!.state).toBe('succeeded')
        expect((await f.read(id)).isoWorktreePath).toBeNull()
        settleAck.resolve()
        const handle = await pending
        expect(handle.nodeRunId).toBe(id + '-2')
        expect(handle.dbNodeRunId).toBe(id)
        expect<unknown>((await f.read(id)).isoWorktreePath).toBe('memory:workspace:' + id + '-2')
        expect(f.store.calls.filter((call) => call.method === 'bind')).toHaveLength(1)
      } finally {
        bindAck.resolve()
        generationAck.resolve()
        createAck.resolve()
        settleAck.resolve()
        f.reset()
      }
    },
    TIMEOUT,
  )

  test(
    'while isolated worktrees are made, the workspace of every repository they are made for is held',
    async () => {
      const f = await fixture(harness.db, ['one', 'two']),
        id = await f.row()
      const { taskExecutionEffectFences } = tablesOf(harness.db)
      let held: string[] = []
      try {
        f.store.before = async (call) => {
          if (call.method !== 'create') return
          const rows = await harness.db
            .select({ key: taskExecutionEffectFences.fenceKey })
            .from(taskExecutionEffectFences)
          held = rows.map(({ key }) => key).sort()
        }
        const handle = await runWithTaskExecutionContext(f.context, async () => await create(f, id))
        expect(handle.repos.map((repo) => repo.mountPath)).toEqual(['one', 'two'])
        expect(held).toEqual(
          [
            `isolation:${f.taskId}:${id}`,
            ...f.state.repos.map((repo) => `workspace:${sha256Hex(repo.worktreePath)}`),
          ].sort(),
        )
      } finally {
        f.reset()
      }
    },
    TIMEOUT,
  )

  test(
    'snapshot and merge ACKs precede their original CAS; supplied replay trees bypass snapshot',
    async () => {
      const f = await fixture(harness.db),
        id = await f.row()
      try {
        await runWithTaskExecutionContext(f.context, async () => {
          const handle = await create(f, id)
          await persistIsoBase(isolatedRunBinding(f.state), id, handle)
          const snapshotEntered = held<void>(),
            snapshotAck = held<void>(),
            entered = held<void>(),
            ack = held<void>()
          f.store.before = async (call) => {
            if (call.method === 'snapshot') {
              snapshotEntered.resolve()
              await snapshotAck.promise
            }
            if (call.method === 'merge') {
              entered.resolve()
              await ack.promise
            }
          }
          const pending = mergeBackAndSettle({
            binding: isolatedRunBinding(f.state),
            writeSem: f.state.writeSem,
            handle,
            nodeRunId: id,
            via: 'live',
            conflictResolver: async () => ({ allResolved: true, detail: '' }),
          })
          try {
            await snapshotEntered.promise
            expect((await f.read(id)).mergeState).toBe('isolating')
            expect(
              (await f.read(id)).checkpoints.find((checkpoint) => checkpoint.mountPath === '')
                ?.nodeTree ?? null,
            ).toBeNull()
            snapshotAck.resolve()
            await entered.promise
            expect((await f.read(id)).mergeState).toBe('pending-merge')
            expect(
              (await f.read(id)).checkpoints.find((checkpoint) => checkpoint.mountPath === '')
                ?.nodeTree ?? null,
            ).toBe(`tree@${id}-2:`)
          } finally {
            snapshotAck.resolve()
            ack.resolve()
          }
          expect(await pending).toEqual({ kind: 'merged' })
          expect((await f.read(id)).mergeState).toBe('merged')
          const replayId = await f.row('replay', {
            mergeState: 'pending-merge',
            isoWorktreePath: 'memory:workspace:lost-physical-2',
            checkpoints: [{ mountPath: '', isolationBase: 'old-base', nodeTree: 'pinned-tree' }],
          })
          const before = f.store.calls.filter((call) => call.method === 'snapshot').length
          await composeExecutionMergeRecovery(f.state, f.state.log).recoverBeforeScope()
          expect((await f.read(replayId)).mergeState).toBe('merged')
          expect(f.store.calls.filter((call) => call.method === 'snapshot')).toHaveLength(before)
          const restore = f.store.calls.find((call) => call.method === 'restore')!
          expect(restore.args[0]).toMatchObject({
            key: 'lost-physical-2',
            dbNodeRunId: replayId,
            workspaceRef: 'memory:workspace:lost-physical-2',
            baseSnapshots: { '': 'old-base' },
          })
          expect(f.store.discarded.at(-1)!.dbNodeRunId).toBe(replayId)
        })
      } finally {
        f.reset()
      }
    },
    TIMEOUT,
  )

  test(
    'nested wrapper drives bind outer workspace refs and merge inner node then inner wrapper then outer canonical',
    async () => {
      const f = await fixture(harness.db),
        outerId = await f.row('outer'),
        innerId = await f.row('inner'),
        nodeId = await f.row('nested-node')
      try {
        await runWithTaskExecutionContext(f.context, async () => {
          let depth = 0
          const state = {
            ...f.state,
            async driveScope(innerState: TaskMechanicsState) {
              depth += 1
              if (depth === 1) {
                const ports = createWrapperMechanicsPorts(innerState, f.state.log)
                const scene = await ports.workspace.open(openedRun('wrapper-git', innerId))
                await ports.scopeDriver.drive({
                  workspace: scene,
                  scope: {
                    wrapperId: 'inner',
                    kind: 'wrapper-git',
                    parentScopeId: 'outer',
                    directNodeIds: ['nested-node'],
                    path: [],
                  },
                  containerRunId: innerId,
                  iteration: 0,
                })
                expect(
                  await ports.workspace.merge({
                    scene,
                    runId: innerId,
                    node: { id: 'inner', kind: 'wrapper-git', nodeIds: ['nested-node'] },
                    iteration: 0,
                  }),
                ).toEqual({ kind: 'merged' })
              } else {
                const handle = await create(f, nodeId, innerState)
                await persistIsoBase(isolatedRunBinding(innerState), nodeId, handle)
                await mergeBackAndSettle({
                  binding: isolatedRunBinding(innerState),
                  writeSem: innerState.writeSem,
                  handle,
                  nodeRunId: nodeId,
                  via: 'live',
                  conflictResolver: async () => ({ allResolved: true, detail: '' }),
                })
                await discardNodeIso(
                  bindIsolationCleanup(),
                  handle,
                  innerState.log,
                  innerState.writeSem,
                )
              }
              return { kind: 'ok' as const }
            },
          }
          const ports = createWrapperMechanicsPorts(state, f.state.log)
          const scene = await ports.workspace.open(openedRun('wrapper-git', outerId))
          await ports.scopeDriver.drive({
            workspace: scene,
            scope: {
              wrapperId: 'outer',
              kind: 'wrapper-git',
              parentScopeId: null,
              directNodeIds: ['inner'],
              path: [],
            },
            containerRunId: outerId,
            iteration: 0,
          })
          expect(
            await ports.workspace.merge({
              scene,
              runId: outerId,
              node: { id: 'outer', kind: 'wrapper-git', nodeIds: ['inner'] },
              iteration: 0,
            }),
          ).toEqual({ kind: 'merged' })
          expect<unknown>(
            f.store.calls
              .filter((call) => call.method === 'bind')
              .map((call) => call.binding.repositories[0]!.workspaceRef),
          ).toEqual([
            f.state.repos[0]!.worktreePath,
            'memory:workspace:' + outerId + '-2',
            'memory:workspace:' + innerId + '-2',
          ])
          expect<unknown>(
            f.store.merged.map((workspace) => workspace.repositories[0]!.canonicalRef),
          ).toEqual([
            'memory:workspace:' + innerId + '-2',
            'memory:workspace:' + outerId + '-2',
            f.state.repos[0]!.worktreePath,
          ])
          for (const id of [outerId, innerId, nodeId])
            expect((await f.read(id)).mergeState).toBe('merged')
        })
      } finally {
        f.reset()
      }
    },
    TIMEOUT,
  )

  test(
    'wrapper dirty subtraction uses complete hashes, deleted values and original mount order',
    async () => {
      const f = await fixture(harness.db, ['z', 'a']),
        id = await f.row('wrapper')
      try {
        await runWithTaskExecutionContext(f.context, async () => {
          const ports = createWrapperMechanicsPorts(f.state, f.state.log)
          const scene = await ports.workspace.open(openedRun('wrapper-git', id))
          const refs = ['z', 'a'].map((mount) => `memory:workspace:${id}-2:${mount}`)
          for (const ref of refs) {
            f.store.changed.set(ref, ['same', 'rewritten', 'deleted'])
            f.store.hashes.set(ref, {
              same: 'same-hash',
              rewritten: 'old-hash',
              deleted: 'deleted',
            })
          }
          const entry = await ports.workspace.captureGitEntry(scene, true)
          expect(entry.primaryMount).toBe('z')
          expect(Object.keys(entry.baselines)).toEqual(['z', 'a'])
          f.store.hashes.set(refs[0]!, {
            same: 'same-hash',
            rewritten: 'new-hash',
            deleted: 'deleted',
          })
          f.store.hashes.set(refs[1]!, {
            same: 'same-hash',
            rewritten: 'new-hash',
            deleted: 'new-content',
          })
          expect(
            await ports.workspace.changedFiles(scene, entry.baselines, entry.preDirtyByRepo),
          ).toEqual(['z/rewritten', 'a/rewritten', 'a/deleted'])
          // Each fact is asynchronous and must finish before its projection returns.
          for (const method of ['head', 'changedFiles', 'blobHashes'] as const) {
            const entered = held<void>(),
              ack = held<void>()
            f.store.before = async (call) => {
              if (call.method === method) {
                entered.resolve()
                await ack.promise
              }
            }
            let completed = false
            const operation =
              method === 'head'
                ? ports.workspace.captureGitEntry(scene, false)
                : ports.workspace.changedFiles(scene, entry.baselines, entry.preDirtyByRepo)
            const pending = operation.then((result) => {
              completed = true
              return result
            })
            try {
              await entered.promise
              expect(completed).toBe(false)
            } finally {
              ack.resolve()
            }
            const result = await pending
            if (method === 'head') expect(result).toMatchObject({ primaryMount: 'z' })
            else expect(result).toEqual(['z/rewritten', 'a/rewritten', 'a/deleted'])
          }
        })
      } finally {
        f.reset()
      }
    },
    TIMEOUT,
  )

  test(
    'unprintable dirty failures and both original caps still degrade to empty with diagnostics',
    async () => {
      const f = await fixture(harness.db),
        id = await f.row('wrapper')
      try {
        await runWithTaskExecutionContext(f.context, async () => {
          const ports = createWrapperMechanicsPorts(f.state, f.state.log),
            scene = await ports.workspace.open(openedRun('wrapper-git', id)),
            ref = `memory:workspace:${id}-2`
          f.store.changed.set(ref, ['dirty'])
          for (const reason of unprintableErrors())
            for (const method of ['changedFiles', 'blobHashes'] as const) {
              f.store.before = (call) => {
                if (call.method === method) throw reason
              }
              expect((await ports.workspace.captureGitEntry(scene, true)).preDirtyByRepo).toEqual({
                '': {},
              })
              expect(f.warnings.at(-1)!.fields!.error).toBe('unavailable error description')
            }
          f.store.before = () => {}
          f.store.changed.set(
            ref,
            Array.from({ length: 4097 }, (_, index) => String(index)),
          )
          expect((await ports.workspace.captureGitEntry(scene, true)).preDirtyByRepo).toEqual({
            '': {},
          })
          expect(f.warnings.at(-1)!.fields!.cap).toBe(4096)
          f.store.changed.set(ref, ['dirty'])
          f.store.hashes.set(ref, { dirty: 'x'.repeat(256 * 1024) })
          expect((await ports.workspace.captureGitEntry(scene, true)).preDirtyByRepo).toEqual({
            '': {},
          })
          expect(f.warnings.at(-1)!.fields!.cap).toBe(256 * 1024)
        })
      } finally {
        f.reset()
      }
    },
    TIMEOUT,
  )

  test(
    'fresh factory restores pinned human-conflict refs without the original handle or files',
    async () => {
      const f = await fixture(harness.db),
        id = await f.row('human', {
          mergeState: 'conflict-human',
          isoWorktreePath: 'memory:workspace:prior-key-2',
          checkpoints: [
            {
              mountPath: '',
              isolationBase: 'prior-base',
              nodeTree: 'pinned-node',
              submodules: {
                subBases: { sub: 'sub-base' },
                poolDirs: { sub: 'opaque:pin' },
                pendingSubResolves: ['sub'],
              },
            },
          ],
        })
      try {
        await runWithTaskExecutionContext(f.context, async () => {
          const restarted = {
            ...f.state,
            opts: {
              ...f.state.opts,
              isolationWorkspaces: Object.freeze(new MemoryIsolationFactory(f.store)),
            },
          }
          const entered = held<void>(),
            ack = held<void>(),
            discardEntered = held<void>(),
            discardAck = held<void>()
          f.store.before = async (call) => {
            if (call.method === 'completeHumanConflict') {
              entered.resolve()
              await ack.promise
            } else if (call.method === 'discard') {
              discardEntered.resolve()
              await discardAck.promise
            }
          }
          let completed = false
          const pending = composeExecutionMergeRecovery(restarted, f.state.log)
            .recoverBeforeScope()
            .then(() => {
              completed = true
            })
          try {
            await entered.promise
            expect((await f.read(id)).mergeState).toBe('conflict-human')
            ack.resolve()
            await discardEntered.promise
            expect((await f.read(id)).mergeState).toBe('merged')
            expect(completed).toBe(false)
            expect(f.store.discarded).toEqual([])
          } finally {
            ack.resolve()
            discardAck.resolve()
          }
          await pending
          expect((await f.read(id)).mergeState).toBe('merged')
          const input = f.store.calls.find((call) => call.method === 'restore')!.args[0]
          expect(input).toMatchObject({
            key: 'prior-key-2',
            dbNodeRunId: id,
            workspaceRef: 'memory:workspace:prior-key-2',
            baseSnapshots: { '': 'prior-base' },
            submodules: {
              '': {
                submoduleBases: { sub: 'sub-base' },
                poolRefs: { sub: 'opaque:pin' },
                pendingSubResolutions: ['sub'],
              },
            },
          })
          expect(
            f.store.calls.filter((call) => call.method === 'create' || call.method === 'snapshot'),
          ).toEqual([])
          expect(f.store.discarded[0]!.dbNodeRunId).toBe(id)
        })
      } finally {
        f.reset()
      }
    },
    TIMEOUT,
  )

  test(
    'selected rejection preserves raw identity, updated topology and cleanup progress through held fail ACK',
    async () => {
      const f = await fixture(harness.db),
        id = await f.row()
      try {
        await runWithTaskExecutionContext(f.context, async () => {
          const handle = await create(f, id),
            reason = unprintableErrors()[0]
          const record = workspaceRecord(handle)
          f.store.before = (call) => {
            if (call.method === 'snapshot') {
              record.workspace.repositories[0]!.poolRefs = { new: 'opaque:new-pin' }
              throw reason
            }
          }
          await expect<unknown>(snapshotIsolatedWorkspace(handle)).rejects.toBe(reason)
          expect(handle.repos[0]!.poolDirs).toEqual({ new: 'opaque:new-pin' })
          const entered = held<void>(),
            ack = held<void>()
          f.afterSettle(async () => {
            entered.resolve()
            await ack.promise
          })
          f.store.before = (call) => {
            if (call.method === 'discard') throw reason
          }
          let rejected = false
          const pending = discardNodeIso(
            bindIsolationCleanup(),
            handle,
            f.state.log,
            f.state.writeSem,
          ).catch((error: unknown) => {
            rejected = true
            throw error
          })
          try {
            await entered.promise
            expect(rejected).toBe(false)
            const cleanup = (await f.ledger()).find(
              (effect) => effect.kind === 'workspace-cleanup',
            )!
            expect(cleanup.attempts[0]!.state).toBe('recovery-required')
            expect(JSON.parse(cleanup.attempts[0]!.receiptJson!)).toMatchObject({
              partialFailures: 2,
              repoCount: 1,
              error: 'unavailable error description',
            })
          } finally {
            ack.resolve()
          }
          await expect<unknown>(pending).rejects.toBe(reason)
        })
      } finally {
        f.reset()
      }
    },
    TIMEOUT,
  )

  test(
    'actual host-node setup catches selected unprintable rejection and releases its pool',
    async () => {
      for (const reason of unprintableErrors()) {
        const f = await fixture(harness.db),
          id = await f.row()
        try {
          await runWithTaskExecutionContext(f.context, async () => {
            f.store.before = (call) => {
              if (call.method === 'create') throw reason
            }
            // RFC-406: the host lane now runs on the agent executor's ports (real binding).
            const result = await runWorkgroupHost(createAgentNodeExecutionPorts(f.state), {
              lane: 'workgroup-host',
              task: { taskId: f.state.taskId },
              host: { nodeRunId: id, nodeId: 'worker', agent: f.agent, promptTemplate: 'unused' },
              execution: {},
            })
            expect(result).toMatchObject({
              status: 'failed',
              errorMessage: 'iso-setup-failed: unavailable error description',
            })
            expect((await f.ledger())[0]!.attempts[0]!.state).toBe('recovery-required')
            const permit = await f.state.agentSem.acquire()
            permit()
            expect(f.store.calls.map((call) => call.method)).toEqual([
              'bind',
              'chooseGeneration',
              'create',
            ])
          })
        } finally {
          f.reset()
        }
      }
    },
    TIMEOUT,
  )

  test(
    'actual fan-out passes the two distinct prior roles per repo and continues after an unprintable undo rejection',
    async () => {
      for (const reason of unprintableErrors()) {
        const f = await fixture(harness.db, ['a', 'b']),
          wrapperId = await f.row('fanout')
        try {
          await runWithTaskExecutionContext(f.context, async () => {
            await f.row('worker', {
              status: 'done',
              mergeState: 'merged',
              parentNodeRunId: wrapperId,
              containerRunId: wrapperId,
              shardKey: 'one',
              checkpoints: [
                { mountPath: 'a', isolationBase: 'base-a', nodeTree: 'prior-a' },
                { mountPath: 'b', isolationBase: 'base-b', nodeTree: 'prior-b' },
              ],
            })
            await f.row('worker', {
              status: 'failed',
              parentNodeRunId: wrapperId,
              containerRunId: wrapperId,
              shardKey: 'one',
            })
            f.store.before = (call) => {
              if (
                call.method === 'undoShard' &&
                (call.args[0] as { workspaceRef: string }).workspaceRef.endsWith(':a')
              )
                throw reason
            }
            const result = await createWrapperMechanicsPorts(
              f.state,
              f.state.log,
            ).fanoutAttempts.dispatchShard({
              wrapperId: 'fanout',
              wrapperRunId: wrapperId,
              generations: [wrapperId],
              innerNode: { id: 'worker', kind: 'agent-single', agentId: f.agent.id },
              innerAgent: f.agent,
              iteration: 0,
              shard: { shardKey: 'one', value: 'new' },
              shardSourcePortName: 'items',
              boundaryEdges: [],
              broadcastInputs: {},
              reuseDisabled: true,
            })
            // Runtime stops deliberately after undo. A diagnostic exception would stop
            // at the first repo and replace this outcome with a conversion failure.
            expect(result).toMatchObject({
              kind: 'failed',
              message: 'fixture stopped before runtime execution',
            })
            expect(
              f.store.calls
                .filter((call) => call.method === 'undoShard')
                .map((call) => call.args[0]),
            ).toEqual([
              expect.objectContaining({ priorNodeCommit: 'prior-a', priorBaseCommit: 'base-a' }),
              expect.objectContaining({ priorNodeCommit: 'prior-b', priorBaseCommit: 'base-b' }),
            ])
            expect(
              f.warnings.find(
                (entry) => entry.message === 'T14 iso-undo failed — superimposition fallback',
              )!.fields!.error,
            ).toBe('unavailable error description')
            expect(f.store.discarded).toHaveLength(1)
            expect(f.store.calls.filter((call) => call.method === 'bind')).toHaveLength(1)
          })
        } finally {
          f.reset()
        }
      }
    },
    TIMEOUT,
  )

  test(
    'actual fan-out keeps missing prior roles distinct and proceeds through mixed undo results',
    async () => {
      const f = await fixture(harness.db, ['a', 'b', 'c']),
        wrapperId = await f.row('fanout')
      try {
        await runWithTaskExecutionContext(f.context, async () => {
          await f.row('worker', {
            status: 'done',
            mergeState: 'merged',
            parentNodeRunId: wrapperId,
            containerRunId: wrapperId,
            shardKey: 'one',
            checkpoints: [
              { mountPath: 'b', isolationBase: 'base-b', nodeTree: 'prior-b' },
              { mountPath: 'c', isolationBase: 'base-c' },
              { mountPath: 'a', nodeTree: 'prior-a' },
            ],
          })
          await f.row('worker', {
            status: 'failed',
            parentNodeRunId: wrapperId,
            containerRunId: wrapperId,
            shardKey: 'one',
          })
          const result = await createWrapperMechanicsPorts(
            f.state,
            f.state.log,
          ).fanoutAttempts.dispatchShard({
            wrapperId: 'fanout',
            wrapperRunId: wrapperId,
            generations: [wrapperId],
            innerNode: { id: 'worker', kind: 'agent-single', agentId: f.agent.id },
            innerAgent: f.agent,
            iteration: 0,
            shard: { shardKey: 'one', value: 'new' },
            shardSourcePortName: 'items',
            boundaryEdges: [],
            broadcastInputs: {},
            reuseDisabled: true,
          })
          expect(result).toMatchObject({
            kind: 'failed',
            message: 'fixture stopped before runtime execution',
          })
          expect(
            f.store.calls.filter((call) => call.method === 'undoShard').map((call) => call.args[0]),
          ).toEqual([
            expect.objectContaining({ priorNodeCommit: 'prior-a', priorBaseCommit: undefined }),
            expect.objectContaining({ priorNodeCommit: 'prior-b', priorBaseCommit: 'base-b' }),
            expect.objectContaining({ priorNodeCommit: undefined, priorBaseCommit: 'base-c' }),
          ])
          expect(f.store.undoOutcomes.map((outcome) => outcome.result)).toEqual([
            false,
            true,
            false,
          ])
          expect(
            f.warnings.filter(
              (entry) => entry.message === 'T14 iso-undo failed — superimposition fallback',
            ),
          ).toEqual([])
          expect(f.store.discarded).toHaveLength(1)
          expect(f.store.calls.filter((call) => call.method === 'bind')).toHaveLength(1)
        })
      } finally {
        f.reset()
      }
    },
    TIMEOUT,
  )

  test(
    'retained conflict scope keeps the Agent callback and waits for resolution ACK',
    async () => {
      const f = await fixture(harness.db),
        id = await f.row()
      try {
        await runWithTaskExecutionContext(f.context, async () => {
          const handle = await create(f, id)
          f.store.conflicts = [
            {
              mount: '',
              paths: ['conflicted'],
              mergedTree: 'merged-tree',
              rawConflictOutput: 'original output',
              base: 'base-tree',
              canonicalRef: f.state.repos[0]!.worktreePath,
              taskBaseHead: 'task-head',
              salvagedPaths: ['landed'],
              forcedRelativePaths: ['ignored-port'],
            },
          ]
          const merge = await mergeIsolatedWorkspace(handle, { '': 'node-tree' })
          const entered = held<void>(),
            ack = held<void>(),
            invocations: unknown[] = []
          f.store.invokeResolver = true
          f.store.before = async (call) => {
            if (call.method === 'resolveConflict') {
              entered.resolve()
              await ack.promise
            }
          }
          let completed = false
          const pending = resolveIsolatedConflict(merge.conflicts[0]!, {
            containerPath: handle.containerPath,
            runAgent: async (prompt, reference, manifest) => {
              invocations.push({ prompt, reference, manifest })
            },
          }).then((result) => {
            completed = true
            return result
          })
          try {
            await entered.promise
            expect(completed).toBe(false)
            expect(invocations).toEqual([])
          } finally {
            ack.resolve()
          }
          expect<unknown>(await pending).toEqual({ resolved: true, unresolved: [] })
          expect(invocations).toEqual([
            {
              prompt: 'same resolver callback',
              reference: 'memory:resolve:',
              // RFC-395 II-a: the isolation port names the repository mount directly.
              manifest: [{ mountPath: '', path: 'conflicted', type: 'content' }],
            },
          ])
          expect(f.store.calls.filter((call) => call.method === 'bind')).toHaveLength(1)
        })
      } finally {
        f.reset()
      }
    },
    TIMEOUT,
  )

  test(
    'actual fail and retry receipts accept every unprintable value; printable text and 2000-character limit remain',
    async () => {
      for (const reason of [
        ...unprintableErrors(),
        new Error('ordinary'),
        'ordinary',
        'x'.repeat(2100),
      ]) {
        const f = await fixture(harness.db)
        try {
          await runWithTaskExecutionContext(f.context, async () => {
            const observe = (action: 'fail' | 'retry') =>
              createLocalEffectAttemptObserver({
                persistence: f.persistence.effects,
                taskId: f.taskId,
                kind: 'repository',
                stableActionOrdinal: `unprintable-${action}`,
                candidateId: 'fixture',
                request: { v: 1 },
                resourceKeys: [`${action}:${f.taskId}`],
              })!
            const failing = observe('fail')
            await failing.beforeAct()
            await failing.fail(reason)
            const observer = observe('retry')
            await observer.beforeAct()
            await observer.retry(reason, 'transport-policy')
            await observer.succeed()
            const all = await f.ledger(),
              failed = all.find(
                (effect) => effect.attempts[0]?.failureCode === 'local-effect-threw',
              )!,
              retry = all.find((effect) => effect.attempts[0]?.state === 'retry-authorized')!
            const text =
              typeof reason === 'string'
                ? reason.slice(0, 2000)
                : reason instanceof Error &&
                    Object.getOwnPropertyDescriptor(reason, 'message')?.get === undefined
                  ? 'ordinary'
                  : 'unavailable error description'
            expect(JSON.parse(failed.attempts[0]!.receiptJson!).error).toBe(text)
            expect(JSON.parse(retry.attempts[0]!.receiptJson!).error).toBe(text)
            expect(retry.attempts[0]!.retryAuthority).toBe('transport-policy')
          })
        } finally {
          f.reset()
        }
      }
    },
    TIMEOUT,
  )

  // Until 2026-12 a removal claimed the canonical worktree and then waited for the task's write lock, under which it
  // hands the anchors of submodules over, while whoever created or merged had that lock and waited for the claim. With
  // submodules and nodes in parallel, a task whose context has a local database then stood still for ever.
  test(
    'a removal that waits for the write lock does not hold up the creation that has it',
    async () => {
      const f = await fixture(harness.db)
      try {
        await runWithTaskExecutionContext(f.context, async () => {
          const ended = await create(f, await f.row('ended'))
          const next = await f.row('next')
          const locked = Promise.withResolvers<void>()
          const queued = Promise.withResolvers<void>()
          f.store.before = async (call) => {
            if (call.method === 'chooseGeneration') {
              locked.resolve()
              await queued.promise
            }
            if (call.method === 'discard') {
              const turn = f.state.writeSem.run(async () => {})
              queued.resolve()
              await turn
            }
          }
          const creating = create(f, next)
          await locked.promise
          const removing = discardNodeIso(
            bindIsolationCleanup(),
            ended,
            f.state.log,
            f.state.writeSem,
          )
          const both = Promise.all([creating, removing]).then(() => 'both went on')
          expect(await Promise.race([both, Bun.sleep(10_000).then(() => 'they stand still')])).toBe(
            'both went on',
          )
          expect(
            (await f.ledger()).map((effect) => `${effect.kind} ${effect.state}`).sort(),
          ).toEqual([
            'isolation-create succeeded',
            'isolation-create succeeded',
            'workspace-cleanup succeeded',
          ])
        })
      } finally {
        f.reset()
      }
    },
    TIMEOUT,
  )

  // RFC-130 D19: the plan of 2026-07 had it, the code had not until 2026-12-31. An agent that went on in its session was
  // given a new folder, in which nothing was of what it had written before it asked.
  describe('a run that goes on in the session of an earlier one', () => {
    const asked = (
      f: Awaited<ReturnType<typeof fixture>>,
      more: Partial<NodeRunFixtureSpec> = {},
    ) =>
      f.row('asker', {
        status: 'done',
        mergeState: 'isolating',
        isoWorktreePath: 'memory:workspace:first-2',
        checkpoints: [
          { mountPath: 'app', isolationBase: 'old-app' },
          { mountPath: 'lib', isolationBase: 'old-lib' },
        ],
        ...more,
      })
    const takeOver = (
      f: Awaited<ReturnType<typeof fixture>>,
      nodeRunId: string,
      earlierRunId: string,
    ) =>
      takeOverNodeIso(
        createIsolationMechanicsPorts(f.state),
        { nodeRunId, earlierRunId },
        f.state.log,
      )
    const basesOf = async (f: Awaited<ReturnType<typeof fixture>>, id: string) =>
      Object.fromEntries(
        (await f.read(id)).checkpoints.map(({ mountPath, isolationBase }) => [
          mountPath,
          isolationBase,
        ]),
      )

    test(
      'takes over its folder: the same path and key, and the state of the task as it is now for a base',
      async () => {
        const f = await fixture(harness.db, ['app', 'lib'])
        try {
          await runWithTaskExecutionContext(f.context, async () => {
            const first = await asked(f)
            const next = await f.row('asker')
            let whileItCatchesUp: unknown[] = []
            f.store.before = async (call) => {
              if (call.method !== 'catchUp') return
              let isFree = false
              const turn = f.state.writeSem.run(async () => {
                isFree = true
              })
              await Bun.sleep(0) // sleep-ok: a write lock that is free is taken at once
              whileItCatchesUp = [
                isFree ? 'somebody may merge' : 'nobody may merge',
                (await f.ledger()).map(({ kind, attempts }) => `${kind} ${attempts[0]!.state}`),
              ]
              void turn
            }
            const handle = (await takeOver(f, next, first))!
            expect(whileItCatchesUp).toEqual(['nobody may merge', ['isolation-create acting']])
            expect(handle).toMatchObject({
              nodeRunId: 'first-2',
              dbNodeRunId: next,
              containerPath: 'memory:workspace:first-2',
            })
            await persistIsoBase(isolatedRunBinding(f.state), next, handle)
            expect(await f.read(next)).toMatchObject({
              mergeState: 'isolating',
              isoWorktreePath: 'memory:workspace:first-2',
            })
            expect(await basesOf(f, next)).toEqual({
              app: `now@memory:canonical:${f.taskId}:app`,
              lib: `now@memory:canonical:${f.taskId}:lib`,
            })
            expect(await basesOf(f, first)).toEqual({ app: 'old-app', lib: 'old-lib' })
            expect((await f.ledger()).map(({ kind, state }) => `${kind} ${state}`)).toEqual([
              'isolation-create succeeded',
            ])
            expect(f.store.calls.map(({ method }) => method)).not.toContain('create')
            expect(f.warnings).toEqual([])
          })
        } finally {
          f.reset()
        }
      },
      TIMEOUT,
    )

    test(
      'its own folder comes first, when the service stopped before the agent began',
      async () => {
        const f = await fixture(harness.db, ['app', 'lib'])
        try {
          await runWithTaskExecutionContext(f.context, async () => {
            const first = await asked(f)
            const next = await asked(f, {
              status: 'pending',
              isoWorktreePath: 'memory:workspace:own',
              checkpoints: [
                { mountPath: 'app', isolationBase: 'own-app' },
                { mountPath: 'lib', isolationBase: 'own-lib' },
              ],
            })
            expect(await takeOver(f, next, first)).toMatchObject({ nodeRunId: 'own' })
            expect(f.store.calls.find(({ method }) => method === 'restore')!.args[0]).toMatchObject(
              {
                key: 'own',
                dbNodeRunId: next,
                baseSnapshots: { app: 'own-app', lib: 'own-lib' },
              },
            )
          })
        } finally {
          f.reset()
        }
      },
      TIMEOUT,
    )

    test(
      'a repository that cannot take in what is new stays on its old base, which is written down',
      async () => {
        const f = await fixture(harness.db, ['app', 'lib'])
        try {
          await runWithTaskExecutionContext(f.context, async () => {
            const [first, next] = [await asked(f), await f.row('asker')]
            f.store.staysBehind.set('lib', 'both have changed same.txt')
            const handle = (await takeOver(f, next, first))!
            await persistIsoBase(isolatedRunBinding(f.state), next, handle)
            expect(await basesOf(f, next)).toEqual({
              app: `now@memory:canonical:${f.taskId}:app`,
              lib: 'old-lib',
            })
            expect(f.warnings).toEqual([
              {
                message:
                  'a session goes on without what others have merged since; its merge settles it',
                fields: {
                  nodeRunId: next,
                  earlierRunId: first,
                  mount: 'lib',
                  reason: 'both have changed same.txt',
                },
              },
            ])
            expect((await f.ledger())[0]!.state).toBe('succeeded')
          })
        } finally {
          f.reset()
        }
      },
      TIMEOUT,
    )

    test(
      'there is none to take over: it is gone, it has been merged, or the run had none',
      async () => {
        const f = await fixture(harness.db, ['app', 'lib'])
        try {
          await runWithTaskExecutionContext(f.context, async () => {
            const next = await f.row('asker')
            for (const more of [
              { mergeState: 'merged' as const },
              { mergeState: null, isoWorktreePath: null, checkpoints: [] },
            ])
              expect(await takeOver(f, next, await asked(f, more))).toBeNull()
            expect(f.warnings).toEqual([])

            const withoutItsBase = { checkpoints: [{ mountPath: 'app', isolationBase: 'old-app' }] }
            expect(await takeOver(f, next, await asked(f, withoutItsBase))).toBeNull()
            f.store.unreadable.add('memory:workspace:first-2:lib')
            expect(await takeOver(f, next, await asked(f))).toBeNull()
            expect(f.warnings.map(({ message, fields }) => [message, fields!.folder])).toEqual(
              Array(2).fill([
                'the folder of the earlier run is gone; the session goes on in a new one',
                'memory:workspace:first-2:lib',
              ]),
            )
            expect(await f.ledger()).toEqual([])
          })
        } finally {
          f.reset()
        }
      },
      TIMEOUT,
    )

    test(
      'nobody knows how the catching up has ended: the run fails, and it is not repeated unasked',
      async () => {
        const f = await fixture(harness.db, ['app', 'lib'])
        try {
          await runWithTaskExecutionContext(f.context, async () => {
            const [first, next] = [await asked(f), await f.row('asker')]
            f.store.before = (call) => {
              if (call.method === 'catchUp') throw new Error('no answer')
            }
            await expect(takeOver(f, next, first)).rejects.toThrow('no answer')
            expect(
              (await f.ledger()).map(({ kind, attempts }) => `${kind} ${attempts[0]!.state}`),
            ).toEqual(['isolation-create recovery-required'])
          })
        } finally {
          f.reset()
        }
      },
      TIMEOUT,
    )
  })

  // RFC-370 (2026-10-17 hosted acceptance): a handoff — like a daemon crash —
  // can stop a merge-back after the run went `done` but before its final
  // snapshot pinned the node tree. The kept workspace still holds the run's
  // final state; every frame completes such runs into ITS OWN merge target
  // before its frontier is derived (the top frame into the task worktree, a
  // wrapper body into the wrapper's worktree), instead of wedging the scope.
  test(
    'interrupted done runs complete in their own frame: snapshot of the kept workspace, pin, merge',
    async () => {
      const f = await fixture(harness.db)
      try {
        await runWithTaskExecutionContext(f.context, async () => {
          const wrapperId = await f.row('git-wrapper', {
            mergeState: 'isolating',
            isoWorktreePath: 'memory:workspace:wrapper-w',
            checkpoints: [{ mountPath: '', isolationBase: 'wrapper-base' }],
          })
          const top = await f.row('top', {
            status: 'done',
            mergeState: 'isolating',
            isoWorktreePath: 'memory:workspace:kept-top',
            checkpoints: [{ mountPath: '', isolationBase: 'base-top' }],
          })
          const unfinished = await f.row('unfinished', {
            mergeState: 'isolating',
            isoWorktreePath: 'memory:workspace:kept-unfinished',
            checkpoints: [{ mountPath: '', isolationBase: 'base-unfinished' }],
          })
          const inner = await f.row('inner', {
            status: 'done',
            mergeState: 'isolating',
            containerRunId: wrapperId,
            isoWorktreePath: 'memory:workspace:kept-inner',
            checkpoints: [{ mountPath: '', isolationBase: 'base-inner' }],
          })
          const innerPinned = await f.row('inner-pinned', {
            status: 'done',
            mergeState: 'pending-merge',
            containerRunId: wrapperId,
            isoWorktreePath: 'memory:workspace:lost-inner',
            checkpoints: [{ mountPath: '', isolationBase: 'base-pinned', nodeTree: 'pinned-tree' }],
          })
          const targetOf = (id: string) =>
            f.store.merged.find((workspace) => workspace.dbNodeRunId === id)?.repositories[0]
              ?.canonicalRef

          await composeExecutionMergeRecovery(f.state, f.state.log).recoverBeforeScope()
          expect(await f.read(top)).toMatchObject({
            mergeState: 'merged',
            checkpoints: [{ mountPath: '', nodeTree: 'tree@kept-top:' }],
          })
          expect(targetOf(top)).toBe(f.state.repos[0]!.worktreePath)
          expect(f.store.discarded.map((workspace) => workspace.dbNodeRunId)).toContain(top)
          // A run that never finished re-runs; a wrapper body waits for its wrapper.
          expect((await f.read(unfinished)).mergeState).toBe('isolating')
          expect((await f.read(inner)).mergeState).toBe('isolating')
          expect((await f.read(innerPinned)).mergeState).toBe('pending-merge')

          const body = {
            ...f.state,
            repos: f.state.repos.map((repo) => ({
              ...repo,
              worktreePath: 'memory:workspace:wrapper-w',
            })),
          } as typeof f.state
          await completeFrameMerges(body, { containerRunId: wrapperId, iteration: 0 }, f.state.log)
          expect(await f.read(inner)).toMatchObject({
            mergeState: 'merged',
            checkpoints: [{ mountPath: '', nodeTree: 'tree@kept-inner:' }],
          })
          expect((await f.read(innerPinned)).mergeState).toBe('merged')
          expect<unknown>(targetOf(inner)).toBe('memory:workspace:wrapper-w')
          expect<unknown>(targetOf(innerPinned)).toBe('memory:workspace:wrapper-w')
          // Only the interrupted runs are snapshotted: a pinned tree bypasses it.
          expect(
            f.store.calls
              .filter((call) => call.method === 'snapshot')
              .map((call) => (call.args[0] as { dbNodeRunId: string }).dbNodeRunId),
          ).toEqual([top, inner])
        })
      } finally {
        f.reset()
      }
    },
    TIMEOUT,
  )

  test(
    'an interrupted done run whose kept workspace cannot be completed fails its node',
    async () => {
      const f = await fixture(harness.db)
      try {
        await runWithTaskExecutionContext(f.context, async () => {
          const gone = await f.row('gone', {
            status: 'done',
            mergeState: 'isolating',
            isoWorktreePath: 'memory:workspace:gone',
            checkpoints: [{ mountPath: '', isolationBase: 'base-gone' }],
          })
          const unrecorded = await f.row('unrecorded', {
            status: 'done',
            mergeState: 'isolating',
            isoWorktreePath: 'memory:workspace:unrecorded',
          })
          f.store.before = (call) => {
            if (call.method === 'snapshot') throw new Error('the isolated worktree is gone')
          }
          await composeExecutionMergeRecovery(f.state, f.state.log).recoverBeforeScope()
          // merge-failed fails the scope loudly; nothing reached the task worktree.
          expect((await f.read(gone)).mergeState).toBe('merge-failed')
          expect((await f.read(unrecorded)).mergeState).toBe('merge-failed')
          expect(f.store.merged).toEqual([])
          expect(
            f.warnings
              .filter(
                (entry) =>
                  entry.message === 'interrupted merge-back could not be completed; the node fails',
              )
              .map((entry) => String(entry.fields!.nodeRunId))
              .sort(),
          ).toEqual([gone, unrecorded].sort())
        })
      } finally {
        f.reset()
      }
    },
    TIMEOUT,
  )

  test(
    'a fan-out child is replayed only once its delta merged: an interrupted one completes first, a failed one re-runs',
    async () => {
      const f = await fixture(harness.db),
        wrapperId = await f.row('fanout')
      try {
        await runWithTaskExecutionContext(f.context, async () => {
          const interrupted = await f.row('worker', {
            status: 'done',
            mergeState: 'isolating',
            parentNodeRunId: wrapperId,
            containerRunId: wrapperId,
            shardKey: 'one',
            shardValueHash: sha256Hex('value-one'),
            isoWorktreePath: 'memory:workspace:shard-one',
            checkpoints: [{ mountPath: '', isolationBase: 'base-one' }],
          })
          await nodeRunOutputFixture(harness.db, {
            nodeRunId: interrupted,
            portName: 'summary',
            content: 'one finished',
          })
          const failedMerge = await f.row('worker', {
            status: 'done',
            mergeState: 'merge-failed',
            parentNodeRunId: wrapperId,
            containerRunId: wrapperId,
            shardKey: 'two',
            isoWorktreePath: 'memory:workspace:shard-two',
            checkpoints: [{ mountPath: '', isolationBase: 'base-two' }],
          })
          const dispatch = (shardKey: string, value: string) =>
            createWrapperMechanicsPorts(f.state, f.state.log).fanoutAttempts.dispatchShard({
              wrapperId: 'fanout',
              wrapperRunId: wrapperId,
              generations: [wrapperId],
              innerNode: { id: 'worker', kind: 'agent-single', agentId: f.agent.id },
              innerAgent: f.agent,
              iteration: 0,
              shard: { shardKey, value },
              shardSourcePortName: 'items',
              boundaryEdges: [],
              broadcastInputs: {},
              reuseDisabled: false,
            })
          expect(await dispatch('one', 'value-one')).toMatchObject({
            kind: 'ok',
            outputs: { summary: 'one finished' },
          })
          expect(await f.read(interrupted)).toMatchObject({
            mergeState: 'merged',
            checkpoints: [{ mountPath: '', nodeTree: 'tree@shard-one:' }],
          })
          expect(f.store.merged.map((workspace) => workspace.dbNodeRunId)).toEqual([interrupted])
          // Before RFC-370 a merge-failed shard was replayed as if its delta had landed.
          expect(await dispatch('two', 'value-two')).toMatchObject({
            kind: 'failed',
            message: 'fixture stopped before runtime execution',
          })
          expect((await f.read(failedMerge)).mergeState).toBe('merge-failed')
        })
      } finally {
        f.reset()
      }
    },
    TIMEOUT,
  )
})
