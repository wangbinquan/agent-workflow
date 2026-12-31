// RFC-685 (RFC-294 S15 batch 6a) — the review decision's dual-engine goldens: one world per scenario, driven through the
// entry points whose signatures RFC-685 keeps — the decision command port the bootstrap wires
// (`createReviewDecisionCommand(...).submit`, the convergence point of the HTTP route and the MCP tool) and HEAD's
// `submitReviewDecision(args)` signature the suites call (`./reviewUseCases`). Recorded at HEAD 84fe72f50 (before the
// decision moved to application; the recording run reached HEAD's `review.ts` export through a one-off `./reviewUseCases`
// shim that is not in the repository) into `tests/fixtures/rfc685-review-decision-goldens.json` and replayed on the moved
// code. Re-recorded once, on 2026-12-30: a node that a review sends back runs again in the round of the loop where it ran
// last, not in the one with the review's own number (RFC-751). So every decision that makes nodes run again (I01 to I03, R01,
// R02, R04 to R06, C09, C10, O01) reads the places of the task's runs once more, and the runs of such a node in all rounds.
// The unhashed recordings of both engines, before and after, differ in nothing else: outcomes and rows are as they were.
//
// Per call it keeps the outcome (the response's hash, or the error's class, code, category, message and details), every
// side event in order — the node-keyed lock (lookup, enter, exit, missing), task-execution's participant calls (with the
// handle they were given: root or transaction), the decision journal's calls, the content store calls (comment text,
// comment content columns, content release), the acting member checks, the upstream agent profile, the workspace
// rollback scope and the snapshot inspector, the body readers (construction with or without the content store, the
// reads), the commit barrier, the after-commit publication, the collaboration and task fact signals and their sinks,
// clock draws (`Date.now`, except the PostgreSQL runtime's own connection bookkeeping) and id draws (`ulid`) made by
// backend source — each with the number of statements dispatched
// before it, a hash of the events' details, a hash of the whole statement stream (SQL, bound values, failures and — on
// PostgreSQL — the connection each ran on: the pool, a reserved connection or a transaction's; BEGIN / isolation /
// COMMIT / ROLLBACK included), a hash of the per-table row difference (rows sorted again once their ids are numbered,
// RFC-681 §7; committed events included) and the log lines (the slow-statement logger is timing, not behaviour, and is
// dropped). ULIDs, digests and wall-clock values are numbered or masked by first appearance. On PostgreSQL each scenario
// first turns autovacuum off for its database's tables (RFC-681 §7: several decision reads have no `ORDER BY`), every
// scenario is its own world on a clean database (RFC-684 §2: an earlier UPDATE in the same scenario can reorder a later
// unordered read), and the body prefetch's concurrent reads are kept as a multiset (RFC-682 §7: on PostgreSQL their
// statements complete in network order). Worlds never tie an `ORDER BY … LIMIT 1` read or an output-visible
// concatenation (the return-decision reason has one non-empty document reason), with one deliberate exception: A02's
// dedupe-by-text pair ('nightly is too often', 'another view') shares one anchor, so the archive's anchor order ties
// them; on both engines the tie keeps the insertion order (observed at the implementation gate).
import { mock } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { sql } from 'drizzle-orm'
import * as ulidModule from 'ulid'
import {
  joinMarkdownDocs,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@agent-workflow/shared'
import * as journalModule from '@/modules/collaboration/infrastructure/humanGateOperationJournal'
import * as barrierModule from '@/modules/collaboration/infrastructure/humanGateDecisionE2eBarrier'
import * as factModule from '@/modules/collaboration/infrastructure/collaborationFactChanges'
import * as memberModule from '@/modules/collaboration/infrastructure/taskMembershipStore'
import * as readerModule from '@/modules/collaboration/infrastructure/committedReviewArtifactReader'
import * as fileContentModule from '@/modules/collaboration/infrastructure/local/fileReviewArtifactContent'
import * as runtimeModule from '@/platform/events/committed/runtime'
import * as contentModule from '@/platform/content/infrastructure/contentStore'
import { attachCollaborationFactChanges } from '@/modules/collaboration/composition/processFacts'
import { attachTaskFactChanges } from '@/modules/task-execution/composition/processFacts'
import { createReviewDecisionCommand } from '@/modules/collaboration/infrastructure/reviewDecisionCommand'
import { dispatchReviewNode } from './reviewUseCases'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import { canonicalHumanGateValueJson } from '@/modules/collaboration/domain/canonicalGateRequest'
import { deriveHumanGateCompatibilityKey } from '@/modules/collaboration/domain/canonicalGateRequest'
import { encodeReviewDecisionReceipt } from '@/modules/collaboration/domain/reviewDecision'
import { gateDecisionReceipt } from '@/modules/collaboration/domain/gateReceipt'
import { encodeLineageSlotPath } from '@/modules/task-execution/domain/executionIntent'
import { configureLogger, setLoggerStdoutWriterForTest } from '@/platform/logging/logger'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { legacyContentRef } from '@/platform/content/contentRef'
import { sha256Hex } from '@/platform/contracts/hash'
import { buildActor, type Actor } from './auth/actor'
import { submitReviewDecision } from './reviewUseCases'
import { dispatchedConnection, type DispatchedStatement } from './statementRecorder'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { testReviewMutationQueue } from './reviewMutationQueue'
import { o2Ports, withO2Closure } from './o2Closure'
import {
  agentFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  patchTaskFixture,
  taskFixture,
  workflowFixture,
} from './model'
import type { ProviderHarness } from './eachProvider'
import { dumpGoldenDb } from './goldenDbSnapshot'
import { productionTaskSnapshot, clonedProductionStatement } from './productionTaskGolden'

// ---------------------------------------------------------------- instrumentation
type Ev = { at: number; kind: string; detail?: unknown }
const state = {
  recording: null as null | { dispatched: DispatchedStatement[]; stop(): void },
  events: [] as Ev[],
  logs: [] as string[],
  active: false,
  db: null as object | null,
  /** The test content store handed to the entry point (a reader built with it is the content-store reader). */
  content: null as object | null,
  /** A one-shot hook, run after the first body read of the next call (a concurrent writer between prepare and commit). */
  hook: null as null | (() => Promise<void>),
  /** Which statements belong to the body prefetch (kept as a multiset on PostgreSQL). */
  prefetch: 0,
}
const at = () => state.recording?.dispatched.length ?? -1
function cloneJson(value: unknown): string {
  try {
    const text = JSON.stringify(value, (_k, v) =>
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
    )
    return text === undefined ? JSON.stringify(String(value)) : text
  } catch {
    return JSON.stringify(String(value))
  }
}
function clone(value: unknown): unknown {
  return JSON.parse(cloneJson(value))
}
/** Bytes as text (so the wall-clock and id masks apply to inline content), or their digest when not UTF-8. */
function bytesText(bytes: Uint8Array): string {
  const text = Buffer.from(bytes).toString('utf8')
  return Buffer.from(text, 'utf8').equals(Buffer.from(bytes))
    ? `bytes:${text}`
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
/**
 * The PostgreSQL runtime (`platform/persistence/postgresqlRuntime.ts`) reads the clock for its own connection bookkeeping:
 * timing, not behaviour, like the slow-statement logger. Inside the body prefetch those draws interleave with the
 * concurrent reads in network order and would move the window's boundary, so they are not recorded (SQLite has none).
 */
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
/**
 * A copy of an object whose methods record their calls before delegating to the original (with it as `this`). Not a
 * `Proxy`: the participants and ports are frozen, and a proxy may not return another function for a frozen property.
 */
function delegating<T extends object>(
  target: T,
  onCall: (method: string, args: unknown[]) => void,
  wrapResult?: (method: string, result: unknown) => unknown,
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
              return wrapResult === undefined ? result : wrapResult(key, result)
            }
          : value
    }
  return out as T
}

const ORIGINAL = {
  ulid: ulidModule.monotonicFactory(),
  now: Date.now,
  // RFC-711: the legacy fixtures' shared queue (collaboration takes it from the bindings, wrapped below).
  queue: testReviewMutationQueue,
  barrier: barrierModule.waitAtHumanGateDecisionCommitBarrier,
  publish: runtimeModule.publishCommittedEventsAfterCommit,
  facts: factModule.collaborationFactsChangedAfterCommit,
  member: memberModule.hasActingMembership,
  text: contentModule.databaseContentText,
  columns: contentModule.databaseContentColumnsInTx,
  release: contentModule.releaseContentRowsInTx,
  Journal: journalModule.DatabaseHumanGateOperationJournal,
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
  if (state.active && drawnByNonDriverSource()) ev('clock')
  return ORIGINAL.now.call(Date)
}
let lockSeq = 0
/**
 * RFC-711: collaboration takes the review mutation queue from its participant bindings. The recorded lock events wrap
 * collaboration's two entries of the legacy fixtures' shared queue (at HEAD they wrapped `public/participants`'
 * `taskReviewMutationQueue`, which every collaboration entry went through); task-execution's own entries pass through
 * unrecorded, as before.
 */
const recordingQueue: typeof testReviewMutationQueue = Object.freeze({
  ...testReviewMutationQueue,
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
})
mock.module('./reviewMutationQueue', () => ({ testReviewMutationQueue: recordingQueue }))
mock.module('@/modules/collaboration/infrastructure/humanGateDecisionE2eBarrier', () => ({
  ...barrierModule,
  waitAtHumanGateDecisionCommitBarrier: async (
    input: Parameters<typeof barrierModule.waitAtHumanGateDecisionCommitBarrier>[0],
  ) => {
    ev('barrier', input)
    return await ORIGINAL.barrier(input)
  },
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
mock.module('@/modules/collaboration/infrastructure/taskMembershipStore', () => ({
  ...memberModule,
  hasActingMembership: async (handle: PersistenceDb, taskId: string, userId: string) => {
    ev('member', { handle: handleOf(handle), taskId, userId })
    return await ORIGINAL.member(handle, taskId, userId)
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
class RecordedJournal extends ORIGINAL.Journal {
  override latestGateRevisionTx(
    input: Parameters<journalModule.HumanGateOperationJournal['latestGateRevisionTx']>[0],
  ) {
    const { tx, ...rest } = input
    ev('journal.latestGateRevisionTx', { handle: handleOf(tx), ...rest })
    return super.latestGateRevisionTx(input)
  }
  override beginTx(input: Parameters<journalModule.HumanGateOperationJournal['beginTx']>[0]) {
    const { tx, ...rest } = input
    ev('journal.beginTx', { handle: handleOf(tx), ...rest })
    return super.beginTx(input)
  }
  override markPreparedTx(
    input: Parameters<journalModule.HumanGateOperationJournal['markPreparedTx']>[0],
  ) {
    const { tx, ...rest } = input
    ev('journal.markPreparedTx', { handle: handleOf(tx), ...rest })
    return super.markPreparedTx(input)
  }
  override commitTx(input: Parameters<journalModule.HumanGateOperationJournal['commitTx']>[0]) {
    const { tx, ...rest } = input
    ev('journal.commitTx', { handle: handleOf(tx), ...rest })
    return super.commitTx(input)
  }
  override completeTx(input: Parameters<journalModule.HumanGateOperationJournal['completeTx']>[0]) {
    const { tx, ...rest } = input
    ev('journal.completeTx', { handle: handleOf(tx), ...rest })
    return super.completeTx(input)
  }
}
mock.module('@/modules/collaboration/infrastructure/humanGateOperationJournal', () => ({
  ...journalModule,
  DatabaseHumanGateOperationJournal: RecordedJournal,
}))
/**
 * Which store each reader was built with (the default database store, the test content store, another). The construction
 * itself is not an event: HEAD built the decision's own reader inside the lock, the moved code builds it with the
 * dependencies before the lock; a reader's constructor has no effect, so only the reader each body read uses is kept.
 */
const readerStores = new WeakMap<object, string>()
class RecordedReader extends ORIGINAL.Reader {
  constructor(...args: ConstructorParameters<typeof ORIGINAL.Reader>) {
    super(...args)
    readerStores.set(
      this,
      `${handleOf(args[0])}:${
        args[2] === undefined ? 'default' : args[2] === state.content ? 'test content' : 'other'
      }`,
    )
  }
  override async read(reference: string): Promise<string> {
    ev('reader.read', { reference, reader: readerStores.get(this) ?? '?' })
    const body = await super.read(reference)
    if (state.hook !== null) {
      const hook = state.hook
      state.hook = null
      ev('hook')
      await hook()
    }
    return body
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

/** The test bindings with every task-execution participant call observed, with the handle it was given. */
function participants(): TaskExecutionParticipantBindings {
  const base = o2Ports(state.db as PersistenceDb).taskExecutionParticipants
  const observedCalls = (factory: string, handle: unknown, participant: object): object =>
    delegating(
      participant,
      (method, args) => ev(`participant.${factory}.${method}`, { handle: handleOf(handle), args }),
      factory === 'createNodeRunWorkspaceRollback'
        ? (_method, result) =>
            Promise.resolve(result).then((scope) =>
              scope === null
                ? null
                : delegating(scope as object, (method, args) =>
                    ev(`rollbackScope.${method}`, { args }),
                  ),
            )
        : undefined,
    )
  const observed = <K extends keyof TaskExecutionParticipantBindings>(key: K) =>
    ((handle: object) =>
      observedCalls(
        String(key),
        handle,
        (base[key] as (handle: object) => object)(handle),
      )) as unknown as TaskExecutionParticipantBindings[K]
  return Object.freeze({
    ...base,
    reviewMutationQueue: recordingQueue,
    createNodeRunQueries: observed('createNodeRunQueries'),
    createTaskGateQueries: observed('createTaskGateQueries'),
    createNodeOutputQueries: observed('createNodeOutputQueries'),
    createRunSelectionReader: observed('createRunSelectionReader'),
    createNodeRunWorkspaceRollback: observed('createNodeRunWorkspaceRollback'),
    createHumanGatePersistenceParticipantInTx: observed(
      'createHumanGatePersistenceParticipantInTx',
    ),
    createHumanGateNodeRunStateParticipantInTx: observed(
      'createHumanGateNodeRunStateParticipantInTx',
    ),
    createHumanGateNodeRunMintParticipantInTx: observed(
      'createHumanGateNodeRunMintParticipantInTx',
    ),
    createTaskDecisionParticipantInTx: observed('createTaskDecisionParticipantInTx'),
  }) as TaskExecutionParticipantBindings
}

/** The snapshot inspector the entry point is given: records the checks and answers `exists`. */
function inspector(exists: boolean) {
  return {
    async snapshotExists(input: { worktreePath: string; snapshot: string }) {
      ev('inspector.snapshotExists', { snapshot: input.snapshot, exists })
      return exists
    },
  }
}

interface EntryOptions {
  readonly snapshotsExist?: boolean
  /** The command port's content store (`none` = neither content nor review artifacts: the body read's own reader). */
  readonly content?: 'test' | 'none'
}
/** The decision command port as the bootstrap wires it, with observed bindings and ports. */
function command(db: PersistenceDb, appHome: string, options: EntryOptions = {}) {
  const ports = o2Ports(db)
  const content = options.content === 'none' ? undefined : testContent(db)
  return createReviewDecisionCommand({
    taskExecutionParticipants: participants(),
    taskRolePolicy: ports.taskRolePolicy,
    taskLock: ports.taskLock,
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    ...(content === undefined ? {} : { content }),
    upstreamAgents: upstreamAgents(db),
    db,
    appHome,
    rollbackSnapshots: inspector(options.snapshotsExist ?? true),
  })
}
function testContent(db: PersistenceDb) {
  const content = delegating(epoch2RuntimeTestPorts(db).content, (method, args) =>
    ev(`testContent.${method}`, { kind: (args[0] as { kind?: string })?.kind ?? null }),
  )
  state.content = content
  return content
}
function upstreamAgents(db: PersistenceDb) {
  return delegating(o2Ports(db).upstreamAgents, (method, args) =>
    ev(`upstreamAgents.${method}`, { args }),
  )
}
/** HEAD's `submitReviewDecision(args)` signature (the suites' entry), with observed bindings and ports. */
function direct(
  db: PersistenceDb,
  appHome: string,
  args: Record<string, unknown>,
  options: EntryOptions & { reader?: 'given' } = {},
) {
  const ports = o2Ports(db)
  const content = options.content === 'none' ? undefined : testContent(db)
  return submitReviewDecision({
    taskExecutionParticipants: participants(),
    taskRolePolicy: ports.taskRolePolicy,
    taskLock: ports.taskLock,
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    ...(content === undefined ? {} : { content }),
    upstreamAgents: upstreamAgents(db),
    db,
    appHome,
    rollbackSnapshots: inspector(options.snapshotsExist ?? true),
    ...(options.reader === 'given'
      ? {
          reviewReader: new readerModule.DatabaseCommittedReviewArtifactReader(
            db,
            fileContentModule.createFileReviewArtifactContent(appHome),
          ),
        }
      : {}),
    ...(args as { nodeRunId: string; decision: 'approved'; expectedReviewIteration: number }),
  })
}

// ---------------------------------------------------------------- recording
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
      // Wall-clock values: epoch milliseconds from 2023-11 to 2099-11 and ISO times from 2025 to 2099 (RFC-684 §7 N3).
      .replace(/\b(?:1[7-9]|[23]\d|40)\d{11}\b/g, '0')
      .replace(/20(2[5-9]|[3-9]\d)-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<wallIso>')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>')
      // The world's temporary directories.
      .replace(/\/[^"\s]*aw-rfc685-[^/"\s]+/g, '<tmp>')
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
export interface ReviewDecisionGoldenCall {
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
export interface ReviewDecisionFullRecord {
  readonly label: string
  readonly outcome: unknown
  readonly statements: readonly unknown[]
  readonly events: readonly Ev[]
  readonly logs: readonly string[]
  readonly diff: Record<string, { removed: string[]; added: string[] }>
}
let calls: ReviewDecisionGoldenCall[] = []
let full: ReviewDecisionFullRecord[] = []

/**
 * On PostgreSQL the body prefetch's concurrent reads (one per pending document) complete in network order: the
 * statements dispatched between the prefetch's first `reader.read` and the first statement after it are kept as a
 * sorted multiset (the events of that window too), the rest in order.
 */
function prefetchWindow(
  provider: string,
  statements: unknown[],
  events: Ev[],
): { statements: unknown[]; events: Ev[] } {
  if (provider !== 'postgresql') return { statements, events }
  const prefetchKind = (event: Ev) => /^(reader|fileContent|testContent|hook)/.test(event.kind)
  const first = events.findIndex((event) => event.kind === 'reader.read')
  if (first < 0 || events.filter((event) => event.kind === 'reader.read').length < 2)
    return { statements, events }
  // The window: from the first body read to the first event that is not part of a read (the decision's clock draw).
  let last = first
  while (last < events.length && prefetchKind(events[last]!)) last++
  const startAt = events[first]!.at
  const endAt = last < events.length ? events[last]!.at : statements.length
  // Inside the window the documents' ids and content digests are masked before sorting: which document's read
  // completed first is network order, and numbering ids by first appearance there would number them by that order.
  const anonymous = (value: unknown) =>
    JSON.stringify(value)
      .replace(/(?<![0-9A-Za-z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Za-z])/g, '<id>')
      .replace(/\b[0-9a-f]{64}\b/g, '<sha>')
  const window = statements.slice(startAt, endAt).map(anonymous).sort()
  const windowEvents = events
    .slice(first, last)
    .map((event) => anonymous({ kind: event.kind, detail: event.detail ?? null }))
    .sort()
  return {
    statements: [...statements.slice(0, startAt), { prefetch: window }, ...statements.slice(endAt)],
    events: [
      ...events.slice(0, first),
      { at: startAt, kind: 'prefetch', detail: windowEvents },
      ...events.slice(last),
    ],
  }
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
  state.hook = null
  const raw = state.recording!.dispatched.map((s) => ({
    ...clonedProductionStatement(s, clone),
    ...(s.failedWith === undefined ? {} : { failedWith: s.failedWith }),
    ...(dispatchedConnection(s) === undefined ? {} : { connection: dispatchedConnection(s) }),
  }))
  state.recording!.stop()
  state.recording = null
  const after = await dump(harness)
  const windowed = prefetchWindow(harness.applicationBinding.provider, raw, state.events)
  // Numbered in program order: the statements first (a response or a row dump may order ids by their random text).
  const record = normalize({
    statements: windowed.statements,
    events: windowed.events,
    logs: state.logs,
    outcome,
    diff: diff(productionTaskSnapshot(before), productionTaskSnapshot(after)),
  }) as Omit<ReviewDecisionFullRecord, 'label'> & { statements: unknown[]; events: Ev[] }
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
const fixtureUlid = ulidModule.monotonicFactory()
const id = (prefix: string) => `${prefix}_${fixtureUlid()}`
let tick = 1_780_000_000_000
const nextTime = () => (tick += 1_000)

const SRC = 'src'
const SRC2 = 'src2'
const REV = 'rev'
const REV2 = 'rev2'
const PATHS = ['cases/a.md', 'cases/b.md', 'cases/c.md']
const OWNER = 'u_owner'
const MEMBER = 'u_member'
const STRANGER = 'u_stranger'

function actor(userId: string): Actor {
  return buildActor({
    user: { id: userId, username: userId, displayName: userId, role: 'user', status: 'active' },
    source: 'session',
  })
}

interface WorldSpec {
  /** The upstream port shape: inline markdown, a markdown path, a list of paths, a list of inline documents. */
  readonly kind: 'inline' | 'path' | 'multi-paths' | 'multi-inline'
  /** Seed the review gate without a dispatch (no gate operation: the decision backfills revision 1). */
  readonly legacy?: boolean
  /** A second review node on the same source, dispatched too (the sibling cascade). */
  readonly sibling?: boolean
  /** A second upstream node the review reruns on reject / iterate. */
  readonly rerunExtra?: boolean
  /** Upstream checkpoints with a snapshot, and the review's rollback flags on. */
  readonly rollback?: boolean
  readonly returnDecision?: boolean
  /** The upstream agent syncs two markdown outputs on iterate (the conditional sibling cascade). */
  readonly syncAgent?:
    | 'sync'
    | 'not-sync'
    | 'missing'
    | 'no-agent-id'
    | 'bad-outputs'
    | 'bad-frontmatter'
  /** The review also reruns a node that never ran (the rerun plan skips it). */
  readonly ghostRerun?: boolean
  /** The sibling review has a fan-out child run (the cascade skips it). */
  readonly siblingChild?: boolean
  /** The review node is absent from the frozen snapshot (planted after the dispatch). */
  readonly snapshot?: 'corrupt' | 'no-review-node'
}
interface World {
  readonly db: PersistenceDb
  readonly appHome: string
  readonly worktree: string
  readonly taskId: string
  readonly reviewRunId: string
  readonly siblingRunId?: string
  readonly docs: readonly { id: string; itemIndex: number | null }[]
  readonly upstreamRunId: string
}

const homes: string[] = []
export function removeReviewDecisionGoldenHomes(): void {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
}

function definition(spec: WorldSpec, agentId: string): WorkflowDefinition {
  const review = (nodeId: string, extra: Record<string, unknown> = {}) =>
    ({
      id: nodeId,
      kind: 'review',
      title: nodeId,
      ...(spec.rerunExtra ? { rerunnableOnReject: [SRC2], rerunnableOnIterate: [SRC2] } : {}),
      ...(spec.ghostRerun ? { rerunnableOnReject: ['ghost'] } : {}),
      ...(spec.rollback ? { rollbackFilesOnReject: true, rollbackFilesOnIterate: true } : {}),
      ...(spec.rollback === false ? { rollbackFilesOnReject: false } : {}),
      ...(spec.returnDecision ? { decisionHandling: 'return-decision' } : {}),
      ...extra,
    }) as unknown as WorkflowNode
  const port = spec.kind === 'multi-paths' || spec.kind === 'multi-inline' ? 'cases' : 'doc'
  return {
    $schema_version: 6,
    inputs: [],
    nodes: [
      {
        id: SRC,
        kind: 'agent-single',
        ...(spec.syncAgent === 'no-agent-id' ? {} : { agentId }),
        agentName: 'gen',
        promptTemplate: '',
      } as WorkflowNode,
      ...(spec.rerunExtra
        ? [
            {
              id: SRC2,
              kind: 'agent-single',
              agentName: 'gen2',
              promptTemplate: '',
            } as WorkflowNode,
          ]
        : []),
      ...(spec.ghostRerun
        ? [
            {
              id: 'ghost',
              kind: 'agent-single',
              agentName: 'ghost',
              promptTemplate: '',
            } as WorkflowNode,
          ]
        : []),
      review(REV),
      ...(spec.sibling ? [review(REV2)] : []),
    ],
    edges: [
      {
        id: 'e_rev',
        source: { nodeId: SRC, portName: port },
        target: { nodeId: REV, portName: '__review_input__' },
      },
      ...(spec.sibling
        ? [
            {
              id: 'e_rev2',
              source: { nodeId: SRC, portName: spec.syncAgent ? 'notes' : port },
              target: { nodeId: REV2, portName: '__review_input__' },
            },
          ]
        : []),
    ],
    outputs: [],
  } as unknown as WorkflowDefinition
}

const BODY =
  '# Plan\n\nThe `order_status` enum gains partially_refunded.\n\n## Notes\n\nexport job nightly\n'

async function world(harness: ProviderHarness, spec: WorldSpec): Promise<World> {
  const db = harness.db
  state.db = db
  const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc685-'))
  homes.push(tmp)
  const appHome = join(tmp, 'home')
  const worktree = join(tmp, 'wt')
  mkdirSync(appHome, { recursive: true })
  mkdirSync(worktree, { recursive: true })
  const { users, taskCollaborators } = tablesOf(db)
  await db.insert(users).values(
    [OWNER, MEMBER, STRANGER].map((userId) => ({
      id: userId,
      username: userId,
      displayName: userId,
      role: 'user' as const,
      status: 'active' as const,
      createdAt: nextTime(),
      updatedAt: nextTime(),
    })),
  )
  const agentId = id('ag')
  const sync =
    spec.syncAgent === 'sync' ||
    spec.syncAgent === 'bad-outputs' ||
    spec.syncAgent === 'bad-frontmatter'
  const outputKinds =
    spec.kind === 'multi-paths'
      ? { cases: 'list<path<md>>' }
      : spec.kind === 'multi-inline'
        ? { cases: 'list<markdown>' }
        : spec.kind === 'path'
          ? { doc: 'path<md>', notes: 'path<md>' }
          : { doc: 'markdown', notes: 'markdown' }
  if (spec.syncAgent !== 'missing')
    await agentFixture(db, {
      id: agentId,
      name: 'gen',
      description: '',
      outputs:
        spec.syncAgent === 'bad-outputs' ? 'not json' : JSON.stringify(Object.keys(outputKinds)),
      permission: '{}',
      skills: '[]',
      frontmatterExtra:
        spec.syncAgent === 'bad-frontmatter' ? 'not json' : JSON.stringify({ outputKinds }),
      bodyMd: '',
      ...(sync ? { syncOutputsOnIterate: true } : {}),
    })
  const def = definition(spec, agentId)
  const workflowId = id('wf')
  await workflowFixture(db, {
    id: workflowId,
    name: 'rfc685-goldens',
    description: '',
    definition: JSON.stringify(def),
    version: 1,
    schemaVersion: 6,
  })
  const taskId = id('t')
  await taskFixture(db, {
    id: taskId,
    name: 'rfc685 goldens',
    workflowId,
    workflowSnapshot: JSON.stringify(def),
    repoPath: worktree,
    worktreePath: worktree,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: nextTime(),
    ownerUserId: OWNER,
    executionLineageId: taskId,
    lineageSlotPathJson: encodeLineageSlotPath([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
  })
  await db.insert(taskCollaborators).values([
    { taskId, userId: OWNER, role: 'owner', addedBy: OWNER, addedAt: nextTime() },
    { taskId, userId: MEMBER, role: 'collaborator', addedBy: OWNER, addedAt: nextTime() },
  ])
  // The upstream run and its output; checkpoints when the world rolls back.
  const upstreamRunId = id('nr')
  const checkpoints = spec.rollback ? [{ mountPath: '', preSnapshot: 'a'.repeat(40) }] : undefined
  await nodeRunFixture(db, {
    id: upstreamRunId,
    taskId,
    nodeId: SRC,
    status: 'done',
    retryIndex: 0,
    iteration: 0,
    startedAt: nextTime(),
    finishedAt: nextTime(),
    ...(checkpoints === undefined ? {} : { checkpoints }),
  })
  let content: string
  let archiveJson: string | null = null
  if (spec.kind === 'inline') content = BODY
  else if (spec.kind === 'path') {
    content = 'docs/plan.md'
    writeAt(worktree, content, BODY)
    archiveJson = JSON.stringify({
      v: 1,
      items: [{ path: content, file: 'runs/x/ports/plan.md', size: BODY.length, truncated: false }],
    })
  } else if (spec.kind === 'multi-paths') {
    content = PATHS.join('\n')
    for (const path of PATHS) writeAt(worktree, path, `# Case ${path}\n\nsteps for ${path}\n`)
    archiveJson = JSON.stringify({
      v: 1,
      items: PATHS.map((path) => ({
        path,
        file: `runs/x/ports/${path}`,
        size: 10,
        truncated: false,
      })),
    })
  } else content = joinMarkdownDocs(['# One\n\nfirst', '# Two\n\nsecond', '# Three\n\nthird'])
  const port = spec.kind === 'multi-paths' || spec.kind === 'multi-inline' ? 'cases' : 'doc'
  await nodeRunOutputFixture(db, {
    nodeRunId: upstreamRunId,
    portName: port,
    content,
    ...(archiveJson === null ? {} : { archiveJson }),
  })
  if (spec.sibling && spec.syncAgent)
    await nodeRunOutputFixture(db, {
      nodeRunId: upstreamRunId,
      portName: 'notes',
      content: spec.kind === 'path' ? 'docs/notes.md' : '# Notes\n\nside notes\n',
    })
  if (spec.kind === 'path' && spec.sibling && spec.syncAgent)
    writeAt(worktree, 'docs/notes.md', '# Notes\n')
  if (spec.rerunExtra)
    await nodeRunFixture(db, {
      id: id('nr'),
      taskId,
      nodeId: SRC2,
      status: spec.rollback ? 'done' : 'done',
      retryIndex: 0,
      iteration: 0,
      startedAt: nextTime(),
      // finishedAt null: the supersede cancel stamps its own clock (`finishedAt ?? Date.now()`).
      finishedAt: null,
      ...(checkpoints === undefined ? {} : { checkpoints }),
    })
  let reviewRunId: string
  let siblingRunId: string | undefined
  if (spec.legacy) {
    reviewRunId = await legacyGate(db, appHome, taskId, upstreamRunId, REV, spec.kind)
    await patchTaskFixture(db, { id: taskId }, { status: 'awaiting_review' })
  } else {
    reviewRunId = await dispatch(db, appHome, worktree, taskId, def, REV)
    if (spec.sibling) siblingRunId = await dispatch(db, appHome, worktree, taskId, def, REV2)
    if (spec.siblingChild && siblingRunId !== undefined)
      await nodeRunFixture(db, {
        id: id('nr'),
        taskId,
        nodeId: REV2,
        parentNodeRunId: siblingRunId,
        shardKey: 'child',
        status: 'awaiting_review',
        retryIndex: 0,
        iteration: 0,
        startedAt: nextTime(),
      })
  }
  if (spec.snapshot !== undefined) {
    const frozen =
      spec.snapshot === 'corrupt'
        ? '{not json'
        : JSON.stringify({ ...def, nodes: def.nodes.filter((node) => node.id !== REV) })
    await patchTaskFixture(db, { id: taskId }, { workflowSnapshot: frozen })
  }
  const { docVersions } = tablesOf(db)
  const docs = (
    await db
      .select({
        id: docVersions.id,
        itemIndex: docVersions.itemIndex,
        run: docVersions.reviewNodeRunId,
      })
      .from(docVersions)
  )
    .filter((row) => row.run === reviewRunId)
    .sort((a, b) => (a.itemIndex ?? -1) - (b.itemIndex ?? -1))
    .map(({ id: docId, itemIndex }) => ({ id: docId, itemIndex }))
  return { db, appHome, worktree, taskId, reviewRunId, siblingRunId, docs, upstreamRunId }
}
function writeAt(root: string, path: string, body: string) {
  const abs = join(root, path)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, body, 'utf8')
}
async function dispatch(
  db: PersistenceDb,
  appHome: string,
  worktree: string,
  taskId: string,
  def: WorkflowDefinition,
  nodeId: string,
): Promise<string> {
  const result = await dispatchReviewNode(
    withO2Closure({
      db,
      taskId,
      scopeRoot: worktree,
      appHome,
      definition: def,
      node: def.nodes.find((node) => node.id === nodeId)!,
      iteration: 0,
    }),
  )
  if (result.kind !== 'awaiting_review') throw new Error(`dispatch: ${JSON.stringify(result)}`)
  const runs = await o2Ports(db)
    .taskExecutionParticipants.createNodeRunQueries(db)
    .list({ taskId, nodeId })
  return runs[0]!.id
}
/** A pre-RFC-333 review gate: the run and one pending document with a legacy body file, no gate operation. */
async function legacyGate(
  db: PersistenceDb,
  appHome: string,
  taskId: string,
  upstreamRunId: string,
  nodeId: string,
  kind: WorldSpec['kind'],
): Promise<string> {
  const reviewRunId = id('nr')
  await nodeRunFixture(db, {
    id: reviewRunId,
    taskId,
    nodeId,
    status: 'awaiting_review',
    retryIndex: 0,
    iteration: 0,
    reviewIteration: 0,
    startedAt: nextTime(),
    consumedEdges: [{ producerNodeId: SRC, producerRunId: upstreamRunId }],
  })
  // A multi-document legacy round is inserted in reverse item order: the decision's admission order is the read's
  // `ORDER BY item_index ASC NULLS FIRST`, not the insertion order.
  const items: (number | null)[] = kind === 'multi-paths' ? [2, 1, 0] : [null]
  const { docVersions } = tablesOf(db)
  for (const itemIndex of items) {
    const docId = id('dv')
    const bodyPath = `doc_versions/${docId}.md`
    const body =
      itemIndex === null ? BODY : `# Case ${PATHS[itemIndex]}\n\nsteps for ${PATHS[itemIndex]}\n`
    writeAt(appHome, bodyPath, body)
    await insertOne(db, docVersions, {
      id: docId,
      taskId,
      reviewNodeId: nodeId,
      reviewNodeRunId: reviewRunId,
      sourceNodeId: SRC,
      sourcePortName: itemIndex === null ? 'doc' : 'cases',
      versionIndex: 1,
      reviewIteration: 0,
      ...contentModule.contentRowColumns(
        legacyContentRef('review-body-path', 'local-file', bodyPath, {
          sha256: sha256Hex(Buffer.from(body)),
          size: Buffer.byteLength(body),
          mediaType: 'text/markdown',
        }),
      ),
      commentsJson: '[]',
      decision: 'pending',
      decisionReason: null,
      promptSnapshot: null,
      sourceFilePath: null,
      itemIndex,
      selection: itemIndex === null ? null : 'unselected',
      itemPath: itemIndex === null ? null : PATHS[itemIndex]!,
      selectionStale: itemIndex === null ? null : false,
      roundGeneration: itemIndex === null ? null : 1,
      decidedAt: null,
      decidedBy: null,
      createdAt: nextTime(),
    })
  }
  return reviewRunId
}
/** An existing comment on a document (the dedupe candidate), its text in the content columns. */
async function seedComment(
  world: World,
  docVersionId: string,
  anchor: { offsetStart: number; offsetEnd: number; selectedText: string; paragraphIdx: number },
  text: string,
) {
  const { reviewComments } = tablesOf(world.db)
  const commentId = id('rc')
  await databaseSessionFor(world.db).transaction(async (tx) => {
    await insertOne(tx, reviewComments, {
      id: commentId,
      docVersionId,
      anchorSectionPath: 'Plan',
      anchorParagraphIdx: anchor.paragraphIdx,
      anchorOffsetStart: anchor.offsetStart,
      anchorOffsetEnd: anchor.offsetEnd,
      selectedText: anchor.selectedText,
      contextBefore: '',
      contextAfter: '',
      occurrenceIndex: 0,
      ...(await ORIGINAL.columns(tx, 'review-comment', commentId, Buffer.from(text), world.taskId)),
      author: MEMBER,
      authorRole: 'collaborator',
      createdAt: nextTime(),
    })
  })
  return commentId
}
/** The canonical decide request a keyless owner approve at iteration 0 makes (its compatibility key). */
function approveRequest(world: World, taskRevision: number, gateRevision: number) {
  return {
    schemaVersion: 1 as const,
    taskId: world.taskId,
    gateKind: 'review' as const,
    operationKind: 'decide' as const,
    gateRef: `review:${world.reviewRunId}`,
    actorUserId: OWNER,
    expectedTaskRevision: taskRevision,
    expectedGateRevision: gateRevision,
    payload: {
      kind: 'review-decision' as const,
      decision: 'approved' as const,
      reviewIteration: 0,
      rejectReason: null,
      commentsJson: canonicalHumanGateValueJson([]),
      selectionsJson: canonicalHumanGateValueJson([]),
    },
  }
}
/** A concurrent daemon's decide operation for the same request, begun (and optionally committed) in its own transaction. */
async function concurrentOperation(
  world: World,
  request: ReturnType<typeof approveRequest>,
  idempotencyKey: string,
  committed: boolean,
) {
  const ports = o2Ports(world.db)
  const journal = new ORIGINAL.Journal(
    ports.taskLock,
    epoch2RuntimeTestPorts(world.db).historyRestrictions,
  )
  const now = nextTime()
  await databaseSessionFor(world.db).transaction(async (tx) => {
    const begun = await journal.beginTx({
      tx,
      operationId: id('op').slice(3),
      request,
      idempotencyKey,
      now,
    })
    if (!committed) return
    await journal.commitTx({
      tx,
      operationId: begun.operation.id,
      expectedClaimEpoch: begun.operation.claimEpoch,
      receiptJson: encodeReviewDecisionReceipt({
        schemaVersion: 1,
        kind: 'review-decision',
        decision: gateDecisionReceipt({
          operationId: begun.operation.id,
          gate: { kind: 'review', ref: request.gateRef },
          gateRevision: request.expectedGateRevision + 1,
          taskRevision: request.expectedTaskRevision + 1,
          acceptedAt: now,
          replayed: false,
        }),
        result: {
          taskId: world.taskId,
          reviewIteration: 0,
          continuationRef: 'concurrent-continuation',
          commentsAdded: 0,
          commentsSkippedAsDuplicate: 0,
          selectionsApplied: 0,
        },
      }),
      now,
    })
  })
}

// ---------------------------------------------------------------- scenarios
const scenarios = new Map<string, (harness: ProviderHarness) => Promise<void>>()
const scenario = (name: string, body: (harness: ProviderHarness) => Promise<void>) =>
  scenarios.set(name, body)
const owner = () => ({ actor: actor(OWNER), authorRole: 'owner' as const })
const member = () => ({ actor: actor(MEMBER), authorRole: 'user' as const })
const quote = (q: string) => ({ quote: q })

scenario(
  'A01 approve single inline: decide, keyed replay, conflicting key, keyless replay, empty key',
  async (h) => {
    const w = await world(h, { kind: 'inline' })
    const port = () => command(w.db, w.appHome)
    const base = { ...owner(), nodeRunId: w.reviewRunId, expectedReviewIteration: 0 }
    await call(h, 'approve with key-a', () =>
      port().submit({ ...base, decision: 'approved', idempotencyKey: 'key-a' }),
    )
    await call(h, 'the same request with key-a replays', () =>
      port().submit({ ...base, decision: 'approved', idempotencyKey: 'key-a' }),
    )
    await call(h, 'key-a with another payload: idempotency conflict', () =>
      port().submit({ ...base, decision: 'rejected', rejectReason: 'no', idempotencyKey: 'key-a' }),
    )
    await call(h, 'keyless same payload replays the keyed row', () =>
      port().submit({ ...base, decision: 'approved' }),
    )
    await call(h, 'an empty idempotency key is invalid', () =>
      port().submit({ ...base, decision: 'approved', idempotencyKey: '   ' }),
    )
  },
)

scenario(
  'A02 approve single path with batch comments (archive slice, dedupe, large comment)',
  async (h) => {
    const w = await world(h, { kind: 'path' })
    const doc = w.docs[0]!.id
    await seedComment(
      w,
      doc,
      { paragraphIdx: 0, offsetStart: 2, offsetEnd: 6, selectedText: 'Plan' },
      'existing',
    )
    const batch = {
      ...member(),
      nodeRunId: w.reviewRunId,
      decision: 'approved' as const,
      expectedReviewIteration: 0,
      comments: [
        { commentText: 'nightly is too often', anchorRequest: quote('export job nightly') },
        { commentText: 'x'.repeat(70 * 1024), anchorRequest: quote('partially_refunded') },
        // A second comment over the inline limit: the release reads both publications (an `IN` list of two).
        { commentText: 'y'.repeat(70 * 1024), anchorRequest: quote('order_status') },
        { commentText: 'nightly is too often', anchorRequest: quote('export job nightly') },
        { commentText: 'another view', anchorRequest: quote('export job nightly') },
        {
          commentText: 'explicit anchor',
          anchor: {
            sectionPath: 'Notes',
            paragraphIdx: 3,
            offsetStart: 0,
            offsetEnd: 0,
            selectedText: 'export job',
            contextBefore: '',
            contextAfter: ' nightly',
            occurrenceIndex: 0,
          },
        },
      ],
    }
    await call(
      h,
      'member approves with four comments (one repeated, one over the inline limit)',
      () => command(w.db, w.appHome).submit(batch),
    )
    await call(h, 'the same batch again replays with its batch counts', () =>
      command(w.db, w.appHome).submit(batch),
    )
  },
)

scenario(
  'A03 approve multi paths: refusals, then selections and comments (admission order)',
  async (h) => {
    const w = await world(h, { kind: 'multi-paths' })
    const [d0, d1, d2] = w.docs.map((doc) => doc.id)
    const port = () => command(w.db, w.appHome)
    const base = {
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'approved' as const,
      expectedReviewIteration: 0,
    }
    await call(h, 'approve with undecided documents', () => port().submit(base))
    await call(h, 'a selection naming no pending document', () =>
      port().submit({ ...base, selections: [{ docVersionId: 'nope', selection: 'accepted' }] }),
    )
    await call(h, 'a comment without its document in a multi-document round', () =>
      port().submit({ ...base, comments: [{ commentText: 'c', anchorRequest: quote('steps') }] }),
    )
    await call(h, 'a comment naming no pending document', () =>
      port().submit({
        ...base,
        comments: [{ commentText: 'c', docVersionId: 'nope', anchorRequest: quote('steps') }],
      }),
    )
    await call(h, 'a comment with both anchor forms', () =>
      port().submit({
        ...base,
        comments: [
          {
            commentText: 'c',
            docVersionId: d0!,
            anchorRequest: quote('steps'),
            anchor: {
              sectionPath: '',
              paragraphIdx: 0,
              offsetStart: 0,
              offsetEnd: 0,
              selectedText: '',
              contextBefore: '',
              contextAfter: '',
              occurrenceIndex: 0,
            },
          },
        ],
      }),
    )
    await call(
      h,
      'a comment whose quote is not in the document (the anchor error, renamed by index)',
      () =>
        port().submit({
          ...base,
          comments: [{ commentText: 'c', docVersionId: d1!, anchorRequest: quote('absent text') }],
        }),
    )
    await call(h, 'selections for all and comments on two documents', () =>
      port().submit({
        ...base,
        selections: [
          { docVersionId: d2!, selection: 'accepted' },
          { docVersionId: d0!, selection: 'accepted' },
          { docVersionId: d1!, selection: 'not_accepted' },
        ],
        comments: [
          {
            commentText: 'second case',
            docVersionId: d1!,
            anchorRequest: quote('steps for cases/b.md'),
          },
          {
            commentText: 'first case',
            docVersionId: d0!,
            anchorRequest: quote('steps for cases/a.md'),
          },
        ],
      }),
    )
  },
)

scenario('A04 approve multi inline with selections', async (h) => {
  const w = await world(h, { kind: 'multi-inline' })
  const [d0, d1, d2] = w.docs.map((doc) => doc.id)
  await call(h, 'select two of three and approve', () =>
    command(w.db, w.appHome).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'approved',
      expectedReviewIteration: 0,
      selections: [
        { docVersionId: d0!, selection: 'accepted' },
        { docVersionId: d1!, selection: 'not_accepted' },
        { docVersionId: d2!, selection: 'accepted' },
      ],
    }),
  )
})

scenario('A05 a selection on a single-document round', async (h) => {
  const w = await world(h, { kind: 'inline' })
  await call(h, 'the only document is not a list item', () =>
    command(w.db, w.appHome).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'approved',
      expectedReviewIteration: 0,
      selections: [{ docVersionId: w.docs[0]!.id, selection: 'accepted' }],
    }),
  )
})

scenario('R01 reject: reruns, supersede, sibling cascade, rollback plan', async (h) => {
  const w = await world(h, { kind: 'inline', sibling: true, rerunExtra: true, rollback: true })
  await call(h, 'reject with a reason', () =>
    command(w.db, w.appHome).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'rejected',
      rejectReason: 'rewrite the plan',
      expectedReviewIteration: 0,
    }),
  )
})

scenario('R02 reject refused: a rollback snapshot is missing', async (h) => {
  const w = await world(h, { kind: 'inline', rollback: true })
  await call(h, 'the snapshot inspector finds nothing', () =>
    command(w.db, w.appHome, { snapshotsExist: false }).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'rejected',
      rejectReason: 'no',
      expectedReviewIteration: 0,
    }),
  )
})

scenario('R03 reject refused: the review node is missing from the frozen snapshot', async (h) => {
  const w = await world(h, { kind: 'inline', snapshot: 'no-review-node' })
  await call(h, 'reject', () =>
    command(w.db, w.appHome).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'rejected',
      rejectReason: 'no',
      expectedReviewIteration: 0,
    }),
  )
})

scenario('I01 iterate with comments: rendered reason, synced sibling cascade', async (h) => {
  const w = await world(h, { kind: 'path', sibling: true, syncAgent: 'sync' })
  await call(h, 'member iterates with a comment', () =>
    command(w.db, w.appHome).submit({
      ...member(),
      nodeRunId: w.reviewRunId,
      decision: 'iterated',
      expectedReviewIteration: 0,
      comments: [
        { commentText: 'split the enum change', anchorRequest: quote('partially_refunded') },
      ],
    }),
  )
})

for (const sync of [
  'not-sync',
  'missing',
  'no-agent-id',
  'bad-outputs',
  'bad-frontmatter',
] as const)
  scenario(`I02 iterate without the sibling cascade (${sync})`, async (h) => {
    const w = await world(h, { kind: 'inline', sibling: true, syncAgent: sync })
    await call(h, 'iterate', () =>
      command(w.db, w.appHome).submit({
        ...owner(),
        nodeRunId: w.reviewRunId,
        decision: 'iterated',
        expectedReviewIteration: 0,
      }),
    )
  })

scenario('I03 iterate multi paths with per-document comments', async (h) => {
  const w = await world(h, { kind: 'multi-paths', rollback: true })
  const [d0, , d2] = w.docs.map((doc) => doc.id)
  await call(h, 'iterate with comments on two documents', () =>
    command(w.db, w.appHome).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'iterated',
      expectedReviewIteration: 0,
      comments: [
        { commentText: 'third', docVersionId: d2!, anchorRequest: quote('steps for cases/c.md') },
        { commentText: 'first', docVersionId: d0!, anchorRequest: quote('steps for cases/a.md') },
      ],
    }),
  )
})

scenario('D01 return-decision: approve', async (h) => {
  const w = await world(h, { kind: 'inline', returnDecision: true })
  await call(h, 'approve returns the decision', () =>
    command(w.db, w.appHome).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'approved',
      expectedReviewIteration: 0,
    }),
  )
})

scenario('D02 return-decision: reject with a reason', async (h) => {
  const w = await world(h, { kind: 'inline', returnDecision: true })
  await call(h, 'reject returns the decision and its reason', () =>
    command(w.db, w.appHome).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'rejected',
      rejectReason: 'not the right scope',
      expectedReviewIteration: 0,
    }),
  )
})

scenario('L01 legacy gate: the decision backfills revision 1', async (h) => {
  const w = await world(h, { kind: 'inline', legacy: true })
  await call(h, 'approve a legacy gate', () =>
    command(w.db, w.appHome).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'approved',
      expectedReviewIteration: 0,
    }),
  )
})

scenario('L02 legacy gate: a stale expected gate revision rolls the backfill back', async (h) => {
  const w = await world(h, { kind: 'inline', legacy: true })
  await call(h, 'expected gate revision 5', () =>
    command(w.db, w.appHome).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'approved',
      expectedReviewIteration: 0,
      expectedGateRevision: 5,
    }),
  )
})

scenario('S01 admission refusals', async (h) => {
  const w = await world(h, { kind: 'inline' })
  const port = () => command(w.db, w.appHome)
  const base = {
    ...owner(),
    nodeRunId: w.reviewRunId,
    decision: 'approved' as const,
    expectedReviewIteration: 0,
  }
  await call(h, 'an unknown review run', () => port().submit({ ...base, nodeRunId: 'nr_unknown' }))
  await call(h, 'a stale review iteration', () =>
    port().submit({ ...base, expectedReviewIteration: 3 }),
  )
  await call(h, 'a stranger', () =>
    port().submit({ ...base, actor: actor(STRANGER), authorRole: 'user' as never }),
  )
  await patchTaskFixture(w.db, { id: w.taskId }, { sourceTerminationFence: 'closed' })
  await call(h, 'a closed source fence refuses a reject', () =>
    port().submit({ ...base, decision: 'rejected', rejectReason: 'x' }),
  )
  await patchTaskFixture(w.db, { id: w.taskId }, { sourceTerminationFence: null, status: 'done' })
  await call(h, 'a done task', () => port().submit(base))
})

scenario('S02 refusals before admission and on the document set', async (h) => {
  const w = await world(h, { kind: 'inline' })
  const port = () => command(w.db, w.appHome)
  const base = {
    ...owner(),
    nodeRunId: w.reviewRunId,
    decision: 'approved' as const,
    expectedReviewIteration: 0,
  }
  const { docVersions } = tablesOf(w.db)
  await w.db
    .update(docVersions)
    .set({ decision: 'superseded' })
    .where(sql`${docVersions.id} = ${w.docs[0]!.id}`)
  await call(h, 'no pending document', () => port().submit(base))
})

scenario('S03 a corrupt frozen snapshot', async (h) => {
  const w = await world(h, { kind: 'inline', snapshot: 'corrupt' })
  await call(h, 'approve', () =>
    command(w.db, w.appHome).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'approved',
      expectedReviewIteration: 0,
    }),
  )
})

scenario('S04 a review run that is not awaiting', async (h) => {
  const w = await world(h, { kind: 'inline' })
  await call(h, 'approve twice: the second is a new payload on a closed run', () =>
    command(w.db, w.appHome).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'approved',
      expectedReviewIteration: 0,
    }),
  )
  await call(h, 'reject after the approve', () =>
    command(w.db, w.appHome).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'rejected',
      rejectReason: 'late',
      expectedReviewIteration: 0,
    }),
  )
})

// The commit point: a concurrent writer between the preparation and the transaction (the hook runs at the first body
// read), one world each.
const hooked = (
  name: string,
  spec: WorldSpec,
  hook: (w: World) => Promise<void>,
  args: (w: World) => Record<string, unknown>,
) =>
  scenario(name, async (h) => {
    const w = await world(h, spec)
    state.hook = () => hook(w)
    await call(h, 'decide', () =>
      command(w.db, w.appHome).submit(
        args(w) as unknown as Parameters<ReturnType<typeof command>['submit']>[0],
      ),
    )
  })
const approve = (w: World) => ({
  ...owner(),
  nodeRunId: w.reviewRunId,
  decision: 'approved',
  expectedReviewIteration: 0,
})
hooked(
  'C01 commit point: the actor left the task',
  { kind: 'inline' },
  async (w) => {
    const { taskCollaborators } = tablesOf(w.db)
    await w.db.delete(taskCollaborators).where(sql`${taskCollaborators.userId} = ${MEMBER}`)
  },
  (w) => ({ ...approve(w), ...member() }),
)
hooked(
  'C02 commit point: the task was canceled',
  { kind: 'inline' },
  async (w) => {
    await patchTaskFixture(w.db, { id: w.taskId }, { status: 'canceled' })
  },
  approve,
)
hooked(
  'C03 commit point: the document was decided concurrently',
  { kind: 'inline' },
  async (w) => {
    const { docVersions } = tablesOf(w.db)
    await w.db
      .update(docVersions)
      .set({ decision: 'approved' })
      .where(sql`${docVersions.id} = ${w.docs[0]!.id}`)
  },
  approve,
)
hooked(
  'C04 commit point: a selected document was decided concurrently',
  { kind: 'multi-paths' },
  async (w) => {
    const { docVersions } = tablesOf(w.db)
    await w.db
      .update(docVersions)
      .set({ decision: 'approved' })
      .where(sql`${docVersions.id} = ${w.docs[1]!.id}`)
  },
  (w) => ({
    ...approve(w),
    selections: w.docs.map((doc) => ({ docVersionId: doc.id, selection: 'accepted' })),
  }),
)
hooked(
  'C05 commit point: the review run is gone',
  { kind: 'inline' },
  async (w) => {
    const { nodeRuns } = tablesOf(w.db)
    await w.db.delete(nodeRuns).where(sql`${nodeRuns.id} = ${w.reviewRunId}`)
  },
  approve,
)
hooked(
  'C06 commit point: another operation is active on the gate',
  { kind: 'inline' },
  async (w) => {
    await concurrentOperation(
      w,
      { ...approveRequest(w, 99, 1), actorUserId: STRANGER },
      'other-key',
      false,
    )
  },
  approve,
)
hooked(
  'C07 commit point: a concurrent daemon committed the same request',
  { kind: 'inline' },
  async (w) => {
    await concurrentOperation(w, approveRequest(w, 7, 1), 'same-key', true)
  },
  (w) => ({
    ...approve(w),
    idempotencyKey: 'same-key',
    expectedTaskRevision: 7,
    expectedGateRevision: 1,
  }),
)
hooked(
  'C08 commit point: a concurrent daemon began the same request',
  { kind: 'inline' },
  async (w) => {
    const request = approveRequest(w, 7, 1)
    await concurrentOperation(w, request, deriveHumanGateCompatibilityKey(request), false)
  },
  (w) => ({ ...approve(w), expectedTaskRevision: 7, expectedGateRevision: 1 }),
)
// The source termination fence closes (or merges) between the preparation and the commit: the commit point's re-read
// of the task refuses the rerun before any write (the node-run helpers would refuse it too, after the reruns' statements).
hooked(
  'C09 commit point: the source termination fence closed under a reject',
  { kind: 'inline' },
  async (w) => {
    await patchTaskFixture(w.db, { id: w.taskId }, { sourceTerminationFence: 'closed' })
  },
  (w) => ({ ...approve(w), decision: 'rejected', rejectReason: 'late' }),
)
hooked(
  'C10 commit point: the source termination fence merged under an iterate',
  { kind: 'inline' },
  async (w) => {
    await patchTaskFixture(w.db, { id: w.taskId }, { sourceTerminationFence: 'merged' })
  },
  (w) => ({ ...approve(w), decision: 'iterated' }),
)

scenario(
  "O01 the suites' signature: internal caller without an actor, three readers",
  async (h) => {
    const w = await world(h, { kind: 'multi-paths' })
    const base = { nodeRunId: w.reviewRunId, expectedReviewIteration: 0, author: 'system-test' }
    await call(h, 'no actor: the author role snapshot is written (content store reader)', () =>
      direct(w.db, w.appHome, {
        ...base,
        decision: 'iterated',
        authorRole: 'collaborator',
        comments: [
          {
            commentText: 'one',
            docVersionId: w.docs[0]!.id,
            anchorRequest: quote('steps for cases/a.md'),
          },
        ],
      }),
    )
  },
)

scenario("O02 the suites' signature: the default body reader", async (h) => {
  const w = await world(h, { kind: 'inline' })
  await call(h, 'no content store, no reader: the body read builds its own', () =>
    direct(
      w.db,
      w.appHome,
      { nodeRunId: w.reviewRunId, expectedReviewIteration: 0, decision: 'approved' },
      {
        content: 'none',
      },
    ),
  )
})

scenario("O03 the suites' signature: a given reader", async (h) => {
  const w = await world(h, { kind: 'inline' })
  await call(h, "the caller's reader wins over the content store", () =>
    direct(
      w.db,
      w.appHome,
      { nodeRunId: w.reviewRunId, expectedReviewIteration: 0, decision: 'approved' },
      {
        reader: 'given',
      },
    ),
  )
})

scenario('O04 the command port without a content store', async (h) => {
  const w = await world(h, { kind: 'inline' })
  await call(h, 'neither content nor review artifacts: the body read builds its own', () =>
    command(w.db, w.appHome, { content: 'none' }).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'approved',
      expectedReviewIteration: 0,
    }),
  )
})

scenario(
  'Q01 the node lock: a decision queues before a task-keyed writer issued right after it',
  async (h) => {
    const w = await world(h, { kind: 'inline' })
    await call(h, 'decision, then a task-keyed mutation in the same tick', async () => {
      const decided = direct(w.db, w.appHome, {
        ...owner(),
        nodeRunId: w.reviewRunId,
        decision: 'approved',
        expectedReviewIteration: 0,
      })
      const other = recordingQueue.serialize(w.taskId, {
        run: async () => {
          ev('competitor.run')
          return 'competitor'
        },
      })
      return await Promise.all([decided, other])
    })
  },
)

scenario('L03 legacy multi-document round inserted in reverse item order', async (h) => {
  const w = await world(h, { kind: 'multi-paths', legacy: true })
  await call(h, 'select all in reverse and approve', () =>
    command(w.db, w.appHome).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'approved',
      expectedReviewIteration: 0,
      selections: [...w.docs].reverse().map((doc) => ({
        docVersionId: doc.id,
        selection: doc.itemIndex === 1 ? ('not_accepted' as const) : ('accepted' as const),
      })),
    }),
  )
})

scenario('O05 the default body reader on a legacy gate', async (h) => {
  const w = await world(h, { kind: 'inline', legacy: true })
  await call(h, 'no content store, no reader: the default reader reads the legacy file', () =>
    direct(
      w.db,
      w.appHome,
      { nodeRunId: w.reviewRunId, expectedReviewIteration: 0, decision: 'approved' },
      {
        content: 'none',
      },
    ),
  )
})

scenario('R04 reject without rollback flag: no rollback scope is loaded', async (h) => {
  const w = await world(h, { kind: 'path', rollback: false })
  await call(h, 'reject', () =>
    command(w.db, w.appHome).submit({
      ...owner(),
      nodeRunId: w.reviewRunId,
      decision: 'rejected',
      rejectReason: 'not this time',
      expectedReviewIteration: 0,
    }),
  )
})

scenario(
  'R05 reject: a rerunnable node that never ran, a sibling with a fan-out child',
  async (h) => {
    const w = await world(h, {
      kind: 'inline',
      sibling: true,
      siblingChild: true,
      ghostRerun: true,
    })
    await call(h, 'reject', () =>
      command(w.db, w.appHome).submit({
        ...owner(),
        nodeRunId: w.reviewRunId,
        decision: 'rejected',
        rejectReason: 'start over',
        expectedReviewIteration: 0,
      }),
    )
  },
)

scenario(
  'R06 reject a list round: the sibling list round resets every pending document',
  async (h) => {
    const w = await world(h, { kind: 'multi-paths', sibling: true })
    await call(h, 'reject', () =>
      command(w.db, w.appHome).submit({
        ...owner(),
        nodeRunId: w.reviewRunId,
        decision: 'rejected',
        rejectReason: 'regenerate the cases',
        expectedReviewIteration: 0,
      }),
    )
  },
)

scenario('A07 a stale author role snapshot: the commit point records the fresh role', async (h) => {
  const w = await world(h, { kind: 'inline' })
  await call(h, 'a collaborator decides with an owner snapshot', () =>
    command(w.db, w.appHome).submit({
      actor: actor(MEMBER),
      authorRole: 'owner',
      nodeRunId: w.reviewRunId,
      decision: 'approved',
      expectedReviewIteration: 0,
      comments: [{ commentText: 'looks right', anchorRequest: quote('export job nightly') }],
    }),
  )
})

export const REVIEW_DECISION_GOLDEN_SCENARIOS = [...scenarios.keys()]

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
export async function recordReviewDecisionGolden(
  harness: ProviderHarness,
  name: string,
): Promise<readonly ReviewDecisionGoldenCall[]> {
  calls = []
  full = []
  lockSeq = 0
  await freezePlannerStatistics(harness)
  state.db = harness.db
  const detachCollaboration = attachCollaborationFactChanges(harness.db, {
    changed: (change) => ev('sink.collaboration', change),
  })
  const detachTask = attachTaskFactChanges(harness.db, {
    changed: (change) => ev('sink.task', change),
  })
  try {
    await scenarios.get(name)!(harness)
  } finally {
    detachCollaboration()
    detachTask()
    state.hook = null
    state.content = null
  }
  return calls
}

/** The full normalized records of the last recorded scenario (diagnostics and the gate's deep comparison). */
export function lastReviewDecisionFullRecords(): readonly ReviewDecisionFullRecord[] {
  return full
}
