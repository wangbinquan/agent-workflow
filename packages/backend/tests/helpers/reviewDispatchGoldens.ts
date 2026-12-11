// RFC-687 (RFC-294 S15 batch 6c) — the review dispatch's dual-engine goldens: one world per scenario, driven through the
// entry points whose signatures RFC-687 keeps — the runtime mechanics' `dispatchReviewNode` as the bootstrap wires it
// (`createCollaborationRuntimeMechanics(...)`, with and without the deployment's review artifact selection), the review
// node executor over the scheduler's binding (`createReviewNodeExecutionPorts`, the explicit execution context included)
// and the lifecycle repair's `S1.recreate-doc-version` (`createTaskRepairOperations`). Recorded at HEAD 2dbd602 (before
// the dispatch moved to application; the same entry points existed there) into
// `tests/fixtures/rfc687-review-dispatch-goldens.json` and replayed on the moved code, never re-recorded.
//
// Per call it keeps the outcome (the response's hash, or the error's class, code, category, message and details), every
// side event in order — the task-keyed review mutation lock (request, enter, exit), task-execution's participant factory
// calls and participant calls (with the handle they were given: root or transaction, and their arguments), the owner
// fence (handle, context, clock), `withTaskExecutionWrite`, the ambient context lookup, the port artifact reader's
// selection and reads, the upstream agent profile reads, the document body file writes, the committed body reads, the
// command context builds (their input), the gate open preparation and finalisation (their input), the gate park (its
// whole argument object: which keys, the handle, the context, the clock or its absence), the content releases, the
// after-commit publication, the collaboration fact hints and their sink, clock draws (`Date.now`, except the PostgreSQL
// runtime's own connection bookkeeping) and id draws (`ulid`) made by backend source — each with the number of statements
// dispatched before it, a hash of the events' details, a hash of the whole statement stream (SQL, bound values, failures
// and — on PostgreSQL — the connection each ran on; BEGIN / COMMIT / ROLLBACK included), a hash of the per-table row
// difference (rows sorted again once their ids are numbered; committed events included) and the log lines (the
// slow-statement logger is timing, not behaviour, and is dropped). ULIDs, digests and wall-clock values are numbered or
// masked by first appearance (wall clock on word boundaries). On PostgreSQL each scenario first turns autovacuum off for
// its database's tables (several reads have no `ORDER BY`), and every scenario is its own world on a clean database. No
// world ties the one `ORDER BY … LIMIT 1` read (the latest version index): versions of a run, port and item are distinct.
// Races are one-shot hooks on a named call (the owner fence), never a proxied handle; a SQLite writer-contention replay
// is a one-shot `SQLITE_BUSY` thrown at a named participant call inside the dispatch's transaction (the callback runs
// again with its own draws); PostgreSQL's dispatch transactions do not replay, so its half runs the call uninjected.
import { mock } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { sql } from 'drizzle-orm'
import * as ulidModule from 'ulid'
import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import * as commandEntriesModule from '@/modules/collaboration/application/commandEntries'
import { attachCollaborationFactChanges } from '@/modules/collaboration/composition/processFacts'
import * as commandContextModule from '@/modules/collaboration/infrastructure/collaborationCommandContext'
import * as factModule from '@/modules/collaboration/infrastructure/collaborationFactChanges'
import { createCollaborationRuntimeMechanics } from '@/modules/collaboration/infrastructure/collaborationRuntimeMechanics'
import * as readerModule from '@/modules/collaboration/infrastructure/committedReviewArtifactReader'
import { createLocalReviewArtifacts } from '@/modules/collaboration/infrastructure/contentReviewArtifacts'
import * as fileContentModule from '@/modules/collaboration/infrastructure/local/fileReviewArtifactContent'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import {
  createProviderTaskExecutionModule,
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
import { createReviewNodeExecutionPorts } from '@/modules/task-execution/composition/humanGateNodeExecution'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { createTaskExecutionContext } from '@/modules/task-execution/application/taskExecutionContext'
import {
  canonicalJson,
  encodeLineageSlotPath,
  type CanonicalContinuationRequest,
} from '@/modules/task-execution/domain/executionIntent'
import { ReviewNodeExecutor } from '@/modules/task-execution/engine/node/review/reviewNodeExecutor'
import * as taskCommands from '@/modules/task-execution/public/commands'
import * as taskParticipants from '@/modules/task-execution/public/participants'
import type { TaskExecutionContextRef } from '@/modules/task-execution/public/commands'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import * as contentModule from '@/platform/content/infrastructure/contentStore'
import { legacyContentRef } from '@/platform/content/contentRef'
import { sha256Hex } from '@/platform/contracts/hash'
import * as runtimeModule from '@/platform/events/committed/runtime'
import { configureLogger, setLoggerStdoutWriterForTest } from '@/platform/logging/logger'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { createRepairEngine } from './repairEngine'
import { dispatchedConnection, type DispatchedStatement } from './statementRecorder'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { o2Ports } from './o2Closure'
import { testTaskRealtimeTopic } from './realtimeTopics'
import {
  agentFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  taskFixture,
  workflowFixture,
} from './model'
import type { ProviderHarness } from './eachProvider'

// ---------------------------------------------------------------- instrumentation
type Ev = { at: number; kind: string; detail?: unknown }
/** A one-shot race hook run before the named call (its statements are recorded, its events are not). */
type Hook = { readonly call: string; readonly run: () => Promise<void> }
const state = {
  recording: null as null | { dispatched: DispatchedStatement[]; stop(): void },
  events: [] as Ev[],
  logs: [] as string[],
  active: false,
  db: null as object | null,
  provider: 'sqlite' as string,
  appHome: '',
  worktree: '',
  hook: null as null | Hook,
  /** SQLite only: a one-shot writer-contention failure thrown by the `remaining`-th named call. */
  busy: null as null | { call: string; remaining: number },
  /** A one-shot failure of the gate open's artifact finalisation (HEAD logs it and goes on). */
  finalizeFails: false,
}
const at = () => state.recording?.dispatched.length ?? -1
/** A database handle as a label: the root client, or another handle (a transaction or a reserved connection). */
function isHandle(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { select?: unknown }).select === 'function' &&
    typeof (value as { insert?: unknown }).insert === 'function'
  )
}
const handleOf = (handle: unknown) => (handle === state.db ? 'root' : 'tx')
function clone(value: unknown): unknown {
  try {
    return JSON.parse(
      JSON.stringify(value, (_k, v) =>
        typeof v === 'bigint'
          ? `${v}n`
          : v instanceof Uint8Array
            ? bytesText(v)
            : // `Buffer#toJSON` runs before the replacer: the bytes arrive as `{ type: 'Buffer', data }`.
              v !== null &&
                typeof v === 'object' &&
                (v as { type?: unknown }).type === 'Buffer' &&
                Array.isArray((v as { data?: unknown }).data)
              ? bytesText(Uint8Array.from((v as { data: number[] }).data))
              : isHandle(v)
                ? `<${handleOf(v)}>`
                : typeof v === 'function'
                  ? `<fn ${(v as { name?: string }).name ?? ''}>`
                  : v instanceof Set
                    ? { set: [...v] }
                    : v instanceof Map
                      ? { map: [...v.entries()] }
                      : v,
      ),
    )
  } catch {
    return String(value)
  }
}
/** Bytes as text (so the wall-clock and id masks apply to inline content), or their digest when not UTF-8. */
function bytesText(bytes: Uint8Array): string {
  const text = Buffer.from(bytes).toString('utf8')
  const shown = text.length > 512 ? `${text.slice(0, 64)}…(${text.length} chars)` : text
  return Buffer.from(text, 'utf8').equals(Buffer.from(bytes))
    ? `bytes:${shown}`
    : `bytes-sha:${createHash('sha256').update(bytes).digest('hex')}`
}
function ev(kind: string, detail?: unknown) {
  if (!state.active) return
  state.events.push(
    detail === undefined ? { at: at(), kind } : { at: at(), kind, detail: clone(detail) },
  )
}
/** A draw made directly by backend source (its caller frame is under `packages/backend/src/`). */
function drawnBySource(): boolean {
  const frames = (new Error().stack ?? '').split('\n')
  return (frames[3] ?? '').replaceAll('\\', '/').includes('/packages/backend/src/')
}
/** The PostgreSQL runtime reads the clock for its own connection bookkeeping: timing, not behaviour. */
function drawnByDriver(): boolean {
  const frames = (new Error().stack ?? '').split('\n')
  return (frames[3] ?? '')
    .replaceAll('\\', '/')
    .includes('/packages/backend/src/platform/persistence/')
}
setLoggerStdoutWriterForTest((line: string) => {
  if (!state.active || line.includes('[db-slow]')) return
  state.logs.push(`${at()} ${line.replace(/^\S+\s+/, '').trim()}`)
})
// A `LOG_LEVEL` in the environment must not drop a recorded line.
configureLogger({ level: 'info' })
/** The armed hook of `call`, once. */
function takeHook(call: string): Hook | null {
  const hook = state.hook
  if (hook === null || hook.call !== call) return null
  state.hook = null
  return hook
}
/** The scripted SQLite writer contention (`retrySqliteWrite` replays the whole transaction on it). */
function contended(call: string): void {
  if (state.provider !== 'sqlite' || state.busy?.call !== call) return
  state.busy.remaining -= 1
  if (state.busy.remaining > 0) return
  state.busy = null
  throw Object.assign(new Error('injected writer contention'), { code: 'SQLITE_BUSY' })
}
async function runHook(call: string): Promise<void> {
  const hook = takeHook(call)
  if (hook === null) return
  ev(`hook.${call}`)
  const active = state.active
  state.active = false
  try {
    await hook.run()
  } finally {
    state.active = active
  }
}
/** The execution context a call was given, as data (its persistence and functions are the daemon's). */
function contextSummary(context: unknown): unknown {
  if (context === undefined) return '<absent>'
  if (context === null) return null
  const c = context as { intentId?: unknown; token?: unknown; taskId?: unknown }
  return { intentId: c.intentId ?? null, token: c.token ?? null, taskId: c.taskId ?? null }
}
const pathLabel = (value: unknown) =>
  value === state.appHome
    ? '<appHome>'
    : value === state.worktree
      ? '<worktree>'
      : value === undefined
        ? '<absent>'
        : value
/** A copy of an object whose methods record their calls before delegating to the original (with it as `this`). */
function delegating<T extends object>(
  target: T,
  onCall: (method: string, args: unknown[]) => void,
  before?: (method: string) => Promise<void> | void,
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
              const pending = before?.(key)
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
  queue: taskParticipants.taskReviewMutationQueue,
  fence: taskParticipants.fenceTaskWrite,
  write: taskParticipants.withTaskExecutionWrite,
  current: taskParticipants.currentTaskExecutionContext,
  select: taskParticipants.selectPortArtifactReader,
  park: taskCommands.parkPreparedHumanGate,
  prepare: commandEntriesModule.prepareReviewGateOpen,
  finalize: commandEntriesModule.finalizeCommittedHumanGate,
  commandContext: commandContextModule.createCollaborationCommandContext,
  publish: runtimeModule.publishCommittedEventsAfterCommit,
  facts: factModule.collaborationFactsChangedAfterCommit,
  release: contentModule.releaseContentRowsInTx,
  Reader: readerModule.DatabaseCommittedReviewArtifactReader,
  writeBody: fileContentModule.writeLegacyReviewBody,
}
mock.module('ulid', () => ({
  ...ulidModule,
  ulid: (seedTime?: number) => {
    if (state.active && drawnBySource()) ev('id', { seeded: seedTime !== undefined })
    return ORIGINAL.ulid(seedTime)
  },
}))
Date.now = function now(): number {
  if (state.active && drawnBySource() && !drawnByDriver()) ev('clock')
  return ORIGINAL.now.call(Date)
}
let lockSeq = 0
mock.module('@/modules/task-execution/public/participants', () => ({
  ...taskParticipants,
  taskReviewMutationQueue: Object.freeze({
    serialize: <T>(taskId: string, mutation: { run(): Promise<T> }) => {
      const n = ++lockSeq
      ev('lock.task', { n, taskId })
      return ORIGINAL.queue.serialize(taskId, {
        run: async () => {
          ev('lock.enter', { n })
          try {
            return await mutation.run()
          } finally {
            ev('lock.exit', { n })
          }
        },
      })
    },
    serializeAfterLookup: <T>(
      lookup: Promise<string | null>,
      mutation: { run(): Promise<T>; missing(): Promise<T> },
    ) => {
      const n = ++lockSeq
      ev('lock.lookup', { n })
      return ORIGINAL.queue.serializeAfterLookup(lookup, {
        run: async () => {
          ev('lock.enter', { n })
          try {
            return await mutation.run()
          } finally {
            ev('lock.exit', { n })
          }
        },
        missing: () => {
          ev('lock.missing', { n })
          return mutation.missing()
        },
      })
    },
  }),
  fenceTaskWrite: (...args: Parameters<typeof taskParticipants.fenceTaskWrite>) => {
    const [tx, input] = args
    ev('fence', {
      handle: handleOf(tx),
      taskId: input.taskId,
      context: contextSummary(input.context),
      // The keys given, not their order (an argument object is read by name).
      keys: Object.keys(input).sort(),
      now: 'now' in input ? input.now : '<absent>',
    })
    // No extra wait unless a hook is armed (the fence's own timing is HEAD's).
    if (state.hook?.call === 'fence')
      return runHook('fence').then(() => {
        contended('fence')
        return ORIGINAL.fence(...args)
      })
    contended('fence')
    return ORIGINAL.fence(...args)
  },
  withTaskExecutionWrite: <T>(db: PersistenceDb, body: (tx: never) => Promise<T>): Promise<T> => {
    ev('withTaskExecutionWrite', { handle: handleOf(db) })
    return ORIGINAL.write(db, body as never) as Promise<T>
  },
  currentTaskExecutionContext: (taskId: string) => {
    const context = ORIGINAL.current(taskId)
    ev('context.current', { taskId, context: contextSummary(context) })
    return context
  },
  selectPortArtifactReader: (
    reader: Parameters<typeof taskParticipants.selectPortArtifactReader>[0],
  ) => {
    ev('artifacts.select')
    return ORIGINAL.select(reader)
  },
}))
mock.module('@/modules/task-execution/public/commands', () => ({
  ...taskCommands,
  parkPreparedHumanGate: (input: Parameters<typeof taskCommands.parkPreparedHumanGate>[0]) => {
    ev('park', {
      // The keys given, not their order (an argument object is read by name).
      keys: Object.keys(input).sort(),
      handle: handleOf(input.db),
      prepared: input.prepared,
      executionContext: contextSummary(input.executionContext),
      now: 'now' in input ? input.now : '<absent>',
      humanGateOpen: typeof input.humanGateOpen,
      content: input.content === undefined ? 'absent' : 'given',
    })
    return ORIGINAL.park(input)
  },
}))
mock.module('@/modules/collaboration/application/commandEntries', () => ({
  ...commandEntriesModule,
  prepareReviewGateOpen: (
    ...args: Parameters<typeof commandEntriesModule.prepareReviewGateOpen>
  ) => {
    ev('gate.prepare', args[1])
    return ORIGINAL.prepare(...args)
  },
  finalizeCommittedHumanGate: (
    ...args: Parameters<typeof commandEntriesModule.finalizeCommittedHumanGate>
  ) => {
    ev('gate.finalize', args[1])
    if (state.finalizeFails) {
      state.finalizeFails = false
      return Promise.reject(new Error('injected artifact finalisation failure'))
    }
    return ORIGINAL.finalize(...args)
  },
}))
mock.module('@/modules/collaboration/infrastructure/collaborationCommandContext', () => ({
  ...commandContextModule,
  createCollaborationCommandContext: (
    input: Parameters<typeof commandContextModule.createCollaborationCommandContext>[0],
  ) => {
    ev('commandContext', {
      // The keys given, not their order (an argument object is read by name).
      keys: Object.keys(input).sort(),
      handle: handleOf(input.db),
      appHome: pathLabel(input.appHome),
      content: input.content === undefined ? 'absent' : 'given',
      reviewArtifacts: input.reviewArtifacts === undefined ? 'absent' : 'given',
    })
    return ORIGINAL.commandContext(input)
  },
}))
mock.module('@/platform/events/committed/runtime', () => ({
  ...runtimeModule,
  publishCommittedEventsAfterCommit: (
    handle: object,
    eventRefs: Parameters<typeof runtimeModule.publishCommittedEventsAfterCommit>[1],
  ) => {
    ev('publish', { handle: handleOf(handle), eventRefs })
    return ORIGINAL.publish(handle, eventRefs)
  },
}))
mock.module('@/modules/collaboration/infrastructure/collaborationFactChanges', () => ({
  ...factModule,
  collaborationFactsChangedAfterCommit: (
    handle: object,
    taskIds: readonly string[],
    urgency?: Parameters<typeof factModule.collaborationFactsChangedAfterCommit>[2],
  ) => {
    ev('facts.collaboration', { handle: handleOf(handle), taskIds, urgency })
    return ORIGINAL.facts(handle, taskIds, urgency)
  },
}))
mock.module('@/platform/content/infrastructure/contentStore', () => ({
  ...contentModule,
  releaseContentRowsInTx: (...args: Parameters<typeof contentModule.releaseContentRowsInTx>) => {
    ev('content.release', { handle: handleOf(args[0]), owner: args[1], rows: args[2].length })
    return ORIGINAL.release(...args)
  },
}))
/** Which store each reader was built with (the default database store, the test content store, another). */
const readerStores = new WeakMap<object, string>()
class RecordedReader extends ORIGINAL.Reader {
  constructor(...args: ConstructorParameters<typeof ORIGINAL.Reader>) {
    super(...args)
    readerStores.set(this, `${handleOf(args[0])}:${args[2] === undefined ? 'default' : 'given'}`)
  }
  override async read(reference: string): Promise<string> {
    ev('reader.read', { reference, reader: readerStores.get(this) ?? '?' })
    return await super.read(reference)
  }
}
mock.module('@/modules/collaboration/infrastructure/committedReviewArtifactReader', () => ({
  ...readerModule,
  DatabaseCommittedReviewArtifactReader: RecordedReader,
}))
mock.module('@/modules/collaboration/infrastructure/local/fileReviewArtifactContent', () => ({
  ...fileContentModule,
  writeLegacyReviewBody: (appHome: string, reference: string, body: string) => {
    ev('file.write', {
      appHome: pathLabel(appHome),
      reference,
      size: Buffer.byteLength(body),
      sha: createHash('sha256').update(body).digest('hex'),
    })
    return ORIGINAL.writeBody(appHome, reference, body)
  },
}))

/** The test bindings with every task-execution factory call and participant call observed, with its handle. */
function participants(): TaskExecutionParticipantBindings {
  const base = o2Ports(state.db as PersistenceDb).taskExecutionParticipants
  const out: Record<string, unknown> = { ...base }
  for (const [key, value] of Object.entries(base)) {
    if (typeof value !== 'function' || !key.startsWith('create')) continue
    out[key] = (...args: unknown[]) => {
      const handle = args.length > 0 && isHandle(args[0]) ? handleOf(args[0]) : null
      ev(`factory.${key}`, { handle })
      const made = (value as (...a: unknown[]) => unknown)(...args)
      if (made === null || typeof made !== 'object') return made
      return delegating(
        made,
        (method, callArgs) => ev(`participant.${key}.${method}`, { handle, args: callArgs }),
        (method) => {
          // No extra wait unless a hook is armed for this call (the participants' own timing is HEAD's).
          const name = `${key}.${method}`
          if (state.hook?.call === name) return runHook(name).then(() => contended(name))
          contended(name)
        },
      )
    }
  }
  return Object.freeze(out) as unknown as TaskExecutionParticipantBindings
}
function upstreamAgents(db: PersistenceDb) {
  return delegating(o2Ports(db).upstreamAgents, (method, args) =>
    ev(`upstreamAgents.${method}`, { args }),
  )
}
function portArtifactReaderFor(appHome: string) {
  return delegating(
    composePortArtifactOperations(createFilePortArtifactContent(appHome)),
    (method, args) =>
      ev(`portArtifacts.${method}`, {
        args: args.map((arg) =>
          arg !== null && typeof arg === 'object'
            ? Object.fromEntries(
                Object.entries(arg as Record<string, unknown>).map(([k, v]) => [k, pathLabel(v)]),
              )
            : arg,
        ),
      }),
  )
}

// ---------------------------------------------------------------- entry points
interface MechanicsOptions {
  /** The deployment's review artifact selection (the daemon gives it); none = the tests' default. */
  readonly reviewArtifacts?: boolean
}
/** The runtime mechanics as the daemon's task-execution bundle builds them. */
function mechanics(world: World, options: MechanicsOptions = {}) {
  const db = world.db
  const runtime = epoch2RuntimeTestPorts(db)
  return createCollaborationRuntimeMechanics(db, {
    taskExecutionParticipants: participants(),
    historyRestrictions: runtime.historyRestrictions,
    content: runtime.content,
    taskRolePolicy: composeCollaborationTaskRolePolicy(),
    taskLock: o2Ports(db).taskLock,
    upstreamAgents: upstreamAgents(db),
    portArtifactReaderFor,
    ...(options.reviewArtifacts === true
      ? {
          reviewArtifacts: createLocalReviewArtifacts({
            db,
            appHome: world.appHome,
            content: runtime.content,
          }),
        }
      : {}),
    realtime: testTaskRealtimeTopic(),
  })
}
interface DispatchInput {
  readonly taskId: string
  readonly node: string
  readonly containerRunId?: string | null
  readonly iteration?: number
  readonly repoDirName?: string
  readonly executionContext?: TaskExecutionContextRef
  readonly definition?: WorkflowDefinition
}
/** The scheduler's call through the runtime mechanics (`CollaborationRuntimeMechanics.dispatchReviewNode`). */
function dispatch(world: World, input: DispatchInput, options: MechanicsOptions = {}) {
  const def = input.definition ?? definition()
  return mechanics(world, options).dispatchReviewNode({
    taskId: input.taskId,
    appHome: world.appHome,
    definition: def,
    node: def.nodes.find((node) => node.id === input.node)!,
    containerRunId: input.containerRunId ?? null,
    iteration: input.iteration ?? 0,
    scopeRoot: world.worktree,
    ...(input.repoDirName === undefined ? {} : { repoDirName: input.repoDirName }),
    ...(input.executionContext === undefined ? {} : { executionContext: input.executionContext }),
  })
}
/** The review node executor over the scheduler's binding (the execution context comes from the drive). */
function execute(
  world: World,
  input: { readonly taskId: string; readonly node: string },
  executionContext?: TaskExecutionContextRef,
  options: MechanicsOptions = {},
) {
  const def = definition()
  const executor = new ReviewNodeExecutor(
    createReviewNodeExecutionPorts({
      taskId: input.taskId,
      definition: def,
      scopeRoot: world.worktree,
      repos: [],
      opts: {
        appHome: world.appHome,
        collaborationRuntime: mechanics(world, options),
        ...(executionContext === undefined ? {} : { executionContext }),
      },
    } as unknown as Parameters<typeof createReviewNodeExecutionPorts>[0]),
  )
  const node = def.nodes.find((candidate) => candidate.id === input.node)!
  return executor.execute({
    node: { ...node, kind: 'review' },
    task: { taskId: input.taskId },
    scope: { scopeId: null },
    containerRunId: null,
    iteration: 0,
    execution: {},
  } as unknown as Parameters<ReviewNodeExecutor['execute']>[0])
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
  const cls = (error as object)?.constructor?.name ?? typeof error
  return {
    class: cls,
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
      // The world's temporary directories.
      .replace(/\/[^"\s]*aw-rfc687-[^/"\s]+/g, '<tmp>')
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
export interface ReviewDispatchGoldenCall {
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
export interface ReviewDispatchFullRecord {
  readonly label: string
  readonly outcome: unknown
  readonly statements: readonly unknown[]
  readonly events: readonly Ev[]
  readonly logs: readonly string[]
  readonly diff: Record<string, { removed: string[]; added: string[] }>
}
let calls: ReviewDispatchGoldenCall[] = []
let full: ReviewDispatchFullRecord[] = []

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
  await new Promise((resolve) => setTimeout(resolve, 0))
  state.active = false
  state.hook = null
  state.busy = null
  state.finalizeFails = false
  const raw = state.recording!.dispatched.map((s) => ({
    sql: s.sql,
    values: clone(s.values),
    ...(s.failedWith === undefined ? {} : { failedWith: s.failedWith }),
    ...(dispatchedConnection(s) === undefined ? {} : { connection: dispatchedConnection(s) }),
  }))
  state.recording!.stop()
  state.recording = null
  const after = await dump(harness)
  // Numbered in program order: the statements first (a response or a row dump may order ids by their random text).
  const record = normalize({
    statements: raw,
    events: state.events,
    logs: state.logs,
    outcome,
    diff: diff(before, after),
  }) as Omit<ReviewDispatchFullRecord, 'label'> & { statements: unknown[]; events: Ev[] }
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
const SRC = 'src'
/** Single document from `src.doc` (`path<md>` by the agent profile). */
const REV = 'rev'
/** Single document from `src.note` (an inline `markdown` port row kind). */
const NOTE = 'note'
/** Multi-document from `src.items` (`list<path<md>>`). */
const MULTI = 'multi'
/** Multi-document from `src.cases` (`list<markdown>`, inline bodies). */
const INLINE = 'inline'
/** A return-decision review of `src.items` (an empty source is not an approval). */
const RET = 'ret'
/** A review node without a `__review_input__` edge. */
const ORPHAN = 'orphan'
/** A review outside a git wrapper reading its inner node (not exposed). */
const WREV = 'wrev'

function definition(): WorkflowDefinition {
  const review = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, kind: 'review', title: `${id} title`, ...extra }) as unknown as WorkflowNode
  const edge = (id: string, source: string, port: string, target: string) => ({
    id,
    source: { nodeId: source, portName: port },
    target: { nodeId: target, portName: '__review_input__' },
  })
  return {
    $schema_version: 6,
    inputs: [],
    nodes: [
      { id: SRC, kind: 'agent-single', agentId: 'ag_src', agentName: 'gen' } as WorkflowNode,
      { id: 'inner', kind: 'agent-single', agentId: 'ag_src', agentName: 'gen' } as WorkflowNode,
      { id: 'git', kind: 'wrapper-git', nodeIds: ['inner'] } as unknown as WorkflowNode,
      review(REV),
      review(NOTE),
      review(MULTI),
      review(INLINE),
      review(RET, { decisionHandling: 'return-decision' }),
      review(ORPHAN),
      review(WREV),
    ],
    edges: [
      edge('e_rev', SRC, 'doc', REV),
      edge('e_note', SRC, 'note', NOTE),
      edge('e_multi', SRC, 'items', MULTI),
      edge('e_inline', SRC, 'cases', INLINE),
      edge('e_ret', SRC, 'items', RET),
      edge('e_wrev', 'inner', 'doc', WREV),
    ],
    outputs: [],
  } as unknown as WorkflowDefinition
}

interface World {
  readonly db: PersistenceDb
  readonly appHome: string
  readonly worktree: string
}
const homes: string[] = []
export function removeReviewDispatchGoldenHomes(): void {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
}
async function world(harness: ProviderHarness): Promise<World> {
  const db = harness.db
  state.db = db
  state.provider = harness.applicationBinding.provider
  const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc687-'))
  homes.push(tmp)
  const appHome = join(tmp, 'home')
  const worktree = join(tmp, 'wt')
  mkdirSync(appHome, { recursive: true })
  mkdirSync(worktree, { recursive: true })
  state.appHome = appHome
  state.worktree = worktree
  await agentFixture(db, {
    id: 'ag_src',
    name: 'gen',
    description: '',
    outputs: JSON.stringify(['doc', 'note', 'items', 'cases']),
    permission: '{}',
    skills: '[]',
    frontmatterExtra: JSON.stringify({
      outputKinds: { doc: 'path<md>', items: 'list<path<md>>', cases: 'list<markdown>' },
    }),
    bodyMd: '',
  })
  await workflowFixture(db, {
    id: 'wf_main',
    name: 'rfc687 main',
    description: '',
    definition: JSON.stringify(definition()),
    version: 1,
    schemaVersion: 6,
  })
  return { db, appHome, worktree }
}
let clockSeq = 1000
const tick = () => ++clockSeq
async function task(
  w: World,
  id: string,
  status: 'running' | 'awaiting_review' | 'done' | 'failed' | 'canceled' = 'running',
) {
  await taskFixture(w.db, {
    id,
    name: `task ${id}`,
    workflowId: 'wf_main',
    workflowSnapshot: JSON.stringify(definition()),
    repoPath: w.worktree,
    worktreePath: w.worktree,
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status,
    inputs: '{}',
    startedAt: 200,
    executionLineageId: id,
    lineageSlotPathJson: encodeLineageSlotPath([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: id, workflowRevision: null },
    ]),
  })
}
/** A done upstream run with its outputs (port → content, and the row kind when the row carries one). */
async function source(
  w: World,
  taskId: string,
  id: string,
  outputs: Readonly<Record<string, string | { content: string; kind: string }>>,
  options: { readonly status?: 'done' | 'failed'; readonly node?: string } = {},
) {
  await nodeRunFixture(w.db, {
    id,
    taskId,
    nodeId: options.node ?? SRC,
    status: options.status ?? 'done',
    retryIndex: 0,
    iteration: 0,
    startedAt: tick(),
    finishedAt: tick(),
  })
  for (const [portName, value] of Object.entries(outputs))
    await nodeRunOutputFixture(
      w.db,
      typeof value === 'string'
        ? { nodeRunId: id, portName, content: value }
        : { nodeRunId: id, portName, content: value.content, kind: value.kind },
    )
}
/** A review run, recording that it consumed `consumed` (its source run) when given. */
async function reviewRun(
  w: World,
  taskId: string,
  id: string,
  node: string,
  status: 'awaiting_review' | 'pending' | 'done',
  options: {
    readonly consumed?: string
    readonly reviewIteration?: number
    readonly startedAt?: number | null
  } = {},
) {
  await nodeRunFixture(w.db, {
    id,
    taskId,
    nodeId: node,
    status,
    retryIndex: 0,
    iteration: 0,
    reviewIteration: options.reviewIteration ?? 0,
    startedAt: options.startedAt === undefined ? tick() : options.startedAt,
    ...(status === 'done' ? { finishedAt: tick() } : {}),
    ...(options.consumed === undefined
      ? {}
      : { consumedEdges: [{ producerNodeId: SRC, producerRunId: options.consumed }] }),
  })
}
function file(w: World, path: string, body: string) {
  const abs = join(w.worktree, path)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, body, 'utf8')
}
interface DocSpec {
  readonly id: string
  readonly taskId: string
  readonly run: string
  readonly node: string
  readonly port: string
  readonly versionIndex: number
  readonly decision?: 'pending' | 'approved' | 'rejected' | 'iterated' | 'superseded'
  readonly itemIndex?: number | null
  readonly itemPath?: string | null
  readonly roundGeneration?: number | null
  readonly selection?: 'unselected' | 'accepted' | 'not_accepted' | null
  /** The committed body; null = a body file that is not there (pruned). */
  readonly body?: string | null
}
async function doc(w: World, spec: DocSpec) {
  const bodyPath = `runs/${spec.taskId}/review/${spec.node}/${spec.port}${
    spec.itemIndex === undefined || spec.itemIndex === null ? '' : `/item_${spec.itemIndex}`
  }/v${spec.versionIndex}.md`
  const body = spec.body === undefined ? `# ${spec.id}\n\nbody of ${spec.id}\n` : spec.body
  if (body !== null) {
    const abs = join(w.appHome, bodyPath)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, body, 'utf8')
  }
  const multi = spec.itemIndex !== undefined && spec.itemIndex !== null
  const { docVersions } = tablesOf(w.db)
  await insertOne(w.db, docVersions, {
    id: spec.id,
    taskId: spec.taskId,
    reviewNodeId: spec.node,
    reviewNodeRunId: spec.run,
    sourceNodeId: SRC,
    sourcePortName: spec.port,
    versionIndex: spec.versionIndex,
    reviewIteration: 0,
    ...contentModule.contentRowColumns(
      legacyContentRef(
        'review-body-path',
        'local-file',
        bodyPath,
        body === null
          ? undefined
          : {
              sha256: sha256Hex(Buffer.from(body)),
              size: Buffer.byteLength(body),
              mediaType: 'text/markdown',
            },
      ),
    ),
    commentsJson: '[]',
    decision: spec.decision ?? 'pending',
    decisionReason: null,
    promptSnapshot: null,
    sourceFilePath: spec.itemPath ?? null,
    itemIndex: multi ? spec.itemIndex! : null,
    selection: multi ? (spec.selection ?? 'unselected') : null,
    itemPath: spec.itemPath ?? null,
    selectionStale: multi ? false : null,
    roundGeneration: spec.roundGeneration ?? null,
    decidedAt: spec.decision === undefined || spec.decision === 'pending' ? null : tick(),
    decidedBy: spec.decision === undefined || spec.decision === 'pending' ? null : 'u_owner',
    createdAt: tick(),
  })
}
/** A comment on a document (its text in the content tables when over the inline limit). */
async function comment(w: World, id: string, docVersionId: string, taskId: string, text: string) {
  const { reviewComments } = tablesOf(w.db)
  await databaseSessionFor(w.db).transaction(async (tx) => {
    await insertOne(tx, reviewComments, {
      id,
      docVersionId,
      anchorSectionPath: 'Plan',
      anchorParagraphIdx: 0,
      anchorOffsetStart: 0,
      anchorOffsetEnd: 4,
      selectedText: 'body',
      contextBefore: '',
      contextAfter: '',
      occurrenceIndex: 0,
      ...(await contentModule.databaseContentColumnsInTx(
        tx,
        'review-comment',
        id,
        Buffer.from(text),
        taskId,
      )),
      author: 'u_member',
      authorRole: 'user',
      createdAt: tick(),
    })
  })
}
/** A comment text over the 64 KiB inline limit (its bytes go to the content tables). */
const BIG = `big:${'x'.repeat(70 * 1024)}`
/** A lifecycle alert the repair's options are listed for. */
async function alert(w: World, id: string, taskId: string, detail: Record<string, unknown>) {
  const { lifecycleAlerts } = tablesOf(w.db)
  await insertOne(w.db, lifecycleAlerts, {
    id,
    taskId,
    rule: 'S1',
    severity: 'warning',
    detail: JSON.stringify(detail),
    detectedAt: tick(),
    resolvedAt: null,
  })
}
/** A running task whose durable owner is claimed: the scheduler's explicit execution context. */
async function claimedContext(w: World, taskId: string): Promise<TaskExecutionContextRef> {
  const persistence = createTaskExecutionPersistence(w.db, {
    workspacePresence: createFileWorkspacePresenceQueries(),
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(w.db).historyRestrictions,
    collaborationReads: o2Ports(w.db).collaborationReads,
    activeUsers: o2Ports(w.db).memberAdmission.activeUsers,
    recoveryEvents: o2Ports(w.db).recoveryEvents,
  })
  const module = createProviderTaskExecutionModule({
    daemonGeneration: 'gen-rfc687',
    persistence,
  })
  const slotPath = [
    { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
  ]
  const launch: CanonicalContinuationRequest = {
    taskId,
    kind: 'launch',
    source: 'rest',
    actorUserId: 'u_owner',
    expectedTaskRevision: 1,
    scope: {
      executionLineageId: taskId,
      continuationSlotKey: `${taskId}:root`,
      slotPath,
      operationGeneration: 0,
    },
    payload: { v: 1 },
  } as unknown as CanonicalContinuationRequest
  const intentId = `intent_${taskId}`
  void canonicalJson
  await persistence.intents.submit({ request: launch, intentId })
  const claimed = await module.claimPersisted({ intentId })
  module.claimGate.leave(claimed.permit)
  return createTaskExecutionContext({ intentId, token: claimed.token, persistence })
}

// ---------------------------------------------------------------- scenarios
type Scenario = (harness: ProviderHarness) => Promise<void>
const scenarios = new Map<string, Scenario>()
function scenario(name: string, run: Scenario) {
  scenarios.set(name, run)
}

const BOUNDARY = '<!-- @@aw-doc-boundary@@ -->'
const PLAN = '# Plan\n\nThe `order_status` enum gains partially_refunded.\n'

scenario('D01 refusals before any write', async (h) => {
  const w = await world(h)
  await task(w, 't_c', 'canceled')
  await task(w, 't_d', 'done')
  await task(w, 't_none')
  await task(w, 't_fail')
  await source(w, 't_fail', 's_fail', { doc: 'docs/plan.md' }, { status: 'failed' })
  await task(w, 't_port')
  await source(w, 't_port', 's_port', { note: 'just a note' })
  await task(w, 't_unread')
  await source(w, 't_unread', 's_unread', { doc: 'docs/missing.md' })
  await call(h, 'task not found', () => dispatch(w, { taskId: 't_missing', node: REV }))
  await call(h, 'task canceled', () => dispatch(w, { taskId: 't_c', node: REV }))
  await call(h, 'task not dispatchable', () => dispatch(w, { taskId: 't_d', node: REV }))
  await call(h, 'no review input edge', () => dispatch(w, { taskId: 't_none', node: ORPHAN }))
  await call(h, 'wrapper output not exposed', () => dispatch(w, { taskId: 't_none', node: WREV }))
  await call(h, 'upstream never ran', () => dispatch(w, { taskId: 't_none', node: REV }))
  await call(h, 'upstream failed', () => dispatch(w, { taskId: 't_fail', node: REV }))
  await call(h, 'upstream port missing', () => dispatch(w, { taskId: 't_port', node: REV }))
  await call(h, 'single source unreadable', () => dispatch(w, { taskId: 't_unread', node: REV }))
})

scenario(
  'D02 first dispatch: one document (path<md>), also under a repository prefix',
  async (h) => {
    const w = await world(h)
    file(w, 'docs/plan.md', PLAN)
    file(w, 'repoA/docs/plan.md', `${PLAN}\nunder repoA\n`)
    await task(w, 't1')
    await source(w, 't1', 's1', { doc: 'docs/plan.md' })
    await call(h, 'single document opens the gate', () => dispatch(w, { taskId: 't1', node: REV }))
    await task(w, 't2')
    await source(w, 't2', 's2', { doc: 'docs/plan.md' })
    await call(h, 'single document read under repoA', () =>
      dispatch(w, { taskId: 't2', node: REV, repoDirName: 'repoA' }),
    )
  },
)

scenario('D03 first dispatch: one inline document (the port row kind)', async (h) => {
  const w = await world(h)
  await task(w, 't1')
  await source(w, 't1', 's1', { note: { content: PLAN, kind: 'markdown' } })
  await call(h, 'inline note opens the gate', () => dispatch(w, { taskId: 't1', node: NOTE }))
})

scenario('D04 first dispatch: three documents (list<path<md>>, one file missing)', async (h) => {
  const w = await world(h)
  file(w, 'docs/a.md', '# A\n\nfirst\n')
  file(w, 'docs/c.md', '# C\n\nthird\n')
  await task(w, 't1')
  await source(w, 't1', 's1', { items: 'docs/a.md\ndocs/b.md\ndocs/c.md' })
  await call(h, 'three documents open the gate', () => dispatch(w, { taskId: 't1', node: MULTI }))
})

scenario('D05 first dispatch: two inline documents (list<markdown>)', async (h) => {
  const w = await world(h)
  await task(w, 't1')
  await source(w, 't1', 's1', { cases: `# Case one\n\nalpha\n${BOUNDARY}\n# Case two\n\nbeta\n` })
  await call(h, 'two inline documents open the gate', () =>
    dispatch(w, { taskId: 't1', node: INLINE }),
  )
})

scenario('D06 a new source after a decided round: selections carried forward', async (h) => {
  const w = await world(h)
  file(w, 'docs/a.md', '# A\n\nfirst, changed\n')
  file(w, 'docs/b.md', '# B\n\nsecond\n')
  await task(w, 't1')
  await source(w, 't1', 's_old', { items: 'docs/a.md\ndocs/b.md' })
  await reviewRun(w, 't1', 'r_old', MULTI, 'done', { consumed: 's_old' })
  await doc(w, {
    id: 'dv_a1',
    taskId: 't1',
    run: 'r_old',
    node: MULTI,
    port: 'items',
    versionIndex: 1,
    decision: 'approved',
    itemIndex: 0,
    itemPath: 'docs/a.md',
    roundGeneration: 1,
    selection: 'accepted',
    body: '# A\n\nfirst\n',
  })
  await doc(w, {
    id: 'dv_b1',
    taskId: 't1',
    run: 'r_old',
    node: MULTI,
    port: 'items',
    versionIndex: 1,
    decision: 'approved',
    itemIndex: 1,
    itemPath: 'docs/b.md',
    roundGeneration: 1,
    selection: 'not_accepted',
    body: null,
  })
  await source(w, 't1', 's_new', { items: 'docs/a.md\ndocs/b.md' })
  await call(h, 'the re-review inherits the prior round', () =>
    dispatch(w, { taskId: 't1', node: MULTI }),
  )
})

scenario(
  'D07 empty source: the review is minted and auto-approved in one transaction',
  async (h) => {
    const w = await world(h)
    await task(w, 't1')
    await source(w, 't1', 's1', { items: '' })
    await call(h, 'empty list auto-approves', () => dispatch(w, { taskId: 't1', node: MULTI }))
  },
)

scenario('D08 empty source on a return-decision review', async (h) => {
  const w = await world(h)
  await task(w, 't1')
  await source(w, 't1', 's1', { items: '' })
  await call(h, 'no material, no approval', () => dispatch(w, { taskId: 't1', node: RET }))
})

/** An awaiting multi-document round against `s_old` (two pending documents, an inline and a large comment). */
async function awaitingRound(w: World) {
  await task(w, 't1', 'awaiting_review')
  await source(w, 't1', 's_old', { items: 'docs/a.md\ndocs/b.md' })
  await reviewRun(w, 't1', 'r1', MULTI, 'awaiting_review', { consumed: 's_old' })
  for (const [id, itemIndex] of [
    ['dv_a', 0],
    ['dv_b', 1],
  ] as const)
    await doc(w, {
      id,
      taskId: 't1',
      run: 'r1',
      node: MULTI,
      port: 'items',
      versionIndex: 1,
      itemIndex,
      itemPath: itemIndex === 0 ? 'docs/a.md' : 'docs/b.md',
      roundGeneration: 1,
    })
  await comment(w, 'c_small', 'dv_a', 't1', 'tighten the wording')
  await comment(w, 'c_big', 'dv_b', 't1', BIG)
}

scenario('D09 empty-source refresh of an awaiting round', async (h) => {
  const w = await world(h)
  await awaitingRound(w)
  await source(w, 't1', 's_new', { items: '' })
  await call(h, 'the pending round is superseded and approved empty', () =>
    dispatch(w, { taskId: 't1', node: MULTI }),
  )
})

scenario('D10 empty-source refresh: the round changed before the transaction (409)', async (h) => {
  const w = await world(h)
  await awaitingRound(w)
  await source(w, 't1', 's_new', { items: '' })
  await call(h, 'stale refresh', () => {
    state.hook = {
      call: 'fence',
      run: async () => {
        await doc(w, {
          id: 'dv_late',
          taskId: 't1',
          run: 'r1',
          node: MULTI,
          port: 'items',
          versionIndex: 1,
          itemIndex: 2,
          itemPath: 'docs/late.md',
          roundGeneration: 1,
        })
      },
    }
    return dispatch(w, { taskId: 't1', node: MULTI })
  })
})

scenario('D11 refresh: an awaiting single document against an older source', async (h) => {
  const w = await world(h)
  file(w, 'docs/plan.md', `${PLAN}\nrevised\n`)
  await task(w, 't1', 'awaiting_review')
  await source(w, 't1', 's_old', { doc: 'docs/plan.md' })
  await reviewRun(w, 't1', 'r1', REV, 'awaiting_review', { consumed: 's_old' })
  await doc(w, { id: 'dv_1', taskId: 't1', run: 'r1', node: REV, port: 'doc', versionIndex: 1 })
  await comment(w, 'c_1', 'dv_1', 't1', 'old remark')
  await source(w, 't1', 's_new', { doc: 'docs/plan.md' })
  await call(h, 'the round is refreshed atomically', () =>
    dispatch(w, { taskId: 't1', node: REV }, { reviewArtifacts: true }),
  )
})

scenario('D12 a pending legacy run with no documents is reused', async (h) => {
  const w = await world(h)
  file(w, 'docs/plan.md', PLAN)
  await task(w, 't1')
  await source(w, 't1', 's1', { doc: 'docs/plan.md' })
  await reviewRun(w, 't1', 'r_pending', REV, 'pending', { reviewIteration: 2 })
  await call(h, 'the pending run is parked through the gate open', () =>
    dispatch(w, { taskId: 't1', node: REV }),
  )
})

/** A pending legacy run that already has its pending document (the compatibility park). */
async function pendingWithDocument(w: World) {
  file(w, 'docs/plan.md', PLAN)
  await task(w, 't1')
  await source(w, 't1', 's1', { doc: 'docs/plan.md' })
  await reviewRun(w, 't1', 'r_pending', REV, 'pending', { startedAt: null })
  await doc(w, {
    id: 'dv_1',
    taskId: 't1',
    run: 'r_pending',
    node: REV,
    port: 'doc',
    versionIndex: 1,
  })
}

scenario('D13 a pending legacy run with its document is parked in place', async (h) => {
  const w = await world(h)
  await pendingWithDocument(w)
  await call(h, 'compatibility park', () => dispatch(w, { taskId: 't1', node: REV }))
})

scenario('D14 the compatibility park replays after writer contention (SQLite)', async (h) => {
  const w = await world(h)
  await pendingWithDocument(w)
  await call(h, 'compatibility park contended once', () => {
    state.busy = {
      call: 'createHumanGateNodeRunStateParticipantInTx.transitionNodeRunStatus',
      remaining: 1,
    }
    return dispatch(w, { taskId: 't1', node: REV })
  })
})

scenario('D15 resume: an awaiting run with its pending document writes nothing', async (h) => {
  const w = await world(h)
  file(w, 'docs/plan.md', PLAN)
  await task(w, 't1', 'awaiting_review')
  await source(w, 't1', 's1', { doc: 'docs/plan.md' })
  await reviewRun(w, 't1', 'r1', REV, 'awaiting_review', { consumed: 's1' })
  await doc(w, { id: 'dv_1', taskId: 't1', run: 'r1', node: REV, port: 'doc', versionIndex: 1 })
  await call(h, 'resume is idempotent', () =>
    dispatch(w, { taskId: 't1', node: REV }, { reviewArtifacts: true }),
  )
})

/** An awaiting single-document run on the current source whose pending document is gone (decided earlier). */
async function awaitingWithoutPending(w: World) {
  file(w, 'docs/plan.md', PLAN)
  await task(w, 't1', 'awaiting_review')
  await source(w, 't1', 's1', { doc: 'docs/plan.md' })
  await reviewRun(w, 't1', 'r1', REV, 'awaiting_review', { consumed: 's1', reviewIteration: 1 })
  await doc(w, {
    id: 'dv_1',
    taskId: 't1',
    run: 'r1',
    node: REV,
    port: 'doc',
    versionIndex: 1,
    decision: 'iterated',
  })
}

scenario('D16 an awaiting run without a pending document gets a new version', async (h) => {
  const w = await world(h)
  await awaitingWithoutPending(w)
  await call(h, 'the document version is created in place', () =>
    dispatch(w, { taskId: 't1', node: REV }),
  )
})

scenario('D17 the same, with the deployment review artifact selection', async (h) => {
  const w = await world(h)
  await awaitingWithoutPending(w)
  await call(h, 'the round is reopened through the gate', () =>
    dispatch(w, { taskId: 't1', node: REV }, { reviewArtifacts: true }),
  )
})

/** An awaiting multi-document run on the current source whose generation-1 members were iterated. */
async function awaitingMultiWithoutPending(w: World, items: string) {
  file(w, 'docs/a.md', '# A\n\nfirst\n')
  file(w, 'docs/b.md', '# B\n\nsecond, edited\n')
  await task(w, 't1', 'awaiting_review')
  await source(w, 't1', 's1', { items })
  await reviewRun(w, 't1', 'r1', MULTI, 'awaiting_review', { consumed: 's1', reviewIteration: 1 })
  await doc(w, {
    id: 'dv_a1',
    taskId: 't1',
    run: 'r1',
    node: MULTI,
    port: 'items',
    versionIndex: 1,
    decision: 'iterated',
    itemIndex: 0,
    itemPath: 'docs/a.md',
    roundGeneration: 1,
    selection: 'accepted',
    body: '# A\n\nfirst\n',
  })
  await doc(w, {
    id: 'dv_b1',
    taskId: 't1',
    run: 'r1',
    node: MULTI,
    port: 'items',
    versionIndex: 1,
    decision: 'iterated',
    itemIndex: 1,
    itemPath: 'docs/b.md',
    roundGeneration: 1,
    selection: 'not_accepted',
    body: '# B\n\nsecond\n',
  })
}

scenario(
  'D18 an awaiting multi-document run without pending documents gets new versions',
  async (h) => {
    const w = await world(h)
    await awaitingMultiWithoutPending(w, 'docs/a.md\ndocs/b.md\ndocs/c.md')
    await call(h, 'the versions are created in place', () =>
      dispatch(w, { taskId: 't1', node: MULTI }),
    )
  },
)

scenario('D19 the same with an empty source: the in-place auto-approval', async (h) => {
  const w = await world(h)
  await awaitingMultiWithoutPending(w, '')
  await call(h, 'the in-place empty round auto-approves', () =>
    dispatch(w, { taskId: 't1', node: MULTI }),
  )
})

scenario('D20 the in-place empty round on a return-decision review', async (h) => {
  const w = await world(h)
  await task(w, 't1', 'awaiting_review')
  await source(w, 't1', 's1', { items: '' })
  await reviewRun(w, 't1', 'r1', RET, 'awaiting_review', { consumed: 's1' })
  await call(h, 'no material, no approval (in place)', () =>
    dispatch(w, { taskId: 't1', node: RET }),
  )
})

scenario('D21 a decision against this exact source stays decisive', async (h) => {
  const w = await world(h)
  file(w, 'docs/plan.md', PLAN)
  await task(w, 't1')
  await source(w, 't1', 's1', { doc: 'docs/plan.md' })
  await reviewRun(w, 't1', 'r_done', REV, 'done', { consumed: 's1' })
  await call(h, 'nothing to dispatch', () => dispatch(w, { taskId: 't1', node: REV }))
})

scenario('D22 the review node executor under the scheduler execution context', async (h) => {
  const w = await world(h)
  file(w, 'docs/plan.md', PLAN)
  await task(w, 't1')
  await source(w, 't1', 's1', { doc: 'docs/plan.md' })
  const context = await claimedContext(w, 't1')
  await call(h, 'the executor opens the gate under the owner context', () =>
    execute(w, { taskId: 't1', node: REV }, context),
  )
})

scenario('D23 the lifecycle repair recreates the missing document version', async (h) => {
  const w = await world(h)
  await awaitingWithoutPending(w)
  await alert(w, 'al_1', 't1', { rule: 'S1', repairHint: { kind: 'review', nodeRunId: 'r1' } })
  const engine = createRepairEngine(w.db, {
    appHome: w.appHome,
    collaborationRuntime: mechanics(w),
    now: () => 5000,
  })
  await call(h, 'S1.recreate-doc-version', () =>
    engine.applyRepairOption({
      taskId: 't1',
      alertId: 'al_1',
      optionId: 'S1.recreate-doc-version',
      actorUserId: 'u_admin',
    }),
  )
})

scenario('D24 the artifact finalisation fails after the gate committed', async (h) => {
  const w = await world(h)
  file(w, 'docs/plan.md', PLAN)
  await task(w, 't1')
  await source(w, 't1', 's1', { doc: 'docs/plan.md' })
  await call(h, 'finalisation deferred to recovery', () => {
    state.finalizeFails = true
    return dispatch(w, { taskId: 't1', node: REV })
  })
})

scenario(
  'D25 the empty-source auto-approval replays after writer contention (SQLite)',
  async (h) => {
    const w = await world(h)
    await task(w, 't1')
    await source(w, 't1', 's1', { items: '' })
    await call(h, 'auto-approval contended once', () => {
      state.busy = { call: 'createHumanGateNodeRunMintParticipantInTx.mint', remaining: 1 }
      return dispatch(w, { taskId: 't1', node: MULTI })
    })
  },
)

scenario('D26 the in-place auto-approval replays after writer contention (SQLite)', async (h) => {
  const w = await world(h)
  await awaitingMultiWithoutPending(w, '')
  await call(h, 'in-place auto-approval contended once', () => {
    state.busy = {
      call: 'createHumanGatePersistenceParticipantInTx.writeReviewOutput',
      remaining: 1,
    }
    return dispatch(w, { taskId: 't1', node: MULTI })
  })
})

scenario('D27 empty-source refresh replays after writer contention (SQLite)', async (h) => {
  const w = await world(h)
  await awaitingRound(w)
  await source(w, 't1', 's_new', { items: '' })
  await call(h, 'refresh contended once', () => {
    state.busy = { call: 'createConsumedInputsParticipantInTx.record', remaining: 1 }
    return dispatch(w, { taskId: 't1', node: MULTI })
  })
})

scenario(
  'D28 empty source on a pending legacy run: parked and approved in one transaction',
  async (h) => {
    const w = await world(h)
    await task(w, 't1')
    await source(w, 't1', 's1', { items: '' })
    await reviewRun(w, 't1', 'r_pending', MULTI, 'pending', { startedAt: null, reviewIteration: 1 })
    await call(h, 'the pending run is approved empty', () =>
      dispatch(w, { taskId: 't1', node: MULTI }),
    )
  },
)

scenario(
  'D29 empty-source refresh of an awaiting run with no pending document (running task)',
  async (h) => {
    const w = await world(h)
    await task(w, 't1')
    await source(w, 't1', 's_old', { items: 'docs/a.md' })
    await reviewRun(w, 't1', 'r1', MULTI, 'awaiting_review', { consumed: 's_old' })
    await source(w, 't1', 's_new', { items: '' })
    await call(h, 'nothing to supersede, approved empty', () =>
      dispatch(w, { taskId: 't1', node: MULTI }),
    )
  },
)

scenario('D30 the review node executor on an empty source under the owner context', async (h) => {
  const w = await world(h)
  await task(w, 't1')
  await source(w, 't1', 's1', { items: '' })
  const context = await claimedContext(w, 't1')
  await call(h, 'the executor approves the empty source under the owner fence', () =>
    execute(w, { taskId: 't1', node: MULTI }, context),
  )
})

scenario(
  'D31 refresh of an awaiting multi-document round (pending documents in non-id order)',
  async (h) => {
    const w = await world(h)
    file(w, 'docs/a.md', '# A\n\nfirst, revised\n')
    file(w, 'docs/b.md', '# B\n\nsecond, revised\n')
    await task(w, 't1', 'awaiting_review')
    await source(w, 't1', 's_old', { items: 'docs/a.md\ndocs/b.md' })
    await reviewRun(w, 't1', 'r1', MULTI, 'awaiting_review', { consumed: 's_old' })
    // Inserted in reverse id order: the run's documents are read without an ORDER BY and their ids are handed on as read.
    for (const [id, itemIndex] of [
      ['dv_z', 0],
      ['dv_a', 1],
    ] as const)
      await doc(w, {
        id,
        taskId: 't1',
        run: 'r1',
        node: MULTI,
        port: 'items',
        versionIndex: 1,
        itemIndex,
        itemPath: itemIndex === 0 ? 'docs/a.md' : 'docs/b.md',
        roundGeneration: 1,
      })
    await source(w, 't1', 's_new', { items: 'docs/a.md\ndocs/b.md' })
    await call(h, 'the multi-document round is refreshed atomically', () =>
      dispatch(w, { taskId: 't1', node: MULTI }),
    )
  },
)

export const REVIEW_DISPATCH_GOLDEN_SCENARIOS = [...scenarios.keys()]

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
export async function recordReviewDispatchGolden(
  harness: ProviderHarness,
  name: string,
): Promise<readonly ReviewDispatchGoldenCall[]> {
  calls = []
  full = []
  lockSeq = 0
  clockSeq = 1000
  await freezePlannerStatistics(harness)
  state.db = harness.db
  state.provider = harness.applicationBinding.provider
  const detachCollaboration = attachCollaborationFactChanges(harness.db, {
    changed: (change) => ev('sink.collaboration', change),
  })
  try {
    await scenarios.get(name)!(harness)
  } finally {
    detachCollaboration()
    state.hook = null
    state.busy = null
    state.finalizeFails = false
  }
  return calls
}

/** The full normalized records of the last recorded scenario (diagnostics and the gate's deep comparison). */
export function lastReviewDispatchFullRecords(): readonly ReviewDispatchFullRecord[] {
  return full
}
