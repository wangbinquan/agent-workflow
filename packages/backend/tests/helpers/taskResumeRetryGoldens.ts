// RFC-694 (RFC-294 S15 batch 9) — the task resume's, the repository preparation retry's and RFC-681's two guards'
// dual-engine goldens: one world per scenario, driven through entry points whose signatures RFC-694 keeps — the
// `children` participant's `resume` (`createChildTaskLifecycleParticipant(...)`, as every caller reaches it, the engine's
// `resumeChild` included through `composeTaskExecutionRuntime(...)`), the route operations' `resume` and `retry`
// (`composeTaskRouteOperations(...)`, the node retry's `__repo_prep__` branch and history check included), the boot
// auto-resume (`composeTaskAutoResumeCommand(...)`, both branches), and the HEAD-signature helpers
// (`tests/helpers/resumeRetryEngine.ts`: the resume's prepare and drive, the repository preparation retry command and the
// frozen trigger preflight, with HEAD c5d064a's input shapes; `tests/helpers/resumeEngine.ts`). Recorded at HEAD c5d064a
// (before the resume, the retry and the two guards moved to application; the same entry points existed there) into
// `tests/fixtures/rfc694-task-resume-retry-goldens.json` and replayed on the moved code, never re-recorded.
//
// Per call it keeps the outcome (the response's hash, or the error's class, code, category, message and details), every
// side event in order — the activity port (settle wait, activity), the workspace presence probes, the history
// restriction checks and decisions (with their handle), the ownerless fence, the aggregate lock, the operation generation,
// the continuation submit (its input and result) and the lifecycle event with their handle, the after-commit publication
// with its handle, the coordinator profile (its keys, run configuration, failure profile and engine) and submission, the
// admitted continuation the coordinator runs (the rollback target load, the `git cat-file` baseline checks, the
// process-tree kills and the worktree resets with their options and the logger they were handed — a probe line written
// on it — and the held-lease repair), `trySet` and the recovery events, clock draws (`Date.now`, except the persistence
// runtime's own bookkeeping) and id draws (`ulid`) made by backend source — each with the number of statements dispatched
// before it, a hash of the events' details, a hash of the whole statement stream (SQL, bound values, failures and — on
// PostgreSQL — the connection each ran on; BEGIN / isolation / COMMIT / ROLLBACK included), a hash of the per-table row
// difference (rows sorted again once their ids are numbered; committed events included) and the log lines with their
// logger names (the slow-statement logger is timing, not behaviour, and is dropped). ULIDs, digests and wall-clock values
// are numbered or masked by first appearance (wall clock on word boundaries). On PostgreSQL each scenario first turns
// autovacuum off for its database's tables (several reads have no `ORDER BY`); every scenario is its own world on a clean
// database and inserts its rows out of id order. Races are one-shot hooks on a named call (the ownerless fence, the
// continuation submit), never a proxied handle; a SQLite writer-contention replay is a one-shot `SQLITE_BUSY` and a
// PostgreSQL replay a one-shot `40001`, both thrown at a named call inside the admission after the use case drew its ids
// and clock (the serializable primitive replays the callback; the draws are not repeated).
import { mock } from 'bun:test'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import * as ulidModule from 'ulid'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { composeTaskReviewersPort } from '@/modules/collaboration/composition'
import { createTaskDeletionCollaborationParticipantInTx } from '@/modules/collaboration/infrastructure/taskDeletionParticipant'
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/providerOperations'
import { composeTaskMemorySnapshotPort } from '@/modules/memory/composition'
import {
  workflowNameExpression,
  createWorkflowExecutionQueries,
} from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { composeTaskExecutionRuntime } from '@/modules/task-execution/composition/runtimeAssembly'
import { composeTaskAutoResumeCommand } from '@/modules/task-execution/composition/taskAutoResume'
import {
  createRuntimeSessionLeaseOperations,
  createTaskExecutionPersistence,
} from '@/modules/task-execution/composition/taskExecutionPersistence'
import { composeTaskRouteOperations } from '@/modules/task-execution/composition/taskRouteOperations'
import { createChildTaskLifecycleParticipant } from '@/modules/task-execution/infrastructure/childTaskLifecycleParticipant'
import * as nodeRollbackModule from '@/modules/task-execution/infrastructure/nodeRollback'
import * as ownedModule from '@/modules/task-execution/infrastructure/ownedTaskExecution'
import * as admissionModule from '@/modules/task-execution/infrastructure/taskContinuationAdmission'
import * as aggregateModule from '@/modules/task-execution/infrastructure/taskDefinitionWriteParticipant'
import * as generationModule from '@/modules/task-execution/infrastructure/taskExecutionGeneration'
import * as lifecycleEventModule from '@/modules/task-execution/infrastructure/taskLifecycleCommittedEvents'
import { Paths } from '@/platform/configuration/installationPaths'
import type { HistoryRestrictionRequest } from '@/platform/contracts/historyRestriction'
import * as runtimeModule from '@/platform/events/committed/runtime'
import * as processModule from '@/platform/execution/local/process'
import {
  configureLogger,
  createLogger,
  setLoggerStdoutWriterForTest,
} from '@/platform/logging/logger'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { buildActor } from './auth/actor'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { nodeRunFixture, taskFixture, workflowFixture } from './model'
import { o2Ports, o2TaskMembership, withO2Closure } from './o2Closure'
import {
  drivePreparedResume,
  frozenTriggerPreflight,
  prepareResume,
  repositoryPreparationRetryCommand,
} from './resumeRetryEngine'
import { dispatchedConnection, type DispatchedStatement } from './statementRecorder'
import { taskMembershipSubquery } from './taskMembershipFacts'
import { testTaskCommandContext } from './taskCommandContext'
import type { ProviderHarness } from './eachProvider'

// ---------------------------------------------------------------- instrumentation
type Ev = { at: number; kind: string; detail?: unknown }
/** A one-shot hook run at the named call (its statements are recorded, its events are not). */
type Hook = { readonly call: string; readonly run: (handle?: unknown) => Promise<void> | void }
interface Script {
  /** Per task, the activity calls (1-based, in call order) that report a running driver. */
  activeCalls?: Readonly<Record<string, readonly number[]>>
  /** Workspace paths that exist. */
  present?: readonly string[]
  /** History checks (by call number) the provider denies. */
  denyHistory?: readonly number[]
  /** The process-tree kill outcome per run id (default: the real kill of a pid-less run, `no-pid`). */
  kill?: Readonly<Record<string, string>>
  /** Runs whose baseline check / worktree reset reports a missing snapshot. */
  baselineMissing?: readonly string[]
  resetMissing?: readonly string[]
  /** What the held-lease repair returns per run (default: the real repair). */
  repair?: Readonly<Record<string, number>>
  /** The continuation submit reports another intent as the winner. */
  otherIntent?: boolean
  /** Whether the fake coordinator runs the admitted continuation (the rollback) inside its submit. */
  runContinuation?: boolean
  /** Whether the fake coordinator then drives the profile's engine (after a ready continuation). */
  driveEngine?: boolean
}
const state = {
  recording: null as null | { dispatched: DispatchedStatement[]; stop(): void },
  events: [] as Ev[],
  logs: [] as string[],
  active: false,
  db: null as object | null,
  provider: 'sqlite' as string,
  hooks: [] as Hook[],
  /** A one-shot writer contention (SQLite `SQLITE_BUSY`, PostgreSQL `40001`) thrown at the named call. */
  busy: null as null | { call: string },
  script: {} as Script,
  activity: new Map<string, number>(),
  history: 0,
}
const at = () => state.recording?.dispatched.length ?? -1
function isHandle(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { select?: unknown }).select === 'function' &&
    typeof (value as { insert?: unknown }).insert === 'function'
  )
}
const handleOf = (handle: unknown) => (handle === state.db ? 'root' : 'tx')
function bytesText(bytes: Uint8Array): string {
  const text = Buffer.from(bytes).toString('utf8')
  return Buffer.from(text, 'utf8').equals(Buffer.from(bytes))
    ? `bytes:${text}`
    : `bytes-sha:${createHash('sha256').update(bytes).digest('hex')}`
}
function clone(value: unknown): unknown {
  try {
    return JSON.parse(
      JSON.stringify(value, (_k, v) =>
        typeof v === 'bigint'
          ? `${v}n`
          : v instanceof Uint8Array
            ? bytesText(v)
            : v !== null &&
                typeof v === 'object' &&
                (v as { type?: unknown }).type === 'Buffer' &&
                Array.isArray((v as { data?: unknown }).data)
              ? bytesText(Uint8Array.from((v as { data: number[] }).data))
              : isHandle(v)
                ? `<${handleOf(v)}>`
                : typeof v === 'function'
                  ? `<fn>`
                  : v instanceof Set
                    ? { set: [...(v as Set<unknown>)].map(String).sort() }
                    : v instanceof Map
                      ? { map: [...v.entries()] }
                      : v instanceof AbortSignal
                        ? '<signal>'
                        : v,
      ),
    )
  } catch {
    return String(value)
  }
}
function ev(kind: string, detail?: unknown) {
  if (!state.active) return
  state.events.push(
    detail === undefined ? { at: at(), kind } : { at: at(), kind, detail: clone(detail) },
  )
}
/** The caller frame of a draw: backend source, and not the persistence runtime's own bookkeeping. */
function callerFrame(): string {
  const frames = (new Error().stack ?? '').split('\n')
  return (frames[3] ?? '').replaceAll('\\', '/')
}
const bySource = (frame: string) =>
  frame.includes('/packages/backend/src/') &&
  !frame.includes('/packages/backend/src/platform/persistence/')
/**
 * The log capture: the recording writer, and a level a `LOG_LEVEL` in the environment cannot lower (it must not drop a
 * recorded line). Installed at load and again at the start of every recording — a shared app-pool batch
 * (`AW_TEST_SHARED_APP_POOL=1`) resets the logger after each test (`tests/helpers/sharedPoolReset.ts`), which would
 * otherwise leave every later scenario's lines uncaptured (RFC-695's golden reinstalls its capture the same way).
 */
function installLogCapture(): void {
  setLoggerStdoutWriterForTest((line: string) => {
    if (!state.active || line.includes('[db-slow]')) return
    state.logs.push(`${at()} ${line.replace(/^\S+\s+/, '').trim()}`)
  })
  configureLogger({ level: 'info' })
}
installLogCapture()
function takeHook(call: string): Hook | null {
  const index = state.hooks.findIndex((hook) => hook.call === call)
  if (index < 0) return null
  return state.hooks.splice(index, 1)[0]!
}
async function runHook(call: string, handle?: unknown): Promise<void> {
  const hook = takeHook(call)
  if (hook === null) return
  ev(`hook.${call}`)
  const active = state.active
  state.active = false
  try {
    await hook.run(handle)
  } finally {
    state.active = active
  }
}
function contended(call: string): void {
  if (state.busy?.call !== call) return
  state.busy = null
  ev(`contention.${call}`)
  throw state.provider === 'sqlite'
    ? Object.assign(new Error('injected writer contention'), { code: 'SQLITE_BUSY' })
    : Object.assign(new Error('injected serialization failure'), { code: '40001' })
}

const ORIGINAL = {
  ulid: ulidModule.monotonicFactory(),
  now: Date.now,
  publish: runtimeModule.publishCommittedEventsAfterCommit,
  loadTarget: nodeRollbackModule.loadRollbackTargetFrom,
  rollback: nodeRollbackModule.rollbackNodeRunWorktrees,
  kill: processModule.killStaleRunProcessTree,
  ownerless: ownedModule.assertTaskOwnerlessTx,
  lock: aggregateModule.taskAggregateWrite.lockTaskAggregateRoot,
  generation: generationModule.resolveTaskExecutionGenerationInTx,
  submit: admissionModule.submitTaskContinuation,
  lifecycleEvent: lifecycleEventModule.appendTaskLifecycleTransitionCommittedEvent,
}
mock.module('ulid', () => ({
  ...ulidModule,
  ulid: (seedTime?: number) => {
    if (state.active && bySource(callerFrame())) ev('id', { seeded: seedTime !== undefined })
    return ORIGINAL.ulid(seedTime)
  },
}))
Date.now = function now(): number {
  if (state.active && bySource(callerFrame())) ev('clock')
  return ORIGINAL.now.call(Date)
}
mock.module('@/platform/events/committed/runtime', () => ({
  ...runtimeModule,
  publishCommittedEventsAfterCommit: (
    handle: object,
    eventRefs: Parameters<typeof runtimeModule.publishCommittedEventsAfterCommit>[1],
  ) => {
    ev('publish', { handle: handleOf(handle), eventRefs })
    return ORIGINAL.publish(handle as never, eventRefs)
  },
}))
mock.module('@/modules/task-execution/infrastructure/nodeRollback', () => ({
  ...nodeRollbackModule,
  loadRollbackTargetFrom: async (
    queries: Parameters<typeof nodeRollbackModule.loadRollbackTargetFrom>[0],
    taskId: string,
  ) => {
    ev('rollback.loadTarget', taskId)
    const target = await ORIGINAL.loadTarget(queries, taskId)
    ev(
      'rollback.loadTarget.result',
      target === null ? null : { keys: Object.keys(target).sort(), ...target },
    )
    return target
  },
  rollbackNodeRunWorktrees: async (
    target: Parameters<typeof nodeRollbackModule.rollbackNodeRunWorktrees>[0],
    run: Parameters<typeof nodeRollbackModule.rollbackNodeRunWorktrees>[1],
    opts: Parameters<typeof nodeRollbackModule.rollbackNodeRunWorktrees>[2],
    log: Parameters<typeof nodeRollbackModule.rollbackNodeRunWorktrees>[3],
  ) => {
    const checkOnly = opts?.checkOnly === true
    ev(checkOnly ? 'git.checkBaseline' : 'git.reset', {
      runId: run.id,
      targetKeys: Object.keys(target).sort(),
      hasDb: target.db !== undefined,
      opts,
    })
    // The logger the effect was handed writes a probe line: the recorded log carries its name.
    log.warn('rfc694 golden: rollback logger probe', { runId: run.id, checkOnly })
    const missing = checkOnly ? state.script.baselineMissing : state.script.resetMissing
    if (missing?.includes(run.id))
      return {
        attempted: false,
        failures: [{ code: 'snapshot-missing', message: `snapshot of ${run.id} not found` }],
      }
    return { attempted: !checkOnly, failures: [] }
  },
}))
mock.module('@/platform/execution/local/process', () => ({
  ...processModule,
  killStaleRunProcessTree: async (
    run: Parameters<typeof processModule.killStaleRunProcessTree>[0] & { readonly id?: string },
    opts?: Parameters<typeof processModule.killStaleRunProcessTree>[1],
  ) => {
    const scripted = run.id === undefined ? undefined : state.script.kill?.[run.id]
    const outcome =
      (scripted as Awaited<ReturnType<typeof processModule.killStaleRunProcessTree>> | undefined) ??
      (await ORIGINAL.kill(run, opts))
    ev('process.kill', { runId: run.id, pid: run.pid ?? null, outcome })
    return outcome
  },
}))
mock.module('@/modules/task-execution/infrastructure/ownedTaskExecution', () => ({
  ...ownedModule,
  assertTaskOwnerlessTx: async (
    ...args: Parameters<typeof ownedModule.assertTaskOwnerlessTx>
  ): Promise<void> => {
    ev('protocol.ownerless', { handle: handleOf(args[0]), taskId: args[1] })
    await runHook('ownerless', args[0])
    contended('ownerless')
    return await ORIGINAL.ownerless(...args)
  },
}))
mock.module('@/modules/task-execution/infrastructure/taskDefinitionWriteParticipant', () => ({
  ...aggregateModule,
  taskAggregateWrite: {
    ...aggregateModule.taskAggregateWrite,
    lockTaskAggregateRoot: async (tx: PersistenceTx, taskId: string) => {
      ev('protocol.lockAggregate', { handle: handleOf(tx), taskId })
      return await ORIGINAL.lock(tx, taskId)
    },
  },
}))
mock.module('@/modules/task-execution/infrastructure/taskExecutionGeneration', () => ({
  ...generationModule,
  resolveTaskExecutionGenerationInTx: async (
    ...args: Parameters<typeof generationModule.resolveTaskExecutionGenerationInTx>
  ) => {
    ev('protocol.generation', { handle: handleOf(args[0]), taskId: args[1], request: args[2] })
    const seq = await ORIGINAL.generation(...args)
    ev('protocol.generation.result', seq)
    return seq
  },
}))
mock.module('@/modules/task-execution/infrastructure/taskContinuationAdmission', () => ({
  ...admissionModule,
  submitTaskContinuation: async (
    ...args: Parameters<typeof admissionModule.submitTaskContinuation>
  ) => {
    ev('protocol.submitContinuation', { handle: handleOf(args[0]), input: args[1] })
    contended('submitContinuation')
    const submitted = await ORIGINAL.submit(...args)
    ev('protocol.submitContinuation.result', submitted)
    return state.script.otherIntent === true
      ? { ...submitted, intentId: 'another-continuation' }
      : submitted
  },
}))
mock.module('@/modules/task-execution/infrastructure/taskLifecycleCommittedEvents', () => ({
  ...lifecycleEventModule,
  appendTaskLifecycleTransitionCommittedEvent: async (
    ...args: Parameters<typeof lifecycleEventModule.appendTaskLifecycleTransitionCommittedEvent>
  ) => {
    ev('protocol.lifecycleEvent', { handle: handleOf(args[0]), input: args[1] })
    return await ORIGINAL.lifecycleEvent(...args)
  },
}))

// ---------------------------------------------------------------- ports the scenarios script
const depsLog = createLogger('rfc694-golden.resume-dependencies')
/** Whether this activity call (counted per task within the call) reports a running driver. */
function activeNow(taskId: string): boolean {
  const n = (state.activity.get(taskId) ?? 0) + 1
  state.activity.set(taskId, n)
  return (state.script.activeCalls?.[taskId] ?? []).includes(n)
}
function activity() {
  return {
    isActive: (taskId: string) => {
      const active = activeNow(taskId)
      ev('activity.isActive', { taskId, active })
      return active
    },
    awaitReleasedSettled: async (taskId: string) => {
      ev('activity.awaitReleasedSettled', taskId)
    },
  }
}
function workspacePresence() {
  return {
    exists: async (path: string) => {
      const present = (state.script.present ?? []).includes(path)
      ev('workspace.exists', { path, present })
      return present
    },
  }
}
function historyRestrictions(db: PersistenceDb) {
  const real = epoch2RuntimeTestPorts(db).historyRestrictions
  return {
    async check(tx: PersistenceTx, request: HistoryRestrictionRequest) {
      state.history += 1
      const call = state.history
      ev('history.check', { call, handle: handleOf(tx), request })
      if (state.script.denyHistory?.includes(call)) {
        const decision = {
          allowed: false as const,
          code: 'history-only' as const,
          restrictions: [{ runId: request.nodeRunIds[0] ?? null, execution: 'history-only' }],
        }
        ev('history.decision', decision)
        return decision as never
      }
      const decision = await real.check(tx, request)
      ev('history.decision', decision)
      return decision
    },
  }
}
function persistenceFor(db: PersistenceDb) {
  const ports = o2Ports(db)
  const persistence = createTaskExecutionPersistence(db, {
    workspacePresence: workspacePresence(),
    terminalWorkspacePrune: { decide: async () => ({ prune: false }) },
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    collaborationReads: ports.collaborationReads,
    activeUsers: ports.memberAdmission.activeUsers,
    recoveryEvents: ports.recoveryEvents,
  } as never)
  return Object.freeze({
    ...persistence,
    runtimeLifecycle: {
      ...persistence.runtimeLifecycle,
      trySet: async (input: Parameters<typeof persistence.runtimeLifecycle.trySet>[0]) => {
        ev('lifecycle.trySet', input)
        const moved = await persistence.runtimeLifecycle.trySet(input)
        ev('lifecycle.trySet.result', moved)
        return moved
      },
    },
    recoveryAdministration: {
      ...persistence.recoveryAdministration,
      recordEvent: async (
        input: Parameters<typeof persistence.recoveryAdministration.recordEvent>[0],
      ) => {
        ev('recovery.recordEvent', input)
        return await persistence.recoveryAdministration.recordEvent(input)
      },
    },
  }) as typeof persistence
}
function leases(db: PersistenceDb) {
  const real = createRuntimeSessionLeaseOperations(db)
  return Object.freeze({
    ...real,
    repairAfterOrphanReap: async (nodeRunId?: string) => {
      ev('leases.repairAfterOrphanReap', nodeRunId ?? null)
      const scripted = nodeRunId === undefined ? undefined : state.script.repair?.[nodeRunId]
      const repaired = scripted ?? (await real.repairAfterOrphanReap(nodeRunId))
      ev('leases.repairAfterOrphanReap.result', repaired)
      return repaired
    },
  }) as typeof real
}
const SCHEDULER = Object.freeze({
  drive: async (request: unknown) => {
    ev('engine.drive', request)
  },
  cancelChild: async () => {},
  resumeChild: async () => {},
  isTaskActive: () => false,
})
/** The coordinator factory: records the drive profile and the submission; runs the admitted continuation if scripted. */
function coordinatorFactory() {
  let profiles = 0
  const coordinatorFor = (profile: {
    runConfig?: unknown
    failure?: unknown
    admittedContinuation?: { run(context: unknown): Promise<unknown> }
    engine?: unknown
  }) => {
    const n = ++profiles
    ev('coordinator.for', {
      n,
      keys: Object.keys(profile).sort(),
      runConfig: profile.runConfig ?? null,
      failure: profile.failure ?? null,
      engine:
        profile.engine === undefined
          ? null
          : profile.engine === SCHEDULER
            ? 'scheduler'
            : Object.keys(profile.engine as object).sort(),
    })
    return {
      submit: async (input: { taskId: string; intentId?: string; completionMode?: string }) => {
        ev('coordinator.submit', { n, input })
        await runHook('coordinator.submit')
        if (state.script.runContinuation === true && profile.admittedContinuation !== undefined) {
          const controller = new AbortController()
          try {
            const outcome = (await profile.admittedContinuation.run({
              intentKind: 'resume',
              taskId: input.taskId,
              execution: undefined,
              signal: controller.signal,
              runtime: { appHome: '/golden-home', runtime: {} },
            })) as { kind?: string }
            ev('coordinator.continuation', outcome)
            if (state.script.driveEngine === true && outcome.kind === 'ready')
              await (profile.engine as { drive(request: unknown): Promise<void> }).drive({
                taskId: input.taskId,
                appHome: '/golden-home',
                defaultNodeRetries: 2,
                signal: controller.signal,
                executionContext: undefined,
              })
          } catch (error) {
            ev('coordinator.continuation.error', describeError(error))
            throw error
          }
        }
        return { kind: 'accepted', taskId: input.taskId }
      },
    }
  }
  return Object.freeze({ session: coordinatorFor({}), coordinatorFor })
}
/** HEAD's resume dependencies (the participant's, less the stop surface). */
function resumeDependencies(db: PersistenceDb) {
  return {
    db,
    historyRestrictions: historyRestrictions(db),
    persistence: persistenceFor(db),
    runtimeSessionLeases: leases(db),
    workspacePresence: workspacePresence(),
    log: depsLog,
    activity: activity(),
    coordinatorFactory: coordinatorFactory(),
  }
}
/** The `children` participant as both composition roots build it. */
function participant(db: PersistenceDb) {
  return createChildTaskLifecycleParticipant({
    ...resumeDependencies(db),
    stop: {} as never,
  } as never)
}
const TOPOLOGY = Object.freeze({ schedulerDriver: SCHEDULER })
const RUN_CONFIG = Object.freeze({ appHome: '/golden-home', defaultNodeRetries: 2 })
function retryCommand(db: PersistenceDb, ids?: string[]) {
  return repositoryPreparationRetryCommand({
    db,
    historyRestrictions: historyRestrictions(db),
    coordinator: {
      submit: async (input: { taskId: string; intentId?: string; completionMode?: string }) => {
        ev('retry.coordinator.submit', input)
        return { kind: 'accepted', taskId: input.taskId } as never
      },
    },
    isTaskActive: (taskId: string) => {
      const active = activeNow(taskId)
      ev('retry.isTaskActive', { taskId, active })
      return active
    },
    awaitTaskSettled: async (taskId: string) => {
      ev('retry.awaitTaskSettled', taskId)
    },
    ...(ids === undefined
      ? {}
      : {
          id: () => {
            const id = ids.shift()
            ev('retry.id', id ?? null)
            if (id === undefined) throw new Error('golden id sequence exhausted')
            return id
          },
          now: () => {
            ev('retry.now')
            return 1_800_000_000_000
          },
        }),
  } as never)
}
const actor = (id: string) =>
  buildActor({
    user: { id, username: id, displayName: id, role: 'admin', status: 'active' },
    source: 'session',
  } as never)
/** The route operations as the composition builds them (the commands, the resume hand-over, the retry command). */
function operations(db: PersistenceDb) {
  const ports = o2Ports(db)
  return composeTaskRouteOperations(
    withO2Closure({
      executionPermits: {
        getTaskWriteSem: () => ({ acquire: async () => () => {}, run: async () => {} }),
        getTaskQuestionWriteSem: () => {
          throw new Error('not used')
        },
        gcTaskWriteSem: () => {},
      },
      taskMembership: o2TaskMembership(db),
      taskDeletionCollaboration: createTaskDeletionCollaborationParticipantInTx,
      tasksList: { publish: () => {} },
      memorySnapshots: composeTaskMemorySnapshotPort(),
      historyRestrictions: historyRestrictions(db),
      clarifyNav: ports.collaborationReads.clarifyNav,
      db,
      createWorkflowExecutionQueries,
      workflowName: workflowNameExpression,
      memberTaskIds: taskMembershipSubquery,
      nodeRunPrompts: composeNodeRunPromptOperations(createFileNodeRunPromptContent(Paths.runsDir)),
      effects: {} as never,
      workspaceReads: {
        exists: () => false,
        isGitWorkTree: async () => false,
        gitDiffSnapshot: async () => '',
        worktreeDiff: async () => ({ diff: '', truncated: false }),
        isolationRoot: () => '/iso',
      },
      reviewers: composeTaskReviewersPort({} as never, {} as never),
      owners: composeOwnerIdentityQueries(db),
      activity: activity(),
      validateHostWorkflow: async () => ({ ok: true, issues: [] }),
      canViewWorkflow: async () => true,
      readWorkflow: async () => null,
      resourceAuthorityFor: () => ({}) as never,
      launches: {} as never,
      persistence: persistenceFor(db),
      children: participant(db),
      topology: TOPOLOGY,
      resumeRuntimeFor: async () => ({ runConfig: RUN_CONFIG }),
      repositoryPreparationRetry: retryCommand(db),
      repair: { collaborationRuntime: {} as never, clarify: {} as never, review: {} as never },
    } as never),
  )
}

// ---------------------------------------------------------------- recording
interface RawExecute {
  execute(query: ReturnType<typeof sql.raw>): Promise<Iterable<unknown>>
}
async function tableNames(harness: ProviderHarness): Promise<string[]> {
  if (harness.applicationBinding.provider === 'sqlite') {
    const rows = harness.applicationBinding.db.$client
      .query(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
    return rows.map((row) => row.name)
  }
  const rows = await (harness.applicationBinding.db as unknown as RawExecute).execute(
    sql.raw(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE' ORDER BY table_name",
    ),
  )
  return [...rows].map((row) => (row as { name: string }).name)
}
async function dump(harness: ProviderHarness): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {}
  for (const name of await tableNames(harness)) {
    let rows: unknown[]
    if (harness.applicationBinding.provider === 'sqlite')
      rows = harness.applicationBinding.db.$client.query(`SELECT * FROM "${name}"`).all()
    else
      rows = [
        ...(await (harness.applicationBinding.db as unknown as RawExecute).execute(
          sql.raw(`SELECT * FROM "${name}"`),
        )),
      ]
    out[name] = rows.map((row) => JSON.stringify(clone(row))).sort()
  }
  return out
}
function diff(before: Record<string, string[]>, after: Record<string, string[]>) {
  const out: Record<string, { removed: string[]; added: string[] }> = {}
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const b = new Set(before[name] ?? [])
    const a = new Set(after[name] ?? [])
    const removed = [...b].filter((row) => !a.has(row))
    const added = [...a].filter((row) => !b.has(row))
    if (removed.length + added.length > 0) out[name] = { removed, added }
  }
  return out
}
function describeError(error: unknown) {
  const e = error as { code?: unknown; category?: unknown; message?: string; details?: unknown }
  return {
    class: (error as object)?.constructor?.name ?? typeof error,
    code: e.code ?? null,
    category: e.category ?? null,
    message: e.message ?? String(error),
    details: clone(e.details ?? null),
  }
}
function normalize(record: unknown): unknown {
  const ulids = new Map<string, string>()
  const digests = new Map<string, string>()
  const text = (value: string): string =>
    value
      .replace(
        /(?<![0-9A-Za-z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Za-z])/g,
        (m) => ulids.get(m) ?? (ulids.set(m, `<ulid${ulids.size}>`), ulids.get(m)!),
      )
      .replace(
        /\b[0-9a-f]{64}\b/g,
        (m) => digests.get(m) ?? (digests.set(m, `<sha${digests.size}>`), digests.get(m)!),
      )
      .replace(/\b[0-9a-f]{16}\b/g, '<hex16>')
      // Wall-clock values: epoch milliseconds from 2023-11 to 2099-11 and ISO times from 2025 to 2099.
      .replace(/\b(?:1[7-9]|[23]\d|40)\d{11}\b/g, '0')
      .replace(/20(2[5-9]|[3-9]\d)-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<wallIso>')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>')
      .split(Paths.root)
      .join('<HOME>')
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return text(value)
    if (typeof value === 'number') return value >= 1.7e12 && value < 4.1e12 ? '<wall>' : value
    if (Array.isArray(value)) return value.map(walk)
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {}
      for (const [key, inner] of Object.entries(value)) out[text(key)] = walk(inner)
      return out
    }
    return value
  }
  return walk(record)
}
const sha = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24)

/** One recorded call: outcome, side events (with the statements before each), hashes, logs. */
export interface TaskResumeRetryGoldenCall {
  readonly label: string
  readonly outcome: unknown
  readonly steps: readonly (readonly [number, string])[]
  readonly stepDetails: string
  readonly statementCount: number
  readonly statements: string
  readonly rows: string
  readonly logs: readonly string[]
}
/** The full normalized record of a call — for diagnosing a mismatch and for the gate's deep comparison. */
export interface TaskResumeRetryFullRecord {
  readonly label: string
  readonly outcome: unknown
  readonly statements: readonly unknown[]
  readonly events: readonly Ev[]
  readonly logs: readonly string[]
  readonly diff: Record<string, { removed: string[]; added: string[] }>
}
let calls: TaskResumeRetryGoldenCall[] = []
let full: TaskResumeRetryFullRecord[] = []

async function call(
  harness: ProviderHarness,
  label: string,
  script: Script,
  fn: () => Promise<unknown>,
) {
  const before = await dump(harness)
  state.events = []
  state.logs = []
  state.script = script
  state.activity = new Map()
  state.history = 0
  state.db = harness.db
  state.recording = harness.recordStatements()
  state.active = true
  let outcome: unknown
  try {
    outcome = { ok: clone(await fn()) }
  } catch (error) {
    outcome = { error: describeError(error) }
  }
  // Let after-commit work queued by the call settle inside the recording.
  await new Promise((resolve) => setTimeout(resolve, 0))
  state.active = false
  state.hooks = []
  state.busy = null
  state.script = {}
  const raw = state.recording!.dispatched.map((s) => ({
    sql: s.sql,
    values: clone(s.values),
    ...(s.failedWith === undefined ? {} : { failedWith: s.failedWith }),
    ...(dispatchedConnection(s) === undefined ? {} : { connection: dispatchedConnection(s) }),
  }))
  state.recording!.stop()
  state.recording = null
  const after = await dump(harness)
  const record = normalize({
    statements: raw,
    events: state.events,
    logs: state.logs,
    outcome,
    diff: diff(before, after),
  }) as Omit<TaskResumeRetryFullRecord, 'label'> & { statements: unknown[]; events: Ev[] }
  for (const table of Object.values(record.diff)) {
    table.removed.sort()
    table.added.sort()
  }
  full.push({ label, ...record })
  calls.push({
    label,
    outcome:
      (record.outcome as { ok?: unknown }).ok === undefined
        ? record.outcome
        : { ok: sha((record.outcome as { ok: unknown }).ok) },
    steps: record.events.map((event) => [event.at, event.kind] as const),
    stepDetails: sha(record.events.map((event) => event.detail ?? null)),
    statementCount: raw.length,
    statements: sha(record.statements),
    rows: sha(record.diff),
    logs: record.logs,
  })
}

// ---------------------------------------------------------------- worlds
const WT = '/golden/wt'
const NODES = (ids: readonly string[]) =>
  JSON.stringify({
    $schema_version: 2,
    inputs: [],
    nodes: ids.map((id) => ({
      id,
      kind: 'agent-single',
      agentName: 'fixture',
      promptTemplate: 'x',
    })),
    edges: [],
  })
const LINEAR = NODES(['a', 'b'])
const NEEDS_TRIGGER = JSON.stringify({
  $schema_version: 5,
  inputs: [],
  nodes: [
    {
      id: 'agent',
      kind: 'agent-single',
      agentName: 'fixture',
      promptTemplate: 'Review {{trigger.webhook.comment_text}}',
    },
  ],
  edges: [],
})
async function seedBase(db: PersistenceDb): Promise<void> {
  const { users } = tablesOf(db)
  for (const id of ['u_owner', 'u_actor'])
    await insertOne(db, users, {
      id,
      username: id,
      displayName: id,
      role: 'admin',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
    } as never)
  await workflowFixture(db, { id: 'wf1', name: 'wf one', definition: LINEAR, version: 1 } as never)
}
async function task(db: PersistenceDb, id: string, spec: Record<string, unknown> = {}) {
  await taskFixture(db, {
    id,
    name: `task ${id}`,
    workflowId: 'wf1',
    workflowSnapshot: LINEAR,
    workflowVersion: 1,
    repoPath: `/repo/${id}`,
    worktreePath: `${WT}/${id}`,
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status: 'interrupted',
    inputs: '{}',
    ownerUserId: 'u_owner',
    executionLineageId: id,
    startedAt: 1_000,
    finishedAt: 2_000,
    ...spec,
  } as never)
}
async function run(db: PersistenceDb, id: string, taskId: string, spec: Record<string, unknown>) {
  await nodeRunFixture(db, {
    id,
    taskId,
    iteration: 0,
    retryIndex: 0,
    startedAt: 1_100,
    finishedAt: 1_200,
    ...spec,
  } as never)
}
/** A repository preparation task stuck before its workspace (an unbound workspace, a cached source). */
async function prepTask(db: PersistenceDb, id: string, spec: Record<string, unknown> = {}) {
  await task(db, id, {
    repoPath: '',
    worktreePath: '',
    cachedRepoId: 'cached-1',
    status: 'failed',
    spaceKind: 'remote',
    inputs: { prompt: 'repair it' },
    errorSummary: 'old failure',
    errorMessage: 'old detail',
    failedNodeId: '__repo_prep__',
    gitUserName: 'Owner',
    gitUserEmail: 'owner@example.test',
    ...spec,
  })
}
async function lease(db: PersistenceDb, taskId: string, runId: string, sessionId: string) {
  const { runtimeSessionLeases } = tablesOf(db)
  await insertOne(db, runtimeSessionLeases, {
    protocol: 'opencode',
    sessionId,
    taskId,
    nodeId: 'a',
    createdNodeRunId: runId,
    leaseNodeRunId: runId,
    leaseNonceDigest: 'nonce',
    leasedAt: 1,
    resetPending: false,
  } as never)
}
async function owner(db: PersistenceDb, taskId: string) {
  const { taskExecutionOwners } = tablesOf(db)
  await insertOne(db, taskExecutionOwners, {
    taskId,
    ownerId: 'owner-1',
    daemonGeneration: 'gen-1',
    epoch: 1,
    state: 'claimed',
    leaseUntil: 9_000,
    revision: 1,
    lastHeartbeatAt: 1_200,
    updatedAt: 1_200,
  } as never)
}
async function intent(
  db: PersistenceDb,
  id: string,
  taskId: string,
  spec: Record<string, unknown>,
) {
  const { taskExecutionIntents } = tablesOf(db)
  await insertOne(db, taskExecutionIntents, {
    id,
    taskId,
    kind: 'resume',
    state: 'pending',
    source: 'internal',
    requestHash: `hash-${id}`,
    payloadJson: '{"event":"resume","v":1}',
    executionLineageId: taskId,
    continuationSlotKey: 'task-root',
    slotPathJson: '[]',
    operationGeneration: 1,
    expectedTaskRevision: 0,
    createdAt: 1_300,
    updatedAt: 1_300,
    ...spec,
  } as never)
}
/** A raw write on the root handle (a concurrent writer, outside the call's own statements). */
async function patch(db: PersistenceDb, table: string, set: string, where: string) {
  await raw(db, `UPDATE ${table} SET ${set} WHERE ${where}`)
}

async function remove(db: PersistenceDb, table: string, where: string) {
  await raw(db, `DELETE FROM ${table} WHERE ${where}`)
}

async function raw(db: PersistenceDb, text: string) {
  const statement = sql.raw(text)
  const handle = db as unknown as Partial<RawExecute> & { run?: (q: unknown) => unknown }
  if (typeof handle.execute === 'function') await handle.execute(statement)
  else await handle.run!(statement)
}

type Scenario = (harness: ProviderHarness) => Promise<void>
const scenarios = new Map<string, Scenario>()
const scenario = (name: string, fn: Scenario) => scenarios.set(name, fn)
const resumeInput = (taskId: string, extra: Record<string, unknown> = {}) =>
  ({ taskId, runtime: { runConfig: RUN_CONFIG }, ...extra }) as never

// ---------------------------------------------------------------- resume scenarios
scenario('R01 participant resume: admission, drive and the rollback after admission', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'r1')
  // Out of id order: the rollback targets come from a read without `ORDER BY`.
  await run(db, 'r1-m', 'r1', { nodeId: 'b', status: 'failed', pid: 4242 })
  await run(db, 'r1-c', 'r1', { nodeId: 'a', status: 'done' })
  await run(db, 'r1-z', 'r1', { nodeId: 'c', status: 'interrupted' })
  const present = [`${WT}/r1`]
  const children = participant(db)
  await call(
    h,
    'internal resume (no context): killed child, resets',
    { present, runContinuation: true, kill: { 'r1-m': 'killed' } },
    () => children.resume(resumeInput('r1'), TOPOLOGY as never),
  )
})
scenario('R02 participant resume with a command context and an actor', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'r2', { status: 'failed', errorSummary: 'boom', failedNodeId: 'a' })
  await run(db, 'r2-a', 'r2', { nodeId: 'a', status: 'failed' })
  const children = participant(db)
  const context = testTaskCommandContext()
  await call(h, 'resume with context and actor', { present: [`${WT}/r2`] }, () =>
    children.resume(
      {
        taskId: 'r2',
        runtime: { runConfig: RUN_CONFIG, actorUserId: 'u_actor' },
        context,
      } as never,
      TOPOLOGY as never,
    ),
  )
})
scenario('R03 prepare refusals: missing, active, status, finalized call row', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'busy')
  await task(db, 'done', { status: 'done' })
  await task(db, 'parent', { status: 'running', finishedAt: null })
  await run(db, 'call-done', 'parent', { nodeId: 'a', status: 'done' })
  await run(db, 'call-live', 'parent', { nodeId: 'b', status: 'running', finishedAt: null })
  await task(db, 'kid-done', { parentTaskId: 'parent', parentNodeRunId: 'call-done' })
  await task(db, 'kid-gone', { parentTaskId: 'parent', parentNodeRunId: 'call-live' })
  const children = participant(db)
  const present = [`${WT}/busy`, `${WT}/done`, `${WT}/kid-done`, `${WT}/kid-gone`]
  await call(h, 'missing task', { present }, () =>
    children.resume(resumeInput('missing'), TOPOLOGY as never),
  )
  await call(h, 'active at prepare', { present, activeCalls: { busy: [1] } }, () =>
    children.resume(resumeInput('busy'), TOPOLOGY as never),
  )
  await call(h, 'done is not resumable', { present }, () =>
    children.resume(resumeInput('done'), TOPOLOGY as never),
  )
  await call(h, 'child of a finalized call row', { present }, () =>
    children.resume(resumeInput('kid-done'), TOPOLOGY as never),
  )
  await call(h, 'child of a live call row: inherit-parent drive', { present }, () =>
    children.resume(resumeInput('kid-gone'), TOPOLOGY as never),
  )
})
scenario(
  'R04 frozen trigger: authoritative refusal, and a corrupt snapshot swallowed',
  async (h) => {
    const db = h.db
    await seedBase(db)
    await task(db, 'needs', { workflowSnapshot: NEEDS_TRIGGER })
    await task(db, 'corrupt', { workflowSnapshot: 'not-json', triggerContextJson: 'not-json' })
    await task(db, 'invalid', { triggerContextJson: 'not-json' })
    const children = participant(db)
    const present = [`${WT}/needs`, `${WT}/corrupt`, `${WT}/invalid`]
    await call(h, 'valid snapshot needs a trigger: 422', { present }, () =>
      children.resume(resumeInput('needs'), TOPOLOGY as never),
    )
    await call(h, 'corrupt snapshot with an invalid trigger: resumes', { present }, () =>
      children.resume(resumeInput('corrupt'), TOPOLOGY as never),
    )
    await call(h, 'valid snapshot with an invalid trigger', { present }, () =>
      children.resume(resumeInput('invalid'), TOPOLOGY as never),
    )
  },
)
scenario(
  'R05 workspace refusals: preparing, pruning, pruned, unbound, missing, members, fences',
  async (h) => {
    const db = h.db
    await seedBase(db)
    await prepTask(db, 'prep', { status: 'interrupted' })
    await run(db, 'prep-r', 'prep', { nodeId: '__repo_prep__', status: 'failed' })
    await task(db, 'pruning', {
      workspacePruningAt: 1_500,
      workspacePruneCause: 'webhook-terminal',
    })
    await task(db, 'pruned', { workspacePrunedAt: 1_600 })
    await task(db, 'unbound', { worktreePath: '', repoPath: '' })
    await task(db, 'gone')
    const members = (id: string) => ({
      repos: ['one', 'two'].map((mount, repoIndex) => ({
        repoIndex,
        mountPath: mount,
        repoPath: `/repo/${mount}`,
        branch: `agent-workflow/${id}`,
        worktreePath: `${WT}/${id}/${mount}`,
      })),
    })
    await task(db, 'members', members('members'))
    await task(db, 'member-left', members('member-left'))
    await task(db, 'closed', { sourceTerminationFence: 'closed' })
    await task(db, 'merged', { sourceTerminationFence: 'merged' })
    const children = participant(db)
    const present = [
      `${WT}/members`,
      `${WT}/member-left`,
      `${WT}/member-left/two`,
      `${WT}/closed`,
      `${WT}/merged`,
    ]
    for (const id of [
      'prep',
      'pruning',
      'pruned',
      'unbound',
      'gone',
      'members',
      'closed',
      'merged',
    ])
      await call(h, `refused: ${id}`, { present }, () =>
        children.resume(resumeInput(id), TOPOLOGY as never),
      )
    await call(h, 'one member worktree left: admitted', { present }, () =>
      children.resume(resumeInput('member-left'), TOPOLOGY as never),
    )
  },
)
scenario('R06 admission refusals: history, owner, CAS race, another winner', async (h) => {
  const db = h.db
  await seedBase(db)
  for (const id of ['hist', 'mode', 'owned', 'race', 'winner']) await task(db, id)
  await run(db, 'mode-a', 'mode', { nodeId: 'a', status: 'failed' })
  await patch(db, 'node_runs', "record_mode = 'history-only'", "id = 'mode-a'")
  await owner(db, 'owned')
  const children = participant(db)
  const present = ['hist', 'mode', 'owned', 'race', 'winner'].map((id) => `${WT}/${id}`)
  await call(h, 'history restriction denies', { present, denyHistory: [1] }, () =>
    children.resume(resumeInput('hist'), TOPOLOGY as never),
  )
  await call(h, 'history-only dependency', { present }, () =>
    children.resume(resumeInput('mode'), TOPOLOGY as never),
  )
  await call(h, 'claimed owner: the ownerless fence refuses', { present }, () =>
    children.resume(resumeInput('owned'), TOPOLOGY as never),
  )
  state.hooks.push({
    call: 'ownerless',
    run: () => patch(db, 'tasks', "status = 'failed'", "id = 'race'"),
  })
  await call(h, 'status moved before the CAS', { present }, () =>
    children.resume(resumeInput('race'), TOPOLOGY as never),
  )
  await call(h, 'another continuation won admission', { present, otherIntent: true }, () =>
    children.resume(resumeInput('winner'), TOPOLOGY as never),
  )
})
scenario('R07 drive returns and the drive-time conflicts', async (h) => {
  const db = h.db
  await seedBase(db)
  for (const id of ['d1', 'd2', 'd3', 'd4', 'd5']) await task(db, id)
  await intent(db, 'i-done', 'd1', { state: 'completed' })
  await intent(db, 'i-other', 'd2', { kind: 'retry-node' })
  // The payload must be JSON (a check constraint on both engines): an unparsable payload is unreachable; a foreign
  // shape is the reachable half of the same refusal.
  await intent(db, 'i-bad', 'd3', { payloadJson: '{"event":"resume","v":2}' })
  await intent(db, 'i-live', 'd4', { state: 'claimed' })
  const deps = resumeDependencies(db)
  const prepared = (taskId: string, intentId: string) =>
    ({ taskId, intentId, state: 'pending' }) as never
  await call(h, 'terminal intent: silent return', {}, () =>
    drivePreparedResume(
      deps as never,
      resumeInput('d1'),
      TOPOLOGY as never,
      prepared('d1', 'i-done'),
    ),
  )
  await call(h, 'another action owns the intent', {}, () =>
    drivePreparedResume(
      deps as never,
      resumeInput('d2'),
      TOPOLOGY as never,
      prepared('d2', 'i-other'),
    ),
  )
  await call(h, 'foreign intent payload', {}, () =>
    drivePreparedResume(
      deps as never,
      resumeInput('d3'),
      TOPOLOGY as never,
      prepared('d3', 'i-bad'),
    ),
  )
  await call(h, 'not admitted', {}, () =>
    drivePreparedResume(
      deps as never,
      resumeInput('d5'),
      TOPOLOGY as never,
      prepared('d5', 'nope'),
    ),
  )
  await call(h, 'identity changed before drive', {}, () =>
    drivePreparedResume(
      deps as never,
      resumeInput('d5'),
      TOPOLOGY as never,
      prepared('d4', 'i-live'),
    ),
  )
  await call(h, 'active at drive: silent return', { activeCalls: { d4: [1] } }, () =>
    drivePreparedResume(
      deps as never,
      resumeInput('d4'),
      TOPOLOGY as never,
      prepared('d4', 'i-live'),
    ),
  )
  await call(h, 'claimed intent drives (await-settle)', {}, () =>
    drivePreparedResume(
      deps as never,
      resumeInput('d4'),
      TOPOLOGY as never,
      prepared('d4', 'i-live'),
      { completionMode: 'await-settle' },
    ),
  )
})
scenario('R08 prepare then drive with a recovery continuation', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'c1')
  await run(db, 'c1-a', 'c1', { nodeId: 'a', status: 'interrupted' })
  const deps = resumeDependencies(db)
  const present = [`${WT}/c1`]
  let prepared: unknown
  await call(h, 'prepare', { present }, async () => {
    prepared = await prepareResume(deps as never, resumeInput('c1'))
    return prepared
  })
  const traces: unknown[] = []
  await call(
    h,
    'drive with the continuation (not ready)',
    { present, runContinuation: true, driveEngine: true },
    () =>
      drivePreparedResume(
        deps as never,
        resumeInput('c1'),
        TOPOLOGY as never,
        prepared as never,
        {
          continuation: {
            async prepare(_context: unknown, rollback: () => Promise<void>) {
              ev('continuation.prepare')
              await rollback()
              return { kind: 'ready' }
            },
            async ready(context: unknown) {
              ev('continuation.ready', context)
              traces.push('ready')
              return { kind: 'terminal-won' }
            },
          },
        } as never,
      ),
  )
  await task(db, 'c2')
  let second: unknown
  await call(h, 'prepare a second', { present: [`${WT}/c2`] }, async () => {
    second = await prepareResume(deps as never, resumeInput('c2'))
    return second
  })
  await call(
    h,
    'drive with a ready continuation: the engine drives',
    { present: [`${WT}/c2`], runContinuation: true, driveEngine: true },
    () =>
      drivePreparedResume(
        deps as never,
        resumeInput('c2'),
        TOPOLOGY as never,
        second as never,
        {
          continuation: {
            async prepare(_context: unknown, rollback: () => Promise<void>) {
              ev('continuation.prepare')
              await rollback()
              return { kind: 'ready' }
            },
            async ready(context: unknown) {
              ev('continuation.ready', context)
              return { kind: 'ready' }
            },
          },
        } as never,
      ),
  )
})
scenario(
  'R09 rollback outcomes: held leases, missing owner, unsafe kills, lost snapshots',
  async (h) => {
    const db = h.db
    await seedBase(db)
    const ids = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7', 'l8']
    for (const id of ids) await task(db, id)
    // l1: a held lease whose run is gone — taken after the admission (the history check would refuse it before).
    // l2: a held lease on a run the kill proves dead but the lease survives the repair.
    await run(db, 'l2-a', 'l2', { nodeId: 'a', status: 'interrupted', pid: 99 })
    await lease(db, 'l2', 'l2-a', 's2')
    // l3: a held lease whose kill outcome is unproven.
    await run(db, 'l3-a', 'l3', { nodeId: 'a', status: 'interrupted', pid: 98 })
    await lease(db, 'l3', 'l3-a', 's3')
    // l4: a lost baseline.
    await run(db, 'l4-a', 'l4', { nodeId: 'a', status: 'failed' })
    // l5: a rollback target whose kill failed.
    await run(db, 'l5-a', 'l5', { nodeId: 'a', status: 'failed', pid: 97 })
    // l6: the reset finds the snapshot gone; a held lease repaired.
    await run(db, 'l6-b', 'l6', { nodeId: 'b', status: 'failed' })
    await run(db, 'l6-a', 'l6', { nodeId: 'a', status: 'interrupted', pid: 96 })
    await lease(db, 'l6', 'l6-a', 's6')
    const children = participant(db)
    const present = ids.map((id) => `${WT}/${id}`)
    const base = { present, runContinuation: true }
    state.hooks.push({ call: 'coordinator.submit', run: () => lease(db, 'l1', 'l1-ghost', 's1') })
    await call(h, 'held lease taken after admission, its run missing', base, () =>
      children.resume(resumeInput('l1'), TOPOLOGY as never),
    )
    await call(
      h,
      'held lease kept after reap',
      { ...base, kill: { 'l2-a': 'not-alive' }, repair: { 'l2-a': 0 } },
      () => children.resume(resumeInput('l2'), TOPOLOGY as never),
    )
    await call(
      h,
      'held lease, window expired',
      { ...base, kill: { 'l3-a': 'window-expired' } },
      () => children.resume(resumeInput('l3'), TOPOLOGY as never),
    )
    await call(h, 'baseline missing', { ...base, baselineMissing: ['l4-a'] }, () =>
      children.resume(resumeInput('l4'), TOPOLOGY as never),
    )
    await call(h, 'kill failed', { ...base, kill: { 'l5-a': 'kill-failed' } }, () =>
      children.resume(resumeInput('l5'), TOPOLOGY as never),
    )
    await call(h, 'plain run, the engine drives', { ...base, driveEngine: true }, () =>
      children.resume(resumeInput('l7'), TOPOLOGY as never),
    )
    state.hooks.push({
      call: 'coordinator.submit',
      run: async () => {
        const { tasks } = tablesOf(db)
        await db.delete(tasks).where(sql`${tasks.id} = 'l8'`)
      },
    })
    await call(h, 'the task vanished before the rollback', base, () =>
      children.resume(resumeInput('l8'), TOPOLOGY as never),
    )
    await call(
      h,
      'held lease repaired, reset finds the snapshot gone',
      { ...base, kill: { 'l6-a': 'killed' }, repair: { 'l6-a': 1 }, resetMissing: ['l6-b'] },
      () => children.resume(resumeInput('l6'), TOPOLOGY as never),
    )
  },
)
scenario('R10 the admission replays on writer contention', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'w1')
  await task(db, 'w2')
  await run(db, 'w1-a', 'w1', { nodeId: 'a', status: 'failed' })
  const children = participant(db)
  const present = [`${WT}/w1`, `${WT}/w2`]
  state.busy = { call: 'submitContinuation' }
  await call(h, 'contention at the submit (after the generation opened)', { present }, () =>
    children.resume(resumeInput('w1'), TOPOLOGY as never),
  )
  state.busy = { call: 'ownerless' }
  await call(h, 'contention at the ownerless fence', { present }, () =>
    children.resume(resumeInput('w2'), TOPOLOGY as never),
  )
})
scenario('R11 the engine resumeChild and the route resume', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'p', { status: 'running', finishedAt: null })
  await run(db, 'p-call', 'p', { nodeId: 'a', status: 'running', finishedAt: null })
  await task(db, 'k', { parentTaskId: 'p', parentNodeRunId: 'p-call' })
  await task(db, 'route')
  const runtime = composeTaskExecutionRuntime({
    participants: { children: participant(db), drive: {} as never, activity: activity() } as never,
    readModels: {} as never,
  })
  const ops = operations(db)
  const present = [`${WT}/k`, `${WT}/route`]
  await call(h, 'engine resumeChild', { present }, () =>
    runtime.schedulerDriver.resumeChild!({
      taskId: 'k',
      runtime: { runConfig: { ...RUN_CONFIG, maxConcurrentNodes: 3 } },
    } as never),
  )
  const context = testTaskCommandContext()
  await call(h, 'route resume', { present }, () =>
    ops.resume({ actor: actor('u_actor'), taskId: 'route', context } as never),
  )
})

// ---------------------------------------------------------------- retry scenarios
scenario('T01 retry without and with an authorization', async (h) => {
  const db = h.db
  await seedBase(db)
  await prepTask(db, 'p1')
  await run(db, 'p1-r1', 'p1', { nodeId: '__repo_prep__', status: 'interrupted', retryIndex: 1 })
  await run(db, 'p1-r0', 'p1', { nodeId: '__repo_prep__', status: 'done', retryIndex: 0 })
  await prepTask(db, 'p2', { status: 'canceled', repoGroupId: 'grp-1', cachedRepoId: null })
  await run(db, 'p2-r0', 'p2', { nodeId: '__repo_prep__', status: 'failed' })
  await call(h, 'boot retry (no authorization), scripted ids', {}, () =>
    retryCommand(db, ['operation-1', 'intent-1']).retry('p1'),
  )
  const context = testTaskCommandContext()
  await call(h, 'actor retry with its command context', {}, () =>
    retryCommand(db).retry('p2', { actorUserId: 'u_actor', context } as never),
  )
})
scenario('T02 retry refusals before admission', async (h) => {
  const db = h.db
  await seedBase(db)
  await prepTask(db, 'busy')
  await prepTask(db, 'running', { status: 'running', finishedAt: null })
  await task(db, 'bound', { status: 'failed' })
  await prepTask(db, 'pruned', { workspacePrunedAt: 1_600 })
  await prepTask(db, 'pruning', {
    workspacePruningAt: 1_500,
    workspacePruneCause: 'webhook-terminal',
  })
  await prepTask(db, 'closed', { sourceTerminationFence: 'closed' })
  await prepTask(db, 'merged', { sourceTerminationFence: 'merged' })
  await prepTask(db, 'no-run')
  await prepTask(db, 'done-run')
  await run(db, 'done-run-r', 'done-run', { nodeId: '__repo_prep__', status: 'done' })
  await prepTask(db, 'no-source', { cachedRepoId: null })
  await run(db, 'no-source-r', 'no-source', { nodeId: '__repo_prep__', status: 'failed' })
  await prepTask(db, 'half-git', { gitUserEmail: null })
  await run(db, 'half-git-r', 'half-git', { nodeId: '__repo_prep__', status: 'failed' })
  await call(h, 'missing', {}, () => retryCommand(db).retry('missing'))
  await call(h, 'active', { activeCalls: { busy: [1] } }, () => retryCommand(db).retry('busy'))
  for (const id of [
    'running',
    'bound',
    'pruned',
    'pruning',
    'closed',
    'merged',
    'no-run',
    'done-run',
    'no-source',
    'half-git',
  ])
    await call(h, `refused: ${id}`, {}, () => retryCommand(db).retry(id))
})
scenario('T03 retry admission: owner fence, CAS race and writer contention', async (h) => {
  const db = h.db
  await seedBase(db)
  for (const id of ['owned', 'race', 'busy1']) {
    await prepTask(db, id)
    await run(db, `${id}-r`, id, { nodeId: '__repo_prep__', status: 'failed' })
  }
  await owner(db, 'owned')
  await call(h, 'claimed owner', {}, () => retryCommand(db).retry('owned'))
  state.hooks.push({
    call: 'ownerless',
    run: () => patch(db, 'tasks', "status = 'interrupted'", "id = 'race'"),
  })
  await call(h, 'status moved before the CAS', {}, () => retryCommand(db).retry('race'))
  state.busy = { call: 'submitContinuation' }
  await call(h, 'contention at the submit', {}, () =>
    retryCommand(db, ['operation-b', 'intent-b']).retry('busy1'),
  )
})
scenario('T04 the route retry of __repo_prep__ and the boot auto-resume', async (h) => {
  const db = h.db
  await seedBase(db)
  await prepTask(db, 'route-prep')
  await run(db, 'route-prep-r', 'route-prep', { nodeId: '__repo_prep__', status: 'failed' })
  await prepTask(db, 'auto-prep', { status: 'interrupted', errorSummary: 'daemon-restart' })
  await run(db, 'auto-prep-r', 'auto-prep', { nodeId: '__repo_prep__', status: 'interrupted' })
  await task(db, 'auto-run', { errorSummary: 'daemon-restart' })
  await run(db, 'auto-run-a', 'auto-run', { nodeId: 'a', status: 'interrupted' })
  const ops = operations(db)
  const context = testTaskCommandContext()
  await call(h, 'route retry of the preparation', {}, () =>
    ops.retry({
      actor: actor('u_actor'),
      taskId: 'route-prep',
      nodeRunId: 'route-prep-r',
      cascade: true,
      context,
    } as never),
  )
  const persistence = persistenceFor(db)
  const children = participant(db)
  const auto = composeTaskAutoResumeCommand({
    recovery: persistence.recoveryAdministration,
    resume: {
      resume: async (taskId: string) => {
        await children.resume(
          { taskId, runtime: { runConfig: RUN_CONFIG } } as never,
          TOPOLOGY as never,
        )
      },
    },
    repositoryPreparation: retryCommand(db),
  })
  await call(h, 'boot auto-resume: one preparation, one run', { present: [`${WT}/auto-run`] }, () =>
    auto.run({
      breaker: { maxPerWindow: 5, windowMs: 60_000 },
      taskIds: ['auto-prep', 'auto-run'],
    }),
  )
})

// ---------------------------------------------------------------- the two guards
scenario('G01 the history check batches 401 dependencies', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'wide')
  await task(db, 'wide-bad')
  for (let i = 400; i >= 0; i--) {
    const n = String(i).padStart(3, '0')
    // No explicit `seq`: the fixture allocates it in insertion order on both engines (an explicit one is not carried to
    // PostgreSQL's run sequence, and the history read's `ORDER BY seq` would then tie and follow the plan).
    await run(db, `wide-${n}`, 'wide', { nodeId: `n${n}`, status: 'failed' })
    await run(db, `bad-${n}`, 'wide-bad', { nodeId: `n${n}`, status: 'failed' })
  }
  await patch(db, 'node_runs', "record_mode = 'history-only'", "id = 'bad-000'")
  // The fixture selects every run; the history check reads the selections without `ORDER BY` (H1, kept as HEAD's) and
  // its batches follow that order, which PostgreSQL's plan decides for 401 rows (an index scan on the slot key or a heap
  // scan). With no selection rows the 401 dependencies come from the run history, ordered by its sequence on both
  // engines; the small worlds of the other scenarios keep their selections.
  await remove(db, 'node_run_selections', "task_id in ('wide', 'wide-bad')")
  const deps = resumeDependencies(db)
  const present = [`${WT}/wide`, `${WT}/wide-bad`]
  await call(h, 'two batches, all executable', { present }, () =>
    prepareResume(deps as never, resumeInput('wide')),
  )
  await call(h, 'two batches, the last holds a history-only run', { present }, () =>
    prepareResume(deps as never, resumeInput('wide-bad')),
  )
})
scenario('G02 the route node retry checks the history in both transactions', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'nr', { status: 'failed' })
  await run(db, 'nr-a', 'nr', { nodeId: 'a', status: 'failed' })
  await task(db, 'nr2', { status: 'failed' })
  await run(db, 'nr2-a', 'nr2', { nodeId: 'a', status: 'failed' })
  const ops = operations(db)
  const retry = (taskId: string, nodeRunId: string) =>
    ops.retry({
      actor: actor('u_actor'),
      taskId,
      nodeRunId,
      cascade: false,
      context: testTaskCommandContext(),
    } as never)
  await call(h, 'the snapshot read denies', { denyHistory: [1] }, () => retry('nr', 'nr-a'))
  await call(h, 'the admission denies', { denyHistory: [2] }, () => retry('nr2', 'nr2-a'))
})
scenario('G03 the frozen trigger preflight', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'ok')
  await task(db, 'invalid', { triggerContextJson: 'not-json' })
  await task(db, 'corrupt', { workflowSnapshot: 'not-json', triggerContextJson: 'not-json' })
  await task(db, 'needs', { workflowSnapshot: NEEDS_TRIGGER })
  await task(db, 'needs-ok', {
    workflowSnapshot: NEEDS_TRIGGER,
    triggerContextJson: JSON.stringify({
      trigger: { webhook: { event_type: 'note', comment_text: 'ship it' } },
    }),
  })
  await run(db, 'invalid-a', 'invalid', { nodeId: 'a', status: 'failed' })
  for (const id of ['ok', 'invalid', 'corrupt', 'needs', 'needs-ok', 'missing'])
    await call(h, `preflight: ${id}`, {}, () => frozenTriggerPreflight(db, id))
  await call(h, 'candidate replaces the definition, not the trigger', {}, () =>
    frozenTriggerPreflight(db, 'ok', { workflowSnapshot: NEEDS_TRIGGER, refClosureJson: null }),
  )
  const ops = operations(db)
  await call(h, 'route node retry: the preflight refuses before admission', {}, () =>
    ops.retry({
      actor: actor('u_actor'),
      taskId: 'invalid',
      nodeRunId: 'invalid-a',
      cascade: false,
      context: testTaskCommandContext(),
    } as never),
  )
})

export const TASK_RESUME_RETRY_GOLDEN_SCENARIOS = [...scenarios.keys()]

/** PostgreSQL only: keep the planner statistics where the fixture was recorded (no autovacuum on this database). */
async function freezePlannerStatistics(harness: ProviderHarness): Promise<void> {
  if (harness.applicationBinding.provider !== 'postgresql') return
  const rows = (await (
    harness.applicationBinding.db as unknown as { execute(q: unknown): Promise<unknown[]> }
  ).execute(sql.raw('SELECT current_schema() AS name'))) as { name: string }[]
  const schema = [...rows][0]!.name
  await harness.executeFixtureDdl(
    `DO $$ DECLARE t record; BEGIN FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = '${schema}' LOOP ` +
      `EXECUTE format('ALTER TABLE %I.%I SET (autovacuum_enabled = false)', '${schema}', t.tablename); END LOOP; END $$`,
  )
}

/** Records one scenario on the harness's engine (each scenario its own world on a clean database). */
export async function recordTaskResumeRetryGolden(
  harness: ProviderHarness,
  name: string,
): Promise<readonly TaskResumeRetryGoldenCall[]> {
  calls = []
  full = []
  // One-shot hooks and injections are reset at the start of each recording (a timed-out body is not cancelled).
  state.hooks = []
  state.busy = null
  state.script = {}
  state.activity = new Map()
  installLogCapture()
  await freezePlannerStatistics(harness)
  state.db = harness.db
  state.provider = harness.applicationBinding.provider
  try {
    await scenarios.get(name)!(harness)
  } finally {
    state.hooks = []
    state.busy = null
  }
  return calls
}

/** The full normalized records of the last recorded scenario (diagnostics and the gate's deep comparison). */
export function lastTaskResumeRetryFullRecords(): readonly TaskResumeRetryFullRecord[] {
  return full
}
