// RFC-689 (RFC-294 S15 batch 7b) — the question dispatch's dual-engine goldens: one world per scenario (or several
// worlds when no call of the scenario writes), driven through the entry points whose signatures RFC-689 keeps — the
// question dispatch command (`createQuestionDispatchCommand(...).dispatch`, the port the HTTP route and the MCP tool
// converge on), RFC-683's automatic dispatch members (`createClarifyAutoDispatchDependencies(...).dispatchTaskQuestions`,
// `createClarifyDeferredDispatchDependencies(...).dispatchDeferredTaskQuestions` with both predicate results), the
// scheduler tick (`createTaskDagCollaborationOperations(...).autoDispatchDeferredQuestions`) and the runtime mechanics'
// borrow resolution (`createCollaborationRuntimeMechanics(...).resolveBorrowForNode`). Recorded at HEAD fdde7a191 (before
// the dispatch moved to application) into `tests/fixtures/rfc689-question-dispatch-goldens.json` and replayed on the moved
// code. Changes of the scenes since: on 2026-12-27 the last question of Q01 got one of its own, Q01b. The two were
// recorded again on the same code; every other scene kept its recording. On 2026-12-31 a service came to drive the task of
// Q01b, and Q01c is the same without one.
//
// Per call it keeps the outcome (the response's hash, or the error's class, code, category, message and details), every
// side event in order — the question write lock B (request, enter, exit), task-execution's participant factories and
// calls (with the handle they were given: root or transaction, and their arguments), the decision journal's calls (with
// their handle), the compiled-E2E barrier, the after-commit publication (with its handle), the collaboration facts hint
// (HEAD sends none), clock draws (`Date.now`, except the PostgreSQL runtime's own connection bookkeeping) and id draws
// (`ulid`) made by backend source — each with the number of statements dispatched before it, a hash of the events'
// details, a hash of the whole statement stream (SQL, bound values, failures and — on PostgreSQL — the connection each ran
// on: the pool, a reserved connection or a transaction's; BEGIN / COMMIT / ROLLBACK included), a hash of the per-table
// row difference, the committed events' identities and the log lines (the slow-statement logger is timing, not behaviour,
// and is dropped).
//
// Races are one-shot hooks on a participant call (the first frontier family-history read, after every pre-check and
// before the transaction): a concurrent claim, a reassign, a concurrent in-flight dispatch. A SQLite writer-contention
// replay is a one-shot `SQLITE_BUSY` thrown inside the dispatch's transaction (the callback runs again with its own
// draws); PostgreSQL's transaction does not replay, so the PostgreSQL half runs the same call without the injection.
//
// Determinism (docs/dev-gotchas.md, 双引擎入库黄金): ULIDs, digests and wall-clock values are numbered or masked by first
// appearance (wall clock 1.7e12–4.1e12 and ISO 2025–2099 on word boundaries); the row difference is taken on rows whose
// wall-clock values are already masked and sorted again once their ids are numbered (RFC-681 §7). Seeded rows carry
// strictly increasing instants from 1,780,000,000,000 (inside the masked range, so masked like the live clock, which runs
// about 1.7e10 ms above them; no `ORDER BY … LIMIT 1` tie: R1's `created_at`, R16's revision, the readiness read's
// iteration). On PostgreSQL each scenario first turns autovacuum off for its database's tables (the
// entries, rounds and runs are read without `ORDER BY`), and the frontier mint plans' `Promise.all` (two reads and one
// `ulid()` per plan, on the pool, in completion order) is kept as a multiset window delimited by event positions (from
// the first plan's run read to the last plan's id draw), its ids and digests masked before sorting (RFC-685 §2). The log
// level is pinned to info.
import { mock } from 'bun:test'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import * as ulidModule from 'ulid'
import type {
  ClarifyQuestion,
  WorkflowDefinition,
  WorkflowNode,
  WorkgroupRuntimeConfig,
} from '@agent-workflow/shared'
import * as barrierModule from '@/modules/collaboration/infrastructure/humanGateDecisionE2eBarrier'
import * as journalModule from '@/modules/collaboration/infrastructure/humanGateOperationJournal'
import * as factModule from '@/modules/collaboration/infrastructure/collaborationFactChanges'
import * as runtimeModule from '@/platform/events/committed/runtime'
import {
  createClarifyAutoDispatchDependencies,
  createClarifyDeferredDispatchDependencies,
} from '@/modules/collaboration/infrastructure/clarify/autoDispatchStore'
import { createCollaborationRuntimeMechanics } from '@/modules/collaboration/infrastructure/collaborationRuntimeMechanics'
import { createQuestionDispatchCommand } from '@/modules/collaboration/infrastructure/questionDispatchCommand'
import { createTaskDagCollaborationOperations } from '@/modules/collaboration/infrastructure/taskDagCollaborationOperations'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import type { CollaborationMemoryDistillPort } from '@/modules/collaboration/application/ports/taskFeedbackMemoryDistill'
import type { DispatchTaskQuestionsCommandInput } from '@/modules/collaboration/application/ports/questionDispatchCommand'
import {
  canonicalHumanGateRequestHash,
  deriveHumanGateCompatibilityKey,
  type CanonicalHumanGateRequest,
} from '@/modules/collaboration/domain/canonicalGateRequest'
import { encodeQuestionDispatchReceipt } from '@/modules/collaboration/domain/questionDispatchDecision'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { encodeLineageSlotPath } from '@/modules/task-execution/domain/executionIntent'
import { buildWorkgroupHostSnapshot } from '@/modules/task-execution/domain/workgroupRuntimeConfig'
import { configureLogger, setLoggerStdoutWriterForTest } from '@/platform/logging/logger'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { dispatchedConnection, type DispatchedStatement } from './statementRecorder'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { o2Ports } from './o2Closure'
import {
  clarifyRoundFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  patchTaskFixture,
  taskFixture,
  workflowFixture,
} from './model'
import { testTaskRealtimeTopic } from './realtimeTopics'
import { taskExecutionParticipants } from './taskExecutionParticipantBindings'
import type { ProviderHarness } from './eachProvider'
import { dumpGoldenDb } from './goldenDbSnapshot'
import { productionTaskSnapshot, clonedProductionStatement } from './productionTaskGolden'
import { createClarifyFollowupActivity } from '@/modules/collaboration/infrastructure/clarifyFollowupActivity'

// ---------------------------------------------------------------- instrumentation
type Ev = { at: number; kind: string; detail?: unknown }
/** A one-shot hook that runs (unrecorded as events) before the named participant call delegates. */
type Hook = { readonly call: string; readonly run: () => Promise<void> }
const state = {
  recording: null as null | { dispatched: DispatchedStatement[]; stop(): void },
  events: [] as Ev[],
  logs: [] as string[],
  active: false,
  db: null as object | null,
  provider: 'sqlite' as string,
  hook: null as Hook | null,
  /** SQLite only: a one-shot writer-contention failure thrown by the named call (journal `beginTx` #n, or a participant call). */
  busy: null as null | { readonly call: string; remaining: number },
}
const at = () => state.recording?.dispatched.length ?? -1
function cloneJson(value: unknown): string {
  try {
    const text = JSON.stringify(value, (_k, v) =>
      typeof v === 'bigint'
        ? `${v}n`
        : v instanceof Uint8Array
          ? `bytes:${Buffer.from(v).toString('utf8')}`
          : // `Buffer#toJSON` runs before the replacer: the bytes arrive as `{ type: 'Buffer', data }`.
            v !== null &&
              typeof v === 'object' &&
              (v as { type?: unknown }).type === 'Buffer' &&
              Array.isArray((v as { data?: unknown }).data)
            ? `bytes:${Buffer.from((v as { data: number[] }).data).toString('utf8')}`
            : typeof v === 'function'
              ? `<fn ${(v as { name?: string }).name ?? ''}>`
              : v instanceof Set
                ? { set: [...v] }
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
/** A draw made directly by backend source (its caller frame is under `packages/backend/src/`). */
function drawnBySource(): boolean {
  const frames = (new Error().stack ?? '').split('\n')
  return (frames[3] ?? '').replaceAll('\\', '/').includes('/packages/backend/src/')
}
/** The PostgreSQL runtime reads the clock for its own connection bookkeeping: timing, not behaviour (RFC-685 §2). */
function drawnByNonDriverSource(): boolean {
  const frame = ((new Error().stack ?? '').split('\n')[3] ?? '').replaceAll('\\', '/')
  return (
    frame.includes('/packages/backend/src/') &&
    !frame.includes('/packages/backend/src/platform/persistence/')
  )
}
setLoggerStdoutWriterForTest((line: string) => {
  if (!state.active || line.includes('[db-slow]')) return
  state.logs.push(`${at()} ${line.replace(/^\S+\s+/, '').trim()}`)
})
// A `LOG_LEVEL` in the environment must not drop a recorded line (RFC-684 §7 N1).
configureLogger({ level: 'info' })
const root = (handle: unknown) => handle === state.db
const handleOf = (handle: unknown) => (root(handle) ? 'root' : 'tx')
/** The scripted SQLite writer contention (`retrySqliteWrite` replays the whole transaction on it). */
function contended(call: string): void {
  if (state.provider !== 'sqlite' || state.busy?.call !== call) return
  state.busy.remaining -= 1
  if (state.busy.remaining > 0) return
  state.busy = null
  throw Object.assign(new Error('injected writer contention'), { code: 'SQLITE_BUSY' })
}
/** The one-shot race hook of `call`, if it is armed (it then runs with events off; its statements are recorded). */
function takeHook(call: string): Hook | null {
  const hook = state.hook
  if (hook === null || hook.call !== call) return null
  state.hook = null
  return hook
}
async function runHook(hook: Hook): Promise<void> {
  const active = state.active
  state.active = false
  try {
    await hook.run()
  } finally {
    state.active = active
  }
}

/**
 * A copy of an object whose methods record their calls before delegating to the original (with it as `this`). Not a
 * `Proxy`: the participants are frozen, and a proxy may not return another function for a frozen property.
 */
function delegating<T extends object>(
  target: T,
  onCall: (method: string, args: unknown[]) => (() => Promise<void>) | null,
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
              const before = onCall(key, args)
              const run = () => (value as (...args: unknown[]) => unknown).apply(target, args)
              return before === null ? run() : before().then(run)
            }
          : value
    }
  return out as T
}

const ORIGINAL = {
  journal: journalModule.DatabaseHumanGateOperationJournal,
  publish: runtimeModule.publishCommittedEventsAfterCommit,
  barrier: barrierModule.waitAtHumanGateDecisionCommitBarrier,
  facts: factModule.collaborationFactsChangedAfterCommit,
  // Monotonic, so two ids drawn in one millisecond sort in draw order.
  ulid: ulidModule.monotonicFactory(),
  now: Date.now,
}
class ObservedJournal extends ORIGINAL.journal {
  override async latestGateRevisionTx(
    input: Parameters<journalModule.HumanGateOperationJournal['latestGateRevisionTx']>[0],
  ): Promise<number> {
    const { tx, ...rest } = input
    ev('journal.latestGateRevisionTx', { handle: handleOf(tx), input: rest })
    return await super.latestGateRevisionTx(input)
  }
  override async beginTx(
    input: Parameters<journalModule.HumanGateOperationJournal['beginTx']>[0],
  ): ReturnType<journalModule.HumanGateOperationJournal['beginTx']> {
    const { tx, ...rest } = input
    ev('journal.beginTx', { handle: handleOf(tx), input: rest })
    contended('journal.beginTx')
    return await super.beginTx(input)
  }
  override async markPreparedTx(
    input: Parameters<journalModule.HumanGateOperationJournal['markPreparedTx']>[0],
  ): ReturnType<journalModule.HumanGateOperationJournal['markPreparedTx']> {
    const { tx, ...rest } = input
    ev('journal.markPreparedTx', { handle: handleOf(tx), input: rest })
    return await super.markPreparedTx(input)
  }
  override async commitTx(
    input: Parameters<journalModule.HumanGateOperationJournal['commitTx']>[0],
  ): ReturnType<journalModule.HumanGateOperationJournal['commitTx']> {
    const { tx, ...rest } = input
    ev('journal.commitTx', { handle: handleOf(tx), input: rest })
    return await super.commitTx(input)
  }
  override async completeTx(
    input: Parameters<journalModule.HumanGateOperationJournal['completeTx']>[0],
  ): ReturnType<journalModule.HumanGateOperationJournal['completeTx']> {
    const { tx, ...rest } = input
    ev('journal.completeTx', { handle: handleOf(tx), input: rest })
    return await super.completeTx(input)
  }
}
mock.module('@/modules/collaboration/infrastructure/humanGateOperationJournal', () => ({
  ...journalModule,
  DatabaseHumanGateOperationJournal: ObservedJournal,
}))
mock.module('@/platform/events/committed/runtime', () => ({
  ...runtimeModule,
  publishCommittedEventsAfterCommit: async (
    handle: Parameters<typeof runtimeModule.publishCommittedEventsAfterCommit>[0],
    eventRefs: Parameters<typeof runtimeModule.publishCommittedEventsAfterCommit>[1],
  ) => {
    ev('publish', { handle: handleOf(handle), eventRefs })
    return await ORIGINAL.publish(handle, eventRefs)
  },
}))
mock.module('@/modules/collaboration/infrastructure/humanGateDecisionE2eBarrier', () => ({
  ...barrierModule,
  waitAtHumanGateDecisionCommitBarrier: async (
    input: Parameters<typeof barrierModule.waitAtHumanGateDecisionCommitBarrier>[0],
  ) => {
    ev('barrier', input)
    return await ORIGINAL.barrier(input)
  },
}))
mock.module('@/modules/collaboration/infrastructure/collaborationFactChanges', () => ({
  ...factModule,
  collaborationFactsChangedAfterCommit: (
    ...args: Parameters<typeof factModule.collaborationFactsChangedAfterCommit>
  ) => {
    ev('factsChanged', { handle: handleOf(args[0]), units: args[1], urgency: args[2] ?? null })
    return ORIGINAL.facts(...args)
  },
}))
mock.module('ulid', () => ({
  ...ulidModule,
  ulid: (seedTime?: number) => {
    if (state.active && drawnBySource()) ev('id', { seeded: seedTime !== undefined })
    return ORIGINAL.ulid(seedTime)
  },
}))
Date.now = function now(): number {
  if (state.active && drawnByNonDriverSource()) ev('clock')
  return ORIGINAL.now.call(Date)
}

/** The test bindings with every task-execution factory, participant call and lock B observed (with their handle). */
function observedParticipants(): TaskExecutionParticipantBindings {
  const base = taskExecutionParticipants
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(base)) {
    if (typeof value === 'function' && key.startsWith('create'))
      out[key] = (handle: object, ...rest: unknown[]) => {
        const participant = (value as (handle: object, ...rest: unknown[]) => object)(
          handle,
          ...rest,
        )
        ev(`factory.${key}`, { handle: handleOf(handle) })
        return delegating(participant, (method, args) => {
          ev(`participant.${key}.${method}`, { handle: handleOf(handle), args })
          contended(`${key}.${method}`)
          const hook = takeHook(`${key}.${method}`)
          return hook === null ? null : () => runHook(hook)
        })
      }
    else out[key] = value
  }
  const permits = base.executionPermits
  out['executionPermits'] = Object.freeze({
    getTaskWriteSem: (taskId: string) => {
      ev('lockA.get', { taskId })
      return permits.getTaskWriteSem(taskId)
    },
    getTaskQuestionWriteSem: (taskId: string) => {
      const lock = permits.getTaskQuestionWriteSem(taskId)
      return {
        ...lock,
        run: <T>(fn: () => Promise<T>) => {
          ev('lockB.request', { taskId })
          return lock.run(async () => {
            ev('lockB.enter', { taskId })
            try {
              return await fn()
            } finally {
              ev('lockB.exit', { taskId })
            }
          })
        },
      }
    },
  })
  return Object.freeze(out) as unknown as TaskExecutionParticipantBindings
}

// ---------------------------------------------------------------- entry points
const memory: CollaborationMemoryDistillPort = {
  async enqueue() {
    ev('memory.enqueue')
    return { jobId: 'job' }
  },
}
const ACTOR = { userId: 'u1', role: 'owner' as const }
function bind(db: PersistenceDb) {
  const runtime = epoch2RuntimeTestPorts(db)
  return {
    participants: observedParticipants(),
    taskLock: o2Ports(db).taskLock,
    historyRestrictions: runtime.historyRestrictions,
    runtime,
  }
}
/** The decision command (the port the HTTP route and the MCP tool converge on). */
function decide(
  db: PersistenceDb,
  taskId: string,
  entryIds: string[],
  extra: Partial<DispatchTaskQuestionsCommandInput> = {},
) {
  const bound = bind(db)
  return createQuestionDispatchCommand(db, bound.taskLock, {
    historyRestrictions: bound.historyRestrictions,
    taskExecutionParticipants: bound.participants,
  }).dispatch({
    actor: { user: { id: 'u1' } } as DispatchTaskQuestionsCommandInput['actor'],
    actorRole: 'owner',
    taskId,
    entryIds,
    ...extra,
  })
}
/** RFC-683's automatic dispatch member (no decision). */
function auto(
  db: PersistenceDb,
  taskId: string,
  entryIds: string[],
  identity?: { operationRef: string; eventGroupOrdinal: number },
) {
  return createClarifyAutoDispatchDependencies({
    db,
    taskExecutionParticipants: bind(db).participants,
    memoryDistillEnqueuer: memory,
    clarifyFollowups: createClarifyFollowupActivity(),
  }).dispatchTaskQuestions(taskId, entryIds, ACTOR, identity)
}
/** RFC-683's narrowed deferred dispatch member (the tick's), with an explicit marker predicate. */
function deferred(db: PersistenceDb, taskId: string, clear: boolean) {
  return createClarifyDeferredDispatchDependencies({
    db,
    taskExecutionParticipants: bind(db).participants,
  }).dispatchDeferredTaskQuestions(taskId, ACTOR, {
    clearMarkersOn: (code) => {
      ev('clearMarkersOn', { code, clear })
      return clear
    },
  })
}
/** The scheduler tick's deferred redispatch (the task DAG collaboration operations). */
function tick(db: PersistenceDb, taskId: string) {
  return createTaskDagCollaborationOperations(
    db,
    bind(db).participants,
  ).autoDispatchDeferredQuestions(taskId, new Set())
}
/** The runtime mechanics' borrow resolution (the agent node executor asks it before a node runs). */
function borrow(db: PersistenceDb, taskId: string, nodeId: string, iteration = 0) {
  const bound = bind(db)
  return createCollaborationRuntimeMechanics(db, {
    portArtifactReaderFor: (appHome: string) =>
      composePortArtifactOperations(createFilePortArtifactContent(appHome)),
    taskExecutionParticipants: bound.participants,
    taskRolePolicy: composeCollaborationTaskRolePolicy(),
    ...bound.runtime,
    taskLock: bound.taskLock,
    upstreamAgents: o2Ports(db).upstreamAgents,
    realtime: testTaskRealtimeTopic() as never as Parameters<
      typeof createCollaborationRuntimeMechanics
    >[1]['realtime'],
  }).resolveBorrowForNode({ taskId, nodeId, iteration, definition: definition() })
}

// ---------------------------------------------------------------- recording
/** Wall-clock values masked before the difference is taken (see the header). */
const maskWall = (text: string) =>
  text
    .replace(/\b(?:1[7-9]|[23]\d|40)\d{11}\b/g, '<wall>')
    .replace(/\b20(2[5-9]|[3-9]\d)-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z\b/g, '<wallIso>')
const serializeGoldenRow = (row: unknown) => maskWall(cloneJson(row))
async function dump(harness: ProviderHarness): Promise<Record<string, string[]>> {
  return await dumpGoldenDb(harness, serializeGoldenRow)
}
function diff(before: Record<string, string[]>, after: Record<string, string[]>) {
  const out: Record<string, { removed: string[]; added: string[] }> = {}
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const counts = new Map<string, number>()
    for (const row of before[name] ?? []) counts.set(row, (counts.get(row) ?? 0) - 1)
    for (const row of after[name] ?? []) counts.set(row, (counts.get(row) ?? 0) + 1)
    const removed: string[] = []
    const added: string[] = []
    for (const [row, n] of counts) {
      for (let i = 0; i < -n; i++) removed.push(row)
      for (let i = 0; i < n; i++) added.push(row)
    }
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
const ULID = /(?<![0-9A-Za-z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Za-z])/g
function normalize(record: unknown): unknown {
  const ulids = new Map<string, string>()
  const digests = new Map<string, string>()
  const text = (value: string): string =>
    maskWall(
      value
        .replace(ULID, (m) => ulids.get(m) ?? (ulids.set(m, `<ulid${ulids.size}>`), ulids.get(m)!))
        .replace(
          /\b[0-9a-f]{64}\b/g,
          (m) => digests.get(m) ?? (digests.set(m, `<sha${digests.size}>`), digests.get(m)!),
        )
        // The minted run's random envelope nonce.
        .replace(/\b[0-9a-f]{16}\b/g, '<hex16>')
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>'),
    )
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
/** Ids and digests masked without numbering (inside a multiset window the draw order is the network's). */
const anonymous = (value: unknown) =>
  maskWall(
    JSON.stringify(value)
      .replace(ULID, '<id>')
      .replace(/\b[0-9a-f]{64}\b/g, '<sha>')
      .replace(/\b[0-9a-f]{16}\b/g, '<hex16>'),
  )

/**
 * On PostgreSQL the frontier mint plans' `Promise.all` (each plan: task-execution's run read, its family history read,
 * one `ulid()`) runs on the pool and completes in network order. The window runs from the first plan's run read event to
 * the last plan's id draw: its statements and its events are kept as sorted multisets (ids and digests masked first), the
 * events folded into one `planWindow` event at the window's first position (RFC-685 §2: windows by event positions).
 */
function planWindows(
  provider: string,
  statements: unknown[],
  events: Ev[],
): { statements: unknown[]; events: Ev[] } {
  if (provider !== 'postgresql') return { statements, events }
  const runRead = 'participant.createNodeRunQueries.listWithCheckpoints'
  const outStatements: unknown[] = []
  const outEvents: Ev[] = []
  let cursor = 0
  let statementCursor = 0
  while (cursor < events.length) {
    const start = events[cursor]!
    if (start.kind !== runRead) {
      outEvents.push(start)
      cursor += 1
      continue
    }
    // The plans' first reads are all issued before any completes: count them, then take that many id draws. A plan
    // that refuses (nothing to inherit) draws no id: the window then ends before the lock is released.
    let plans = 0
    let ids = 0
    let last = cursor
    for (let i = cursor; i < events.length; i++) {
      const kind = events[i]!.kind
      if (kind.startsWith('lockB.') || kind === 'clock' || kind.startsWith('journal.')) break
      if (kind === runRead && ids === 0) plans += 1
      if (kind === 'id') ids += 1
      last = i
      if (ids === plans) break
    }
    const window = events.slice(cursor, last + 1)
    const fromAt = start.at
    const toAt = events[last]!.at
    while (statementCursor < fromAt && statementCursor < statements.length)
      outStatements.push(statements[statementCursor++])
    const windowStatements: string[] = []
    while (statementCursor < toAt && statementCursor < statements.length)
      windowStatements.push(anonymous(statements[statementCursor++]))
    outStatements.push({ planWindow: windowStatements.sort() })
    outEvents.push({
      at: fromAt,
      kind: 'planWindow',
      detail: window.map((event) => anonymous([event.kind, event.detail ?? null])).sort(),
    })
    cursor = last + 1
  }
  while (statementCursor < statements.length) outStatements.push(statements[statementCursor++])
  // Positions after a window stay raw statement counts: the window's statement count is fixed.
  return { statements: outStatements, events: outEvents }
}

/** One recorded call: outcome, side events (with the statements before each), hashes, committed identities, logs. */
export interface QuestionDispatchGoldenCall {
  readonly label: string
  readonly outcome: unknown
  readonly steps: readonly (readonly [number, string])[]
  readonly stepDetails: string
  readonly statementCount: number
  readonly statements: string
  readonly rows: string
  readonly committed: readonly unknown[]
  readonly logs: readonly string[]
}
/** The full normalized record of a call — for diagnosing a mismatch and for the gate's deep comparison. */
export interface QuestionDispatchFullRecord {
  readonly label: string
  readonly outcome: unknown
  readonly statements: readonly unknown[]
  readonly events: readonly Ev[]
  readonly logs: readonly string[]
  readonly diff: Record<string, { removed: string[]; added: string[] }>
}
let calls: QuestionDispatchGoldenCall[] = []
let full: QuestionDispatchFullRecord[] = []

async function call(harness: ProviderHarness, label: string, fn: () => Promise<unknown>) {
  const before = await dump(harness)
  state.events = []
  state.logs = []
  state.db = harness.db
  state.provider = harness.applicationBinding.provider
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
  const raw = state.recording!.dispatched.map((s) => ({
    ...clonedProductionStatement(s, clone),
    ...(s.failedWith === undefined ? {} : { failedWith: s.failedWith }),
    ...(dispatchedConnection(s) === undefined ? {} : { connection: dispatchedConnection(s) }),
  }))
  state.recording!.stop()
  state.recording = null
  const after = await dump(harness)
  const windowed = planWindows(harness.applicationBinding.provider, raw, state.events)
  // Numbered in program order: the statements first (a response or a row dump may order ids by their random text).
  const record = normalize({
    statements: windowed.statements,
    events: windowed.events,
    logs: state.logs,
    outcome,
    diff: diff(productionTaskSnapshot(before), productionTaskSnapshot(after)),
  }) as Omit<QuestionDispatchFullRecord, 'label'> & { statements: unknown[]; events: Ev[] }
  for (const table of Object.values(record.diff)) {
    table.removed.sort()
    table.added.sort()
  }
  full.push({ label, ...record })
  const committed = (record.diff['committed_events']?.added ?? []).map((row) => {
    // The dumped row's wall-clock numbers are masked as bare `<wall>` tokens: read them back as 0.
    const parsed = JSON.parse(row.replaceAll('<wall>', '0')) as Record<string, unknown>
    return [
      parsed['id'],
      parsed['event_type'],
      parsed['event_group_id'],
      String(parsed['event_group_ordinal']),
      parsed['operation_ref'] ?? null,
      parsed['correlation_ref'] ?? null,
      parsed['causation_ref'] ?? null,
    ]
  })
  calls.push({
    label,
    outcome:
      (record.outcome as { ok?: unknown }).ok === undefined
        ? record.outcome
        : { ok: sha((record.outcome as { ok: unknown }).ok) },
    steps: record.events.map((event) => [event.at, event.kind] as const),
    stepDetails: sha(record.events.map((event) => event.detail ?? null)),
    statementCount: record.statements.length,
    statements: sha(record.statements),
    rows: sha(record.diff),
    committed,
    logs: record.logs,
  })
}

// ---------------------------------------------------------------- worlds
const fixtureUlid = ulidModule.monotonicFactory()
const id = (prefix: string) => `${prefix}_${fixtureUlid()}`
/** A creation time per seeded row, strictly increasing (no `ORDER BY` tie anywhere). */
let clockTick = 1_780_000_000_000
const nextTime = () => (clockTick += 1_000)

const UPSTREAM = 'upstream'
const DESIGNER = 'designer'
const ASKER = 'asker'
const OTHER = 'other'
const FRESH = 'fresh'
const CL = 'cl'
const CC = 'cc'
const CC2 = 'cc2'
const INPUT = 'in'
const WG_LEADER = '__wg_leader__'
const WG_MEMBER = '__wg_member__'
const WG_CLARIFY = '__wg_clarify__'

function question(qid: string): ClarifyQuestion {
  return {
    id: qid,
    title: `${qid}-title`,
    kind: 'single',
    recommended: false,
    options: [
      { label: 'A', description: '', recommended: false, recommendationReason: '' },
      { label: 'B', description: '', recommended: false, recommendationReason: '' },
    ],
  } as ClarifyQuestion
}

/**
 * upstream → designer → asker (dataflow); asker →(clarify) cl, asker →(cross) cc → designer; with `secondCross`, other
 * →(cross) cc2 → designer too (a sibling the designer readiness waits for). `fresh` never runs; `in` is IO.
 */
function definition(options: { secondCross?: boolean } = {}): WorkflowDefinition {
  const nodes: WorkflowNode[] = [
    { id: INPUT, kind: 'input' } as unknown as WorkflowNode,
    { id: UPSTREAM, kind: 'agent-single', agentName: 'agent-upstream' } as WorkflowNode,
    { id: DESIGNER, kind: 'agent-single', agentName: 'agent-designer' } as WorkflowNode,
    { id: ASKER, kind: 'agent-single', agentName: 'agent-asker' } as WorkflowNode,
    { id: OTHER, kind: 'agent-single', agentName: 'agent-other' } as WorkflowNode,
    { id: FRESH, kind: 'agent-single', agentName: 'agent-fresh' } as WorkflowNode,
    { id: CL, kind: 'clarify', title: 'cl' } as WorkflowNode,
    { id: CC, kind: 'clarify-cross-agent', title: 'cc' } as WorkflowNode,
    ...(options.secondCross === true
      ? [{ id: CC2, kind: 'clarify-cross-agent', title: 'cc2' } as WorkflowNode]
      : []),
  ]
  const edge = (eid: string, from: [string, string], to: [string, string]) => ({
    id: eid,
    source: { nodeId: from[0], portName: from[1] },
    target: { nodeId: to[0], portName: to[1] },
  })
  return {
    $schema_version: 6,
    inputs: [],
    nodes,
    edges: [
      edge('e_upstream', [UPSTREAM, 'out'], [DESIGNER, 'in']),
      edge('e_dataflow', [DESIGNER, 'out'], [ASKER, 'in']),
      edge('e_asker_cl', [ASKER, '__clarify__'], [CL, 'questions']),
      edge('e_asker_cc', [ASKER, '__clarify__'], [CC, 'questions']),
      edge('e_cc_questioner', [CC, 'to_questioner'], [ASKER, '__clarify_response__']),
      edge('e_cc_designer', [CC, 'to_designer'], [DESIGNER, '__external_feedback__']),
      ...(options.secondCross === true
        ? [
            edge('e_other_cc2', [OTHER, '__clarify__'], [CC2, 'questions']),
            edge('e_cc2_questioner', [CC2, 'to_questioner'], [OTHER, '__clarify_response__']),
            edge('e_cc2_designer', [CC2, 'to_designer'], [DESIGNER, '__external_feedback__']),
          ]
        : []),
    ],
    outputs: [],
  } as unknown as WorkflowDefinition
}

const WG_CONFIG: WorkgroupRuntimeConfig = {
  workgroupId: 'wg-rfc689',
  workgroupName: 'squad',
  mode: 'leader_worker',
  leaderMemberId: 'm-lead',
  switches: { shareOutputs: true, directMessages: false, blackboard: false },
  maxRounds: 10,
  completionGate: false,
  instructions: '',
  goal: 'g',
  members: [
    {
      id: 'm-lead',
      memberType: 'agent',
      agentName: 'wg-lead',
      userId: null,
      displayName: 'lead',
      roleDesc: '',
    },
    {
      id: 'm-coder',
      memberType: 'agent',
      agentName: 'wg-coder',
      userId: null,
      displayName: 'coder',
      roleDesc: '',
    },
  ],
}

async function seedTask(
  db: PersistenceDb,
  options: { status?: string; workgroup?: boolean; snapshot?: string; secondCross?: boolean } = {},
): Promise<string> {
  const taskId = id('t')
  const snapshot =
    options.snapshot ??
    JSON.stringify(
      options.workgroup === true
        ? buildWorkgroupHostSnapshot(WG_CONFIG)
        : definition({ secondCross: options.secondCross ?? false }),
    )
  await workflowFixture(db, {
    id: `wf_${taskId}`,
    name: 'rfc689-goldens',
    description: '',
    definition: snapshot,
    version: 1,
    schemaVersion: 6,
  })
  await taskFixture(db, {
    id: taskId,
    name: 'rfc689 goldens',
    workflowId: `wf_${taskId}`,
    workflowSnapshot: snapshot,
    repoPath: '/tmp/aw-rfc689-goldens',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: (options.status ?? 'awaiting_human') as 'awaiting_human',
    inputs: '{}',
    startedAt: 1_780_000_000_000,
    lifecycleEventRevision: 3,
    executionLineageId: taskId,
    lineageSlotPathJson: encodeLineageSlotPath([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
    ...(options.workgroup === true
      ? { workgroupId: WG_CONFIG.workgroupId, workgroupConfigJson: JSON.stringify(WG_CONFIG) }
      : {}),
  })
  return taskId
}
async function seedRun(
  db: PersistenceDb,
  taskId: string,
  nodeId: string,
  options: {
    status?: string
    hasOutput?: boolean
    shardKey?: string | null
    rerunCause?: string
  } = {},
): Promise<string> {
  const runId = id('nr')
  await nodeRunFixture(db, {
    id: runId,
    taskId,
    nodeId,
    status: (options.status ?? 'done') as 'done',
    retryIndex: 0,
    iteration: 0,
    ...(options.shardKey === undefined ? {} : { shardKey: options.shardKey }),
    ...(options.rerunCause === undefined ? {} : { rerunCause: options.rerunCause }),
  })
  if (options.hasOutput)
    await nodeRunOutputFixture(db, { nodeRunId: runId, portName: 'out', content: 'x' })
  return runId
}
async function seedRound(
  db: PersistenceDb,
  taskId: string,
  spec: {
    kind: 'self' | 'cross'
    status?: 'awaiting_human' | 'answered'
    asking?: string
    intermediary?: string
    askingShardKey?: string | null
    questions?: string[]
  },
): Promise<{ roundId: string; origin: string; askingRun: string }> {
  const status = spec.status ?? 'answered'
  const askingNode = spec.asking ?? ASKER
  const intermediaryNode = spec.intermediary ?? (spec.kind === 'self' ? CL : CC)
  const askingRun = await seedRun(db, taskId, askingNode)
  const origin = await seedRun(db, taskId, intermediaryNode, {
    status: status === 'awaiting_human' ? 'awaiting_human' : 'done',
  })
  const roundId = id('cr')
  const questions = (spec.questions ?? ['q1', 'q2']).map(question)
  await clarifyRoundFixture(db, {
    id: roundId,
    taskId,
    kind: spec.kind,
    askingNodeId: askingNode,
    askingNodeRunId: askingRun,
    askingShardKey: spec.askingShardKey ?? null,
    intermediaryNodeId: intermediaryNode,
    intermediaryNodeRunId: origin,
    targetConsumerNodeId: spec.kind === 'cross' ? DESIGNER : null,
    loopIter: 0,
    containerRunId: null,
    iteration: 0,
    questions: JSON.stringify(questions),
    answers:
      status === 'answered'
        ? JSON.stringify(
            questions.map((q) => ({
              questionId: q.id,
              selectedOptionIndices: [0],
              selectedOptionLabels: ['A'],
              customText: '',
            })),
          )
        : '[]',
    directive: 'continue',
    status,
    createdAt: nextTime(),
    answeredAt: status === 'answered' ? nextTime() : null,
  })
  return { roundId, origin, askingRun }
}
type EntrySpec = {
  origin: string
  questionId?: string
  sourceKind?: 'self' | 'cross' | 'manual'
  roleKind?: 'self' | 'questioner' | 'designer'
  target?: string | null
  override?: string | null
  sealed?: boolean
  staged?: boolean
  dispatched?: boolean
  triggerRunId?: string | null
  deferred?: boolean
  manualBody?: string | null
  stagedAt?: number
}
async function seedEntry(db: PersistenceDb, taskId: string, spec: EntrySpec): Promise<string> {
  const entryId = id('tq')
  const now = nextTime()
  const { taskQuestions } = tablesOf(db)
  await insertOne(db, taskQuestions, {
    id: entryId,
    taskId,
    originNodeRunId: spec.origin,
    questionId: spec.questionId ?? 'q1',
    questionTitle: `${spec.questionId ?? 'q1'}-title`,
    sourceKind: spec.sourceKind ?? 'self',
    roleKind: spec.roleKind ?? 'self',
    iteration: 0,
    loopIter: 0,
    defaultTargetNodeId: spec.target === undefined ? ASKER : spec.target,
    overrideTargetNodeId: spec.override ?? null,
    sealedAt: spec.sealed === true ? now : null,
    sealedBy: spec.sealed === true ? 'u1' : null,
    dispatchedAt: spec.dispatched === true ? now : null,
    dispatchedBy: spec.dispatched === true ? 'u1' : null,
    triggerRunId: spec.triggerRunId ?? null,
    stagedAt: spec.stagedAt ?? (spec.staged === true || spec.deferred === true ? now : null),
    stagedBy: spec.staged === true || spec.deferred === true ? 'u1' : null,
    autoDispatchDeferredAt: spec.deferred === true ? now : null,
    confirmation: 'open',
    confirmedBy: null,
    confirmedByRole: null,
    confirmedAt: null,
    manualBody: spec.manualBody ?? null,
    manualCreatedBy: spec.sourceKind === 'manual' ? 'u1' : null,
    createdAt: now,
    updatedAt: now,
  })
  return entryId
}
/** A manual entry (its own synthetic origin) targeting `target`. */
function manual(target: string, extra: Partial<EntrySpec> = {}): EntrySpec {
  return {
    origin: id('mo'),
    questionId: id('mq'),
    sourceKind: 'manual',
    roleKind: 'designer',
    target: null,
    override: target,
    manualBody: 'please revise the plan',
    staged: true,
    ...extra,
  }
}
/** A sealed designer entry of a cross round onto the designer. */
const designerEntry = (origin: string, questionId: string, extra: Partial<EntrySpec> = {}) => ({
  origin,
  questionId,
  sourceKind: 'cross' as const,
  roleKind: 'designer' as const,
  target: DESIGNER,
  sealed: true,
  staged: true,
  ...extra,
})
/** A sealed self entry of a self round onto its asker. */
const selfEntry = (origin: string, questionId: string, extra: Partial<EntrySpec> = {}) => ({
  origin,
  questionId,
  sourceKind: 'self' as const,
  roleKind: 'self' as const,
  target: ASKER,
  sealed: true,
  staged: true,
  ...extra,
})
/** The decide request the decision entry builds for these entries (no explicit revisions, a fresh gate). */
function decideRequest(
  taskId: string,
  entryIds: string[],
  expectedGateRevision = 1,
): CanonicalHumanGateRequest {
  return {
    schemaVersion: 1,
    taskId,
    gateKind: 'questions',
    operationKind: 'decide',
    gateRef: `questions:${taskId}`,
    actorUserId: 'u1',
    expectedTaskRevision: 3,
    expectedGateRevision,
    payload: { kind: 'question-dispatch', entryIds: [...new Set(entryIds)].sort() },
  }
}
async function seedOperation(
  db: PersistenceDb,
  taskId: string,
  spec: {
    request: CanonicalHumanGateRequest
    state: string
    manifestJson: string
    receiptJson: string | null
    resultGateRevision?: number
  },
) {
  const { collaborationGateOperations } = tablesOf(db)
  const now = nextTime()
  await insertOne(db, collaborationGateOperations, {
    id: id('op'),
    taskId,
    gateKind: 'questions',
    operationKind: 'decide',
    gateRef: spec.request.gateRef,
    idempotencyKey: deriveHumanGateCompatibilityKey(spec.request),
    requestHash: canonicalHumanGateRequestHash(spec.request),
    actorUserId: 'u1',
    expectedTaskRevision: spec.request.expectedTaskRevision,
    expectedGateRevision: spec.request.expectedGateRevision,
    resultGateRevision: spec.resultGateRevision ?? null,
    state: spec.state as 'preparing',
    claimEpoch: 1,
    claimExpiresAt: now + 60_000,
    schemaVersion: 1,
    manifestJson: spec.manifestJson,
    receiptJson: spec.receiptJson,
    failureJson: null,
    createdAt: now,
    updatedAt: now,
    committedAt: spec.receiptJson === null ? null : now,
    completedAt: null,
  })
}
/** Raw writes a race hook makes (on the root handle the scenario's own statements are recorded on). */
async function stampDispatched(db: PersistenceDb, entryId: string): Promise<void> {
  const { taskQuestions } = tablesOf(db)
  await db
    .update(taskQuestions)
    .set({ dispatchedAt: 1_600_000_000_000, dispatchedBy: 'racer' })
    .where(sql`${taskQuestions.id} = ${entryId}`)
}
async function retarget(db: PersistenceDb, entryId: string, target: string): Promise<void> {
  const { taskQuestions } = tablesOf(db)
  await db
    .update(taskQuestions)
    .set({ overrideTargetNodeId: target })
    .where(sql`${taskQuestions.id} = ${entryId}`)
}

/**
 * A decision released the task's park and admitted its continuation: the next decision on the gate finds the task
 * parked again with that continuation consumed (as the continuation worker and the scheduler leave it).
 */
async function repark(db: PersistenceDb, taskId: string): Promise<void> {
  const { taskExecutionIntents } = tablesOf(db)
  await db
    .update(taskExecutionIntents)
    .set({ state: 'completed', completedAt: nextTime() })
    .where(
      sql`${taskExecutionIntents.taskId} = ${taskId} and ${taskExecutionIntents.state} = 'pending'`,
    )
  await patchTaskFixture(db, { id: taskId }, { status: 'awaiting_human' })
}

// ---------------------------------------------------------------- scenarios
type Scenario = (harness: ProviderHarness) => Promise<void>
const scenarios = new Map<string, Scenario>()
const scenario = (name: string, fn: Scenario) => scenarios.set(name, fn)
const FIRST_FAMILY_READ = 'createRunSelectionReader.familyHistory'

scenario('Q01 the decision refusals (every world seeded first; no call writes)', async (h) => {
  const db = h.db
  const closed = await seedTask(db, { status: 'done' })
  const closedEntry = await seedEntry(db, closed, manual(DESIGNER))
  // Unsealed: a designer entry of a still-open cross round (its sibling is sealed).
  const unsealedTask = await seedTask(db)
  await seedRun(db, unsealedTask, DESIGNER, { hasOutput: true })
  const open = await seedRound(db, unsealedTask, { kind: 'cross', status: 'awaiting_human' })
  const unsealed = [
    await seedEntry(db, unsealedTask, designerEntry(open.origin, 'q1', { sealed: false })),
    await seedEntry(db, unsealedTask, designerEntry(open.origin, 'q2')),
  ]
  // A manual entry onto the shared member host of a turn-engine workgroup (no shard).
  const wg = await seedTask(db, { workgroup: true })
  await seedRun(db, wg, WG_MEMBER, { shardKey: 'assign-A' })
  const shardless = await seedEntry(db, wg, manual(WG_MEMBER))
  // One cross round's designer entries on two handlers.
  const split = await seedTask(db)
  await seedRun(db, split, DESIGNER, { hasOutput: true })
  await seedRun(db, split, OTHER, { hasOutput: true })
  const splitRound = await seedRound(db, split, { kind: 'cross' })
  const splitEntries = [
    await seedEntry(db, split, designerEntry(splitRound.origin, 'q1')),
    await seedEntry(db, split, designerEntry(splitRound.origin, 'q2', { override: OTHER })),
  ]
  // A frozen snapshot that does not parse.
  const broken = await seedTask(db, { snapshot: '{"nodes": [' })
  const brokenEntry = await seedEntry(db, broken, manual(DESIGNER))
  // The designer's other cross sibling still waits for an answer.
  const waiting = await seedTask(db, { secondCross: true })
  await seedRun(db, waiting, DESIGNER, { hasOutput: true })
  const answered = await seedRound(db, waiting, { kind: 'cross' })
  await seedRound(db, waiting, {
    kind: 'cross',
    status: 'awaiting_human',
    asking: OTHER,
    intermediary: CC2,
  })
  const waitingEntry = await seedEntry(db, waiting, designerEntry(answered.origin, 'q1'))
  // A manual entry onto a node that never ran.
  const neverRun = await seedTask(db)
  const neverRunEntry = await seedEntry(db, neverRun, manual(FRESH))
  // A member entry whose shard never ran (the host ran for another shard).
  const wgShard = await seedTask(db, { workgroup: true })
  await seedRun(db, wgShard, WG_MEMBER, { shardKey: 'assign-A' })
  const zRound = await seedRound(db, wgShard, {
    kind: 'self',
    asking: WG_MEMBER,
    intermediary: WG_CLARIFY,
    askingShardKey: 'assign-Z',
  })
  const zEntry = await seedEntry(db, wgShard, selfEntry(zRound.origin, 'q1', { target: WG_MEMBER }))

  await call(h, 'no entry ids', () => decide(db, neverRun, []))
  await call(h, 'a task that is not there', () => decide(db, 't_missing', ['tq_missing']))
  await call(h, 'a closed task', () => decide(db, closed, [closedEntry]))
  await call(h, 'an unsealed entry', () => decide(db, unsealedTask, unsealed))
  await call(h, 'a shard-less entry onto the shared member host', () => decide(db, wg, [shardless]))
  await call(h, 'a cross round split across two handlers', () => decide(db, split, splitEntries))
  await call(h, 'an unparseable snapshot', () => decide(db, broken, [brokenEntry]))
  await call(h, 'a designer whose sibling still waits', () => decide(db, waiting, [waitingEntry]))
  await call(h, 'a never-run frontier target', () => decide(db, neverRun, [neverRunEntry]))
  await call(h, 'a never-run frontier shard', () => decide(db, wgShard, [zEntry]))
})

/** A question for the designer, which still owes a pending rerun to a self entry that was dispatched before. */
async function seedBusy(db: PersistenceDb): Promise<readonly [taskId: string, entryId: string]> {
  const busy = await seedTask(db)
  await seedRun(db, busy, DESIGNER, { hasOutput: true })
  const prior = await seedRound(db, busy, { kind: 'self', asking: DESIGNER })
  await seedEntry(
    db,
    busy,
    selfEntry(prior.origin, 'p1', { target: DESIGNER, dispatched: true, staged: false }),
  )
  await seedRun(db, busy, DESIGNER, { status: 'pending', rerunCause: 'clarify-answer' })
  const busyRound = await seedRound(db, busy, { kind: 'cross' })
  return [busy, await seedEntry(db, busy, designerEntry(busyRound.origin, 'q1'))]
}

// In a scene of its own: the runs are read without an order, and the numbers of their ids in the refusal follow it.
// Behind the other worlds of Q01, PostgreSQL once gave the rows of this one in another order (2026-12-27).
scenario('Q01b an open rerun on the target before the transaction', async (h) => {
  const db = h.db
  const [busy, busyEntry] = await seedBusy(db)
  // A service drives the task: the rerun comes, and the question can be sent after it.
  const { taskExecutionOwners } = tablesOf(db)
  const now = nextTime()
  await insertOne(db, taskExecutionOwners, {
    taskId: busy,
    ownerId: 'owner-1',
    daemonGeneration: 'gen-1',
    epoch: 1,
    state: 'claimed',
    leaseUntil: now + 60_000,
    revision: 1,
    lastHeartbeatAt: now,
    updatedAt: now,
  })
  await call(h, 'an open rerun on the target before the transaction', () =>
    decide(db, busy, [busyEntry]),
  )
})

scenario('Q01c an open rerun on the target, and no service drives the task', async (h) => {
  const db = h.db
  const [busy, busyEntry] = await seedBusy(db)
  await call(h, 'the question is taken, and waits', () => decide(db, busy, [busyEntry]))
})

scenario(
  'Q02a a first decision (legacy seed) then a second fresh decision on the gate',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    await seedRun(db, taskId, DESIGNER, { hasOutput: true })
    await seedRun(db, taskId, ASKER, { hasOutput: true })
    const cross = await seedRound(db, taskId, { kind: 'cross' })
    const d1 = await seedEntry(db, taskId, designerEntry(cross.origin, 'q1'))
    const self = await seedRound(db, taskId, { kind: 'self' })
    const s1 = await seedEntry(db, taskId, selfEntry(self.origin, 's1'))
    await call(h, 'the first decision', () => decide(db, taskId, [d1]))
    await repark(db, taskId)
    await call(h, 'a second fresh decision', () => decide(db, taskId, [s1]))
  },
)

scenario('Q02b an explicit stale gate revision rolls the legacy seed back', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  const d1 = await seedEntry(db, taskId, designerEntry(cross.origin, 'q1'))
  await call(h, 'gate revision 7 is stale', () =>
    decide(db, taskId, [d1], { expectedGateRevision: 7 }),
  )
})

scenario(
  'Q02c a decision over mixed causes on one home (self first, designers deferred)',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    await seedRun(db, taskId, DESIGNER, { hasOutput: true })
    const self = await seedRound(db, taskId, { kind: 'self', asking: DESIGNER })
    const cross = await seedRound(db, taskId, { kind: 'cross' })
    const s1 = await seedEntry(
      db,
      taskId,
      selfEntry(self.origin, 's1', { target: DESIGNER, stagedAt: 1_000 }),
    )
    const designers = [
      await seedEntry(db, taskId, designerEntry(cross.origin, 'q1', { stagedAt: 2_000 })),
      await seedEntry(db, taskId, designerEntry(cross.origin, 'q2', { stagedAt: 3_000 })),
    ]
    await call(h, 'mixed', () => decide(db, taskId, [...designers, s1]))
  },
)

scenario(
  'Q02h a decision over mixed causes staged at one instant (the cause priority breaks the tie: self first)',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    await seedRun(db, taskId, DESIGNER, { hasOutput: true })
    const self = await seedRound(db, taskId, { kind: 'self', asking: DESIGNER })
    const cross = await seedRound(db, taskId, { kind: 'cross' })
    // Equal ages (staged at one instant): the aging key ties and `CAUSE_PRIORITY` decides (self before designer).
    const s1 = await seedEntry(
      db,
      taskId,
      selfEntry(self.origin, 's1', { target: DESIGNER, stagedAt: 1_000 }),
    )
    const d1 = await seedEntry(db, taskId, designerEntry(cross.origin, 'q1', { stagedAt: 1_000 }))
    await call(h, 'one instant', () => decide(db, taskId, [d1, s1]))
  },
)

scenario('Q02d decisions with nothing to dispatch (nothing requested; no target)', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  const targetless = await seedEntry(
    db,
    taskId,
    designerEntry(cross.origin, 'q1', { target: null }),
  )
  await call(h, 'nothing requested', () => decide(db, taskId, ['tq_unknown']))
  await repark(db, taskId)
  await call(h, 'no target', () => decide(db, taskId, [targetless]))
})

scenario('Q02e decisions minting on the workgroup member and leader hosts', async (h) => {
  const db = h.db
  const taskId = await seedTask(db, { workgroup: true })
  await seedRun(db, taskId, WG_MEMBER, { shardKey: 'assign-A' })
  await seedRun(db, taskId, WG_LEADER)
  const round = await seedRound(db, taskId, {
    kind: 'self',
    asking: WG_MEMBER,
    intermediary: WG_CLARIFY,
    askingShardKey: 'assign-A',
  })
  const member = await seedEntry(db, taskId, selfEntry(round.origin, 'q1', { target: WG_MEMBER }))
  const leader = await seedEntry(db, taskId, manual(WG_LEADER))
  await call(h, 'the member shard', () => decide(db, taskId, [member]))
  await repark(db, taskId)
  await call(h, 'the leader', () => decide(db, taskId, [leader]))
})

scenario('Q02f a decision backfills sealed_at from an answered round', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  const unstamped = await seedEntry(
    db,
    taskId,
    designerEntry(cross.origin, 'q1', { sealed: false }),
  )
  await call(h, 'backfill', () => decide(db, taskId, [unstamped]))
})

scenario('Q02g an explicit task revision the acceptance refuses', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  const d1 = await seedEntry(db, taskId, designerEntry(cross.origin, 'q1'))
  await call(h, 'task revision 99', () => decide(db, taskId, [d1], { expectedTaskRevision: 99 }))
})

scenario('Q03a a committed decision replayed before lock B', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  const d1 = await seedEntry(db, taskId, designerEntry(cross.origin, 'q1'))
  await call(h, 'the decision', () => decide(db, taskId, [d1]))
  await call(h, 'its replay', () => decide(db, taskId, [d1]))
})

scenario('Q03b an idempotency key bound to another request', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  await seedRun(db, taskId, ASKER, { hasOutput: true })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  const d1 = await seedEntry(db, taskId, designerEntry(cross.origin, 'q1'))
  const self = await seedRound(db, taskId, { kind: 'self' })
  const s1 = await seedEntry(db, taskId, selfEntry(self.origin, 's1'))
  await call(h, 'the keyed decision', () =>
    decide(db, taskId, [d1], { idempotencyKey: 'rfc689-key' }),
  )
  await call(h, 'the same key on another request', () =>
    decide(db, taskId, [s1], { idempotencyKey: 'rfc689-key' }),
  )
})

scenario(
  'Q03c an in-transaction replay of a committed operation (receipt not replayed)',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    await seedRun(db, taskId, DESIGNER, { hasOutput: true })
    const cross = await seedRound(db, taskId, { kind: 'cross' })
    const d1 = await seedEntry(db, taskId, designerEntry(cross.origin, 'q1'))
    // The committed replay read skips it (its manifest has another shape); the journal's begin replays it (same key and
    // request). No current writer leaves a receipt on an operation without a result revision — a committed one carries
    // `expected + 1`, which the gate revision read sees, so the decision captures another revision and its request (and
    // key) differ: this branch is reachable only from such a row, seeded here.
    await seedOperation(db, taskId, {
      request: decideRequest(taskId, [d1]),
      state: 'prepared',
      manifestJson: '{"schemaVersion":2}',
      receiptJson: encodeQuestionDispatchReceipt({
        schemaVersion: 1,
        kind: 'question-dispatch',
        decision: {
          operationId: 'op_rfc689_replayed',
          gate: { kind: 'questions', ref: `questions:${taskId}` },
          gateRevision: 2,
          taskRevision: 4,
          acceptedAt: 1_000,
          replayed: false,
        },
        result: {
          taskId,
          continuationRef: 'continuation-rfc689',
          reruns: [{ targetNodeId: DESIGNER, nodeRunId: 'nr_replayed', entryIds: [d1] }],
          dispatchedEntryIds: [d1],
          deferred: [{ entryId: 'tq_other', homeNodeId: DESIGNER, reason: 'later' }],
        },
      }),
    })
    await call(h, 'the in-transaction replay', () => decide(db, taskId, [d1]))
  },
)

scenario('Q03d an uncommitted operation holds the same key', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  const d1 = await seedEntry(db, taskId, designerEntry(cross.origin, 'q1'))
  await seedOperation(db, taskId, {
    request: decideRequest(taskId, [d1]),
    state: 'prepared',
    manifestJson: '{}',
    receiptJson: null,
  })
  await call(h, 'not committed yet', () => decide(db, taskId, [d1]))
})

scenario('Q03e a concurrent claim lost on the decision path', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  const d1 = await seedEntry(db, taskId, designerEntry(cross.origin, 'q1'))
  await call(h, 'claimed meanwhile', () => {
    state.hook = { call: FIRST_FAMILY_READ, run: () => stampDispatched(db, d1) }
    return decide(db, taskId, [d1])
  })
})

scenario('Q03f a writer-contention replay of the decision callback (SQLite)', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  const d1 = await seedEntry(db, taskId, designerEntry(cross.origin, 'q1'))
  await call(h, 'the decision begin is contended once', () => {
    // The second begin is the decision's (the first is the legacy seed's): the callback runs again, seed and all.
    state.busy = { call: 'journal.beginTx', remaining: 2 }
    return decide(db, taskId, [d1])
  })
})

scenario(
  'Q03g the task closes before the decision commits (the in-transaction refusal)',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    await seedRun(db, taskId, DESIGNER, { hasOutput: true })
    const cross = await seedRound(db, taskId, { kind: 'cross' })
    const d1 = await seedEntry(db, taskId, designerEntry(cross.origin, 'q1'))
    await call(h, 'closed meanwhile', () => {
      // After every pre-check (the closed-task refusal before lock B passed): the transaction's own status read refuses.
      state.hook = {
        call: FIRST_FAMILY_READ,
        run: async () => {
          await patchTaskFixture(db, { id: taskId }, { status: 'canceled' })
        },
      }
      return decide(db, taskId, [d1])
    })
  },
)

scenario('Q04a an automatic dispatch at convergence ordinal 2', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, ASKER, { hasOutput: true })
  const self = await seedRound(db, taskId, { kind: 'self' })
  const s1 = await seedEntry(db, taskId, selfEntry(self.origin, 's1'))
  await call(h, 'ordinal 2', () =>
    auto(db, taskId, [s1], { operationRef: 'op_rfc689_auto', eventGroupOrdinal: 2 }),
  )
})

scenario('Q04b an automatic dispatch at ordinal 4 minting on the member host', async (h) => {
  const db = h.db
  const taskId = await seedTask(db, { workgroup: true })
  await seedRun(db, taskId, WG_MEMBER, { shardKey: 'assign-A' })
  const round = await seedRound(db, taskId, {
    kind: 'self',
    asking: WG_MEMBER,
    intermediary: WG_CLARIFY,
    askingShardKey: 'assign-A',
  })
  const member = await seedEntry(db, taskId, selfEntry(round.origin, 'q1', { target: WG_MEMBER }))
  await call(h, 'ordinal 4', () =>
    auto(db, taskId, [member], { operationRef: 'op_rfc689_designer', eventGroupOrdinal: 4 }),
  )
})

scenario('Q04c an automatic dispatch with no identity and three frontier plans', async (h) => {
  const db = h.db
  const taskId = await seedTask(db, { workgroup: true })
  await seedRun(db, taskId, WG_MEMBER, { shardKey: 'assign-A' })
  await seedRun(db, taskId, WG_MEMBER, { shardKey: 'assign-B' })
  await seedRun(db, taskId, WG_LEADER)
  const roundA = await seedRound(db, taskId, {
    kind: 'self',
    asking: WG_MEMBER,
    intermediary: WG_CLARIFY,
    askingShardKey: 'assign-A',
  })
  const roundB = await seedRound(db, taskId, {
    kind: 'self',
    asking: WG_MEMBER,
    intermediary: WG_CLARIFY,
    askingShardKey: 'assign-B',
  })
  const a = await seedEntry(db, taskId, selfEntry(roundA.origin, 'q1', { target: WG_MEMBER }))
  const b = await seedEntry(db, taskId, selfEntry(roundB.origin, 'q1', { target: WG_MEMBER }))
  const leader = await seedEntry(db, taskId, manual(WG_LEADER))
  await call(h, 'three plans', () => auto(db, taskId, [a, b, leader]))
})

scenario('Q04d an automatic dispatch loses a concurrent claim (empty result)', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, ASKER, { hasOutput: true })
  const self = await seedRound(db, taskId, { kind: 'self' })
  const s1 = await seedEntry(db, taskId, selfEntry(self.origin, 's1'))
  await call(h, 'claimed meanwhile', () => {
    state.hook = { call: FIRST_FAMILY_READ, run: () => stampDispatched(db, s1) }
    return auto(db, taskId, [s1])
  })
})

scenario('Q04e an automatic dispatch whose target moves meanwhile', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  await seedRun(db, taskId, OTHER, { hasOutput: true })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  const d1 = await seedEntry(db, taskId, designerEntry(cross.origin, 'q1'))
  await call(h, 'reassigned meanwhile', () => {
    state.hook = { call: FIRST_FAMILY_READ, run: () => retarget(db, d1, OTHER) }
    return auto(db, taskId, [d1])
  })
})

scenario('Q04f an automatic dispatch blocked inside its transaction', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  const d1 = await seedEntry(db, taskId, designerEntry(cross.origin, 'q1'))
  const self = await seedRound(db, taskId, { kind: 'self', asking: DESIGNER })
  const racer = await seedEntry(db, taskId, selfEntry(self.origin, 's1', { target: DESIGNER }))
  await call(h, 'a concurrent dispatch won', () => {
    // A self dispatch onto the same home commits meanwhile with its pending rerun: an alien cause in flight.
    state.hook = {
      call: FIRST_FAMILY_READ,
      run: async () => {
        await stampDispatched(db, racer)
        await seedRun(db, taskId, DESIGNER, { status: 'pending', rerunCause: 'clarify-answer' })
      },
    }
    return auto(db, taskId, [d1])
  })
})

scenario('Q04g the empty exits of an automatic dispatch', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  const targetless = await seedEntry(
    db,
    taskId,
    designerEntry(cross.origin, 'q1', { target: null }),
  )
  await call(h, 'no entry ids', () => auto(db, taskId, []))
  await call(h, 'nothing requested', () => auto(db, taskId, ['tq_unknown']))
  await call(h, 'no target', () => auto(db, taskId, [targetless]))
})

scenario('Q04h a writer-contention replay of the automatic callback (SQLite)', async (h) => {
  const db = h.db
  const taskId = await seedTask(db, { workgroup: true })
  await seedRun(db, taskId, WG_MEMBER, { shardKey: 'assign-A' })
  const round = await seedRound(db, taskId, {
    kind: 'self',
    asking: WG_MEMBER,
    intermediary: WG_CLARIFY,
    askingShardKey: 'assign-A',
  })
  const member = await seedEntry(db, taskId, selfEntry(round.origin, 'q1', { target: WG_MEMBER }))
  await call(h, 'the node-status append is contended once', () => {
    // After the operation ref's `ulid(now)`: the callback runs again and draws it again.
    state.busy = { call: 'createTaskNodeStatusEventsParticipantInTx.append', remaining: 1 }
    return auto(db, taskId, [member])
  })
})

scenario('Q05a the deferred dispatch: nothing queued, then the queue', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  await call(h, 'nothing queued', () => deferred(db, taskId, true))
  await seedEntry(db, taskId, designerEntry(cross.origin, 'q1', { deferred: true }))
  await seedEntry(db, taskId, designerEntry(cross.origin, 'q2', { deferred: true }))
  await call(h, 'the queue', () => deferred(db, taskId, true))
})

scenario(
  'Q05b the deferred dispatch refused: the predicate clears or keeps the markers',
  async (h) => {
    const db = h.db
    const cleared = await seedTask(db)
    await seedEntry(db, cleared, manual(FRESH, { deferred: true }))
    const kept = await seedTask(db)
    await seedEntry(db, kept, manual(FRESH, { deferred: true }))
    await call(h, 'cleared', () => deferred(db, cleared, true))
    await call(h, 'kept', () => deferred(db, kept, false))
  },
)

scenario('Q05c the scheduler tick: a redispatch, then a non-recoverable refusal', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  await seedEntry(db, taskId, designerEntry(cross.origin, 'q1', { deferred: true }))
  const refused = await seedTask(db)
  await seedEntry(db, refused, manual(FRESH, { deferred: true }))
  await call(h, 'the redispatch', () => tick(db, taskId))
  await call(h, 'the refusal', () => tick(db, refused))
})

scenario('Q06a the borrow: no dispatched entry, then the designer ledger alone', async (h) => {
  const db = h.db
  const none = await seedTask(db)
  const designerOnly = await seedTask(db)
  await seedRun(db, designerOnly, DESIGNER, { hasOutput: true })
  const cross = await seedRound(db, designerOnly, { kind: 'cross' })
  await seedEntry(
    db,
    designerOnly,
    designerEntry(cross.origin, 'q1', { dispatched: true, staged: false }),
  )
  await call(h, 'no dispatched entry', () => borrow(db, none, DESIGNER))
  await call(h, 'the designer ledger alone', () => borrow(db, designerOnly, DESIGNER))
})

scenario('Q06b the borrow: the self ledger alone', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const self = await seedRound(db, taskId, { kind: 'self', asking: DESIGNER })
  await seedEntry(
    db,
    taskId,
    selfEntry(self.origin, 's1', { target: DESIGNER, dispatched: true, staged: false }),
  )
  await call(h, 'the self ledger alone', () => borrow(db, taskId, DESIGNER))
})

scenario('Q06c the borrow: two open ledgers on one chain (coalesced)', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const chain = await seedRun(db, taskId, DESIGNER, {
    status: 'failed',
    rerunCause: 'cross-clarify-answer',
  })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  const self = await seedRound(db, taskId, { kind: 'self', asking: DESIGNER })
  await seedEntry(
    db,
    taskId,
    designerEntry(cross.origin, 'q1', { dispatched: true, staged: false, triggerRunId: chain }),
  )
  await seedEntry(
    db,
    taskId,
    selfEntry(self.origin, 's1', {
      target: DESIGNER,
      dispatched: true,
      staged: false,
      triggerRunId: chain,
    }),
  )
  await call(h, 'one chain', () => borrow(db, taskId, DESIGNER))
})

scenario('Q06d the borrow: two open ledgers on disjoint chains (refused)', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  const self = await seedRound(db, taskId, { kind: 'self', asking: DESIGNER })
  await seedEntry(
    db,
    taskId,
    designerEntry(cross.origin, 'q1', { dispatched: true, staged: false }),
  )
  await seedEntry(
    db,
    taskId,
    selfEntry(self.origin, 's1', { target: DESIGNER, dispatched: true, staged: false }),
  )
  await call(h, 'disjoint chains', () => borrow(db, taskId, DESIGNER))
})

scenario('Q06e the borrow: both ledgers consumed', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const done = await seedRun(db, taskId, DESIGNER, {
    hasOutput: true,
    rerunCause: 'cross-clarify-answer',
  })
  const cross = await seedRound(db, taskId, { kind: 'cross' })
  const self = await seedRound(db, taskId, { kind: 'self', asking: DESIGNER })
  await seedEntry(
    db,
    taskId,
    designerEntry(cross.origin, 'q1', { dispatched: true, staged: false, triggerRunId: done }),
  )
  await seedEntry(
    db,
    taskId,
    selfEntry(self.origin, 's1', {
      target: DESIGNER,
      dispatched: true,
      staged: false,
      triggerRunId: done,
    }),
  )
  await call(h, 'consumed', () => borrow(db, taskId, DESIGNER))
})

export const QUESTION_DISPATCH_GOLDEN_SCENARIOS = [...scenarios.keys()]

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
export async function recordQuestionDispatchGolden(
  harness: ProviderHarness,
  name: string,
): Promise<readonly QuestionDispatchGoldenCall[]> {
  calls = []
  full = []
  // A scenario that timed out mid-call leaves its race hook / contention script armed and its recording open: disarm
  // them here so the next scenario fails (or passes) on its own.
  state.recording?.stop()
  state.recording = null
  state.active = false
  state.hook = null
  state.busy = null
  await freezePlannerStatistics(harness)
  await scenarios.get(name)!(harness)
  return calls
}

/** The full normalized records of the last recorded scenario (diagnostics and the gate's deep comparison). */
export function lastQuestionDispatchFullRecords(): readonly QuestionDispatchFullRecord[] {
  return full
}
