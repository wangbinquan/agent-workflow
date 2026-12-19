// RFC-692 (RFC-294 S15 batch 8) — the task cancel's and the task delete's dual-engine goldens: one world per scenario,
// driven through entry points whose signatures RFC-692 keeps — the `children` participant's `cancel`
// (`createChildTaskLifecycleParticipant(...)`, as every caller reaches it), the HEAD-signature cancel helper with its
// `beforeStatusCas` seam (`tests/helpers/cancelEngine.ts`), the route operations' `cancel` and `delete`
// (`composeTaskRouteOperations(...)`), the engine's `cancelChild` (`composeTaskExecutionRuntime(...)`) and the provider
// runtime's cancellation command. Recorded at HEAD 1ac7db6 (before the cancel and the delete moved to application; the
// same entry points existed there) into `tests/fixtures/rfc692-task-cancel-delete-goldens.json` and replayed on the
// moved code, never re-recorded.
//
// Per call it keeps the outcome (the response's hash, or the error's class, code, category, message and details), every
// side event in order — the review mutation slot (reserve, enter, exit), the prune policy, the stop surface (task and owner
// tokens, the stop request with its cause, the wait and how it ended), the five-second timer and its clearing, the
// ownership read and recovery mark, the node-run CAS, intent terminalization and lifecycle event write protocol calls with
// their handle, the after-commit publication with its handle, the write permit's acquire and release, activity, the
// deletion participant's and collaboration's factory and member calls with their handle, the claim protocol, the
// maintenance store, the statistics observation, the deletion effects, the `task.deleted` frames, clock draws
// (`Date.now`, except the PostgreSQL runtime's own connection bookkeeping) and id draws (`ulid`) made by backend source —
// each with the number of statements dispatched before it, a hash of the events' details, a hash of the whole statement
// stream (SQL, bound values, failures and — on PostgreSQL — the connection each ran on; BEGIN / COMMIT / ROLLBACK
// included), a hash of the per-table row difference (rows sorted again once their ids are numbered; committed events
// included) and the log lines (the slow-statement logger is timing, not behaviour, and is dropped). ULIDs, digests and
// wall-clock values are numbered or masked by first appearance (wall clock on word boundaries). On PostgreSQL each scenario
// first turns autovacuum off for its database's tables (several reads have no `ORDER BY`), and every scenario is its own
// world on a clean database. The cancel's five-second stop wait runs on a fast timer here: the helper records the timer's
// delay and fires a 5,000 ms timer set by backend source at once (production keeps the real timer; a stop that settles
// first still wins, since it resolves before the timer's macrotask). Races are one-shot hooks on a named call (the write
// permit, the stop request, the ownership read, the node-run CAS), never a proxied handle; a SQLite writer-contention
// replay is a one-shot `SQLITE_BUSY` thrown at a named call inside the transaction and a PostgreSQL replay a one-shot
// `40001` (the cancel's serializable primitive replays it; the delete's `transaction` does not).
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
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { composeTaskExecutionRuntime } from '@/modules/task-execution/composition/runtimeAssembly'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { composeTaskRouteOperations } from '@/modules/task-execution/composition/taskRouteOperations'
import {
  createOwnershipToken,
  createWorkerIdentity,
  type OwnershipToken,
} from '@/modules/task-execution/domain/ownership'
import type { TerminalWorkspacePruneDecision } from '@/modules/task-execution/domain/terminalWorkspacePrune'
import { createChildTaskLifecycleParticipant } from '@/modules/task-execution/infrastructure/childTaskLifecycleParticipant'
import * as protocolModule from '@/modules/task-execution/infrastructure/nodeRunWriteProtocol'
import { testReviewMutationQueue } from './reviewMutationQueue'
import * as deletionParticipantModule from '@/modules/task-execution/infrastructure/taskDeletionParticipant'
import * as intentModule from '@/modules/task-execution/infrastructure/taskExecutionIntentTerminalPersistence'
import * as lifecycleEventModule from '@/modules/task-execution/infrastructure/taskLifecycleCommittedEvents'
import * as claimModule from '@/modules/task-execution/infrastructure/terminalMaintenanceClaim'
import * as maintenanceModule from '@/modules/task-execution/infrastructure/terminalMaintenancePersistence'
import { Paths } from '@/platform/configuration/installationPaths'
import * as runtimeModule from '@/platform/events/committed/runtime'
import { configureLogger, setLoggerStdoutWriterForTest } from '@/platform/logging/logger'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { cancelViaEngine } from './cancelEngine'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { createEachProviderTaskExecution } from './eachProviderTaskExecution'
import { nodeRunFixture, taskFixture, taskRepoFixture, workflowFixture } from './model'
import { o2Ports, o2TaskMembership, withO2Closure } from './o2Closure'
import { dispatchedConnection, type DispatchedStatement } from './statementRecorder'
import { taskMembershipSubquery } from './taskMembershipFacts'
import { testTaskCommandContext } from './taskCommandContext'
import type { ProviderHarness } from './eachProvider'
import { dumpGoldenDb } from './goldenDbSnapshot'
import { productionTaskSnapshot, clonedProductionStatement } from './productionTaskGolden'

// ---------------------------------------------------------------- instrumentation
type Ev = { at: number; kind: string; detail?: unknown }
/** A one-shot hook run at the named call (its statements are recorded, its events are not). */
type Hook = { readonly call: string; readonly run: (handle?: unknown) => Promise<void> | void }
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
  /** Fire a 5,000 ms timer set by backend source at once (the cancel's stop wait, when the scripted stop never ends). */
  fastTimers: false,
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
function cloneJson(value: unknown): string {
  try {
    const text = JSON.stringify(value, (_k, v) =>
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
                    : v,
    )
    return text === undefined ? JSON.stringify(String(value)) : text
  } catch {
    return JSON.stringify(String(value))
  }
}
function clone(value: unknown): unknown {
  return JSON.parse(cloneJson(value))
}
function ev(kind: string, detail?: unknown) {
  if (!state.active) return
  state.events.push(
    detail === undefined ? { at: at(), kind } : { at: at(), kind, detail: clone(detail) },
  )
}
/** The caller frame of a draw: backend source, and not the PostgreSQL runtime's own bookkeeping. */
function callerFrame(): string {
  const frames = (new Error().stack ?? '').split('\n')
  return (frames[3] ?? '').replaceAll('\\', '/')
}
const bySource = (frame: string) =>
  frame.includes('/packages/backend/src/') &&
  !frame.includes('/packages/backend/src/platform/persistence/')
setLoggerStdoutWriterForTest((line: string) => {
  if (!state.active || line.includes('[db-slow]')) return
  state.logs.push(`${at()} ${line.replace(/^\S+\s+/, '').trim()}`)
})
// A `LOG_LEVEL` in the environment must not drop a recorded line.
configureLogger({ level: 'info' })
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
/** A synchronous hook (the bun:sqlite client writes on the transaction's own connection). */
function runSyncHook(call: string): void {
  const hook = takeHook(call)
  if (hook === null) return
  ev(`hook.${call}`)
  const active = state.active
  state.active = false
  try {
    void hook.run()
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
/** A copy of an object whose methods record their calls before delegating (with the original as `this`). */
function delegating<T extends object>(
  target: T,
  onCall: (method: string, args: unknown[]) => void,
  before?: (method: string, args: unknown[]) => Promise<void> | void,
): T {
  const out: Record<PropertyKey, unknown> = {}
  for (
    let layer: object | null = target;
    layer !== null && layer !== Object.prototype;
    layer = Object.getPrototypeOf(layer) as object | null
  )
    for (const key of Reflect.ownKeys(layer)) {
      if (key in out || key === 'constructor') continue
      const value = (target as Record<PropertyKey, unknown>)[key]
      out[key] =
        typeof value === 'function' && typeof key === 'string'
          ? (...args: unknown[]) => {
              onCall(key, args)
              const pending = before?.(key, args)
              if (pending instanceof Promise)
                return pending.then(() =>
                  (value as (...a: unknown[]) => unknown).apply(target, args),
                )
              return (value as (...a: unknown[]) => unknown).apply(target, args)
            }
          : value
    }
  return out as T
}

const ORIGINAL = {
  ulid: ulidModule.monotonicFactory(),
  now: Date.now,
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  // RFC-711: the legacy fixtures' shared queue (the cancel takes its slot from the participant's queue, wrapped below).
  reserve: testReviewMutationQueue.reserve,
  publish: runtimeModule.publishCommittedEventsAfterCommit,
  cas: protocolModule.compareAndWriteNodeRunInTx,
  terminalize: intentModule.terminalizeTaskExecutionIntentsInTx,
  lifecycleEvent: lifecycleEventModule.appendTaskLifecycleTransitionCommittedEvent,
  deletionParticipant: deletionParticipantModule.createTaskDeletionParticipantInTx,
  assertClaim: claimModule.assertTerminalMaintenanceClaimTx,
  transitionClaim: claimModule.transitionTerminalMaintenanceClaimTx,
  Maintenance: maintenanceModule.DrizzleTerminalMaintenancePersistence,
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
const ourTimers = new Set<unknown>()
globalThis.setTimeout = function setTimeoutRecorded(
  handler: (...args: unknown[]) => void,
  ms?: number,
  ...rest: unknown[]
) {
  if (state.active && bySource(callerFrame())) {
    ev('timer', { ms: ms ?? 0 })
    const fast = state.fastTimers && ms === 5_000
    const timer = ORIGINAL.setTimeout(handler, fast ? 0 : ms, ...rest)
    ourTimers.add(timer)
    return timer
  }
  return ORIGINAL.setTimeout(handler, ms, ...rest)
} as typeof setTimeout
globalThis.clearTimeout = function clearTimeoutRecorded(timer?: unknown) {
  if (state.active && ourTimers.has(timer)) {
    ourTimers.delete(timer)
    ev('timer.clear')
  }
  return ORIGINAL.clearTimeout(timer as never)
} as typeof clearTimeout
let slotSeq = 0
/**
 * RFC-711: the cancel takes its slot from the queue it is given. The recorded slot events wrap the legacy fixtures' shared
 * queue's reservation (at HEAD they wrapped the module's `reserveTaskReviewMutationSlot`, which every cancel took), so the
 * participant below and every helper that hands the shared queue reserve through this one.
 */
const recordingQueue: typeof testReviewMutationQueue = Object.freeze({
  ...testReviewMutationQueue,
  reserve: (taskId: string) => {
    const n = ++slotSeq
    ev('slot.reserve', { n, taskId })
    const enter = ORIGINAL.reserve(taskId)
    return <T>(work: () => Promise<T>) =>
      enter(async () => {
        ev('slot.enter', { n })
        try {
          return await work()
        } finally {
          ev('slot.exit', { n })
        }
      })
  },
})
mock.module('./reviewMutationQueue', () => ({ testReviewMutationQueue: recordingQueue }))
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
mock.module('@/modules/task-execution/infrastructure/nodeRunWriteProtocol', () => ({
  ...protocolModule,
  compareAndWriteNodeRunInTx: (
    ...args: Parameters<typeof protocolModule.compareAndWriteNodeRunInTx>
  ) => {
    const [tx, nodeRunId, , identity, write] = args
    ev('protocol.nodeRunCas', { handle: handleOf(tx), nodeRunId, identity, write: write ?? null })
    if (state.hooks.some((hook) => hook.call === 'nodeRunCas') || state.busy?.call === 'nodeRunCas')
      return runHook('nodeRunCas', tx).then(() => {
        contended('nodeRunCas')
        return ORIGINAL.cas(...args)
      })
    return ORIGINAL.cas(...args)
  },
}))
mock.module(
  '@/modules/task-execution/infrastructure/taskExecutionIntentTerminalPersistence',
  () => ({
    ...intentModule,
    terminalizeTaskExecutionIntentsInTx: (
      ...args: Parameters<typeof intentModule.terminalizeTaskExecutionIntentsInTx>
    ) => {
      ev('protocol.terminalizeIntents', { handle: handleOf(args[0]), input: args[1] })
      contended('terminalizeIntents')
      return ORIGINAL.terminalize(...args)
    },
  }),
)
mock.module('@/modules/task-execution/infrastructure/taskLifecycleCommittedEvents', () => ({
  ...lifecycleEventModule,
  appendTaskLifecycleTransitionCommittedEvent: (
    ...args: Parameters<typeof lifecycleEventModule.appendTaskLifecycleTransitionCommittedEvent>
  ) => {
    ev('protocol.lifecycleEvent', { handle: handleOf(args[0]), input: args[1] })
    return ORIGINAL.lifecycleEvent(...args)
  },
}))
mock.module('@/modules/task-execution/infrastructure/taskDeletionParticipant', () => ({
  ...deletionParticipantModule,
  createTaskDeletionParticipantInTx: (tx: Parameters<typeof ORIGINAL.deletionParticipant>[0]) => {
    const handle = handleOf(tx)
    ev('factory.deletionParticipant', { handle })
    return delegating(
      ORIGINAL.deletionParticipant(tx),
      (method, args) => ev(`deletion.${method}`, { handle, args }),
      (method) => {
        if (state.busy?.call === `deletion.${method}`) contended(`deletion.${method}`)
      },
    )
  },
}))
mock.module('@/modules/task-execution/infrastructure/terminalMaintenanceClaim', () => ({
  ...claimModule,
  assertTerminalMaintenanceClaimTx: (...args: Parameters<typeof ORIGINAL.assertClaim>) => {
    ev('claim.assert', { handle: handleOf(args[0]), input: args[1] })
    return ORIGINAL.assertClaim(...args)
  },
  transitionTerminalMaintenanceClaimTx: (...args: Parameters<typeof ORIGINAL.transitionClaim>) => {
    ev('claim.transitionTx', { handle: handleOf(args[0]), input: args[1] })
    return ORIGINAL.transitionClaim(...args)
  },
}))
class RecordedMaintenance extends ORIGINAL.Maintenance {
  constructor(...args: ConstructorParameters<typeof ORIGINAL.Maintenance>) {
    super(...args)
    ev('factory.maintenance', { handle: handleOf(args[0]) })
  }
  override async snapshotTree(rootTaskId: string) {
    ev('maintenance.snapshotTree', rootTaskId)
    return await super.snapshotTree(rootTaskId)
  }
  override async claim(input: Parameters<InstanceType<typeof ORIGINAL.Maintenance>['claim']>[0]) {
    ev('maintenance.claim', input)
    return await super.claim(input)
  }
  override async transition(
    input: Parameters<InstanceType<typeof ORIGINAL.Maintenance>['transition']>[0],
  ) {
    ev('maintenance.transition', input)
    return await super.transition(input)
  }
}
mock.module('@/modules/task-execution/infrastructure/terminalMaintenancePersistence', () => ({
  ...maintenanceModule,
  DrizzleTerminalMaintenancePersistence: RecordedMaintenance,
}))

// ---------------------------------------------------------------- ports the scenarios script
interface StopScript {
  /** The live driver's token per task (`tokenForTask`). */
  readonly taskTokens?: Readonly<Record<string, OwnershipToken>>
  /** The token a claimed owner row resolves to (`tokenForOwner`). */
  readonly ownerTokens?: Readonly<Record<string, OwnershipToken>>
  /** How the stop wait ends: the driver releases, or never (the five-second timer fires). */
  readonly stopped?: 'released' | 'never'
}
let ticketSeq = 0
/**
 * The scripted stop surface. Its methods read the script through `this`, as the task driver registry the production
 * factory binds reads its entries: a binding that detaches a method from the port fails here as it would in production.
 */
class ScriptedStop {
  constructor(private readonly script: StopScript) {}
  tokenForTask(taskId: string) {
    ev('stop.tokenForTask', taskId)
    return this.script.taskTokens?.[taskId] ?? null
  }
  tokenForOwner(owner: { taskId: string }) {
    ev('stop.tokenForOwner', owner)
    runSyncHook('stop.tokenForOwner')
    return this.script.ownerTokens?.[owner.taskId] ?? null
  }
  requestStop(token: OwnershipToken, cause: unknown) {
    const ticket = { token, n: ++ticketSeq }
    ev('stop.requestStop', { token, cause, n: ticket.n })
    // The wait that follows: a stop that never ends lets the five-second timer fire at once; a released stop keeps the
    // real timer (cleared when the stop wins), so a hook in the wait always finishes first.
    state.fastTimers = this.script.stopped === 'never'
    return ticket
  }
  async awaitStopped(ticket: { n: number }) {
    ev('stop.awaitStopped', { n: ticket.n })
    // Yield first: the cancel builds its timer right after this call returns, while the hook would be unrecorded.
    await Promise.resolve()
    await runHook('stop.awaitStopped')
    if (this.script.stopped === 'never') return await new Promise<never>(() => {})
    ev('stop.released', { n: ticket.n })
    return { kind: 'released', evidenceDigest: 'released' }
  }
}
function stopPort(script: StopScript) {
  return new ScriptedStop(script)
}
function prunePolicy(decision: TerminalWorkspacePruneDecision | 'throws') {
  return {
    decide: async (row: unknown, to: unknown) => {
      ev('prune.decide', { row, to })
      if (decision === 'throws') throw new Error('injected prune policy failure')
      return decision
    },
  }
}
function persistenceFor(db: PersistenceDb, prune: TerminalWorkspacePruneDecision | 'throws') {
  const ports = o2Ports(db)
  const persistence = createTaskExecutionPersistence(db, {
    workspacePresence: createFileWorkspacePresenceQueries(),
    terminalWorkspacePrune: prunePolicy(prune),
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    collaborationReads: ports.collaborationReads,
    activeUsers: ports.memberAdmission.activeUsers,
    recoveryEvents: ports.recoveryEvents,
  })
  const ownership = persistence.ownership
  // The recorded port forwards to the session persistence's own instance with the receiver the caller used (the
  // instance when called on this port): a binding that detaches a method from the port reaches the real persistence
  // without its instance and fails, as it would in production.
  const recorded: Pick<typeof ownership, 'read' | 'markRecoveryRequired'> = {
    async read(taskId: string) {
      ev('ownership.read', taskId)
      await runHook('ownership.beforeRead')
      const row = await ownership.read.call(this === recorded ? ownership : this, taskId)
      ev('ownership.read.result', row)
      await runHook('ownership.read')
      return row
    },
    async markRecoveryRequired(input: Parameters<typeof ownership.markRecoveryRequired>[0]) {
      ev('ownership.markRecoveryRequired', input)
      return await ownership.markRecoveryRequired.call(this === recorded ? ownership : this, input)
    },
  }
  return Object.freeze({ ...persistence, ownership: recorded }) as unknown as typeof persistence
}
interface CancelSetup {
  readonly stop?: StopScript
  readonly prune?: TerminalWorkspacePruneDecision | 'throws'
}
/** The `children` participant as both composition roots build it (only the cancel's inputs matter here). */
function participant(db: PersistenceDb, setup: CancelSetup = {}) {
  return createChildTaskLifecycleParticipant({
    db,
    persistence: persistenceFor(db, setup.prune ?? { prune: false }),
    stop: stopPort(setup.stop ?? {}) as never,
    coordinatorFactory: {} as never,
    activity: {} as never,
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    workspacePresence: createFileWorkspacePresenceQueries(),
    workspaceGitOperations: {} as never,
    runtimeSessionLeases: {} as never,
    log: { warn: () => {}, info: () => {}, error: () => {} } as never,
    reviewMutationQueue: recordingQueue,
  })
}
function permits() {
  return {
    getTaskWriteSem: (taskId: string) => ({
      acquire: async () => {
        ev('permit.acquire', taskId)
        await runHook('permit.acquire')
        return () => ev('permit.release', taskId)
      },
      run: async () => {
        throw new Error('not used by the deletion')
      },
    }),
    getTaskQuestionWriteSem: () => {
      throw new Error('not used by the deletion')
    },
    gcTaskWriteSem: () => {},
  }
}
function effects(fail: boolean) {
  return Object.freeze({
    content: Object.freeze({
      directories: (taskId: string, workspace?: string) => {
        ev('effects.directories', { taskId, workspace: workspace ?? '<absent>' })
        return [`content:runs/${taskId}`, `content:scratch/${taskId}`]
      },
      removeIfPresent: (reference: string) => {
        ev('effects.removeIfPresent', reference)
      },
    }),
    repositories: Object.freeze({
      removeWorktree: async (input: { repoPath: string; worktreePath: string; force: true }) => {
        ev('effects.removeWorktree', input)
        if (fail) throw new Error('injected worktree removal failure')
      },
      deleteSnapshotRefs: async (repoPath: string, taskId: string) => {
        ev('effects.deleteSnapshotRefs', { repoPath, taskId })
      },
    }),
  })
}
function observation() {
  return {
    deletedInTx: async (tx: unknown, input: unknown) => {
      ev('observation.deletedInTx', { handle: handleOf(tx), input })
    },
    afterDeletedCommit: (taskIds: readonly string[]) => {
      ev('observation.afterDeletedCommit', taskIds)
    },
  }
}
function collaborationInTx(
  tx: Parameters<typeof createTaskDeletionCollaborationParticipantInTx>[0],
) {
  const handle = handleOf(tx)
  ev('factory.collaboration', { handle })
  return delegating(
    createTaskDeletionCollaborationParticipantInTx(tx),
    (method, args) => ev(`collaboration.${method}`, { handle, args }),
    (method) => {
      if (state.busy?.call === `collaboration.${method}`) contended(`collaboration.${method}`)
    },
  )
}
function tasksList() {
  return {
    publish: (frame: unknown, audience: unknown) => ev('tasksList.publish', { frame, audience }),
  }
}
interface DeleteSetup {
  readonly active?: readonly string[]
  readonly failCleanup?: boolean
  readonly observe?: boolean
  readonly stop?: StopScript
}
/** The route operations as the composition builds them (the read adapter, the commands, the deletion). */
function operations(db: PersistenceDb, setup: DeleteSetup = {}) {
  const history = epoch2RuntimeTestPorts(db).historyRestrictions
  const ports = o2Ports(db)
  const active = new Set(setup.active ?? [])
  const prompts = composeNodeRunPromptOperations(createFileNodeRunPromptContent(Paths.runsDir))
  return composeTaskRouteOperations(
    withO2Closure({
      executionPermits: permits(),
      taskMembership: o2TaskMembership(db),
      taskDeletionCollaboration: collaborationInTx,
      tasksList: tasksList(),
      ...(setup.observe === false ? {} : { taskDeletionObservation: observation() }),
      memorySnapshots: composeTaskMemorySnapshotPort(),
      historyRestrictions: history,
      clarifyNav: ports.collaborationReads.clarifyNav,
      db,
      createWorkflowExecutionQueries,
      workflowName: workflowNameExpression,
      memberTaskIds: taskMembershipSubquery,
      nodeRunPrompts: prompts,
      effects: effects(setup.failCleanup === true),
      workspaceReads: {
        exists: () => false,
        isGitWorkTree: async () => false,
        gitDiffSnapshot: async () => '',
        worktreeDiff: async () => ({ diff: '', truncated: false }),
        isolationRoot: () => '/iso',
      },
      reviewers: composeTaskReviewersPort({} as never, {} as never),
      owners: composeOwnerIdentityQueries(db),
      activity: {
        isActive: (taskId: string) => {
          ev('activity.isActive', taskId)
          return active.has(taskId)
        },
        awaitReleasedSettled: async () => {},
      },
      validateHostWorkflow: async () => ({ ok: true, issues: [] }),
      canViewWorkflow: async () => true,
      readWorkflow: async () => null,
      resourceAuthorityFor: () => ({}) as never,
      launches: {} as never,
      persistence: persistenceFor(db, { prune: false }),
      children: participant(db, { stop: setup.stop ?? {} }),
      topology: {} as never,
      resumeRuntimeFor: async () => ({}) as never,
      repositoryPreparationRetry: {} as never,
      repair: { collaborationRuntime: {} as never, clarify: {} as never, review: {} as never },
    } as never),
  )
}

// ---------------------------------------------------------------- recording
interface RawExecute {
  execute(query: ReturnType<typeof sql.raw>): Promise<Iterable<unknown>>
}
const serializeGoldenRow = (row: unknown) => cloneJson(row)
async function dump(harness: ProviderHarness): Promise<Record<string, string[]>> {
  return await dumpGoldenDb(harness, serializeGoldenRow)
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
export interface TaskCancelDeleteGoldenCall {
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
export interface TaskCancelDeleteFullRecord {
  readonly label: string
  readonly outcome: unknown
  readonly statements: readonly unknown[]
  readonly events: readonly Ev[]
  readonly logs: readonly string[]
  readonly diff: Record<string, { removed: string[]; added: string[] }>
}
let calls: TaskCancelDeleteGoldenCall[] = []
let full: TaskCancelDeleteFullRecord[] = []

async function call(harness: ProviderHarness, label: string, fn: () => Promise<unknown>) {
  const before = await dump(harness)
  state.events = []
  state.logs = []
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
  await new Promise((resolve) => ORIGINAL.setTimeout(resolve, 0))
  state.active = false
  state.hooks = []
  state.busy = null
  state.fastTimers = false
  const raw = state.recording!.dispatched.map((s) => ({
    ...clonedProductionStatement(s, clone),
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
    diff: diff(productionTaskSnapshot(before), productionTaskSnapshot(after)),
  }) as Omit<TaskCancelDeleteFullRecord, 'label'> & { statements: unknown[]; events: Ev[] }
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
const EMPTY = JSON.stringify({ $schema_version: 2, inputs: [], nodes: [], edges: [] })
async function seedBase(db: PersistenceDb): Promise<void> {
  const { users } = tablesOf(db)
  for (const id of ['u_owner', 'u_member', 'u_other'])
    await insertOne(db, users, {
      id,
      username: id,
      displayName: id,
      role: 'user',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
    } as never)
  await workflowFixture(db, { id: 'wf1', name: 'wf one', definition: EMPTY, version: 1 } as never)
}
async function task(db: PersistenceDb, id: string, spec: Record<string, unknown> = {}) {
  await taskFixture(db, {
    id,
    name: `task ${id}`,
    workflowId: 'wf1',
    workflowSnapshot: EMPTY,
    workflowVersion: 1,
    repoPath: `/repo/${id}`,
    worktreePath: `/wt/${id}`,
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status: 'running',
    inputs: '{}',
    ownerUserId: 'u_owner',
    executionLineageId: id,
    startedAt: 1_000,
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
    finishedAt: null,
    ...spec,
  } as never)
}
const IDENTITY = createWorkerIdentity({ ownerId: 'owner-1', daemonGeneration: 'gen-1' })
function tokenFor(taskId: string, epoch = 1, revision = 1): OwnershipToken {
  return createOwnershipToken({
    taskId,
    identity: IDENTITY,
    epoch,
    leaseUntil: 9_000,
    ownerRevision: revision,
  })
}
async function owner(
  db: PersistenceDb,
  taskId: string,
  spec: { state?: string; epoch?: number; revision?: number } = {},
) {
  const { taskExecutionOwners } = tablesOf(db)
  await insertOne(db, taskExecutionOwners, {
    taskId,
    ownerId: IDENTITY.ownerId,
    daemonGeneration: IDENTITY.daemonGeneration,
    epoch: spec.epoch ?? 1,
    state: spec.state ?? 'claimed',
    leaseUntil: 9_000,
    revision: spec.revision ?? 1,
    lastHeartbeatAt: 1_200,
    updatedAt: 1_200,
  } as never)
}
async function intent(db: PersistenceDb, id: string, taskId: string, state = 'pending') {
  const { taskExecutionIntents } = tablesOf(db)
  await insertOne(db, taskExecutionIntents, {
    id,
    taskId,
    kind: 'resume',
    state,
    source: 'internal',
    requestHash: `hash-${id}`,
    payloadJson: '{}',
    executionLineageId: taskId,
    continuationSlotKey: 'task-root',
    slotPathJson: '[]',
    operationGeneration: 1,
    expectedTaskRevision: 0,
    createdAt: 1_300,
    updatedAt: 1_300,
  } as never)
}
async function collaborator(db: PersistenceDb, taskId: string, userId: string) {
  const { taskCollaborators } = tablesOf(db)
  await insertOne(db, taskCollaborators, {
    taskId,
    userId,
    role: 'collaborator',
    addedBy: 'u_owner',
    addedAt: 10,
  } as never)
}
/** A raw write on the root handle (a concurrent writer, outside the call's own statements). */
async function patch(db: PersistenceDb, table: string, set: string, where: string) {
  const statement = sql.raw(`UPDATE ${table} SET ${set} WHERE ${where}`)
  const handle = db as unknown as Partial<RawExecute> & { run?: (q: unknown) => unknown }
  if (typeof handle.execute === 'function') await handle.execute(statement)
  else await handle.run!(statement)
}
/** A raw delete on the root handle (fixture setup only). */
async function patchDelete(db: PersistenceDb, table: string, where: string) {
  const statement = sql.raw(`DELETE FROM ${table} WHERE ${where}`)
  const handle = db as unknown as Partial<RawExecute> & { run?: (q: unknown) => unknown }
  if (typeof handle.execute === 'function') await handle.execute(statement)
  else await handle.run!(statement)
}
/** A synchronous write on SQLite's one connection (inside whatever transaction it holds). */
function patchSync(harness: ProviderHarness, statement: string) {
  if (harness.applicationBinding.provider === 'sqlite')
    harness.applicationBinding.db.$client.run(statement)
}

type Scenario = (harness: ProviderHarness) => Promise<void>
const scenarios = new Map<string, Scenario>()
const scenario = (name: string, fn: Scenario) => scenarios.set(name, fn)
const USER = { kind: 'user' } as const
const cascade = (parentTaskId: string) => ({ kind: 'parent-cascade', parentTaskId }) as const

// ---------------------------------------------------------------- cancel scenarios
scenario('C01 user cancel: runs, intents and a cascade into cancelable children', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'p', { status: 'running' })
  // Inserted out of id order: the two reads without `ORDER BY` (the cancelable runs, the cancelable children) keep the
  // table's own order, which decides the CAS order, the event's node changes and the cascade order.
  await run(db, 'p-m', 'p', { nodeId: 'm', status: 'awaiting_review' })
  await run(db, 'p-z', 'p', { nodeId: 'z', status: 'running' })
  await run(db, 'p-c', 'p', { nodeId: 'c', status: 'done', finishedAt: 1_150 })
  await run(db, 'p-a', 'p', { nodeId: 'a', status: 'pending' })
  await intent(db, 'i-p1', 'p')
  await task(db, 'cm', { parentTaskId: 'p', status: 'awaiting_human' })
  await task(db, 'cz', { parentTaskId: 'p', status: 'running' })
  await run(db, 'cz-a', 'cz', { nodeId: 'a', status: 'pending' })
  await task(db, 'cd', { parentTaskId: 'p', status: 'done', finishedAt: 1_500 })
  await task(db, 'ca', { parentTaskId: 'p', status: 'running' })
  await task(db, 'g1', { parentTaskId: 'cz', status: 'running' })
  const ctx = testTaskCommandContext()
  const children = participant(db)
  await call(h, 'participant cancel with a context', () =>
    children.cancel({ taskId: 'p', cause: USER, context: ctx }),
  )
  await call(h, 'cancel again: already terminal', () =>
    children.cancel({ taskId: 'p', cause: USER }),
  )
})
scenario('C02 refusals and the cascade stamp', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'done', { status: 'done', finishedAt: 1_500 })
  await task(db, 'parent', { status: 'canceled', finishedAt: 1_500 })
  await task(db, 'kid-canceled', { parentTaskId: 'parent', status: 'canceled', finishedAt: 1_600 })
  await task(db, 'kid-failed', { parentTaskId: 'parent', status: 'failed', finishedAt: 1_600 })
  const children = participant(db)
  await call(h, 'missing', () => children.cancel({ taskId: 'missing', cause: USER }))
  await call(h, 'terminal', () => children.cancel({ taskId: 'done', cause: USER }))
  await call(h, 'parent cascade on a canceled child stamps its origin', () =>
    children.cancel({ taskId: 'kid-canceled', cause: cascade('parent') }),
  )
  await call(h, 'parent cascade on a failed child', () =>
    children.cancel({ taskId: 'kid-failed', cause: cascade('parent') }),
  )
  await call(h, 'user cancel of a canceled task', () =>
    children.cancel({ taskId: 'kid-canceled', cause: USER }),
  )
})
scenario('C03 prune claim, a failing policy and a claim already stamped (starved)', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'prune', { status: 'running', spaceKind: 'remote' })
  await run(db, 'prune-a', 'prune', { nodeId: 'a', status: 'running' })
  await task(db, 'fails', { status: 'awaiting_human' })
  await task(db, 'stamped', {
    status: 'running',
    workspacePruningAt: 1_700,
    workspacePruneCause: 'webhook-terminal',
  })
  const pruning = participant(db, { prune: { prune: true, cause: 'webhook-terminal' } })
  const failing = participant(db, { prune: 'throws' })
  await call(h, 'the policy prunes', () => pruning.cancel({ taskId: 'prune', cause: USER }))
  await call(h, 'the policy throws (fail-open)', () =>
    failing.cancel({ taskId: 'fails', cause: USER }),
  )
  await call(h, 'the claim is already stamped: every CAS misses', () =>
    pruning.cancel({ taskId: 'stamped', cause: USER }),
  )
})
scenario('C04 a live driver: owner revoked, stop requested and released', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'live', { status: 'running' })
  await run(db, 'live-a', 'live', { nodeId: 'a', status: 'running' })
  await owner(db, 'live')
  await intent(db, 'i-live', 'live', 'claimed')
  const children = participant(db, {
    stop: { taskTokens: { live: tokenFor('live') }, stopped: 'released' },
  })
  await call(h, 'released before the timer', () =>
    children.cancel({
      taskId: 'live',
      cause: { kind: 'resource-reaped', summary: 'over budget', message: 'used 12 of 10 tokens' },
    }),
  )
})
scenario('C05 the owner token fallback and a stop timeout that marks recovery', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'orphan', { status: 'running' })
  await owner(db, 'orphan', { revision: 3 })
  const children = participant(db, {
    stop: { ownerTokens: { orphan: tokenFor('orphan', 1, 3) }, stopped: 'never' },
  })
  await call(h, 'tokenForOwner, then the timer fires and recovery is required', () =>
    children.cancel({ taskId: 'orphan', cause: USER }),
  )
})
scenario('C06 a stop timeout without a revoked owner, and with a moved epoch', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'unowned', { status: 'running' })
  await task(db, 'released', { status: 'running' })
  await owner(db, 'released', { state: 'released' })
  await task(db, 'moved', { status: 'running' })
  await owner(db, 'moved')
  const children = participant(db, {
    stop: {
      taskTokens: {
        unowned: tokenFor('unowned'),
        released: tokenFor('released'),
        moved: tokenFor('moved'),
      },
      stopped: 'never',
    },
  })
  await call(h, 'no owner row: the timer fires, nothing to mark', () =>
    children.cancel({ taskId: 'unowned', cause: USER }),
  )
  await call(h, 'a released owner: not revoked, nothing to mark', () =>
    children.cancel({ taskId: 'released', cause: USER }),
  )
  state.hooks.push({
    call: 'ownership.beforeRead',
    run: () => patch(db, 'task_execution_owners', 'epoch = 2', "task_id = 'moved'"),
  })
  await call(h, 'revoked, but the epoch moved while waiting', () =>
    children.cancel({ taskId: 'moved', cause: USER }),
  )
})
scenario('C07 the recovery mark is fenced (stale) after the commit', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'stale', { status: 'running' })
  await owner(db, 'stale')
  state.hooks.push({
    call: 'ownership.read',
    run: () => patch(db, 'task_execution_owners', 'revision = 7', "task_id = 'stale'"),
  })
  const children = participant(db, {
    stop: { taskTokens: { stale: tokenFor('stale') }, stopped: 'never' },
  })
  await call(h, 'the mark throws after the cancel committed', () =>
    children.cancel({ taskId: 'stale', cause: USER }),
  )
})
scenario('C08 the owner revoke misses once (same connection) and the retry revokes', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'raced', { status: 'running' })
  await owner(db, 'raced')
  // SQLite: a synchronous write on the transaction's own connection between the owner read and the revoke; PostgreSQL has
  // no synchronous write, so its half runs uninjected (a concurrent writer there is a serialization failure instead).
  state.hooks.push({
    call: 'stop.tokenForOwner',
    run: () =>
      patchSync(h, "UPDATE task_execution_owners SET revision = 2 WHERE task_id = 'raced'"),
  })
  const children = participant(db, {
    stop: { ownerTokens: { raced: tokenFor('raced') }, stopped: 'released' },
  })
  await call(h, 'raced owner, then revoked', () =>
    children.cancel({ taskId: 'raced', cause: USER }),
  )
})
scenario('C09 the status CAS races (beforeStatusCas) and starves', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'flip', { status: 'awaiting_review' })
  await task(db, 'churn', { status: 'awaiting_review' })
  await task(db, 'hp', { status: 'done', finishedAt: 1_500 })
  await task(db, 'helper', { status: 'running', parentTaskId: 'hp' })
  let flipped = false
  await call(h, 'one race, then canceled', () =>
    cancelViaEngine(db, 'flip', {
      beforeStatusCas: async () => {
        if (flipped) return
        flipped = true
        await patch(db, 'tasks', "status = 'awaiting_human'", "id = 'flip'")
      },
    }),
  )
  await call(h, 'churned every time: starved', () =>
    cancelViaEngine(db, 'churn', {
      beforeStatusCas: () =>
        patch(
          db,
          'tasks',
          "status = CASE status WHEN 'awaiting_review' THEN 'awaiting_human' ELSE 'awaiting_review' END",
          "id = 'churn'",
        ),
    }),
  )
  await call(h, 'the HEAD-signature helper with a cascade cause and a prune policy', () =>
    cancelViaEngine(db, 'helper', {
      cascadeFromParent: true,
      cascadeParentTaskId: 'hp',
      terminalWorkspacePrune: prunePolicy({ prune: true, cause: 'webhook-terminal' }),
    }),
  )
})
scenario('C10 a node-run CAS misses inside the transaction', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'cas', { status: 'running' })
  await run(db, 'cas-a', 'cas', { nodeId: 'a', status: 'running' })
  await run(db, 'cas-b', 'cas', { nodeId: 'b', status: 'pending' })
  state.hooks.push({
    call: 'nodeRunCas',
    run: async (tx) => {
      const { nodeRuns } = tablesOf(tx as PersistenceDb)
      await (tx as PersistenceDb)
        .update(nodeRuns)
        .set({ status: 'done' })
        .where(sql`${nodeRuns.id} = 'cas-a'`)
    },
  })
  const children = participant(db)
  await call(h, 'concurrent node-run transition rolls the cancel back', () =>
    children.cancel({ taskId: 'cas', cause: USER }),
  )
})
scenario(
  'C11 the cascade swallows a missing and a terminal child, stamps a canceled one',
  async (h) => {
    const db = h.db
    await seedBase(db)
    await task(db, 'top', { status: 'running' })
    for (const [id, status] of [
      ['k-gone', 'running'],
      ['k-done', 'running'],
      ['k-canceled', 'awaiting_human'],
      ['k-live', 'running'],
    ] as const)
      await task(db, id, { parentTaskId: 'top', status })
    await run(db, 'k-live-a', 'k-live', { nodeId: 'a', status: 'running' })
    state.hooks.push({
      call: 'stop.awaitStopped',
      run: async () => {
        const { tasks } = tablesOf(db)
        await db.delete(tasks).where(sql`${tasks.id} = 'k-gone'`)
        await patch(db, 'tasks', "status = 'done'", "id = 'k-done'")
        await patch(db, 'tasks', "status = 'canceled'", "id = 'k-canceled'")
      },
    })
    const children = participant(db, {
      stop: { taskTokens: { top: tokenFor('top') }, stopped: 'released' },
    })
    await call(h, 'the driver stops while the children move', () =>
      children.cancel({ taskId: 'top', cause: USER }),
    )
  },
)
scenario('C12 the cascade does not swallow another error', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'root', { status: 'running' })
  await task(db, 'k1', { parentTaskId: 'root', status: 'running' })
  await run(db, 'k1-a', 'k1', { nodeId: 'a', status: 'running' })
  await task(db, 'k2', { parentTaskId: 'root', status: 'running' })
  state.hooks.push({
    call: 'nodeRunCas',
    run: async (tx) => {
      const { nodeRuns } = tablesOf(tx as PersistenceDb)
      await (tx as PersistenceDb)
        .update(nodeRuns)
        .set({ status: 'failed' })
        .where(sql`${nodeRuns.id} = 'k1-a'`)
    },
  })
  const children = participant(db)
  await call(h, 'a child fails with a node-run conflict', () =>
    children.cancel({ taskId: 'root', cause: USER }),
  )
})
scenario('C13 writer contention and serialization failure replay the transaction', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'busy', { status: 'running' })
  await run(db, 'busy-a', 'busy', { nodeId: 'a', status: 'running' })
  await intent(db, 'i-busy', 'busy')
  await owner(db, 'busy')
  const children = participant(db, {
    stop: { ownerTokens: { busy: tokenFor('busy') }, stopped: 'released' },
  })
  state.busy = { call: 'terminalizeIntents' }
  await call(h, 'one replay', () => children.cancel({ taskId: 'busy', cause: USER }))
})
scenario(
  'C14 route operations cancel, the engine cancelChild and the provider command',
  async (h) => {
    const db = h.db
    await seedBase(db)
    await task(db, 'route', { status: 'running' })
    await task(db, 'route-kid', { parentTaskId: 'route', status: 'running' })
    await task(db, 'engine', { status: 'awaiting_human' })
    await task(db, 'gone-after', { status: 'running' })
    await task(db, 'provider', { status: 'running' })
    const ctx = testTaskCommandContext()
    const ops = operations(db)
    await call(h, 'route cancel with a context', () => ops.cancel('route', ctx))
    await call(h, 'route cancel of a missing task', () => ops.cancel('missing', null))
    await call(h, 'route cancel of a terminal task', () => ops.cancel('route', null))
    const runtime = composeTaskExecutionRuntime({
      participants: {
        drive: {} as never,
        children: participant(db),
        activity: { isActive: () => false, awaitReleasedSettled: async () => {} },
      },
      readModels: {} as never,
    })
    await call(h, 'engine cancelChild (parent cascade)', () =>
      runtime.schedulerDriver.cancelChild({ taskId: 'engine', cause: cascade('route') }),
    )
    const execution = await createEachProviderTaskExecution(
      h,
      { appHome: Paths.root, defaultNodeRetries: 0 },
      'u_owner',
    )
    try {
      await call(h, 'provider cancellation command', () =>
        execution.provider.cancellation.cancel({ taskId: 'provider', cause: USER }),
      )
    } finally {
      await execution.shutdown()
    }
  },
)

// ---------------------------------------------------------------- delete scenarios
async function seedDeleteTree(db: PersistenceDb) {
  await task(db, 'd', {
    status: 'done',
    finishedAt: 2_000,
    spaceKind: 'remote',
    repoPath: '/repo/d',
  })
  await taskRepoFixture(db, [
    {
      taskId: 'd',
      repoIndex: 0,
      repoPath: '/repo/x',
      branch: 'b-x',
      worktreePath: '/wt/d/x',
      mountPath: 'x',
    },
    {
      taskId: 'd',
      repoIndex: 1,
      repoPath: '/repo/y',
      branch: 'b-y',
      worktreePath: '/wt/d/y',
      mountPath: 'y',
    },
  ] as never)
  await task(db, 'd-own', { parentTaskId: 'd', status: 'failed', finishedAt: 2_100 })
  await task(db, 'd-inh', {
    parentTaskId: 'd',
    status: 'canceled',
    finishedAt: 2_100,
    spaceKind: 'inherited',
    worktreePath: '/wt/d',
    repoPath: '/repo/d',
  })
  await task(db, 'd-dup', {
    parentTaskId: 'd',
    status: 'done',
    finishedAt: 2_100,
    worktreePath: '/wt/d/x',
    repoPath: '/repo/x',
  })
  await task(db, 'd-unbound', {
    parentTaskId: 'd-own',
    status: 'done',
    finishedAt: 2_200,
    worktreePath: '',
    repoPath: '',
  })
  // A member without mount rows: its cleanup target comes from the stored repository surface (the fallback).
  await task(db, 'd-legacy', {
    parentTaskId: 'd',
    status: 'done',
    finishedAt: 2_150,
    spaceKind: 'scratch',
    repoPath: '/repo/legacy',
    worktreePath: '/wt/d-legacy',
  })
  await patchDelete(db, 'task_repository_mounts', "task_id = 'd-legacy'")
  await collaborator(db, 'd', 'u_member')
  await collaborator(db, 'd-own', 'u_other')
  await run(db, 'd-a', 'd', { nodeId: 'a', status: 'done', finishedAt: 1_900 })
}
scenario('D01 delete a terminal tree: claim, transaction, cleanup, frames', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'up', { status: 'done', finishedAt: 3_000 })
  await seedDeleteTree(db)
  await patch(db, 'tasks', "parent_task_id = 'up'", "id = 'd'")
  const ops = operations(db)
  await call(h, 'delete with the statistics projection', () =>
    ops.delete('d', testTaskCommandContext()),
  )
})
scenario('D02 the front gates', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'running', { status: 'running' })
  await task(db, 'internal', { status: 'done', finishedAt: 2_000, spaceKind: 'internal' })
  await task(db, 'busy', { status: 'done', finishedAt: 2_000 })
  await task(db, 'has-live', { status: 'done', finishedAt: 2_000 })
  // Out of id order: the descendant walk (no `ORDER BY`) names the first live child it meets.
  await task(db, 'live-m', { parentTaskId: 'has-live', status: 'running' })
  await task(db, 'live-z', { parentTaskId: 'has-live', status: 'pending' })
  await task(db, 'live-a', { parentTaskId: 'has-live', status: 'running' })
  await task(db, 'parent-live', { status: 'running' })
  await task(db, 'kid', { parentTaskId: 'parent-live', status: 'done', finishedAt: 2_100 })
  await task(db, 'tree', { status: 'done', finishedAt: 2_000 })
  await task(db, 'tree-kid', { parentTaskId: 'tree', status: 'done', finishedAt: 2_100 })
  const ops = operations(db, { active: ['busy', 'tree-kid'], observe: false })
  await call(h, 'missing', () => ops.delete('missing', testTaskCommandContext()))
  await call(h, 'not terminal', () => ops.delete('running', testTaskCommandContext()))
  await call(h, 'internal', () => ops.delete('internal', testTaskCommandContext()))
  await call(h, 'active', () => ops.delete('busy', testTaskCommandContext()))
  await call(h, 'a non-terminal descendant', () => ops.delete('has-live', testTaskCommandContext()))
  await call(h, 'a non-terminal parent', () => ops.delete('kid', testTaskCommandContext()))
  await call(h, 'an active member', () => ops.delete('tree', testTaskCommandContext()))
})
scenario('D03 the cleanup fails: the claim stays pending', async (h) => {
  const db = h.db
  await seedBase(db)
  await seedDeleteTree(db)
  const ops = operations(db, { failCleanup: true })
  await call(h, 'cleanup pending', () => ops.delete('d', testTaskCommandContext()))
})
scenario('D04 the transaction refuses: 404, 409, a changed tree, a moved claim', async (h) => {
  const db = h.db
  await seedBase(db)
  for (const id of ['gone', 'flip', 'grow', 'claim'])
    await task(db, id, { status: 'done', finishedAt: 2_000 })
  const ops = operations(db)
  state.hooks.push({
    call: 'permit.acquire',
    run: async () => {
      const { tasks } = tablesOf(db)
      await db.delete(tasks).where(sql`${tasks.id} = 'gone'`)
    },
  })
  await call(h, 'the root vanished under the permit', () =>
    ops.delete('gone', testTaskCommandContext()),
  )
  state.hooks.push({
    call: 'permit.acquire',
    run: () => patch(db, 'tasks', "status = 'running'", "id = 'flip'"),
  })
  await call(h, 'the root came back to life under the permit', () =>
    ops.delete('flip', testTaskCommandContext()),
  )
  state.hooks.push({
    call: 'permit.acquire',
    run: () => task(db, 'grow-kid', { parentTaskId: 'grow', status: 'done', finishedAt: 2_100 }),
  })
  await call(h, 'the tree grew under the permit', () =>
    ops.delete('grow', testTaskCommandContext()),
  )
  state.hooks.push({
    call: 'permit.acquire',
    run: () =>
      patch(
        db,
        'task_execution_maintenance_claims',
        'revision = revision + 5',
        "root_task_id = 'claim'",
      ),
  })
  await call(h, 'the claim moved under the permit', () =>
    ops.delete('claim', testTaskCommandContext()),
  )
  await call(h, 'a second delete of a claimed tree', () =>
    ops.delete('claim', testTaskCommandContext()),
  )
})
scenario('D05 writer contention in the delete transaction', async (h) => {
  const db = h.db
  await seedBase(db)
  await seedDeleteTree(db)
  const ops = operations(db)
  state.busy = { call: 'collaboration.members' }
  await call(h, 'SQLite replays, PostgreSQL does not', () =>
    ops.delete('d', testTaskCommandContext()),
  )
})
// RFC-692 implementation gate N4: D05's contention fires before the audience is built, so a replay after it was never
// recorded. Here SQLite replays after the audience (at the feedback delete): the frames must still name each audience
// once (PostgreSQL's `transaction` does not replay).
scenario('D07 writer contention after the audience is built', async (h) => {
  const db = h.db
  await seedBase(db)
  await seedDeleteTree(db)
  const ops = operations(db)
  state.busy = { call: 'collaboration.deleteFeedback' }
  await call(h, 'SQLite replays after the audience; each audience framed once', () =>
    ops.delete('d', testTaskCommandContext()),
  )
})
scenario('D06 delete without the statistics projection: a leaf under a live tree', async (h) => {
  const db = h.db
  await seedBase(db)
  await task(db, 'gp', { status: 'done', finishedAt: 3_000, startedAt: 900 })
  await task(db, 'pa', { parentTaskId: 'gp', status: 'done', finishedAt: 2_900, startedAt: 950 })
  await task(db, 'leaf', {
    parentTaskId: 'pa',
    status: 'failed',
    finishedAt: 2_800,
    startedAt: 2_000,
  })
  await task(db, 'sib', { parentTaskId: 'pa', status: 'done', finishedAt: 2_700, startedAt: 1_500 })
  await collaborator(db, 'leaf', 'u_member')
  const ops = operations(db, { observe: false })
  await call(h, 'leaf deleted, ancestors recomputed, no projection', () =>
    ops.delete('leaf', testTaskCommandContext()),
  )
})

export const TASK_CANCEL_DELETE_GOLDEN_SCENARIOS = [...scenarios.keys()]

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
export async function recordTaskCancelDeleteGolden(
  harness: ProviderHarness,
  name: string,
): Promise<readonly TaskCancelDeleteGoldenCall[]> {
  calls = []
  full = []
  slotSeq = 0
  ticketSeq = 0
  // One-shot hooks and injections are reset at the start of each recording (a timed-out body is not cancelled).
  state.hooks = []
  state.busy = null
  state.fastTimers = false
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
export function lastTaskCancelDeleteFullRecords(): readonly TaskCancelDeleteFullRecord[] {
  return full
}
