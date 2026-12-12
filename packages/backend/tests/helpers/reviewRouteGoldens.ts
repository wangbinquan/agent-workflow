// RFC-686 (RFC-294 S15 batch 6b) — the review route operations' and the rerun prompt context's dual-engine goldens: one
// world per scenario, driven through the entry points whose signatures RFC-686 keeps — the route operations the bootstrap
// wires (`createCollaborationRouteOperations(...).reviews`, the convergence point of the `/api/reviews…` routes and the
// `list_reviews` / `list_pending_gates` / `get_review` / `list_review_history` tools; the badge is its `countPending`) and
// the runtime mechanics' `buildReviewPromptContext` (the agent rerun's prompt). Recorded at HEAD 302cefa (before the use
// cases moved to application; the same entry points existed there) into
// `tests/fixtures/rfc686-review-route-operations-goldens.json` and replayed on the moved code, never re-recorded.
//
// Per call it keeps the outcome (the response's hash, or the error's class, code, category, message and details), every
// side event in order — the node-keyed lock (lookup, enter, exit, missing), task-execution's participant calls and badge
// scope conditions (with the handle they were given: root or transaction), the content store calls (comment text,
// comment content columns, content release), the upstream agent profile, the body readers (the store each reader was
// built with, the reads, the local file reads), the after-commit publication, the collaboration fact signals and their
// sink, clock draws (`Date.now`, except the PostgreSQL runtime's own connection bookkeeping) and id draws (`ulid`) made by
// backend source — each with the number of statements dispatched before it, a hash of the events' details, a hash of the
// whole statement stream (SQL, bound values, failures and — on PostgreSQL — the connection each ran on; BEGIN / COMMIT /
// ROLLBACK included), a hash of the per-table row difference (rows sorted again once their ids are numbered; committed
// events included) and the log lines (the slow-statement logger is timing, not behaviour, and is dropped). ULIDs, digests
// and wall-clock values are numbered or masked by first appearance. On PostgreSQL each scenario first turns autovacuum off
// for its database's tables (several reads have no `ORDER BY`), every scenario is its own world on a clean database, and
// the comment texts read by one `Promise.all` are kept as a multiset (their statements complete in network order). Worlds
// never tie an `ORDER BY … LIMIT 1` read; the output-visible ties the contract keeps — `/versions`' version-index tie, the
// anchor-tied comments, the newest-first list's created-at tie and the representative row among tied rows — are seeded on
// purpose in insertion order and recorded per engine (`L02`, `D01`, `D05`).
import { mock } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { eq, sql } from 'drizzle-orm'
import * as ulidModule from 'ulid'
import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'
import * as factModule from '@/modules/collaboration/infrastructure/collaborationFactChanges'
import * as readerModule from '@/modules/collaboration/infrastructure/committedReviewArtifactReader'
import * as fileContentModule from '@/modules/collaboration/infrastructure/local/fileReviewArtifactContent'
import * as taskParticipants from '@/modules/task-execution/public/participants'
import * as runtimeModule from '@/platform/events/committed/runtime'
import * as contentModule from '@/platform/content/infrastructure/contentStore'
import { attachCollaborationFactChanges } from '@/modules/collaboration/composition/processFacts'
import { createCollaborationRouteOperations } from '@/modules/collaboration/infrastructure/collaborationRouteOperations'
import { createCollaborationRuntimeMechanics } from '@/modules/collaboration/infrastructure/collaborationRuntimeMechanics'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { encodeLineageSlotPath } from '@/modules/task-execution/domain/executionIntent'
import { configureLogger, setLoggerStdoutWriterForTest } from '@/platform/logging/logger'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { legacyContentRef } from '@/platform/content/contentRef'
import { sha256Hex } from '@/platform/contracts/hash'
import { buildActor, type Actor } from './auth/actor'
import { dispatchedConnection, type DispatchedStatement } from './statementRecorder'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { o2Ports } from './o2Closure'
import { testTaskRealtimeTopic } from './realtimeTopics'
import { agentFixture, nodeRunFixture, taskFixture, workflowFixture } from './model'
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
  /** A one-shot hook run when the edit's / delete's transaction takes its task lock (a concurrent writer). */
  taskLockHook: null as null | (() => Promise<void>),
  /** A one-shot hook run when the next node-keyed lock is entered (the run vanishes under the lock). */
  lockEnterHook: null as null | (() => Promise<void>),
}
const at = () => state.recording?.dispatched.length ?? -1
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
const root = (handle: unknown) => handle === state.db
const handleOf = (handle: unknown) => (root(handle) ? 'root' : 'tx')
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
  publish: runtimeModule.publishCommittedEventsAfterCommit,
  facts: factModule.collaborationFactsChangedAfterCommit,
  text: contentModule.databaseContentText,
  columns: contentModule.databaseContentColumnsInTx,
  release: contentModule.releaseContentRowsInTx,
  Reader: readerModule.DatabaseCommittedReviewArtifactReader,
  fileContent: fileContentModule.createFileReviewArtifactContent,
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
          if (state.lockEnterHook !== null) {
            const hook = state.lockEnterHook
            state.lockEnterHook = null
            ev('hook.lockEnter')
            await hook()
          }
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
}))
mock.module('@/platform/events/committed/runtime', () => ({
  ...runtimeModule,
  publishCommittedEventsAfterCommit: async (
    handle: object,
    eventRefs: Parameters<typeof runtimeModule.publishCommittedEventsAfterCommit>[1],
  ) => {
    ev('publish', { handle: handleOf(handle), eventRefs })
    return await ORIGINAL.publish(handle, eventRefs)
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
  databaseContentText: async (
    handle: Parameters<typeof contentModule.databaseContentText>[0],
    row: Parameters<typeof contentModule.databaseContentText>[1],
  ) => {
    ev('content.text', { handle: handleOf(handle) })
    return await ORIGINAL.text(handle, row)
  },
  databaseContentColumnsInTx: async (
    ...args: Parameters<typeof contentModule.databaseContentColumnsInTx>
  ) => {
    ev('content.columns', {
      handle: handleOf(args[0]),
      owner: args[1],
      key: args[2],
      size: args[3].byteLength,
      scope: args[4] ?? null,
    })
    return await ORIGINAL.columns(...args)
  },
  releaseContentRowsInTx: async (
    ...args: Parameters<typeof contentModule.releaseContentRowsInTx>
  ) => {
    ev('content.release', { handle: handleOf(args[0]), owner: args[1], rows: args[2].length })
    return await ORIGINAL.release(...args)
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
  createFileReviewArtifactContent: (appHome: string) =>
    delegating(ORIGINAL.fileContent(appHome), (method, args) =>
      ev(`fileContent.${method}`, { reference: args[0] }),
    ),
}))

/** The test bindings with every task-execution participant call and badge condition observed, with its handle. */
function participants(): TaskExecutionParticipantBindings {
  const base = o2Ports(state.db as PersistenceDb).taskExecutionParticipants
  const observed = <K extends keyof TaskExecutionParticipantBindings>(key: K) =>
    ((handle: object) =>
      delegating(
        (base[key] as (handle: object) => object)(handle),
        (method, args) =>
          ev(`participant.${String(key)}.${method}`, { handle: handleOf(handle), args }),
        key === 'createHumanGatePersistenceParticipantInTx'
          ? (method) => {
              if (method !== 'lockTask' || state.taskLockHook === null) return
              const hook = state.taskLockHook
              state.taskLockHook = null
              ev('hook.taskLock')
              return hook()
            }
          : undefined,
      )) as unknown as TaskExecutionParticipantBindings[K]
  const condition = <
    K extends 'nodeRunStatusCondition' | 'taskGateOpenCondition' | 'taskGateVisibleCondition',
  >(
    key: K,
  ) =>
    ((handle: object, ...rest: unknown[]) => {
      ev(`condition.${key}`, {
        handle: handleOf(handle),
        args: rest.filter((arg) => typeof arg !== 'object' || arg === null || !('table' in arg)),
      })
      return (base[key] as (handle: object, ...a: unknown[]) => unknown)(handle, ...rest)
    }) as unknown as TaskExecutionParticipantBindings[K]
  return Object.freeze({
    ...base,
    createNodeRunQueries: observed('createNodeRunQueries'),
    createTaskGateQueries: observed('createTaskGateQueries'),
    createTaskSubjectQueries: observed('createTaskSubjectQueries'),
    createHumanGatePersistenceParticipantInTx: observed(
      'createHumanGatePersistenceParticipantInTx',
    ),
    nodeRunStatusCondition: condition('nodeRunStatusCondition'),
    taskGateOpenCondition: condition('taskGateOpenCondition'),
    taskGateVisibleCondition: condition('taskGateVisibleCondition'),
  }) as TaskExecutionParticipantBindings
}
function upstreamAgents(db: PersistenceDb) {
  return delegating(o2Ports(db).upstreamAgents, (method, args) =>
    ev(`upstreamAgents.${method}`, { args }),
  )
}

// ---------------------------------------------------------------- entry points
interface RouteOptions {
  /** The route operations given a review reader (the deployment's review artifact selection); none = HEAD's default. */
  readonly reader?: 'given'
}
/** The route operations' `reviews.*` as the bootstrap wires them (the HTTP routes and MCP tools call these). */
function reviews(world: World, options: RouteOptions = {}) {
  const db = world.db
  const ports = o2Ports(db)
  return createCollaborationRouteOperations({
    taskExecutionParticipants: participants(),
    taskRolePolicy: composeCollaborationTaskRolePolicy(),
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    taskLock: ports.taskLock,
    ...(options.reader === 'given'
      ? {
          reviewReader: new readerModule.DatabaseCommittedReviewArtifactReader(
            db,
            fileContentModule.createFileReviewArtifactContent(world.appHome),
            epoch2RuntimeTestPorts(db).content,
          ),
        }
      : {}),
    db,
    clarifyDraftEvents: { publish: async () => undefined },
    clarifyFollowups: createClarifyFollowupActivity(),
  }).reviews
}
/** The runtime mechanics as the daemon's task-execution bundle builds them. */
function mechanics(world: World) {
  const db = world.db
  const runtime = epoch2RuntimeTestPorts(db)
  return createCollaborationRuntimeMechanics(db, {
    taskExecutionParticipants: participants(),
    historyRestrictions: runtime.historyRestrictions,
    content: runtime.content,
    taskRolePolicy: composeCollaborationTaskRolePolicy(),
    taskLock: o2Ports(db).taskLock,
    upstreamAgents: upstreamAgents(db),
    portArtifactReaderFor: (appHome: string) =>
      composePortArtifactOperations(createFilePortArtifactContent(appHome)),
    realtime: testTaskRealtimeTopic(),
  })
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
      .replace(/\/[^"\s]*aw-rfc686-[^/"\s]+/g, '<tmp>')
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
export interface ReviewRouteGoldenCall {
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
export interface ReviewRouteFullRecord {
  readonly label: string
  readonly outcome: unknown
  readonly statements: readonly unknown[]
  readonly events: readonly Ev[]
  readonly logs: readonly string[]
  readonly diff: Record<string, { removed: string[]; added: string[] }>
}
let calls: ReviewRouteGoldenCall[] = []
let full: ReviewRouteFullRecord[] = []

/**
 * On PostgreSQL the comment texts one `Promise.all` reads (two statements each when the text is not inline) complete in
 * network order: the statements dispatched from the first of two or more consecutive `content.text` events up to the next
 * other event are kept as a sorted multiset, with their ids and digests masked first (the events of that window too).
 */
function concurrentWindows(provider: string, statements: unknown[], events: Ev[]) {
  if (provider !== 'postgresql') return { statements, events }
  const anonymous = (value: unknown) =>
    JSON.stringify(value)
      .replace(/(?<![0-9A-Za-z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Za-z])/g, '<id>')
      .replace(/\b[0-9a-f]{64}\b/g, '<sha>')
  const outStatements: unknown[] = []
  const outEvents: Ev[] = []
  let cursor = 0
  let i = 0
  while (i < events.length) {
    let j = i
    while (j < events.length && events[j]!.kind === 'content.text') j++
    if (j - i >= 2) {
      const startAt = events[i]!.at
      const endAt = j < events.length ? events[j]!.at : statements.length
      outStatements.push(...statements.slice(cursor, startAt))
      outStatements.push({ concurrent: statements.slice(startAt, endAt).map(anonymous).sort() })
      cursor = endAt
      outEvents.push({
        at: startAt,
        kind: 'concurrent',
        detail: events
          .slice(i, j)
          .map((event) => anonymous({ kind: event.kind, detail: event.detail ?? null }))
          .sort(),
      })
      i = j
      continue
    }
    outEvents.push(events[i]!)
    i++
  }
  outStatements.push(...statements.slice(cursor))
  return { statements: outStatements, events: outEvents }
}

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
  state.taskLockHook = null
  state.lockEnterHook = null
  const raw = state.recording!.dispatched.map((s) => ({
    sql: s.sql,
    values: clone(s.values),
    ...(s.failedWith === undefined ? {} : { failedWith: s.failedWith }),
    ...(dispatchedConnection(s) === undefined ? {} : { connection: dispatchedConnection(s) }),
  }))
  state.recording!.stop()
  state.recording = null
  const after = await dump(harness)
  const windowed = concurrentWindows(harness.applicationBinding.provider, raw, state.events)
  // Numbered in program order: the statements first (a response or a row dump may order ids by their random text).
  const record = normalize({
    statements: windowed.statements,
    events: windowed.events,
    logs: state.logs,
    outcome,
    diff: diff(before, after),
  }) as Omit<ReviewRouteFullRecord, 'label'> & { statements: unknown[]; events: Ev[] }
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
const OWNER = 'u_owner'
const MEMBER = 'u_member'
const REVIEWER = 'u_reviewer'
const STRANGER = 'u_stranger'
const ADMIN = 'u_admin'
const SRC = 'src'
const REV = 'rev'
const REV2 = 'rev2'
const MULTI = 'multi'
const BODY =
  '# Plan\n\nThe `order_status` enum gains partially_refunded.\n\n## Notes\n\nexport job nightly\n\n## Rollout\n\nship behind a flag\n'
/** A comment text over the 64 KiB inline limit (its bytes go to the content tables). */
const BIG = `big:${'x'.repeat(70 * 1024)}`

function actor(userId: string, role: 'user' | 'admin' = 'user'): Actor {
  return buildActor({
    user: { id: userId, username: userId, displayName: userId, role, status: 'active' },
    source: 'session',
  })
}

interface World {
  readonly db: PersistenceDb
  readonly appHome: string
  readonly worktree: string
}
const homes: string[] = []
export function removeReviewRouteGoldenHomes(): void {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
}

function definition(options: { readonly agentId?: string; readonly template?: string } = {}) {
  const review = (id: string, extra: Record<string, unknown> = {}) =>
    ({
      id,
      kind: 'review',
      title: `${id} title`,
      description: `${id} description`,
      ...extra,
    }) as unknown as WorkflowNode
  return {
    $schema_version: 6,
    inputs: [],
    nodes: [
      {
        id: SRC,
        kind: 'agent-single',
        ...(options.agentId === undefined ? {} : { agentId: options.agentId }),
        agentName: 'gen',
        promptTemplate: '',
      } as WorkflowNode,
      review(REV, {
        rerunnableOnReject: [SRC],
        rerunnableOnIterate: [SRC, 7],
        ...(options.template === undefined ? {} : { commentInjectTemplate: options.template }),
      }),
      review(REV2, { title: '   ', decisionHandling: 'return-decision' }),
      review(MULTI),
    ],
    edges: [
      {
        id: 'e_rev',
        source: { nodeId: SRC, portName: 'doc' },
        target: { nodeId: REV, portName: '__review_input__' },
      },
      {
        id: 'e_rev2',
        source: { nodeId: SRC, portName: 'notes' },
        target: { nodeId: REV2, portName: '__review_input__' },
      },
      {
        id: 'e_multi',
        source: { nodeId: SRC, portName: 'cases' },
        target: { nodeId: MULTI, portName: '__review_input__' },
      },
    ],
    outputs: [],
  } as unknown as WorkflowDefinition
}

async function world(harness: ProviderHarness): Promise<World> {
  const db = harness.db
  state.db = db
  const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc686-'))
  homes.push(tmp)
  const appHome = join(tmp, 'home')
  const worktree = join(tmp, 'wt')
  mkdirSync(appHome, { recursive: true })
  mkdirSync(worktree, { recursive: true })
  const { users } = tablesOf(db)
  await db.insert(users).values(
    [OWNER, MEMBER, REVIEWER, STRANGER, ADMIN].map((userId, index) => ({
      id: userId,
      username: userId,
      displayName: userId,
      role: userId === ADMIN ? ('admin' as const) : ('user' as const),
      status: 'active' as const,
      createdAt: 100 + index,
      updatedAt: 100 + index,
    })),
  )
  await workflowFixture(db, {
    id: 'wf_main',
    name: 'rfc686 main',
    description: '',
    definition: JSON.stringify(definition()),
    version: 1,
    schemaVersion: 6,
  })
  return { db, appHome, worktree }
}

async function agent(
  world: World,
  id: string,
  options: { readonly sync: boolean; readonly outputs?: string; readonly frontmatter?: string },
) {
  await agentFixture(world.db, {
    id,
    name: id,
    description: '',
    outputs: options.outputs ?? JSON.stringify(['doc', 'notes', 'spec']),
    permission: '{}',
    skills: '[]',
    frontmatterExtra:
      options.frontmatter ??
      JSON.stringify({ outputKinds: { doc: 'path<md>', notes: 'path<md>', spec: 'markdown' } }),
    bodyMd: '',
    // The column defaults to true: an opted-out agent says so.
    syncOutputsOnIterate: options.sync,
  })
}

async function task(
  world: World,
  id: string,
  options: {
    readonly status?: 'running' | 'awaiting_review' | 'done' | 'failed' | 'canceled'
    readonly workflowId?: string
    readonly snapshot?: string
    readonly member?: boolean
  } = {},
) {
  await taskFixture(world.db, {
    id,
    name: `task ${id}`,
    workflowId: options.workflowId ?? 'wf_main',
    workflowSnapshot: options.snapshot ?? JSON.stringify(definition()),
    repoPath: world.worktree,
    worktreePath: world.worktree,
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status: options.status ?? 'awaiting_review',
    inputs: '{}',
    startedAt: 200,
    ownerUserId: OWNER,
    executionLineageId: id,
    lineageSlotPathJson: encodeLineageSlotPath([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: id, workflowRevision: null },
    ]),
  })
  const { taskCollaborators } = tablesOf(world.db)
  await world.db.insert(taskCollaborators).values([
    { taskId: id, userId: OWNER, role: 'owner', addedBy: OWNER, addedAt: 300 },
    ...(options.member === false
      ? []
      : [
          {
            taskId: id,
            userId: MEMBER,
            role: 'collaborator' as const,
            addedBy: OWNER,
            addedAt: 301,
          },
        ]),
  ])
}

async function run(
  world: World,
  id: string,
  taskId: string,
  nodeId: string,
  options: {
    readonly status?: 'awaiting_review' | 'done' | 'pending'
    readonly reviewIteration?: number
  } = {},
) {
  await nodeRunFixture(world.db, {
    id,
    taskId,
    nodeId,
    status: options.status ?? 'awaiting_review',
    retryIndex: 0,
    iteration: 0,
    reviewIteration: options.reviewIteration ?? 0,
    startedAt: 400,
  })
}

interface DocSpec {
  readonly id: string
  readonly taskId: string
  readonly run: string
  readonly node?: string
  readonly source?: string
  readonly port?: string
  readonly versionIndex?: number
  readonly reviewIteration?: number
  readonly decision?: 'pending' | 'approved' | 'rejected' | 'iterated' | 'superseded'
  readonly decisionReason?: string | null
  readonly decidedAt?: number | null
  readonly decidedBy?: string | null
  readonly itemIndex?: number | null
  readonly itemPath?: string | null
  readonly roundGeneration?: number | null
  readonly selection?: 'unselected' | 'accepted' | 'not_accepted' | null
  readonly selectionStale?: boolean | null
  readonly sourceFilePath?: string | null
  readonly commentsJson?: string
  readonly createdAt: number
  /** The committed body; null = a body file that is not there (pruned). */
  readonly body?: string | null
}
async function doc(world: World, spec: DocSpec) {
  const bodyPath = `runs/${spec.taskId}/review/${spec.node ?? REV}/${spec.id}.md`
  const body = spec.body === undefined ? `# ${spec.id}\n\n${BODY}` : spec.body
  if (body !== null) {
    const abs = join(world.appHome, bodyPath)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, body, 'utf8')
  }
  const { docVersions } = tablesOf(world.db)
  const facts =
    body === null
      ? undefined
      : {
          sha256: sha256Hex(Buffer.from(body)),
          size: Buffer.byteLength(body),
          mediaType: 'text/markdown',
        }
  await insertOne(world.db, docVersions, {
    id: spec.id,
    taskId: spec.taskId,
    reviewNodeId: spec.node ?? REV,
    reviewNodeRunId: spec.run,
    sourceNodeId: spec.source ?? SRC,
    sourcePortName: spec.port ?? 'doc',
    versionIndex: spec.versionIndex ?? 1,
    reviewIteration: spec.reviewIteration ?? 0,
    ...contentModule.contentRowColumns(
      legacyContentRef('review-body-path', 'local-file', bodyPath, facts),
    ),
    commentsJson: spec.commentsJson ?? '[]',
    decision: spec.decision ?? 'pending',
    decisionReason: spec.decisionReason ?? null,
    promptSnapshot: null,
    sourceFilePath: spec.sourceFilePath ?? null,
    itemIndex: spec.itemIndex ?? null,
    selection:
      spec.selection ??
      (spec.itemIndex === undefined || spec.itemIndex === null ? null : 'unselected'),
    itemPath: spec.itemPath ?? null,
    selectionStale:
      spec.selectionStale ??
      (spec.itemIndex === undefined || spec.itemIndex === null ? null : false),
    roundGeneration: spec.roundGeneration ?? null,
    decidedAt: spec.decidedAt ?? null,
    decidedBy: spec.decidedBy ?? null,
    createdAt: spec.createdAt,
  })
}
async function comment(
  world: World,
  spec: {
    readonly id: string
    readonly docVersionId: string
    readonly taskId: string
    readonly paragraphIdx: number
    readonly offsetStart: number
    readonly text: string
    readonly author?: string
    readonly createdAt: number
  },
) {
  const { reviewComments } = tablesOf(world.db)
  await databaseSessionFor(world.db).transaction(async (tx) => {
    await insertOne(tx, reviewComments, {
      id: spec.id,
      docVersionId: spec.docVersionId,
      anchorSectionPath: 'Plan',
      anchorParagraphIdx: spec.paragraphIdx,
      anchorOffsetStart: spec.offsetStart,
      anchorOffsetEnd: spec.offsetStart + 4,
      selectedText: 'Plan',
      contextBefore: '',
      contextAfter: '',
      occurrenceIndex: 0,
      ...(await ORIGINAL.columns(
        tx,
        'review-comment',
        spec.id,
        Buffer.from(spec.text),
        spec.taskId,
      )),
      author: spec.author ?? MEMBER,
      authorRole: 'user',
      createdAt: spec.createdAt,
    })
  })
}
function archived(
  docVersionId: string,
  entries: readonly {
    readonly id: string
    readonly paragraphIdx: number
    readonly offsetStart: number
  }[],
) {
  return JSON.stringify(
    entries.map((entry, index) => ({
      id: entry.id,
      docVersionId,
      anchor: {
        sectionPath: 'Plan',
        paragraphIdx: entry.paragraphIdx,
        offsetStart: entry.offsetStart,
        offsetEnd: entry.offsetStart + 4,
        selectedText: 'Plan',
        contextBefore: '',
        contextAfter: '',
        occurrenceIndex: 0,
      },
      commentText: `archived ${entry.id}`,
      author: MEMBER,
      authorRole: 'user',
      createdAt: 900 + index,
    })),
  )
}
const anchorAt = (paragraphIdx: number, offsetStart: number, selectedText = 'Plan') => ({
  sectionPath: 'Plan',
  paragraphIdx,
  offsetStart,
  offsetEnd: offsetStart + selectedText.length,
  selectedText,
  contextBefore: '',
  contextAfter: '',
  occurrenceIndex: 0,
})
const ownerAuthority = { actorUserId: OWNER, role: 'owner' as const }
const memberAuthority = { actorUserId: MEMBER, role: 'user' as const }
const strangerAuthority = { actorUserId: STRANGER, role: 'user' as const }
const reviewerAuthority = { actorUserId: REVIEWER, role: 'reviewer' as const }

// ---------------------------------------------------------------- scenarios
type Scenario = (harness: ProviderHarness) => Promise<void>
const scenarios = new Map<string, Scenario>()

/** A single-document review in its second round (v1 iterated, v2 pending) on task `t1`. */
async function singleDoc(
  world: World,
  options: {
    readonly taskStatus?: 'awaiting_review' | 'done' | 'failed' | 'canceled'
    readonly runStatus?: 'awaiting_review' | 'done'
  } = {},
) {
  await task(world, 't1', { status: options.taskStatus ?? 'awaiting_review' })
  await run(world, 'r1', 't1', REV, {
    status: options.runStatus ?? 'awaiting_review',
    reviewIteration: 1,
  })
  await doc(world, {
    id: 'dv_1a',
    taskId: 't1',
    run: 'r1',
    versionIndex: 1,
    decision: 'iterated',
    decisionReason: 'tighten the rollout',
    decidedAt: 1_050,
    decidedBy: OWNER,
    commentsJson: archived('dv_1a', [
      { id: 'ac_2', paragraphIdx: 3, offsetStart: 9 },
      { id: 'ac_1', paragraphIdx: 1, offsetStart: 4 },
      { id: 'ac_3', paragraphIdx: 1, offsetStart: 2 },
    ]),
    createdAt: 1_000,
  })
  await doc(world, {
    id: 'dv_1b',
    taskId: 't1',
    run: 'r1',
    versionIndex: 2,
    reviewIteration: 1,
    createdAt: 1_100,
  })
}
/** A multi-document review: generation 1 decided (iterated), generation 2 pending with three items, on task `t2`. */
async function multiDoc(world: World) {
  await task(world, 't2')
  await run(world, 'r2', 't2', MULTI, { reviewIteration: 1 })
  for (const item of [0, 1]) {
    await doc(world, {
      id: `dv_2g1_${item}`,
      taskId: 't2',
      run: 'r2',
      node: MULTI,
      port: 'cases',
      versionIndex: 1,
      decision: 'iterated',
      decisionReason: `**File**: cases/${item}.md\n\nredo ${item}`,
      decidedAt: 1_210,
      decidedBy: OWNER,
      itemIndex: item,
      itemPath: `cases/${item}.md`,
      roundGeneration: 1,
      selection: item === 0 ? 'accepted' : 'not_accepted',
      commentsJson:
        item === 1
          ? archived(`dv_2g1_${item}`, [{ id: 'ac_m', paragraphIdx: 0, offsetStart: 2 }])
          : '[]',
      createdAt: 1_200 + item,
      body: `# Case ${item} (round 1)\n\nsteps\n`,
    })
  }
  for (const item of [2, 0, 1]) {
    await doc(world, {
      id: `dv_2g2_${item}`,
      taskId: 't2',
      run: 'r2',
      node: MULTI,
      port: 'cases',
      versionIndex: 2,
      reviewIteration: 1,
      itemIndex: item,
      itemPath: `cases/${item}.md`,
      roundGeneration: 2,
      selection: item === 0 ? 'accepted' : 'unselected',
      selectionStale: item === 0,
      createdAt: 1_300 + item,
      body: item === 2 ? null : `# Case ${item}\n\nsteps for ${item}\n`,
    })
  }
}

scenarios.set('L01-list-each-status', async (harness) => {
  const w = await world(harness)
  await singleDoc(w)
  await multiDoc(w)
  await task(w, 't3', { status: 'done' })
  await run(w, 'r3', 't3', REV)
  await doc(w, { id: 'dv_3', taskId: 't3', run: 'r3', createdAt: 1_400 })
  await task(w, 't4', { status: 'failed' })
  await run(w, 'r4', 't4', REV)
  await doc(w, { id: 'dv_4', taskId: 't4', run: 'r4', createdAt: 1_500 })
  // A task whose authored workflow was deleted (the subject has no name: hidden from every list).
  await workflowFixture(w.db, {
    id: 'wf_gone',
    name: 'gone',
    description: '',
    definition: JSON.stringify(definition()),
    version: 1,
    schemaVersion: 6,
  })
  await task(w, 't5', { workflowId: 'wf_gone' })
  await run(w, 'r5', 't5', REV)
  await doc(w, { id: 'dv_5', taskId: 't5', run: 'r5', createdAt: 1_600 })
  const { workflows } = tablesOf(w.db)
  await w.db.delete(workflows).where(eq(workflows.id, 'wf_gone'))
  // Decided rounds of other review nodes (approved, rejected), and a run that is not awaiting.
  await run(w, 'r6', 't1', REV2, { status: 'done' })
  await doc(w, {
    id: 'dv_6',
    taskId: 't1',
    run: 'r6',
    node: REV2,
    port: 'notes',
    decision: 'approved',
    decidedAt: 1_710,
    decidedBy: OWNER,
    createdAt: 1_700,
  })
  await run(w, 'r7', 't2', REV, { status: 'done' })
  await doc(w, {
    id: 'dv_7',
    taskId: 't2',
    run: 'r7',
    decision: 'rejected',
    decisionReason: 'no',
    decidedAt: 1_810,
    decidedBy: OWNER,
    createdAt: 1_800,
  })
  await run(w, 'r8', 't4', REV2, { status: 'done' })
  await doc(w, { id: 'dv_8', taskId: 't4', run: 'r8', node: REV2, port: 'notes', createdAt: 1_900 })
  const ops = reviews(w)
  for (const filter of [
    { status: 'pending' as const },
    { status: 'all' as const },
    { status: 'approved' as const },
    { status: 'rejected' as const },
    { status: 'iterated' as const },
    {},
    { status: 'pending' as const, limit: 1 },
    { status: 'pending' as const, unbounded: true },
    { limit: 3 },
    { unbounded: true },
    { taskId: 't1' },
    { status: 'pending' as const, taskId: 't2' },
    { workflowId: 'wf_main', status: 'all' as const },
    { workflowId: 'wf_gone' },
  ])
    await call(harness, `list ${JSON.stringify(filter)}`, () => ops.list(filter))
})

scenarios.set('L02-list-ties', async (harness) => {
  const w = await world(harness)
  await task(w, 't1')
  await task(w, 't2')
  await run(w, 'r1', 't1', REV)
  await run(w, 'r2', 't2', REV)
  await run(w, 'r3', 't2', REV2)
  // Tied created_at across runs (newest-first order of the list) and, in r1, two pending rows at one version index on one
  // port (the representative the list keeps is the first one read): seeded in insertion order, recorded per engine.
  await doc(w, { id: 'dv_t1', taskId: 't1', run: 'r1', versionIndex: 2, createdAt: 2_000 })
  await doc(w, { id: 'dv_t2', taskId: 't1', run: 'r1', versionIndex: 2, createdAt: 2_000 })
  await doc(w, { id: 'dv_t3', taskId: 't2', run: 'r2', createdAt: 2_000 })
  await doc(w, {
    id: 'dv_t4',
    taskId: 't2',
    run: 'r3',
    node: REV2,
    port: 'notes',
    createdAt: 2_000,
  })
  const ops = reviews(w)
  await call(harness, 'list pending (ties)', () => ops.list({ status: 'pending' }))
  await call(harness, 'list all (ties)', () => ops.list({ status: 'all' }))
  await call(harness, 'list limit 2 (ties)', () => ops.list({ limit: 2 }))
  await call(harness, 'detail r1 (representative tie)', () =>
    ops.detail({ appHome: w.appHome, nodeRunId: 'r1' }),
  )
})

scenarios.set('L03-list-empty-and-badges', async (harness) => {
  const w = await world(harness)
  const ops = reviews(w)
  await call(harness, 'list empty', () => ops.list({ status: 'all' }))
  await call(harness, 'list pending empty', () => ops.list({ status: 'pending' }))
  await call(harness, 'badge empty (admin)', () => ops.countPending(actor(ADMIN, 'admin')))
  await singleDoc(w)
  await multiDoc(w)
  await task(w, 't3', { status: 'done' })
  await run(w, 'r3', 't3', REV)
  await doc(w, { id: 'dv_3', taskId: 't3', run: 'r3', createdAt: 1_400 })
  await task(w, 't6', { member: false })
  await run(w, 'r6', 't6', REV)
  await doc(w, { id: 'dv_6', taskId: 't6', run: 'r6', createdAt: 1_600 })
  const { reviewNodeReviewers } = tablesOf(w.db)
  await insertOne(w.db, reviewNodeReviewers, {
    taskId: 't6',
    reviewNodeId: REV,
    reviewerUserId: REVIEWER,
    assignedByUserId: OWNER,
    assignedAt: 500,
  })
  for (const [who, role] of [
    [ADMIN, 'admin'],
    [OWNER, 'user'],
    [MEMBER, 'user'],
    [REVIEWER, 'user'],
    [STRANGER, 'user'],
  ] as const)
    await call(harness, `badge ${who}`, () => ops.countPending(actor(who, role)))
})

scenarios.set('D01-detail-single-and-versions', async (harness) => {
  const w = await world(harness)
  await singleDoc(w)
  // Live comments on the pending version: two tied on their anchor (insertion order kept per engine), one over the inline
  // limit (its text read back from the content tables), one by the owner.
  await comment(w, {
    id: 'lc_3',
    docVersionId: 'dv_1b',
    taskId: 't1',
    paragraphIdx: 2,
    offsetStart: 0,
    text: 'third',
    createdAt: 1_130,
  })
  await comment(w, {
    id: 'lc_1',
    docVersionId: 'dv_1b',
    taskId: 't1',
    paragraphIdx: 1,
    offsetStart: 0,
    text: 'first tie',
    createdAt: 1_110,
  })
  await comment(w, {
    id: 'lc_2',
    docVersionId: 'dv_1b',
    taskId: 't1',
    paragraphIdx: 1,
    offsetStart: 0,
    text: 'second tie',
    createdAt: 1_120,
  })
  await comment(w, {
    id: 'lc_big',
    docVersionId: 'dv_1b',
    taskId: 't1',
    paragraphIdx: 4,
    offsetStart: 1,
    text: BIG,
    author: OWNER,
    createdAt: 1_140,
  })
  await comment(w, {
    id: 'lc_big2',
    docVersionId: 'dv_1b',
    taskId: 't1',
    paragraphIdx: 5,
    offsetStart: 1,
    text: `${BIG}2`,
    createdAt: 1_150,
  })
  await task(w, 't9')
  await run(w, 'r9', 't9', REV)
  await doc(w, { id: 'dv_9', taskId: 't9', run: 'r9', createdAt: 1_900 })
  const ops = reviews(w)
  await call(harness, 'detail r1', () => ops.detail({ appHome: w.appHome, nodeRunId: 'r1' }))
  await call(harness, 'versions r1', () => ops.listVersions('r1'))
  await call(harness, 'version detail v1 (archived)', () =>
    ops.versionDetail({ appHome: w.appHome, nodeRunId: 'r1', versionId: 'dv_1a' }),
  )
  await call(harness, 'version detail v2 (live)', () =>
    ops.versionDetail({ appHome: w.appHome, nodeRunId: 'r1', versionId: 'dv_1b' }),
  )
  await call(harness, 'version detail of another review', () =>
    ops.versionDetail({ appHome: w.appHome, nodeRunId: 'r1', versionId: 'dv_9' }),
  )
  await call(harness, 'version detail unknown', () =>
    ops.versionDetail({ appHome: w.appHome, nodeRunId: 'r1', versionId: 'dv_nope' }),
  )
  await call(harness, 'rounds of a single-document review', () =>
    ops.listRounds({ appHome: w.appHome, nodeRunId: 'r1' }),
  )
  const given = reviews(w, { reader: 'given' })
  await call(harness, 'detail r1 (given reader)', () =>
    given.detail({ appHome: w.appHome, nodeRunId: 'r1' }),
  )
  await call(harness, 'version detail v2 (given reader)', () =>
    given.versionDetail({ appHome: w.appHome, nodeRunId: 'r1', versionId: 'dv_1b' }),
  )
})

scenarios.set('D02-detail-missing-bodies', async (harness) => {
  const w = await world(harness)
  await task(w, 't1')
  await run(w, 'r1', 't1', REV)
  await doc(w, { id: 'dv_m', taskId: 't1', run: 'r1', createdAt: 1_000, body: null })
  await multiDoc(w)
  const ops = reviews(w)
  await call(harness, 'detail with a pruned body', () =>
    ops.detail({ appHome: w.appHome, nodeRunId: 'r1' }),
  )
  await call(harness, 'version detail with a pruned body', () =>
    ops.versionDetail({ appHome: w.appHome, nodeRunId: 'r1', versionId: 'dv_m' }),
  )
  await call(harness, 'multi detail with a pruned member', () =>
    ops.detail({ appHome: w.appHome, nodeRunId: 'r2' }),
  )
  await call(harness, 'add comment on a pruned body', () =>
    ops.addComment({
      appHome: w.appHome,
      nodeRunId: 'r1',
      commentText: 'cannot anchor',
      author: MEMBER,
      authorRole: 'user',
      anchorRequest: {},
    }),
  )
})

scenarios.set('D03-multi-detail-and-rounds', async (harness) => {
  const w = await world(harness)
  await multiDoc(w)
  await comment(w, {
    id: 'lc_m1',
    docVersionId: 'dv_2g2_1',
    taskId: 't2',
    paragraphIdx: 0,
    offsetStart: 1,
    text: 'on item 1',
    createdAt: 1_350,
  })
  await comment(w, {
    id: 'lc_m2',
    docVersionId: 'dv_2g2_1',
    taskId: 't2',
    paragraphIdx: 0,
    offsetStart: 0,
    text: 'also item 1',
    createdAt: 1_360,
  })
  // A legacy round (no generation) whose members disagree on the decision: the rounds read logs the broken invariant.
  await task(w, 't3')
  await run(w, 'r3', 't3', MULTI, { status: 'done' })
  await doc(w, {
    id: 'dv_3a',
    taskId: 't3',
    run: 'r3',
    node: MULTI,
    port: 'cases',
    itemIndex: 0,
    itemPath: 'cases/a.md',
    decision: 'approved',
    decidedAt: 1_450,
    decidedBy: OWNER,
    createdAt: 1_400,
  })
  await doc(w, {
    id: 'dv_3b',
    taskId: 't3',
    run: 'r3',
    node: MULTI,
    port: 'cases',
    itemIndex: 1,
    itemPath: 'cases/b.md',
    decision: 'rejected',
    decidedAt: 1_451,
    decidedBy: OWNER,
    createdAt: 1_401,
    commentsJson: '{not json',
  })
  const ops = reviews(w)
  await call(harness, 'multi detail', () => ops.detail({ appHome: w.appHome, nodeRunId: 'r2' }))
  await call(harness, 'multi rounds', () => ops.listRounds({ appHome: w.appHome, nodeRunId: 'r2' }))
  await call(harness, 'multi versions', () => ops.listVersions('r2'))
  await call(harness, 'mixed legacy rounds', () =>
    ops.listRounds({ appHome: w.appHome, nodeRunId: 'r3' }),
  )
  await call(harness, 'mixed legacy detail (invalid archive)', () =>
    ops.detail({ appHome: w.appHome, nodeRunId: 'r3' }),
  )
  await call(harness, 'multi list', () => ops.list({ status: 'all' }))
})

scenarios.set('D04-detail-refusals-and-config', async (harness) => {
  const w = await world(harness)
  await task(w, 't1')
  await run(w, 'r1', 't1', REV)
  await run(w, 'r_empty', 't1', REV2)
  await doc(w, { id: 'dv_1', taskId: 't1', run: 'r1', createdAt: 1_000 })
  // return-decision on a blank-titled node (the summary falls back to the node id)
  await run(w, 'r2', 't1', REV2)
  await doc(w, { id: 'dv_2', taskId: 't1', run: 'r2', node: REV2, port: 'notes', createdAt: 1_100 })
  await workflowFixture(w.db, {
    id: 'wf_gone',
    name: 'gone',
    description: '',
    definition: JSON.stringify(definition()),
    version: 1,
    schemaVersion: 6,
  })
  await task(w, 't5', { workflowId: 'wf_gone' })
  await run(w, 'r5', 't5', REV)
  await doc(w, { id: 'dv_5', taskId: 't5', run: 'r5', createdAt: 1_500 })
  const { workflows } = tablesOf(w.db)
  await w.db.delete(workflows).where(eq(workflows.id, 'wf_gone'))
  await task(w, 't6', { snapshot: '{not json' })
  await run(w, 'r6', 't6', REV)
  await doc(w, { id: 'dv_6', taskId: 't6', run: 'r6', createdAt: 1_600 })
  const ops = reviews(w)
  await call(harness, 'detail with rerun configuration', () =>
    ops.detail({ appHome: w.appHome, nodeRunId: 'r1' }),
  )
  await call(harness, 'detail return-decision', () =>
    ops.detail({ appHome: w.appHome, nodeRunId: 'r2' }),
  )
  await call(harness, 'detail of a run with no documents', () =>
    ops.detail({ appHome: w.appHome, nodeRunId: 'r_empty' }),
  )
  await call(harness, 'detail of an unknown run', () =>
    ops.detail({ appHome: w.appHome, nodeRunId: 'r_nope' }),
  )
  await call(harness, 'detail of a deleted workflow', () =>
    ops.detail({ appHome: w.appHome, nodeRunId: 'r5' }),
  )
  await call(harness, 'detail with a corrupt snapshot', () =>
    ops.detail({ appHome: w.appHome, nodeRunId: 'r6' }),
  )
  await call(harness, 'versions of an unknown run', () => ops.listVersions('r_nope'))
  await call(harness, 'rounds of an unknown run', () =>
    ops.listRounds({ appHome: w.appHome, nodeRunId: 'r_nope' }),
  )
})

scenarios.set('D05-version-index-ties', async (harness) => {
  const w = await world(harness)
  await task(w, 't1')
  await run(w, 'r1', 't1', REV)
  // Two versions at one index (two source ports): `/versions`' DESC order and the detail's representative tie.
  await doc(w, {
    id: 'dv_p',
    taskId: 't1',
    run: 'r1',
    versionIndex: 2,
    port: 'doc',
    createdAt: 1_000,
  })
  await doc(w, {
    id: 'dv_q',
    taskId: 't1',
    run: 'r1',
    versionIndex: 2,
    port: 'notes',
    createdAt: 1_001,
  })
  await doc(w, {
    id: 'dv_o',
    taskId: 't1',
    run: 'r1',
    versionIndex: 1,
    port: 'doc',
    decision: 'iterated',
    decidedAt: 999,
    decidedBy: OWNER,
    createdAt: 900,
  })
  const ops = reviews(w)
  await call(harness, 'versions (index tie)', () => ops.listVersions('r1'))
  await call(harness, 'detail (index tie)', () =>
    ops.detail({ appHome: w.appHome, nodeRunId: 'r1' }),
  )
  await call(harness, 'list (two ports)', () => ops.list({ status: 'all' }))
})

scenarios.set('C01-add-comments', async (harness) => {
  const w = await world(harness)
  await singleDoc(w)
  const ops = reviews(w)
  const add = (label: string, request: Record<string, unknown>) =>
    call(harness, label, () =>
      ops.addComment({
        appHome: w.appHome,
        nodeRunId: 'r1',
        commentText: `comment: ${label}`,
        author: MEMBER,
        authorRole: 'user',
        ...request,
      } as Parameters<typeof ops.addComment>[0]),
    )
  await add('web anchor', { anchor: anchorAt(0, 2) })
  await add('quote', { anchorRequest: { quote: 'export job nightly' } })
  await add('section', { anchorRequest: { section: 'Rollout' } })
  await add('document level', { anchorRequest: {} })
  await add('ambiguous quote', { anchorRequest: { quote: 'e' } })
  await add('missing quote', { anchorRequest: { quote: 'not in the document' } })
  await add('both anchors', { anchor: anchorAt(0, 2), anchorRequest: {} })
  await add('no anchor', {})
  await add('named pending document', { docVersionId: 'dv_1b', anchorRequest: {} })
  await add('named decided document', { docVersionId: 'dv_1a', anchorRequest: {} })
  await call(harness, 'big comment', () =>
    ops.addComment({
      appHome: w.appHome,
      nodeRunId: 'r1',
      commentText: BIG,
      author: OWNER,
      authorRole: 'owner',
      anchorRequest: { quote: 'ship behind a flag' },
    }),
  )
  await call(harness, 'detail after the adds', () =>
    ops.detail({ appHome: w.appHome, nodeRunId: 'r1' }),
  )
  const given = reviews(w, { reader: 'given' })
  await call(harness, 'add with a given reader', () =>
    given.addComment({
      appHome: w.appHome,
      nodeRunId: 'r1',
      commentText: 'given',
      author: MEMBER,
      authorRole: 'user',
      anchorRequest: {},
    }),
  )
})

scenarios.set('C02-multi-comments-and-selection', async (harness) => {
  const w = await world(harness)
  await multiDoc(w)
  await singleDoc(w)
  const ops = reviews(w)
  await call(harness, 'add without naming the document', () =>
    ops.addComment({
      appHome: w.appHome,
      nodeRunId: 'r2',
      commentText: 'which one',
      author: MEMBER,
      authorRole: 'user',
      anchorRequest: {},
    }),
  )
  await call(harness, 'add on item 1', () =>
    ops.addComment({
      appHome: w.appHome,
      nodeRunId: 'r2',
      docVersionId: 'dv_2g2_1',
      commentText: 'item one',
      author: MEMBER,
      authorRole: 'user',
      anchorRequest: { quote: 'steps for 1' },
    }),
  )
  await call(harness, 'add on a decided item', () =>
    ops.addComment({
      appHome: w.appHome,
      nodeRunId: 'r2',
      docVersionId: 'dv_2g1_0',
      commentText: 'late',
      author: MEMBER,
      authorRole: 'user',
      anchorRequest: {},
    }),
  )
  await call(harness, 'add on a pruned item', () =>
    ops.addComment({
      appHome: w.appHome,
      nodeRunId: 'r2',
      docVersionId: 'dv_2g2_2',
      commentText: 'no body',
      author: MEMBER,
      authorRole: 'user',
      anchorRequest: {},
    }),
  )
  for (const [label, request] of [
    ['accept item 0', { nodeRunId: 'r2', docVersionId: 'dv_2g2_0', selection: 'accepted' }],
    ['reject item 2', { nodeRunId: 'r2', docVersionId: 'dv_2g2_2', selection: 'not_accepted' }],
    ['accept item 1', { nodeRunId: 'r2', docVersionId: 'dv_2g2_1', selection: 'accepted' }],
    ['select a decided item', { nodeRunId: 'r2', docVersionId: 'dv_2g1_1', selection: 'accepted' }],
    ['select a single document', { nodeRunId: 'r1', docVersionId: 'dv_1b', selection: 'accepted' }],
    ['select another review', { nodeRunId: 'r2', docVersionId: 'dv_1b', selection: 'accepted' }],
    [
      'select an unknown document',
      { nodeRunId: 'r2', docVersionId: 'dv_nope', selection: 'accepted' },
    ],
    [
      'select on an unknown run',
      { nodeRunId: 'r_nope', docVersionId: 'dv_2g2_0', selection: 'accepted' },
    ],
  ] as const)
    await call(harness, label, () => ops.setSelection(request))
  await call(harness, 'multi detail after the selections', () =>
    ops.detail({ appHome: w.appHome, nodeRunId: 'r2' }),
  )
})

scenarios.set('C03-writability', async (harness) => {
  const w = await world(harness)
  await task(w, 'td', { status: 'done' })
  await task(w, 'tc', { status: 'canceled' })
  await task(w, 'tf', { status: 'failed' })
  await task(w, 'ta')
  for (const [runId, taskId, status] of [
    ['rd', 'td', 'awaiting_review'],
    ['rc', 'tc', 'awaiting_review'],
    ['rf', 'tf', 'awaiting_review'],
    ['rn', 'ta', 'done'],
    ['re', 'ta', 'awaiting_review'],
  ] as const)
    await run(w, runId, taskId, REV, { status })
  for (const [runId, taskId] of [
    ['rd', 'td'],
    ['rc', 'tc'],
    ['rf', 'tf'],
    ['rn', 'ta'],
  ] as const)
    await doc(w, { id: `dv_${runId}`, taskId, run: runId, createdAt: 1_000 })
  // `re` is awaiting with only a decided document (no pending one).
  await doc(w, {
    id: 'dv_re',
    taskId: 'ta',
    run: 're',
    decision: 'iterated',
    decidedAt: 1_010,
    decidedBy: OWNER,
    createdAt: 1_000,
  })
  await comment(w, {
    id: 'lc_rd',
    docVersionId: 'dv_rd',
    taskId: 'td',
    paragraphIdx: 0,
    offsetStart: 0,
    text: 'on a done task',
    createdAt: 1_020,
  })
  await comment(w, {
    id: 'lc_rf',
    docVersionId: 'dv_rf',
    taskId: 'tf',
    paragraphIdx: 0,
    offsetStart: 0,
    text: 'on a failed task',
    createdAt: 1_021,
  })
  const ops = reviews(w)
  for (const runId of ['rd', 'rc', 'rf', 'rn', 're', 'r_nope'])
    await call(harness, `add on ${runId}`, () =>
      ops.addComment({
        appHome: w.appHome,
        nodeRunId: runId,
        commentText: `on ${runId}`,
        author: MEMBER,
        authorRole: 'user',
        anchorRequest: {},
      }),
    )
  await call(harness, 'edit on a done task', () =>
    ops.updateComment({
      nodeRunId: 'rd',
      commentId: 'lc_rd',
      commentText: 'x',
      authority: ownerAuthority,
    }),
  )
  await call(harness, 'delete on a done task', () =>
    ops.deleteComment({ nodeRunId: 'rd', commentId: 'lc_rd', authority: ownerAuthority }),
  )
  await call(harness, 'edit on a failed task', () =>
    ops.updateComment({
      nodeRunId: 'rf',
      commentId: 'lc_rf',
      commentText: 'still writable',
      authority: memberAuthority,
    }),
  )
  await call(harness, 'select on a run that is not awaiting', () =>
    ops.setSelection({ nodeRunId: 'rn', docVersionId: 'dv_rn', selection: 'accepted' }),
  )
  await call(harness, 'edit on an unknown run', () =>
    ops.updateComment({
      nodeRunId: 'r_nope',
      commentId: 'lc_rf',
      commentText: 'x',
      authority: ownerAuthority,
    }),
  )
})

scenarios.set('E01-edit-comments', async (harness) => {
  const w = await world(harness)
  await singleDoc(w)
  await multiDoc(w)
  await comment(w, {
    id: 'lc_m',
    docVersionId: 'dv_1b',
    taskId: 't1',
    paragraphIdx: 0,
    offsetStart: 0,
    text: 'by the member',
    createdAt: 1_110,
  })
  await comment(w, {
    id: 'lc_l',
    docVersionId: 'dv_1b',
    taskId: 't1',
    paragraphIdx: 1,
    offsetStart: 0,
    text: 'by local',
    author: 'local',
    createdAt: 1_111,
  })
  await comment(w, {
    id: 'lc_b',
    docVersionId: 'dv_1b',
    taskId: 't1',
    paragraphIdx: 2,
    offsetStart: 0,
    text: BIG,
    createdAt: 1_112,
  })
  await comment(w, {
    id: 'lc_x',
    docVersionId: 'dv_2g2_0',
    taskId: 't2',
    paragraphIdx: 0,
    offsetStart: 0,
    text: 'on another review',
    createdAt: 1_113,
  })
  // A comment left on the decided round of r1 (a live row on a decided document: immutable).
  await comment(w, {
    id: 'lc_d',
    docVersionId: 'dv_1a',
    taskId: 't1',
    paragraphIdx: 0,
    offsetStart: 0,
    text: 'on the decided round',
    createdAt: 1_114,
  })
  const ops = reviews(w)
  const edit = (
    label: string,
    commentId: string,
    text: string,
    authority:
      | typeof ownerAuthority
      | typeof memberAuthority
      | typeof reviewerAuthority
      | Readonly<{ actorUserId: string; role: 'user'; resourceAclBypass: true }>,
  ) =>
    call(harness, label, () =>
      ops.updateComment({ nodeRunId: 'r1', commentId, commentText: text, authority }),
    )
  await edit('the author edits', 'lc_m', 'by the member, edited', memberAuthority)
  await edit('a stranger edits', 'lc_m', 'hijack', strangerAuthority)
  await edit('the owner edits a local comment', 'lc_l', 'owner rewrote', ownerAuthority)
  await edit('a bypass edits', 'lc_l', 'bypass rewrote', {
    actorUserId: STRANGER,
    role: 'user',
    resourceAclBypass: true,
  })
  await edit('the member edits a local comment', 'lc_l', 'no', memberAuthority)
  await edit('a reviewer edits their own (not author)', 'lc_m', 'reviewer', reviewerAuthority)
  await edit('unknown comment', 'lc_nope', 'x', ownerAuthority)
  await edit('a comment of another review', 'lc_x', 'x', ownerAuthority)
  await edit('a comment on a decided round', 'lc_d', 'x', ownerAuthority)
  await edit('a big text', 'lc_m', BIG, memberAuthority)
  await edit('a big comment made small', 'lc_b', 'small again', memberAuthority)
  await call(harness, 'detail after the edits', () =>
    ops.detail({ appHome: w.appHome, nodeRunId: 'r1' }),
  )
})

scenarios.set('X01-delete-comments', async (harness) => {
  const w = await world(harness)
  await singleDoc(w)
  await multiDoc(w)
  await comment(w, {
    id: 'lc_m',
    docVersionId: 'dv_1b',
    taskId: 't1',
    paragraphIdx: 0,
    offsetStart: 0,
    text: 'by the member',
    createdAt: 1_110,
  })
  await comment(w, {
    id: 'lc_r',
    docVersionId: 'dv_1b',
    taskId: 't1',
    paragraphIdx: 1,
    offsetStart: 0,
    text: 'by the reviewer',
    author: REVIEWER,
    createdAt: 1_111,
  })
  await comment(w, {
    id: 'lc_b',
    docVersionId: 'dv_1b',
    taskId: 't1',
    paragraphIdx: 2,
    offsetStart: 0,
    text: BIG,
    createdAt: 1_112,
  })
  await comment(w, {
    id: 'lc_x',
    docVersionId: 'dv_2g2_0',
    taskId: 't2',
    paragraphIdx: 0,
    offsetStart: 0,
    text: 'on another review',
    createdAt: 1_113,
  })
  await comment(w, {
    id: 'lc_d',
    docVersionId: 'dv_1a',
    taskId: 't1',
    paragraphIdx: 0,
    offsetStart: 0,
    text: 'on the decided round',
    createdAt: 1_114,
  })
  const ops = reviews(w)
  const remove = (
    label: string,
    commentId: string,
    authority: Parameters<typeof ops.deleteComment>[0]['authority'],
  ) => call(harness, label, () => ops.deleteComment({ nodeRunId: 'r1', commentId, authority }))
  await remove('a reviewer deletes their own', 'lc_r', reviewerAuthority)
  await remove('a reviewer with bypass deletes', 'lc_r', {
    ...reviewerAuthority,
    resourceAclBypass: true,
  })
  await remove('a stranger deletes', 'lc_m', strangerAuthority)
  await remove('unknown comment', 'lc_nope', ownerAuthority)
  await remove('a comment of another review', 'lc_x', ownerAuthority)
  await remove('a comment on a decided round', 'lc_d', ownerAuthority)
  await remove('the author deletes', 'lc_m', memberAuthority)
  await remove('the owner deletes a big comment', 'lc_b', ownerAuthority)
  await remove('a deleted comment again', 'lc_m', memberAuthority)
  await call(harness, 'detail after the deletes', () =>
    ops.detail({ appHome: w.appHome, nodeRunId: 'r1' }),
  )
})

scenarios.set('X02-races-under-the-lock', async (harness) => {
  const w = await world(harness)
  await singleDoc(w)
  await comment(w, {
    id: 'lc_e',
    docVersionId: 'dv_1b',
    taskId: 't1',
    paragraphIdx: 0,
    offsetStart: 0,
    text: 'to be edited',
    createdAt: 1_110,
  })
  await comment(w, {
    id: 'lc_d',
    docVersionId: 'dv_1b',
    taskId: 't1',
    paragraphIdx: 1,
    offsetStart: 0,
    text: 'to be deleted',
    createdAt: 1_111,
  })
  const ops = reviews(w)
  const { reviewComments, nodeRuns } = tablesOf(w.db)
  // The comment vanishes after the root-handle reads, when the transaction takes the task lock: the 404 is thrown inside
  // the transaction (a rollback, not a commit).
  state.taskLockHook = async () => {
    await w.db.delete(reviewComments).where(eq(reviewComments.id, 'lc_e'))
  }
  await call(harness, 'edit: the comment vanishes in the transaction', () =>
    ops.updateComment({
      nodeRunId: 'r1',
      commentId: 'lc_e',
      commentText: 'x',
      authority: ownerAuthority,
    }),
  )
  state.taskLockHook = async () => {
    await w.db.delete(reviewComments).where(eq(reviewComments.id, 'lc_d'))
  }
  await call(harness, 'delete: the comment vanishes in the transaction', () =>
    ops.deleteComment({ nodeRunId: 'r1', commentId: 'lc_d', authority: ownerAuthority }),
  )
  // The run vanishes under the node lock: the writability check's own 404.
  state.lockEnterHook = async () => {
    await w.db.delete(nodeRuns).where(eq(nodeRuns.id, 'r1'))
  }
  await call(harness, 'add: the run vanishes under the lock', () =>
    ops.addComment({
      appHome: w.appHome,
      nodeRunId: 'r1',
      commentText: 'x',
      author: MEMBER,
      authorRole: 'user',
      anchorRequest: {},
    }),
  )
})

scenarios.set('P01-prompt-context', async (harness) => {
  const w = await world(harness)
  await agent(w, 'ag_sync', { sync: true })
  await agent(w, 'ag_plain', { sync: false })
  await agent(w, 'ag_badout', { sync: true, outputs: 'not json' })
  await agent(w, 'ag_badfm', { sync: true, frontmatter: 'not json' })
  const seeded = async (
    taskId: string,
    snapshot: string,
    docs: readonly Omit<DocSpec, 'taskId' | 'run'>[],
  ) => {
    await task(w, taskId, { snapshot, status: 'running' })
    await run(w, `${taskId}_r`, taskId, REV, { status: 'done' })
    for (const spec of docs) await doc(w, { ...spec, taskId, run: `${taskId}_r` })
  }
  const def = (agentId?: string, template?: string) =>
    JSON.stringify(
      definition({
        ...(agentId === undefined ? {} : { agentId }),
        ...(template === undefined ? {} : { template }),
      }),
    )
  await seeded('p_none', def('ag_sync'), [{ id: 'p_none_1', createdAt: 1_000 }])
  await seeded('p_appr', def('ag_sync'), [
    { id: 'p_appr_1', decision: 'approved', decidedAt: 1_010, decidedBy: OWNER, createdAt: 1_000 },
  ])
  await seeded('p_rej', def('ag_sync'), [
    {
      id: 'p_rej_1',
      decision: 'rejected',
      decisionReason: 'start over',
      decidedAt: 1_010,
      decidedBy: OWNER,
      createdAt: 1_000,
    },
    {
      id: 'p_rej_0',
      decision: 'iterated',
      decisionReason: 'older',
      decidedAt: 1_005,
      decidedBy: OWNER,
      createdAt: 999,
    },
  ])
  const iterated = (id: string, extra: Partial<DocSpec> = {}) => ({
    id,
    decision: 'iterated' as const,
    decisionReason: `**Comments** for ${id}`,
    decidedAt: 1_010,
    decidedBy: OWNER,
    createdAt: 1_000,
    ...extra,
  })
  // Sibling ports: `notes` (a path) and `spec` (inline markdown, skipped); the iterated port is `doc`.
  const siblings = [
    {
      id: 'notes_1',
      port: 'notes',
      node: REV2,
      reviewIteration: 0,
      sourceFilePath: 'docs/notes-old.md',
      decision: 'approved' as const,
      decidedAt: 990,
      decidedBy: OWNER,
      createdAt: 980,
    },
    {
      id: 'notes_2',
      port: 'notes',
      node: REV2,
      reviewIteration: 1,
      sourceFilePath: 'docs/notes.md',
      decision: 'approved' as const,
      decidedAt: 995,
      decidedBy: OWNER,
      createdAt: 985,
    },
  ]
  await seeded('p_sync', def('ag_sync', 'Fix: {{comments}}'), [
    iterated('p_sync_1', { sourceFilePath: 'docs/plan.md' }),
    ...siblings.map((s) => ({ ...s, id: `p_sync_${s.id}` })),
  ])
  await seeded('p_plain', def('ag_plain'), [
    iterated('p_plain_1'),
    ...siblings.map((s) => ({ ...s, id: `p_plain_${s.id}` })),
  ])
  await seeded('p_noagent', def(), [iterated('p_noagent_1')])
  await seeded('p_missing', def('ag_absent'), [iterated('p_missing_1')])
  await seeded('p_badout', def('ag_badout'), [iterated('p_badout_1')])
  await seeded('p_badfm', def('ag_badfm'), [
    iterated('p_badfm_1'),
    ...siblings.map((s) => ({ ...s, id: `p_badfm_${s.id}` })),
  ])
  await seeded('p_nosib', def('ag_sync'), [iterated('p_nosib_1')])
  // A newer system-decided cascade row must not win over the user's iterate.
  await seeded('p_sys', def('ag_sync'), [
    iterated('p_sys_1'),
    {
      id: 'p_sys_2',
      decision: 'rejected',
      decisionReason: 'invalidated by sibling reject (RFC-005 A2)',
      decidedAt: 1_020,
      decidedBy: 'system',
      createdAt: 1_001,
    },
  ])
  // A multi-document iterate: every user-iterated item of the round, item index ascending (NULLs first).
  await seeded('p_multi', def('ag_sync'), [
    iterated('p_multi_2', {
      itemIndex: 2,
      itemPath: 'cases/2.md',
      roundGeneration: 1,
      decidedAt: 1_030,
      decisionReason: '**File**: cases/2.md\n\nfix 2',
    }),
    iterated('p_multi_0', {
      itemIndex: 0,
      itemPath: 'cases/0.md',
      roundGeneration: 1,
      decidedAt: 1_010,
      decisionReason: '**File**: cases/0.md\n\nfix 0',
    }),
    iterated('p_multi_1', {
      itemIndex: 1,
      itemPath: 'cases/1.md',
      roundGeneration: 1,
      decidedAt: 1_020,
      decisionReason: '   ',
    }),
    {
      id: 'p_multi_s',
      decision: 'iterated',
      decisionReason: 'system',
      itemIndex: 3,
      itemPath: 'cases/3.md',
      roundGeneration: 1,
      decidedAt: 1_005,
      decidedBy: 'system',
      createdAt: 1_000,
    },
  ])
  // Two sibling documents of one review iteration: the newer one wins on its creation time (no tie in the full order).
  await seeded('p_tie', def('ag_sync'), [
    iterated('p_tie_1'),
    {
      id: 'p_tie_old',
      port: 'notes',
      node: REV2,
      reviewIteration: 2,
      sourceFilePath: 'docs/notes-a.md',
      decision: 'approved',
      decidedAt: 996,
      decidedBy: OWNER,
      createdAt: 970,
    },
    {
      id: 'p_tie_new',
      port: 'notes',
      node: REV2,
      reviewIteration: 2,
      sourceFilePath: 'docs/notes-b.md',
      decision: 'approved',
      decidedAt: 997,
      decidedBy: OWNER,
      createdAt: 975,
    },
  ])
  await seeded('p_badsnap', '{not json', [iterated('p_badsnap_1')])
  await seeded('p_tmpl', def('ag_plain', '   '), [iterated('p_tmpl_1')])
  const ctx = mechanics(w)
  for (const taskId of [
    'p_none',
    'p_appr',
    'p_rej',
    'p_sync',
    'p_plain',
    'p_noagent',
    'p_missing',
    'p_badout',
    'p_badfm',
    'p_nosib',
    'p_sys',
    'p_multi',
    'p_tie',
    'p_badsnap',
    'p_tmpl',
    'p_unknown',
  ])
    await call(harness, `prompt context ${taskId}`, () =>
      ctx.buildReviewPromptContext({
        appHome: w.appHome,
        upstreamNodeId: SRC,
        taskId,
        iteration: 0,
      }),
    )
  await call(harness, 'prompt context of another upstream', () =>
    ctx.buildReviewPromptContext({
      appHome: w.appHome,
      upstreamNodeId: 'other',
      taskId: 'p_sync',
      iteration: 3,
    }),
  )
})

export const REVIEW_ROUTE_GOLDEN_SCENARIOS = [...scenarios.keys()]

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
export async function recordReviewRouteGolden(
  harness: ProviderHarness,
  name: string,
): Promise<readonly ReviewRouteGoldenCall[]> {
  calls = []
  full = []
  lockSeq = 0
  await freezePlannerStatistics(harness)
  state.db = harness.db
  const detachCollaboration = attachCollaborationFactChanges(harness.db, {
    changed: (change) => ev('sink.collaboration', change),
  })
  try {
    await scenarios.get(name)!(harness)
  } finally {
    detachCollaboration()
    state.taskLockHook = null
    state.lockEnterHook = null
  }
  return calls
}

/** The full normalized records of the last recorded scenario (diagnostics and the gate's deep comparison). */
export function lastReviewRouteFullRecords(): readonly ReviewRouteFullRecord[] {
  return full
}
