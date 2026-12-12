// RFC-688 (RFC-294 S15 batch 7a) — the question board's and the manual question open's dual-engine goldens: one world per
// scenario, driven through the entry points whose signatures RFC-688 keeps — the route operations' `questions.*` (the
// adapter the bootstrap wires; the HTTP routes and the MCP tools converge on it), the application entry
// `createManualQuestionOpen(context, input)` (its in-transaction refusals, the same-gate conflict, the replayed identity
// and a PostgreSQL serialization replay) and the question dispatch's two refusals that take the moved rules
// (`task-terminal` through `assertTaskAcceptsQuestions`, `task-question-unsafe-dispatch-target` through `taskNodeHasRun`).
// Recorded at HEAD a7c921f7f (before the board moved to application) into
// `tests/fixtures/rfc688-question-board-goldens.json` and replayed on the moved code, never re-recorded.
//
// Per call it keeps the outcome (the response's hash, or the error's class, code, category, message and details), every
// side event in order — the question write lock B (request, enter, exit), task-execution's participant calls (with the
// handle they were given: root or transaction), the command context factory, the manual question open entry, the
// decision journal's calls, the after-commit publication, the collaboration facts hint (HEAD sends none), clock draws
// (`Date.now`, except the PostgreSQL runtime's own connection bookkeeping) and id draws (`ulid`) made by backend source
// — each with the number of statements dispatched before it, a hash of the events' details, a hash of the whole
// statement stream (SQL, bound values, failures and — on PostgreSQL — the connection each ran on: the pool, a reserved
// connection or a transaction's; BEGIN / isolation / COMMIT / ROLLBACK included), a hash of the per-table row difference
// and the log lines (the slow-statement logger is timing, not behaviour, and is dropped).
//
// Determinism (docs/dev-gotchas.md, 双引擎入库黄金): ULIDs, digests and wall-clock values are numbered or masked by first
// appearance (wall clock 1.7e12–4.1e12 and ISO 2025–2099 on word boundaries); the row difference is taken on rows whose
// wall-clock values are already masked — every GET rewrites each asker entry's `updated_at` (the reconcile's
// `excluded.updated_at`), and whether a repeated GET's rows changed must not depend on whether the millisecond moved;
// rows are sorted again once their ids are numbered (RFC-681 §7). On PostgreSQL each scenario first turns autovacuum off
// for its database's tables (the rounds, the entries and the runs are read without `ORDER BY`; the entries' read order is
// the board's response order, so each engine has its own recording), every scenario is its own world on a clean database
// (RFC-684 §2), and the answer projection's `Promise.all` (one projection per round, on the pool) is kept as a multiset
// with the round ids masked before sorting (RFC-682 §7, RFC-685 §2: those reads complete in network order). The log
// level is pinned to info. Worlds never tie an `ORDER BY … LIMIT 1` read.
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
import * as commandEntries from '@/modules/collaboration/application/commandEntries'
import * as commandContextModule from '@/modules/collaboration/infrastructure/collaborationCommandContext'
import * as journalModule from '@/modules/collaboration/infrastructure/humanGateOperationJournal'
import * as factModule from '@/modules/collaboration/infrastructure/collaborationFactChanges'
import * as runtimeModule from '@/platform/events/committed/runtime'
import { createCollaborationRouteOperations } from '@/modules/collaboration/infrastructure/collaborationRouteOperations'
import { dispatchTaskQuestions } from './questionUseCases'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import {
  canonicalHumanGateRequestHash,
  type CanonicalHumanGateRequest,
} from '@/modules/collaboration/domain/canonicalGateRequest'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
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
  taskFixture,
  workflowFixture,
} from './model'
import { taskExecutionParticipants } from './taskExecutionParticipantBindings'
import type { ProviderHarness } from './eachProvider'
import { createClarifyFollowupActivity } from '@/modules/collaboration/infrastructure/clarifyFollowupActivity'

// ---------------------------------------------------------------- instrumentation
type Ev = { at: number; kind: string; detail?: unknown }
const state = {
  recording: null as null | { dispatched: DispatchedStatement[]; stop(): void },
  events: [] as Ev[],
  logs: [] as string[],
  active: false,
  db: null as object | null,
  /** Ids the next backend-source `ulid` draws return (a scenario predicting the open's identity). */
  forcedIds: [] as string[],
  /** A one-shot PostgreSQL serialization failure thrown by the open's next journal begin. */
  serializationFailure: false,
}
const at = () => state.recording?.dispatched.length ?? -1
function clone(value: unknown): unknown {
  try {
    return JSON.parse(
      JSON.stringify(value, (_k, v) =>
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
/** A draw made directly by backend source (its caller frame is under `packages/backend/src/`). */
function drawnBySource(): boolean {
  const frames = (new Error().stack ?? '').split('\n')
  return (frames[3] ?? '').replaceAll('\\', '/').includes('/packages/backend/src/')
}
/** The PostgreSQL runtime reads the clock for its own connection bookkeeping: timing, not behaviour (RFC-685 §2). */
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
// A `LOG_LEVEL` in the environment must not drop a recorded line (RFC-684 §7 N1).
configureLogger({ level: 'info' })
const root = (handle: unknown) => handle === state.db
const handleOf = (handle: unknown) => (root(handle) ? 'root' : 'tx')
/**
 * A copy of an object whose methods record their calls before delegating to the original (with it as `this`). Not a
 * `Proxy`: the participants and ports are frozen, and a proxy may not return another function for a frozen property.
 */
function delegating<T extends object>(
  target: T,
  onCall: (method: string, args: unknown[]) => void,
  wrap?: (method: string, result: unknown) => unknown,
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
              const result = (value as (...args: unknown[]) => unknown).apply(target, args)
              return wrap === undefined ? result : wrap(key, result)
            }
          : value
    }
  return out as T
}

const ORIGINAL = {
  open: commandEntries.createManualQuestionOpen,
  commandContext: commandContextModule.createCollaborationCommandContext,
  journal: journalModule.DatabaseHumanGateOperationJournal,
  publish: runtimeModule.publishCommittedEventsAfterCommit,
  facts: factModule.collaborationFactsChangedAfterCommit,
  // Monotonic, so two ids drawn in one millisecond sort in draw order.
  ulid: ulidModule.monotonicFactory(),
  now: Date.now,
}
mock.module('@/modules/collaboration/application/commandEntries', () => ({
  ...commandEntries,
  createManualQuestionOpen: async (
    context: Parameters<typeof commandEntries.createManualQuestionOpen>[0],
    input: Parameters<typeof commandEntries.createManualQuestionOpen>[1],
  ) => {
    ev('manualOpen', { context: context === lastContext, input })
    const receipt = await ORIGINAL.open(context, input)
    ev('manualOpened', receipt)
    return receipt
  },
}))
let lastContext: unknown = null
mock.module('@/modules/collaboration/infrastructure/collaborationCommandContext', () => ({
  ...commandContextModule,
  createCollaborationCommandContext: (
    input: Parameters<typeof commandContextModule.createCollaborationCommandContext>[0],
  ) => {
    ev('commandContext', {
      keys: Object.keys(input),
      root: root(input.db),
      participants: input.taskExecutionParticipants === boundParticipants,
      taskLock: input.taskLock === boundPorts?.taskLock,
      historyRestrictions: input.historyRestrictions === boundPorts?.historyRestrictions,
      content: input.content === undefined ? 'absent' : 'present',
    })
    const context = ORIGINAL.commandContext(input)
    lastContext = context
    return context
  },
}))
class ObservedJournal extends ORIGINAL.journal {
  override async beginTx(
    input: Parameters<journalModule.HumanGateOperationJournal['beginTx']>[0],
  ): ReturnType<journalModule.HumanGateOperationJournal['beginTx']> {
    const { tx, ...rest } = input
    ev('journal.beginTx', { handle: handleOf(tx), input: rest })
    // A one-shot serialization failure after the callback drew the question's own id (PostgreSQL replays the callback).
    if (state.serializationFailure) {
      state.serializationFailure = false
      throw Object.assign(new Error('injected serialization failure'), { code: '40001' })
    }
    return await super.beginTx(input)
  }
  override async markPreparedTx(
    input: Parameters<journalModule.HumanGateOperationJournal['markPreparedTx']>[0],
  ): ReturnType<journalModule.HumanGateOperationJournal['markPreparedTx']> {
    const { tx, ...rest } = input
    ev('journal.markPreparedTx', { handle: handleOf(tx), input: rest })
    return await super.markPreparedTx(input)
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
    if (state.active && drawnBySource()) {
      ev('id', { seeded: seedTime !== undefined })
      const forced = state.forcedIds.shift()
      if (forced !== undefined) return forced
    }
    return ORIGINAL.ulid(seedTime)
  },
}))
Date.now = function now(): number {
  if (state.active && drawnBySource() && !drawnByDriver()) ev('clock')
  return ORIGINAL.now.call(Date)
}

/** The test bindings with every task-execution participant call and lock B observed, with the handle they were given. */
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
let boundParticipants: TaskExecutionParticipantBindings | null = null
let boundPorts: { taskLock: unknown; historyRestrictions: unknown } | null = null

// ---------------------------------------------------------------- entry points
function bind(db: PersistenceDb) {
  boundParticipants = observedParticipants()
  const runtime = epoch2RuntimeTestPorts(db)
  const taskLock = o2Ports(db).taskLock
  boundPorts = { taskLock, historyRestrictions: runtime.historyRestrictions }
  return {
    participants: boundParticipants,
    taskLock,
    historyRestrictions: runtime.historyRestrictions,
  }
}
/** The route operations' `questions.*` as the bootstrap wires them (the HTTP routes and MCP tools call these). */
function questions(db: PersistenceDb) {
  const bound = bind(db)
  return createCollaborationRouteOperations({
    taskExecutionParticipants: bound.participants,
    taskRolePolicy: composeCollaborationTaskRolePolicy(),
    historyRestrictions: bound.historyRestrictions,
    taskLock: bound.taskLock,
    db,
    clarifyDraftEvents: { publish: async () => undefined },
    clarifyFollowups: createClarifyFollowupActivity(),
  }).questions
}
/** The application entry `createManualQuestionOpen(context, input)` on the command context the board builds. */
function openDirect(
  db: PersistenceDb,
  input: Parameters<typeof commandEntries.createManualQuestionOpen>[1],
) {
  const bound = bind(db)
  return commandEntries.createManualQuestionOpen(
    commandContextModule.createCollaborationCommandContext({
      taskExecutionParticipants: bound.participants,
      db,
      taskLock: bound.taskLock,
      historyRestrictions: bound.historyRestrictions,
      taskRolePolicy: composeCollaborationTaskRolePolicy(),
    }),
    input,
  )
}
const ACTOR = { userId: 'u1', role: 'owner' as const }
function dispatch(db: PersistenceDb, taskId: string, entryIds: string[]) {
  return dispatchTaskQuestions(db, bind(db).participants, taskId, entryIds, ACTOR)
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
/** Wall-clock values masked before the difference is taken (see the header). */
const maskWall = (text: string) =>
  text
    .replace(/\b(?:1[7-9]|[23]\d|40)\d{11}\b/g, '<wall>')
    .replace(/\b20(2[5-9]|[3-9]\d)-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z\b/g, '<wallIso>')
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
    out[name] = rows.map((row) => maskWall(JSON.stringify(clone(row)))).sort()
  }
  return out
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
function normalize(record: unknown): unknown {
  const ulids = new Map<string, string>()
  const digests = new Map<string, string>()
  const text = (value: string): string =>
    maskWall(
      value
        .replace(
          /(?<![0-9A-Za-z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Za-z])/g,
          (m) => ulids.get(m) ?? (ulids.set(m, `<ulid${ulids.size}>`), ulids.get(m)!),
        )
        .replace(
          /\b[0-9a-f]{64}\b/g,
          (m) => digests.get(m) ?? (digests.set(m, `<sha${digests.size}>`), digests.get(m)!),
        )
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

/**
 * On PostgreSQL the list's answer projections (`Promise.all` over the rounds, on the pool) complete in network order:
 * the contiguous run of statements on the three answer tables is kept as a sorted multiset, its ids masked first.
 */
const ANSWER_TABLES = /from (?:"\w+"\.)?"clarify_answer(?:s|_drafts|_attributions)"/
function projectionWindow(provider: string, statements: unknown[]): unknown[] {
  if (provider !== 'postgresql') return statements
  const out: unknown[] = []
  let window: string[] = []
  const flush = () => {
    if (window.length > 0) out.push({ projections: window.sort() })
    window = []
  }
  for (const statement of statements) {
    const sqlText = (statement as { sql?: string }).sql ?? ''
    if (ANSWER_TABLES.test(sqlText))
      window.push(
        JSON.stringify(statement).replace(
          /(?<![0-9A-Za-z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Za-z])/g,
          '<id>',
        ),
      )
    else {
      flush()
      out.push(statement)
    }
  }
  flush()
  return out
}

/** One recorded call: outcome, side events (with the statements before each), hashes, logs. */
export interface QuestionBoardGoldenCall {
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
export interface QuestionBoardFullRecord {
  readonly label: string
  readonly outcome: unknown
  readonly statements: readonly unknown[]
  readonly events: readonly Ev[]
  readonly logs: readonly string[]
  readonly diff: Record<string, { removed: string[]; added: string[] }>
}
let calls: QuestionBoardGoldenCall[] = []
let full: QuestionBoardFullRecord[] = []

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
  state.forcedIds = []
  state.serializationFailure = false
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
    statements: projectionWindow(harness.applicationBinding.provider, raw),
    events: state.events,
    logs: state.logs,
    outcome,
    diff: diff(before, after),
  }) as Omit<QuestionBoardFullRecord, 'label'> & { statements: unknown[]; events: Ev[] }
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
    statementCount: record.statements.length,
    statements: sha(record.statements),
    rows: sha(record.diff),
    logs: record.logs,
  })
}

// ---------------------------------------------------------------- worlds
const fixtureUlid = ulidModule.monotonicFactory()
const id = (prefix: string) => `${prefix}_${fixtureUlid()}`
/** A creation time per seeded row, strictly increasing (no `ORDER BY` tie anywhere). */
let tick = 1_780_000_000_000
const nextTime = () => (tick += 1_000)

const ASKER = 'asker'
const DESIGNER = 'designer'
const OTHER = 'other'
const FRESH = 'fresh'
const CL = 'cl'
const CC = 'cc'
const INPUT = 'in'

function question(qid: string, title = `${qid}-title`): ClarifyQuestion {
  return {
    id: qid,
    title,
    kind: 'single',
    recommended: false,
    options: [
      { label: 'A', description: '', recommended: false, recommendationReason: '' },
      { label: 'B', description: '', recommended: false, recommendationReason: '' },
    ],
  } as ClarifyQuestion
}

/** asker →(clarify) cl, asker →(cross) cc → designer; `other` and `fresh` are agents (`fresh` never runs); `in` is IO. */
function definition(): WorkflowDefinition {
  const nodes: WorkflowNode[] = [
    { id: INPUT, kind: 'input' } as unknown as WorkflowNode,
    { id: ASKER, kind: 'agent-single', agentName: 'agent-asker' } as WorkflowNode,
    { id: DESIGNER, kind: 'agent-single', agentName: 'agent-designer' } as WorkflowNode,
    { id: OTHER, kind: 'agent-single', agentName: 'agent-other' } as WorkflowNode,
    { id: FRESH, kind: 'agent-single', agentName: 'agent-fresh' } as WorkflowNode,
    { id: CL, kind: 'clarify', title: 'cl' } as WorkflowNode,
    { id: CC, kind: 'clarify-cross-agent', title: 'cc' } as WorkflowNode,
  ]
  return {
    $schema_version: 6,
    inputs: [],
    nodes,
    edges: [
      {
        id: 'e_dataflow',
        source: { nodeId: DESIGNER, portName: 'out' },
        target: { nodeId: ASKER, portName: 'in' },
      },
      {
        id: 'e_asker_cl',
        source: { nodeId: ASKER, portName: '__clarify__' },
        target: { nodeId: CL, portName: 'questions' },
      },
      {
        id: 'e_asker_cc',
        source: { nodeId: ASKER, portName: '__clarify__' },
        target: { nodeId: CC, portName: 'questions' },
      },
      {
        id: 'e_cc_questioner',
        source: { nodeId: CC, portName: 'to_questioner' },
        target: { nodeId: ASKER, portName: '__clarify_response__' },
      },
      {
        id: 'e_cc_designer',
        source: { nodeId: CC, portName: 'to_designer' },
        target: { nodeId: DESIGNER, portName: '__external_feedback__' },
      },
    ],
    outputs: [],
  } as unknown as WorkflowDefinition
}

const WG_CONFIG: WorkgroupRuntimeConfig = {
  workgroupId: 'wg-rfc688',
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
  options: { status?: string; workgroup?: boolean; snapshot?: string } = {},
): Promise<string> {
  const taskId = id('t')
  const snapshot =
    options.snapshot ??
    JSON.stringify(
      options.workgroup === true ? buildWorkgroupHostSnapshot(WG_CONFIG) : definition(),
    )
  await workflowFixture(db, {
    id: `wf_${taskId}`,
    name: 'rfc688-goldens',
    description: '',
    definition: snapshot,
    version: 1,
    schemaVersion: 6,
  })
  await taskFixture(db, {
    id: taskId,
    name: 'rfc688 goldens',
    workflowId: `wf_${taskId}`,
    workflowSnapshot: snapshot,
    repoPath: '/tmp/aw-rfc688-goldens',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: (options.status ?? 'running') as 'running',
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
  options: { status?: string; hasOutput?: boolean; shardKey?: string | null } = {},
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
  })
  if (options.hasOutput)
    await nodeRunOutputFixture(db, { nodeRunId: runId, portName: 'out', content: 'x' })
  return runId
}
type Answer = Record<string, unknown>
async function seedRound(
  db: PersistenceDb,
  taskId: string,
  spec: {
    kind: 'self' | 'cross'
    status?: 'awaiting_human' | 'answered' | 'canceled' | 'abandoned'
    questions?: ClarifyQuestion[] | string
    answers?: Answer[]
    drafts?: Record<string, unknown>
    answeredAt?: number | null
  },
): Promise<{ roundId: string; origin: string }> {
  const askingRun = await seedRun(db, taskId, ASKER)
  const status = spec.status ?? 'awaiting_human'
  const origin = await seedRun(db, taskId, spec.kind === 'self' ? CL : CC, {
    status: status === 'awaiting_human' ? 'awaiting_human' : 'done',
  })
  const roundId = id('cr')
  const questions = spec.questions ?? [question('q1')]
  await clarifyRoundFixture(db, {
    id: roundId,
    taskId,
    kind: spec.kind,
    askingNodeId: ASKER,
    askingNodeRunId: askingRun,
    askingShardKey: null,
    intermediaryNodeId: spec.kind === 'self' ? CL : CC,
    intermediaryNodeRunId: origin,
    targetConsumerNodeId: spec.kind === 'cross' ? DESIGNER : null,
    loopIter: 0,
    containerRunId: null,
    iteration: 0,
    questions: typeof questions === 'string' ? questions : JSON.stringify(questions),
    ...(spec.answers === undefined ? {} : { answers: JSON.stringify(spec.answers) }),
    ...(spec.drafts === undefined ? {} : { draftAnswers: JSON.stringify(spec.drafts) }),
    directive: 'continue',
    status,
    createdAt: nextTime(),
    answeredAt:
      spec.answeredAt !== undefined ? spec.answeredAt : status === 'answered' ? nextTime() : null,
    ...(status === 'abandoned' ? { abandonedAt: nextTime() } : {}),
  })
  return { roundId, origin }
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
  confirmed?: boolean
  deferred?: boolean
  manualBody?: string | null
  /** Explicit instants below the wall-clock mask (1.7e12), so the row that inherits them shows which one it got. */
  sealedAt?: number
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
    sealedAt: spec.sealedAt ?? (spec.sealed === true ? now : null),
    sealedBy: spec.sealed === true ? 'u1' : null,
    dispatchedAt: spec.dispatched === true ? now : null,
    dispatchedBy: spec.dispatched === true ? 'u1' : null,
    triggerRunId: spec.triggerRunId ?? null,
    stagedAt: spec.stagedAt ?? (spec.staged === true ? now : null),
    stagedBy: spec.staged === true ? 'u1' : null,
    autoDispatchDeferredAt: spec.deferred === true ? now : null,
    confirmation: spec.confirmed === true ? 'confirmed' : 'open',
    confirmedBy: spec.confirmed === true ? 'u1' : null,
    confirmedByRole: spec.confirmed === true ? 'owner' : null,
    confirmedAt: spec.confirmed === true ? now : null,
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
    ...extra,
  }
}
const answer = (questionId: string, labels: string[], customText = ''): Answer => ({
  questionId,
  selectedOptionIndices: labels.map((label) => (label === 'A' ? 0 : 1)),
  selectedOptionLabels: labels,
  customText,
})
const skip = (questionId: string, rationale: string): Answer => ({
  questionId,
  selectedOptionIndices: [],
  selectedOptionLabels: [],
  customText: '',
  decision: { status: 'deferred', rationale },
})

// ---------------------------------------------------------------- scenarios
type Scenario = (harness: ProviderHarness) => Promise<void>
const scenarios = new Map<string, Scenario>()
const scenario = (name: string, fn: Scenario) => scenarios.set(name, fn)

scenario(
  'L01 the list: every round status, duplicate and empty question sets, the answer summary',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    // Duplicate question ids in one envelope (the reconcile keeps the last per key, in first-appearance order).
    await seedRound(db, taskId, {
      kind: 'self',
      questions: [question('q1', 'first'), question('q2'), question('q1', 'last')],
    })
    // An answered cross round: labels with custom text, a long custom text (the 200-character brief), a deferred skip.
    const long = 'x'.repeat(230)
    await seedRound(db, taskId, {
      kind: 'cross',
      status: 'answered',
      questions: [question('c1'), question('c2'), question('c3'), question('c4'), question('c5')],
      answers: [
        answer('c1', ['A'], '  because  '),
        answer('c2', [], long),
        skip('c3', '  decide later  '),
        answer('c1', ['B']),
        // A sealed answer with neither labels nor text (and no skip): an empty brief is null.
        answer('c5', [], '   '),
      ],
      drafts: { c4: answer('c4', ['B']) },
    })
    await seedRound(db, taskId, {
      kind: 'self',
      status: 'answered',
      questions: [question('s1'), question('s2')],
      answers: [answer('s1', ['B'], 'second round'), answer('s2', ['A', 'B'])],
    })
    await seedRound(db, taskId, { kind: 'self', status: 'canceled' })
    await seedRound(db, taskId, { kind: 'cross', status: 'abandoned' })
    // An answered round without questions and a round whose questions do not parse: each still opens a transaction.
    await seedRound(db, taskId, { kind: 'self', status: 'answered', questions: [] })
    await seedRound(db, taskId, { kind: 'self', questions: 'not json' })
    const q = questions(db)
    await call(h, 'first GET reconciles every round', () => q.list({ taskId }))
    await call(h, 'filter by source node', () => q.list({ taskId, sourceNodeId: ASKER }))
    await call(h, 'filter by another source node', () => q.list({ taskId, sourceNodeId: OTHER }))
    await call(h, 'filter by phase', () => q.list({ taskId, phase: 'pending' }))
    await call(h, 'repeated GET', () => q.list({ taskId }))
  },
)

scenario(
  'L02 the list: manual entries in every phase, the deferral badge, a vanished round',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    const done = await seedRun(db, taskId, DESIGNER, { hasOutput: true })
    const failed = await seedRun(db, taskId, OTHER, { status: 'failed' })
    await seedEntry(db, taskId, manual(DESIGNER))
    await seedEntry(db, taskId, manual(DESIGNER, { staged: true, deferred: true, sealed: true }))
    await seedEntry(db, taskId, manual(DESIGNER, { staged: true, dispatched: true }))
    await seedEntry(db, taskId, manual(DESIGNER, { dispatched: true, triggerRunId: done }))
    await seedEntry(db, taskId, manual(OTHER, { dispatched: true, triggerRunId: failed }))
    await seedEntry(db, taskId, manual(OTHER, { dispatched: true, triggerRunId: id('nr_gone') }))
    await seedEntry(
      db,
      taskId,
      manual(DESIGNER, { dispatched: true, triggerRunId: done, confirmed: true }),
    )
    // A clarify entry whose round is gone (the list skips it; the source-node filter never sees manual entries).
    await seedEntry(db, taskId, { origin: id('nr_vanished'), questionId: 'gone' })
    const q = questions(db)
    await call(h, 'manual phases', () => q.list({ taskId }))
    await call(h, 'manual entries never match a source node', () =>
      q.list({ taskId, sourceNodeId: ASKER }),
    )
    await call(h, 'awaiting confirm only', () => q.list({ taskId, phase: 'awaiting_confirm' }))
  },
)

scenario('L03 the list: a terminal task is reconciled, then hidden', async (h) => {
  const db = h.db
  const taskId = await seedTask(db, { status: 'done' })
  await seedRound(db, taskId, { kind: 'self', questions: [question('q1'), question('q2')] })
  await call(h, 'a done task writes its ledger and lists nothing', () =>
    questions(db).list({ taskId }),
  )
})

scenario('L04 the list: a failed task, no entries, a missing task', async (h) => {
  const db = h.db
  const failed = await seedTask(db, { status: 'failed' })
  await seedRound(db, failed, { kind: 'self' })
  const empty = await seedTask(db)
  await seedRound(db, empty, { kind: 'self', status: 'canceled' })
  const q = questions(db)
  await call(h, 'a failed task is hidden after its reconcile', () => q.list({ taskId: failed }))
  await call(h, 'only canceled rounds: no transaction, no entries', () => q.list({ taskId: empty }))
  await call(h, 'a task that is not there', () => q.list({ taskId: id('t_missing') }))
})

scenario('C01 confirm: not found, not awaiting, confirmed, again', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  const done = await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  const awaiting = await seedEntry(
    db,
    taskId,
    manual(DESIGNER, { dispatched: true, triggerRunId: done }),
  )
  const pending = await seedEntry(db, taskId, manual(DESIGNER))
  // A clarify entry awaiting confirmation (answered round, dispatched, handler done with output).
  const round = await seedRound(db, taskId, { kind: 'self', status: 'answered' })
  const clarify = await seedEntry(db, taskId, {
    origin: round.origin,
    sealed: true,
    dispatched: true,
    triggerRunId: done,
  })
  const q = questions(db)
  await call(h, 'an unknown entry', () => q.confirm({ entryId: id('tq_none'), actor: ACTOR }))
  await call(h, 'a pending entry is not awaiting confirmation', () =>
    q.confirm({ entryId: pending, actor: ACTOR }),
  )
  await call(h, 'a manual entry awaiting confirmation', () =>
    q.confirm({ entryId: awaiting, actor: ACTOR }),
  )
  await call(h, 'the same entry again', () => q.confirm({ entryId: awaiting, actor: ACTOR }))
  await call(h, 'a clarify entry awaiting confirmation', () =>
    q.confirm({ entryId: clarify, actor: { userId: 'u2', role: 'user' as never } }),
  )
})

scenario(
  'C02 confirm an entry whose clarify round is gone: the phase its staging gives',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    // No round for either origin: the phase is the entry's own staging ('staged' / 'pending'), which the refusal names.
    const staged = await seedEntry(db, taskId, {
      origin: id('nr_gone'),
      questionId: 'gone-staged',
      staged: true,
    })
    const open = await seedEntry(db, taskId, { origin: id('nr_gone'), questionId: 'gone-open' })
    const q = questions(db)
    await call(h, 'a staged entry whose round is gone', () =>
      q.confirm({ entryId: staged, actor: ACTOR }),
    )
    await call(h, 'an open entry whose round is gone', () =>
      q.confirm({ entryId: open, actor: ACTOR }),
    )
  },
)

scenario('R01 reassign a manual entry: every refusal, the lost CAS, the move', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  const done = await seedRun(db, taskId, DESIGNER, { hasOutput: true })
  await seedRun(db, taskId, OTHER)
  const closed = await seedEntry(
    db,
    taskId,
    manual(DESIGNER, { dispatched: true, triggerRunId: done, confirmed: true }),
  )
  const open = await seedEntry(db, taskId, manual(DESIGNER))
  // Dispatched but not yet bound: processing (not done), so the CAS read decides.
  const dispatched = await seedEntry(db, taskId, manual(DESIGNER, { dispatched: true }))
  const q = questions(db)
  const reassign = (entryId: string, targetNodeId: string) =>
    q.reassign({ entryId, targetNodeId, actor: ACTOR })
  await call(h, 'an unknown entry', () => reassign(id('tq_none'), OTHER))
  await call(h, 'a non-agent target', () => reassign(open, CL))
  await call(h, 'an IO target', () => reassign(open, INPUT))
  await call(h, 'a confirmed entry is terminal', () => reassign(closed, OTHER))
  await call(h, 'a never-run target', () => reassign(open, FRESH))
  await call(h, 'a dispatched entry loses the CAS after an empty commit', () =>
    reassign(dispatched, OTHER),
  )
  await call(h, 'the move', () => reassign(open, OTHER))
})

scenario('R02 reassign a manual entry onto the workgroup member host', async (h) => {
  const db = h.db
  const taskId = await seedTask(db, { workgroup: true })
  await seedRun(db, taskId, '__wg_leader__')
  await seedRun(db, taskId, '__wg_member__', { shardKey: 'assign-A' })
  const entry = await seedEntry(db, taskId, manual('__wg_leader__'))
  await call(h, 'the shared member host is refused', () =>
    questions(db).reassign({ entryId: entry, targetNodeId: '__wg_member__', actor: ACTOR }),
  )
})

scenario(
  'R03 reassign a clarify entry: terminal, round gone, the designer removal states',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    const done = await seedRun(db, taskId, ASKER, { hasOutput: true })
    const confirmedRound = await seedRound(db, taskId, { kind: 'self', status: 'answered' })
    const closed = await seedEntry(db, taskId, {
      origin: confirmedRound.origin,
      sealed: true,
      dispatched: true,
      triggerRunId: done,
      confirmed: true,
    })
    const gone = await seedEntry(db, taskId, {
      origin: id('nr_gone'),
      questionId: 'gone',
      staged: true,
    })
    // Three origins: no designer row, an undispatched one, a dispatched one.
    const none = await seedRound(db, taskId, { kind: 'cross', status: 'answered' })
    const noneEntry = await seedEntry(db, taskId, {
      origin: none.origin,
      sourceKind: 'cross',
      roleKind: 'questioner',
      sealed: true,
    })
    const undispatched = await seedRound(db, taskId, { kind: 'cross', status: 'answered' })
    const undispatchedEntry = await seedEntry(db, taskId, {
      origin: undispatched.origin,
      sourceKind: 'cross',
      roleKind: 'questioner',
      sealed: true,
    })
    await seedEntry(db, taskId, {
      origin: undispatched.origin,
      sourceKind: 'cross',
      roleKind: 'designer',
      target: DESIGNER,
      sealed: true,
    })
    const dispatchedRound = await seedRound(db, taskId, { kind: 'cross', status: 'answered' })
    const dispatchedEntry = await seedEntry(db, taskId, {
      origin: dispatchedRound.origin,
      sourceKind: 'cross',
      roleKind: 'questioner',
      sealed: true,
    })
    await seedEntry(db, taskId, {
      origin: dispatchedRound.origin,
      sourceKind: 'cross',
      roleKind: 'designer',
      target: DESIGNER,
      sealed: true,
      dispatched: true,
    })
    const q = questions(db)
    const reassign = (entryId: string, targetNodeId: string) =>
      q.reassign({ entryId, targetNodeId, actor: ACTOR })
    await call(h, 'a confirmed clarify entry is terminal', () => reassign(closed, DESIGNER))
    await call(h, 'its round is gone', () => reassign(gone, DESIGNER))
    await call(h, 'back to the asker with no designer row', () => reassign(noneEntry, ASKER))
    await call(h, 'back to the asker removes the undispatched designer', () =>
      reassign(undispatchedEntry, ASKER),
    )
    await call(h, 'a dispatched designer is refused after an empty commit', () =>
      reassign(dispatchedEntry, ASKER),
    )
  },
)

scenario(
  'R04 reassign a clarify entry: add a designer (every seal source), retarget, dispatched',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    await seedRun(db, taskId, DESIGNER)
    // The asker's own sealed_at, staged (the new designer inherits both).
    const sealed = await seedRound(db, taskId, { kind: 'self' })
    // Instants below the wall-clock mask, so the added designer shows which source it inherited.
    const sealedEntry = await seedEntry(db, taskId, {
      origin: sealed.origin,
      sealedAt: 1_600_000_001_000,
      stagedAt: 1_600_000_003_000,
    })
    // An answered round with its answered_at (no entry seal).
    const answered = await seedRound(db, taskId, {
      kind: 'self',
      status: 'answered',
      answeredAt: 1_600_000_002_000,
    })
    const answeredEntry = await seedEntry(db, taskId, { origin: answered.origin })
    // An answered round without answered_at: the reassign's clock.
    const stampless = await seedRound(db, taskId, {
      kind: 'self',
      status: 'answered',
      answeredAt: null,
    })
    const stamplessEntry = await seedEntry(db, taskId, { origin: stampless.origin })
    // An awaiting round, nothing sealed: the designer is unsealed.
    const awaiting = await seedRound(db, taskId, { kind: 'self' })
    const awaitingEntry = await seedEntry(db, taskId, { origin: awaiting.origin })
    // An existing designer row: retargeted (default moves, override cleared); a dispatched one refuses.
    const existing = await seedRound(db, taskId, { kind: 'cross', status: 'answered' })
    const existingEntry = await seedEntry(db, taskId, {
      origin: existing.origin,
      sourceKind: 'cross',
      roleKind: 'questioner',
      sealed: true,
    })
    await seedEntry(db, taskId, {
      origin: existing.origin,
      sourceKind: 'cross',
      roleKind: 'designer',
      target: DESIGNER,
      override: OTHER,
      sealed: true,
    })
    const blocked = await seedRound(db, taskId, { kind: 'cross', status: 'answered' })
    const blockedEntry = await seedEntry(db, taskId, {
      origin: blocked.origin,
      sourceKind: 'cross',
      roleKind: 'questioner',
      sealed: true,
    })
    await seedEntry(db, taskId, {
      origin: blocked.origin,
      sourceKind: 'cross',
      roleKind: 'designer',
      target: DESIGNER,
      sealed: true,
      dispatched: true,
    })
    const q = questions(db)
    const reassign = (entryId: string, targetNodeId: string) =>
      q.reassign({ entryId, targetNodeId, actor: ACTOR })
    await call(h, 'seal and stage inherited from the asker', () => reassign(sealedEntry, DESIGNER))
    await call(h, 'seal from the answered round', () => reassign(answeredEntry, DESIGNER))
    await call(h, 'seal from the clock', () => reassign(stamplessEntry, DESIGNER))
    await call(h, 'unsealed on an awaiting round', () => reassign(awaitingEntry, OTHER))
    await call(h, 'retarget the existing designer', () => reassign(existingEntry, FRESH))
    await call(h, 'a dispatched designer refuses the retarget after an empty commit', () =>
      reassign(blockedEntry, OTHER),
    )
  },
)

scenario(
  'S01 stage and unstage: not sealed, staged, dispatched, the cascade, manual, whole-round',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    const awaiting = await seedRound(db, taskId, { kind: 'cross' })
    const unsealed = await seedEntry(db, taskId, {
      origin: awaiting.origin,
      sourceKind: 'cross',
      roleKind: 'questioner',
    })
    const answered = await seedRound(db, taskId, { kind: 'cross', status: 'answered' })
    // A whole-round answer (no entry seal): sealed through the round's status read.
    const wholeRound = await seedEntry(db, taskId, {
      origin: answered.origin,
      sourceKind: 'cross',
      roleKind: 'questioner',
    })
    await seedEntry(db, taskId, {
      origin: answered.origin,
      sourceKind: 'cross',
      roleKind: 'designer',
      target: DESIGNER,
      sealed: true,
      staged: true,
      deferred: true,
    })
    const sealedRound = await seedRound(db, taskId, { kind: 'self' })
    const dispatched = await seedEntry(db, taskId, {
      origin: sealedRound.origin,
      sealed: true,
      staged: true,
      dispatched: true,
    })
    const manualEntry = await seedEntry(db, taskId, manual(DESIGNER))
    const q = questions(db)
    const stage = (entryId: string, staged: boolean) => q.stage({ entryId, staged, actor: ACTOR })
    await call(h, 'an unknown entry', () => stage(id('tq_none'), true))
    await call(h, 'an unsealed entry is refused before lock B', () => stage(unsealed, true))
    await call(h, 'unstaging an unsealed entry is allowed', () => stage(unsealed, false))
    await call(h, 'a whole-round answer stages', () => stage(wholeRound, true))
    await call(h, 'the unstage cascades to the question', () => stage(wholeRound, false))
    await call(h, 'a dispatched entry refuses the stage under lock B', () =>
      stage(dispatched, true),
    )
    await call(h, 'a dispatched entry unstages nothing', () => stage(dispatched, false))
    await call(h, 'a manual entry stages', () => stage(manualEntry, true))
    // A clarify entry whose round is gone, never sealed: the status read finds no round, so it is not sealed.
    const orphan = await seedEntry(db, taskId, { origin: id('nr_gone'), questionId: 'orphan' })
    await call(h, 'an entry whose round is gone is not sealed', () => stage(orphan, true))
  },
)

scenario('M01 create a manual question: every refusal', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await seedRun(db, taskId, DESIGNER)
  const done = await seedTask(db, { status: 'canceled' })
  const wg = await seedTask(db, { workgroup: true })
  await seedRun(db, wg, '__wg_member__', { shardKey: 'assign-A' })
  const q = questions(db)
  const create = (
    task: string,
    title: string,
    body: string,
    targetNodeId: string | null = DESIGNER,
  ) => q.createManual({ taskId: task, title, body, targetNodeId, actor: ACTOR })
  await call(h, 'a missing task', () => create(id('t_missing'), 't', 'b'))
  await call(h, 'a canceled task', () => create(done, 't', 'b'))
  await call(h, 'a blank title', () => create(taskId, '   ', 'b'))
  await call(h, 'a title too long', () => create(taskId, 't'.repeat(513), 'b'))
  await call(h, 'a blank body', () => create(taskId, 't', '  '))
  await call(h, 'a body too long', () => create(taskId, 't', 'b'.repeat(20_001)))
  await call(h, 'no target', () => create(taskId, 't', 'b', null))
  await call(h, 'an empty target', () => create(taskId, 't', 'b', ''))
  await call(h, 'a non-agent target', () => create(taskId, 't', 'b', CL))
  await call(h, 'the shared member host', () => create(wg, 't', 'b', '__wg_member__'))
  await call(h, 'a never-run target', () => create(taskId, 't', 'b', FRESH))
})

scenario('M02 create a manual question: the open and its events', async (h) => {
  const db = h.db
  const taskId = await seedTask(db, { status: 'awaiting_human' })
  await seedRun(db, taskId, DESIGNER)
  const q = questions(db)
  await call(h, 'the open (trimmed title and body)', () =>
    q.createManual({
      taskId,
      title: '  why so slow?  ',
      body: '  the page takes 8s  ',
      targetNodeId: DESIGNER,
      actor: ACTOR,
    }),
  )
  await call(h, 'the board lists it staged', () => q.list({ taskId }))
  // A failed task is resumable: it accepts a manual question (only done / canceled are closed).
  const failed = await seedTask(db, { status: 'failed' })
  await seedRun(db, failed, DESIGNER)
  await call(h, 'a failed task accepts one', () =>
    q.createManual({ taskId: failed, title: 't', body: 'b', targetNodeId: DESIGNER, actor: ACTOR }),
  )
})

scenario('R05 a frozen definition that does not parse: no agent targets', async (h) => {
  const db = h.db
  const taskId = await seedTask(db, { snapshot: 'not json' })
  await seedRun(db, taskId, DESIGNER)
  const round = await seedRound(db, taskId, { kind: 'self', status: 'answered' })
  const entry = await seedEntry(db, taskId, { origin: round.origin, sealed: true })
  const q = questions(db)
  await call(h, 'reassign finds no agent node', () =>
    q.reassign({ entryId: entry, targetNodeId: DESIGNER, actor: ACTOR }),
  )
  await call(h, 'create finds no agent node', () =>
    q.createManual({ taskId, title: 't', body: 'b', targetNodeId: DESIGNER, actor: ACTOR }),
  )
})

/** The request the open builds for these ids (the journal hashes it), for the replay world. */
function openRequest(input: {
  taskId: string
  questionId: string
  targetNodeId: string
  actorUserId: string
  revision: number
}): CanonicalHumanGateRequest {
  return {
    schemaVersion: 1,
    taskId: input.taskId,
    gateKind: 'questions',
    operationKind: 'manual-question-open',
    gateRef: `questions:${input.taskId}:manual:${input.questionId}`,
    actorUserId: input.actorUserId,
    expectedTaskRevision: input.revision,
    expectedGateRevision: 0,
    payload: {
      kind: 'manual-question-open',
      questionId: input.questionId,
      targetNodeId: input.targetNodeId,
    },
  }
}
async function seedOperation(
  db: PersistenceDb,
  taskId: string,
  spec: { gateRef: string; idempotencyKey: string; requestHash: string; state: string },
) {
  const { collaborationGateOperations } = tablesOf(db)
  const now = nextTime()
  await insertOne(db, collaborationGateOperations, {
    id: id('op'),
    taskId,
    gateKind: 'questions',
    operationKind: 'manual-question-open',
    gateRef: spec.gateRef,
    idempotencyKey: spec.idempotencyKey,
    requestHash: spec.requestHash,
    actorUserId: 'u1',
    expectedTaskRevision: 3,
    expectedGateRevision: 0,
    resultGateRevision: null,
    state: spec.state as 'preparing',
    claimEpoch: 1,
    claimExpiresAt: now + 60_000,
    schemaVersion: 1,
    manifestJson: '{}',
    receiptJson: null,
    failureJson: null,
    createdAt: now,
    updatedAt: now,
    committedAt: null,
    completedAt: null,
  })
}

scenario(
  'O01 the open entry: refusals in its transaction, the same gate, a replayed identity',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    const terminal = await seedTask(db, { status: 'done' })
    const input = (task: string) => ({
      taskId: task,
      title: 'why?',
      body: 'because',
      targetNodeId: DESIGNER,
      actorUserId: 'u1',
      now: 1_790_000_000_000,
    })
    await call(h, 'the task is not there', () => openDirect(db, input(id('t_missing'))))
    await call(h, 'the task became terminal', () => openDirect(db, input(terminal)))
    // The open's identity, predicted: operation id, question id, origin, then the question's own id in the callback.
    const forced = () => [fixtureUlid(), fixtureUlid(), fixtureUlid(), fixtureUlid()]
    const conflict = forced()
    await seedOperation(db, taskId, {
      gateRef: `questions:${taskId}:manual:${conflict[1]!}`,
      idempotencyKey: id('other-key'),
      requestHash: 'x'.repeat(64),
      state: 'prepared',
    })
    await call(h, 'an active operation holds the same gate', () => {
      state.forcedIds = conflict
      return openDirect(db, input(taskId))
    })
    const replay = forced()
    await seedOperation(db, taskId, {
      gateRef: `questions:${taskId}:manual:${replay[1]!}`,
      idempotencyKey: `manual-question-open:${replay[1]!}`,
      requestHash: canonicalHumanGateRequestHash(
        openRequest({
          taskId,
          questionId: replay[1]!,
          targetNodeId: DESIGNER,
          actorUserId: 'u1',
          revision: 3,
        }),
      ),
      state: 'prepared',
    })
    await call(h, 'a fresh identity that replays', () => {
      state.forcedIds = replay
      return openDirect(db, input(taskId))
    })
    await call(h, 'the open', () => openDirect(db, input(taskId)))
  },
)

scenario('O02 the open entry under a serialization failure', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  await call(h, 'the first attempt fails to serialize', () => {
    state.serializationFailure = true
    return openDirect(db, {
      taskId,
      title: 'retry?',
      body: 'once',
      targetNodeId: DESIGNER,
      actorUserId: 'u1',
    })
  })
})

scenario('D01 the question dispatch refusals that take the moved rules', async (h) => {
  const db = h.db
  const terminal = await seedTask(db, { status: 'canceled' })
  const terminalEntry = await seedEntry(db, terminal, manual(DESIGNER, { staged: true }))
  const taskId = await seedTask(db)
  // A manual entry onto a node that never ran (seeded directly; create refuses it): the frontier mint has nothing to inherit.
  const neverRun = await seedEntry(db, taskId, manual(FRESH, { staged: true }))
  await call(h, 'a canceled task', () => dispatch(db, terminal, [terminalEntry]))
  await call(h, 'a never-run frontier target', () => dispatch(db, taskId, [neverRun]))
})

export const QUESTION_BOARD_GOLDEN_SCENARIOS = [...scenarios.keys()]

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
export async function recordQuestionBoardGolden(
  harness: ProviderHarness,
  name: string,
): Promise<readonly QuestionBoardGoldenCall[]> {
  calls = []
  full = []
  await freezePlannerStatistics(harness)
  await scenarios.get(name)!(harness)
  return calls
}

/** The full normalized records of the last recorded scenario (diagnostics). */
export function lastQuestionBoardFullRecords(): readonly QuestionBoardFullRecord[] {
  return full
}
