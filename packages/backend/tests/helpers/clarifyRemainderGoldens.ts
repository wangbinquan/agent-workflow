// RFC-693 (RFC-294 S15 batch 11) — the clarify remainder's dual-engine goldens: one world per scenario, driven through the
// entry points whose signatures RFC-693 keeps — the clarify decision command (`createClarifyDecisionCommand(...).submit`,
// the port the REST and MCP quick decisions converge on; and, for the decision participant's staleness refusal that no
// command reaches, the HEAD-signature `prepareClarifyDecision` with the automatic dispatch of `./clarifyUseCases`), the
// terminal sweep command (`createHumanGateTerminalSweepCommand(...).run`, also through the task-lifecycle consumer
// `task-terminal-gate-close`), the route operations' draft save (`createCollaborationRouteOperations(...).clarify
// .saveDraft`, the port the REST and MCP drafts converge on), the follow-up store (`createClarifyFollowupStore`, directly
// and under the follow-up operations with a scripted generator) and the workgroup ask gate through the workgroup turns
// persistence (`createWorkgroupTurnsPersistence(...).clarifyAllowed`). Recorded at HEAD fccd590 (before the five items
// moved to application) into `tests/fixtures/rfc693-clarify-remainder-goldens.json` and replayed on the moved code, never
// re-recorded.
//
// Per call it keeps the outcome (the response's hash, or the error's class, code, category, message and details), every
// side event in order — locks A / B, task-execution's participant factories and calls (with the handle they were given:
// root or transaction, and their arguments), the decision journal's calls (with their handle), the compiled-E2E barrier,
// the after-commit publication (with its handle), the collaboration facts hint (RFC-633), the draft and follow-up frames,
// memory distillation, the scripted follow-up generator, clock draws (`Date.now`, except the PostgreSQL runtime's own
// connection bookkeeping) and id draws (`ulid`) made by backend source — each with the number of statements dispatched
// before it, a hash of the events' details, a hash of the whole statement stream (SQL, bound values, failures and — on
// PostgreSQL — the connection each ran on: the pool, a reserved connection or a transaction's; BEGIN / COMMIT / ROLLBACK
// included), a hash of the per-table row difference, the committed events' identities and the log lines (the
// slow-statement logger is timing, not behaviour, and is dropped).
//
// Races are one-shot hooks on a named call (a participant factory or call, or a clock draw inside the draft's write — the
// draft path makes no participant call; a clock hook runs synchronously and only on SQLite, whose statements are
// synchronous). A SQLite writer-contention replay is a one-shot `SQLITE_BUSY` thrown by a named call inside the
// transaction (the callback runs again with its own draws); PostgreSQL's transactions do not replay, so the PostgreSQL
// half runs the same call without the injection.
//
// Determinism (docs/dev-gotchas.md, 双引擎入库黄金): ULIDs, digests and wall-clock values are numbered or masked by first
// appearance (wall clock 1.7e12–4.1e12 and ISO 2025–2099 on word boundaries); the row difference is taken on rows whose
// wall-clock values are already masked and sorted again once their ids are numbered. On PostgreSQL each scenario first
// turns autovacuum off for its database's tables (the sweep's open rounds, the cancels' `RETURNING` and the follow-up's
// round read have no `ORDER BY`), worlds whose order is read are seeded by inserts only, and the question dispatch's
// frontier mint plans (the decision's post-seal dispatch) are kept as multiset windows delimited by event positions, their
// ids and digests masked before sorting (RFC-685 §2). The follow-up activity registry is module-level and keyed by clarify
// run: every scenario uses fresh runs, and the one scenario that generates (F03) must leave its run unregistered. The log
// level is pinned to info; race hooks and contention scripts are cleared when a recording starts (RFC-689 implementation
// gate).
import { mock } from 'bun:test'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import * as ulidModule from 'ulid'
import {
  ClarifyQuestionSchema,
  clarifyContentKey,
  wgClarifyAskerKey,
  clarifyFollowupContext,
  type ClarifyAnswer,
  type ClarifyFollowup,
  type ClarifyQuestion,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import * as barrierModule from '@/modules/collaboration/infrastructure/humanGateDecisionE2eBarrier'
import * as journalModule from '@/modules/collaboration/infrastructure/humanGateOperationJournal'
import * as factModule from '@/modules/collaboration/infrastructure/collaborationFactChanges'
import * as runtimeModule from '@/platform/events/committed/runtime'
import { createClarifyFollowupOperations } from '@/modules/collaboration/application/clarifyFollowup'
import type { ClarifyDecisionCommandPort } from '@/modules/collaboration/application/ports/clarifyDecisionCommand'
import type { CollaborationClarifyDraftEventPublisher } from '@/modules/collaboration/application/ports/collaborationRouteOperations'
import type { CollaborationMemoryDistillPort } from '@/modules/collaboration/application/ports/taskFeedbackMemoryDistill'
import {
  canonicalHumanGateRequestHash,
  canonicalHumanGateValueJson,
  deriveHumanGateCompatibilityKey,
  type CanonicalHumanGateRequest,
} from '@/modules/collaboration/domain/canonicalGateRequest'
import {
  decodeClarifyDecisionManifest,
  encodeClarifyDecisionManifest,
  encodeClarifyDecisionReceipt,
} from '@/modules/collaboration/domain/clarifyDecision'
import { createClarifyFollowupActivity } from '@/modules/collaboration/infrastructure/clarifyFollowupActivity'
import { createClarifyDecisionCommand } from '@/modules/collaboration/infrastructure/clarifyDecisionCommand'
import { createClarifyFollowupStore } from '@/modules/collaboration/infrastructure/clarifyFollowupStore'
import { createCollaborationRouteOperations } from '@/modules/collaboration/infrastructure/collaborationRouteOperations'
import { createHumanGateTerminalSweepCommand } from '@/modules/collaboration/infrastructure/humanGateTerminalSweep'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import { createWorkgroupClarifyAskGate } from '@/modules/collaboration/public/participants'
import { createTaskLifecycleDurableConsumerDefinitions } from '@/modules/task-execution/application/taskLifecycleConsumers'
import { createWorkgroupTurnsPersistence } from '@/modules/task-execution/infrastructure/workgroupTurnsPersistence'
import { configureLogger, setLoggerStdoutWriterForTest } from '@/platform/logging/logger'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { autoDispatchClarifyRound, prepareClarifyDecision } from './clarifyUseCases'
import { dispatchedConnection, type DispatchedStatement } from './statementRecorder'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { o2Ports } from './o2Closure'
import {
  clarifyRoundFixture,
  nodeRunFixture,
  patchClarifyRoundFixture,
  patchNodeRunFixture,
  patchTaskFixture,
  readTaskFixtures,
} from './model'
import {
  CC,
  CL,
  DESIGNER,
  ASKER,
  freshTaskId,
  liveDef,
  mkQ,
  seedRun,
  seedTask,
} from './questionDispatchFixture'
import { taskExecutionParticipants } from './taskExecutionParticipantBindings'
import type { ProviderHarness } from './eachProvider'

// ---------------------------------------------------------------- instrumentation
type Ev = { at: number; kind: string; detail?: unknown }
/** A one-shot hook that runs (unrecorded as events) before the named call delegates. */
type Hook = { readonly call: string; readonly run: () => Promise<void> }
/** A one-shot synchronous hook on the named clock draw count (SQLite only: its statements are synchronous). */
type ClockHook = { remaining: number; readonly run: () => void }
const state = {
  recording: null as null | { dispatched: DispatchedStatement[]; stop(): void },
  events: [] as Ev[],
  logs: [] as string[],
  active: false,
  db: null as object | null,
  provider: 'sqlite' as string,
  hook: null as Hook | null,
  clockHook: null as ClockHook | null,
  /** SQLite only: a one-shot writer-contention failure thrown by the named call (its n-th occurrence). */
  busy: null as null | { readonly call: string; remaining: number },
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
  if (state.active && drawnBySource() && !drawnByDriver()) {
    ev('clock')
    const hook = state.clockHook
    if (hook !== null) {
      hook.remaining -= 1
      if (hook.remaining === 0) {
        state.clockHook = null
        hook.run()
      }
    }
    contended('clock')
  }
  return ORIGINAL.now.call(Date)
}

/** The test bindings with every task-execution factory, participant call and the locks observed (with their handle). */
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
      const lock = permits.getTaskWriteSem(taskId)
      return {
        ...lock,
        run: <T>(fn: () => Promise<T>) => {
          ev('lockA.request', { taskId })
          return lock.run(async () => {
            ev('lockA.enter', { taskId })
            try {
              return await fn()
            } finally {
              ev('lockA.exit', { taskId })
            }
          })
        },
      }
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
  async enqueue(input) {
    ev('memory.enqueue', input)
    return { jobId: 'job' }
  },
}
const frames = (kind: string): CollaborationClarifyDraftEventPublisher => ({
  async publish(input) {
    ev(kind, input)
  },
})
const ACTOR = { user: { id: 'u1' } } as Parameters<ClarifyDecisionCommandPort['submit']>[0]['actor']
/** The clarify decision command (the port the REST and MCP quick decisions converge on). */
function decide(
  db: PersistenceDb,
  origin: string,
  answers: ClarifyAnswer[],
  extra: Partial<Parameters<ClarifyDecisionCommandPort['submit']>[0]> = {},
) {
  return createClarifyDecisionCommand(db, memory, o2Ports(db).taskLock, {
    taskExecutionParticipants: observedParticipants(),
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    // RFC-697: the application's follow-up registry (no scenario holds a generation across a decision).
    clarifyFollowups: createClarifyFollowupActivity(),
  }).submit({
    actor: ACTOR,
    actorRole: 'owner',
    nodeRunId: origin,
    answers,
    directive: 'continue',
    ...extra,
  })
}
/** The terminal sweep command. */
function sweep(db: PersistenceDb, input: { taskId: string; cause: string; now?: number }) {
  return createHumanGateTerminalSweepCommand(db, observedParticipants()).run(input)
}
/** The task-lifecycle consumer `task-terminal-gate-close`, bound to the sweep as the daemon binds it. */
async function terminalConsumer(db: PersistenceDb, taskId: string, status: 'done' | 'canceled') {
  const consumer = createTaskLifecycleDurableConsumerDefinitions({
    events: {} as never,
    async closeTerminalGates(id, terminal) {
      await createHumanGateTerminalSweepCommand(db, observedParticipants()).run({
        taskId: id,
        cause: `task-${terminal}`,
      })
    },
    notifyChildBudget: async () => {},
    notifyExecutionWatch: async () => {},
    nudgeWorkspacePrune: async () => {},
    enqueueTaskRunDistill: async () => {},
  }).find((definition) => definition.id === 'task-terminal-gate-close')!
  const iso = '2026-12-11T00:00:00.000Z'
  await consumer.handle({
    eventId: 'ev-rfc693',
    eventGroupId: 'grp-rfc693',
    eventGroupOrdinal: 0,
    schemaVersion: 1,
    producer: 'task-execution',
    family: 'task-lifecycle',
    aggregate: { kind: 'task', id: taskId, seq: 1 },
    operationRef: 'op-rfc693',
    correlationRef: null,
    causationRef: null,
    occurredAt: iso,
    type: 'task.lifecycle-transitioned.v1',
    payload: {
      taskId,
      lifecycleRevision: 2,
      previousStatus: 'awaiting_human',
      status,
      updatedAt: iso,
      errorSummary: null,
      nodeChanges: [],
      workspacePruneClaim: null,
      sourceTerminationEffectRef: null,
      continuationHandoff: false,
    },
  } as never)
}
/** The route operations' draft save (the port the REST and MCP drafts converge on). */
function draft(
  db: PersistenceDb,
  request: {
    intermediaryNodeRunId: string
    roundId: string
    questionId: string
    value: ClarifyAnswer | Record<string, unknown>
  },
) {
  return createCollaborationRouteOperations({
    taskExecutionParticipants: observedParticipants(),
    taskRolePolicy: {} as never,
    historyRestrictions: {} as never,
    taskLock: {} as never,
    db,
    clarifyDraftEvents: frames('draftFrame'),
    clarifyFollowups: createClarifyFollowupActivity(),
  }).clarify.saveDraft({
    ...request,
    value: request.value as never,
    editor: { userId: 'u1', displayName: 'Reviewer', role: 'owner' },
  })
}
const EDITOR = { userId: 'u1', displayName: 'Reviewer', role: 'owner' as const }
/** The follow-up store (the follow-up operations' port; the round detail reads its status). */
function followupStore(db: PersistenceDb) {
  return createClarifyFollowupStore(db, observedParticipants(), frames('followupFrame'))
}
/** The workgroup turns persistence's ask gate (the turn engine asks it before each worker turn). */
function askGate(
  db: PersistenceDb,
  input: Parameters<ReturnType<typeof createWorkgroupClarifyAskGate>['allowed']>[0],
) {
  return createWorkgroupTurnsPersistence({
    db,
    createAgentExecutionQueries: (() => {
      throw new Error('not read by the ask gate')
    }) as never,
    hostLedgerFactory: { inTransaction: () => ({}) as never },
    clarifyAskGate: createWorkgroupClarifyAskGate(db, observedParticipants()),
  }).clarifyAllowed(input)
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
/** zod's issue wording is the toolchain's, not the code's (RFC-682 §7 item 4). */
const toolchainMasked = (message: string) =>
  message.replace(/^(answer for question '[^']*': ).*$/s, '$1<ZOD>')
function describeError(error: unknown) {
  const e = error as { code?: unknown; category?: unknown; message?: string; details?: unknown }
  return {
    class: (error as object)?.constructor?.name ?? typeof error,
    code: e.code ?? null,
    category: e.category ?? null,
    // A JSON.parse failure is worded by the engine (Bun's), not by the code: keep only its class.
    message:
      error instanceof SyntaxError ? '<engine>' : toolchainMasked(e.message ?? String(error)),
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
 * On PostgreSQL the question dispatch's frontier mint plans' `Promise.all` (each plan: task-execution's run read, its
 * family history read, one `ulid()`) runs on the pool and completes in network order. The window runs from the first
 * plan's run read event to the last plan's id draw: its statements and its events are kept as sorted multisets (ids and
 * digests masked first), the events folded into one `planWindow` event at the window's first position (RFC-685 §2).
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
  return { statements: outStatements, events: outEvents }
}

/** One recorded call: outcome, side events (with the statements before each), hashes, committed identities, logs. */
export interface ClarifyRemainderGoldenCall {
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
export interface ClarifyRemainderFullRecord {
  readonly label: string
  readonly outcome: unknown
  readonly statements: readonly unknown[]
  readonly events: readonly Ev[]
  readonly logs: readonly string[]
  readonly diff: Record<string, { removed: string[]; added: string[] }>
}
let calls: ClarifyRemainderGoldenCall[] = []
let full: ClarifyRemainderFullRecord[] = []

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
  state.clockHook = null
  state.busy = null
  const raw = state.recording!.dispatched.map((s) => ({
    sql: s.sql,
    values: clone(s.values),
    ...(s.failedWith === undefined ? {} : { failedWith: s.failedWith }),
    ...(dispatchedConnection(s) === undefined ? {} : { connection: dispatchedConnection(s) }),
  }))
  state.recording!.stop()
  state.recording = null
  const after = await dump(harness)
  const windowed = planWindows(harness.applicationBinding.provider, raw, state.events)
  const record = normalize({
    statements: windowed.statements,
    events: windowed.events,
    logs: state.logs,
    outcome,
    diff: diff(before, after),
  }) as Omit<ClarifyRemainderFullRecord, 'label'> & { statements: unknown[]; events: Ev[] }
  for (const table of Object.values(record.diff)) {
    table.removed.sort()
    table.added.sort()
  }
  full.push({ label, ...record })
  const committed = (record.diff['committed_events']?.added ?? []).map((row) => {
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
const fixtureId = (prefix: string) => `${prefix}_${fixtureUlid()}`
/** A creation time per seeded row, strictly increasing (no `ORDER BY` tie anywhere). */
let clockTick = 1_780_000_000_000
const nextTime = () => (clockTick += 1_000)

const ans = (questionId: string, index = 0): ClarifyAnswer => ({
  questionId,
  selectedOptionIndices: [index],
  selectedOptionLabels: [index === 0 ? 'A' : 'B'],
  customText: '',
})
const mindmapQ = (qid: string, categoryPath: string[] = ['Scope']): ClarifyQuestion =>
  ClarifyQuestionSchema.parse({
    id: qid,
    title: `Question ${qid}`,
    kind: 'single',
    options: ['A', 'B'],
    mindmap: { categoryPath },
  })
/** The task's workflow with the self clarify node in mindmap mode (two configured categories). */
function mindmapDefinition(): WorkflowDefinition {
  const definition = liveDef() as unknown as { nodes: Record<string, unknown>[] }
  return {
    ...definition,
    nodes: definition.nodes.map((node) =>
      node['id'] === CL
        ? {
            ...node,
            interactionMode: 'mindmap',
            mindmap: {
              categories: [['Scope'], ['Reliability', 'Recovery']],
              instructions: 'Ask well.',
            },
          }
        : node,
    ),
  } as unknown as WorkflowDefinition
}

/**
 * A round (inserted, never updated afterwards unless the scenario says so): its asking run and its clarify run (in the
 * given status), the round row in the given status with the given questions.
 */
async function round(
  db: PersistenceDb,
  taskId: string,
  spec: {
    kind: 'self' | 'cross'
    status?: 'awaiting_human' | 'answered' | 'canceled'
    runStatus?: string
    questions: ClarifyQuestion[]
    questionsJson?: string
    iteration?: number
  },
): Promise<{ roundId: string; origin: string }> {
  const status = spec.status ?? 'awaiting_human'
  const askingRun = await seedRun(db, taskId, spec.kind === 'cross' ? ASKER : DESIGNER, {
    status: 'done',
  })
  const origin = await seedRun(db, taskId, spec.kind === 'cross' ? CC : CL, {
    status: spec.runStatus ?? (status === 'awaiting_human' ? 'awaiting_human' : 'done'),
  })
  const roundId = fixtureId('cr')
  await clarifyRoundFixture(db, {
    id: roundId,
    taskId,
    kind: spec.kind,
    askingNodeId: spec.kind === 'cross' ? ASKER : DESIGNER,
    askingNodeRunId: askingRun,
    intermediaryNodeId: spec.kind === 'cross' ? CC : CL,
    intermediaryNodeRunId: origin,
    targetConsumerNodeId: spec.kind === 'cross' ? DESIGNER : null,
    iteration: spec.iteration ?? 0,
    questions: spec.questionsJson ?? JSON.stringify(spec.questions),
    answers: status === 'answered' ? JSON.stringify(spec.questions.map((q) => ans(q.id))) : '[]',
    directive: 'continue',
    status,
    answeredAt: status === 'answered' ? nextTime() : null,
    createdAt: nextTime(),
  })
  return { roundId, origin }
}
async function openTask(db: PersistenceDb, options: { mindmap?: boolean } = {}) {
  const taskId = freshTaskId()
  await seedTask(db, taskId)
  if (options.mindmap === true)
    await patchTaskFixture(
      db,
      { id: taskId },
      { workflowSnapshot: JSON.stringify(mindmapDefinition()) },
    )
  await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
  return taskId
}
async function lifecycleRevision(db: PersistenceDb, taskId: string): Promise<number> {
  return (await readTaskFixtures(db, { id: taskId }))[0]!.lifecycleEventRevision
}
const journalOf = (db: PersistenceDb) =>
  new ORIGINAL.journal(o2Ports(db).taskLock, epoch2RuntimeTestPorts(db).historyRestrictions)
/** A committed legacy seed of the clarify gate (its revision becomes 1), as the journal writes one. */
async function seedLegacyGate(db: PersistenceDb, taskId: string, origin: string) {
  const gateRef = `clarify:${origin}`
  const at = nextTime()
  await databaseSessionFor(db).transaction(async (tx) => {
    const journal = journalOf(db)
    const begun = await journal.beginTx({
      tx,
      operationId: fixtureId('op'),
      request: {
        schemaVersion: 1,
        taskId,
        gateKind: 'clarify',
        operationKind: 'legacy-seed',
        gateRef,
        actorUserId: null,
        expectedTaskRevision: await lifecycleRevision(db, taskId),
        expectedGateRevision: 0,
        payload: { kind: 'legacy-seed', factDigest: 'f'.repeat(64) },
      },
      idempotencyKey: `legacy:clarify:${origin}:1`,
      now: at,
    })
    await journal.commitTx({
      tx,
      operationId: begun.operation.id,
      expectedClaimEpoch: begun.operation.claimEpoch,
      receiptJson: canonicalHumanGateValueJson({
        schemaVersion: 1,
        kind: 'legacy-seed',
        gateRef,
        gateRevision: 1,
      }),
      now: at,
    })
    await journal.completeTx({
      tx,
      operationId: begun.operation.id,
      expectedClaimEpoch: begun.operation.claimEpoch,
      now: at,
    })
  })
}
/** The decide request the command builds for this world (HEAD's payload shape, built here from the domain codecs). */
function decideRequest(input: {
  taskId: string
  origin: string
  roundId: string
  actorUserId: string
  answers: readonly ClarifyAnswer[]
  taskRevision: number
  gateRevision: number
}): CanonicalHumanGateRequest {
  return {
    schemaVersion: 1,
    taskId: input.taskId,
    gateKind: 'clarify',
    operationKind: 'decide',
    gateRef: `clarify:${input.origin}`,
    actorUserId: input.actorUserId,
    expectedTaskRevision: input.taskRevision,
    expectedGateRevision: input.gateRevision,
    payload: {
      kind: 'clarify-decision',
      roundId: input.roundId,
      directive: 'continue',
      answersJson: canonicalHumanGateValueJson(input.answers),
      releaseGate: true,
      actorRole: 'owner',
    },
  }
}
/** A decide operation row written directly (fixed id): any state, manifest and receipt the scenario needs. */
async function seedDecideOperation(
  db: PersistenceDb,
  row: {
    id: string
    request: CanonicalHumanGateRequest
    idempotencyKey: string
    state: 'preparing' | 'completed'
    resultGateRevision: number | null
    manifestJson: string
    receiptJson: string | null
  },
) {
  const { collaborationGateOperations } = tablesOf(db)
  const at = nextTime()
  await insertOne(db, collaborationGateOperations, {
    id: row.id,
    taskId: row.request.taskId,
    gateKind: 'clarify',
    operationKind: 'decide',
    gateRef: row.request.gateRef,
    idempotencyKey: row.idempotencyKey,
    requestHash: canonicalHumanGateRequestHash(row.request),
    actorUserId: row.request.actorUserId,
    expectedTaskRevision: row.request.expectedTaskRevision,
    expectedGateRevision:
      row.resultGateRevision === null
        ? row.request.expectedGateRevision
        : row.resultGateRevision - 1,
    resultGateRevision: row.resultGateRevision,
    state: row.state,
    claimEpoch: 1,
    claimExpiresAt: row.state === 'preparing' ? at + 3_600_000 : null,
    schemaVersion: 1,
    manifestJson: row.manifestJson,
    receiptJson: row.receiptJson,
    failureJson: null,
    createdAt: at,
    updatedAt: at,
    committedAt: row.receiptJson === null ? null : at,
    completedAt: row.state === 'completed' ? at : null,
  })
}

type Scenario = (harness: ProviderHarness) => Promise<void>
const scenarios = new Map<string, Scenario>()
const scenario = (name: string, body: Scenario) => void scenarios.set(name, body)

// ---- the quick decision (the clarify decision command)
scenario('D01 a fresh decision seeds the legacy gate revision; its replay', async (h) => {
  const db = h.db
  const taskId = await openTask(db)
  const world = await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
  await call(h, 'fresh (legacy seed taken)', () =>
    decide(db, world.origin, [ans('q1')], { idempotencyKey: 'k1' }),
  )
  await call(h, 'replay with the key', () =>
    decide(db, world.origin, [ans('q1')], { idempotencyKey: 'k1' }),
  )
  await call(h, 'same key, another request', () =>
    decide(db, world.origin, [ans('q1', 1)], { idempotencyKey: 'k1' }),
  )
})
scenario('D02 a gate already at revision 1 takes no seed', async (h) => {
  const db = h.db
  const taskId = await openTask(db)
  const world = await round(db, taskId, { kind: 'self', questions: [mkQ('q1'), mkQ('q2')] })
  await seedLegacyGate(db, taskId, world.origin)
  await call(h, 'decision on revision 1', () => decide(db, world.origin, [ans('q1'), ans('q2')]))
  await call(h, 'replay without a key', () => decide(db, world.origin, [ans('q1'), ans('q2')]))
})
scenario('D03 a second decision on the same gate', async (h) => {
  const db = h.db
  const taskId = await openTask(db)
  const world = await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
  await call(h, 'first decision', () =>
    decide(db, world.origin, [ans('q1')], { idempotencyKey: 'first' }),
  )
  // The gate opens again on the same clarify run (an operator reopening): the round and its run wait for a human again.
  await patchClarifyRoundFixture(
    db,
    { id: world.roundId },
    { status: 'awaiting_human', answers: '[]', answeredAt: null },
  )
  await patchNodeRunFixture(db, { id: world.origin }, { status: 'awaiting_human' })
  await patchTaskFixture(db, { id: taskId }, { status: 'awaiting_human' })
  const { taskQuestions } = tablesOf(db)
  await db
    .update(taskQuestions)
    .set({ sealedAt: null, sealedBy: null, stagedAt: null, dispatchedAt: null, dispatchedBy: null })
    .where(sql`${taskQuestions.originNodeRunId} = ${world.origin}`)
  await call(h, 'second decision (revision 2 captured, no seed)', () =>
    decide(db, world.origin, [ans('q1', 1)], { idempotencyKey: 'second' }),
  )
})
scenario(
  'D04 the replay of a decision committed before the manifest carried the role',
  async (h) => {
    const db = h.db
    const taskId = await openTask(db)
    const world = await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
    await decide(db, world.origin, [ans('q1')], { idempotencyKey: 'legacy' })
    const { collaborationGateOperations } = tablesOf(db)
    const operation = (await db.select().from(collaborationGateOperations)).find(
      (row) => row.operationKind === 'decide' && row.taskId === taskId,
    )!
    const manifest = decodeClarifyDecisionManifest(operation.manifestJson)
    const payload = { ...manifest.request.payload } as Record<string, unknown>
    delete payload['actorRole']
    const legacy = { ...manifest, request: { ...manifest.request, payload } } as typeof manifest
    await db
      .update(collaborationGateOperations)
      .set({
        manifestJson: encodeClarifyDecisionManifest(legacy),
        requestHash: canonicalHumanGateRequestHash(legacy.request),
      })
      .where(sql`${collaborationGateOperations.id} = ${operation.id}`)
    await call(h, 'legacy request hash replays', () =>
      decide(db, world.origin, [ans('q1')], { idempotencyKey: 'legacy' }),
    )
  },
)
scenario("D05 another actor's committed decision is skipped", async (h) => {
  const db = h.db
  const taskId = await openTask(db)
  const world = await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
  await seedLegacyGate(db, taskId, world.origin)
  const request = decideRequest({
    taskId,
    origin: world.origin,
    roundId: world.roundId,
    actorUserId: 'u2',
    answers: [ans('q1')],
    taskRevision: await lifecycleRevision(db, taskId),
    gateRevision: 1,
  })
  await seedDecideOperation(db, {
    id: 'op_rfc693_other_actor',
    request,
    idempotencyKey: deriveHumanGateCompatibilityKey(request),
    state: 'completed',
    resultGateRevision: 2,
    manifestJson: encodeClarifyDecisionManifest({
      schemaVersion: 1,
      kind: 'clarify-decision',
      request,
      sourceNodeRunIds: [world.origin],
      workspaceRollbackPlan: null,
    }),
    receiptJson: '{"decided":"by u2"}',
  })
  await call(h, "u1 decides past u2's committed operation (revision 2 captured)", () =>
    decide(db, world.origin, [ans('q1')]),
  )
})
scenario('D06 a preparing operation under the derived key rolls the seal back', async (h) => {
  const db = h.db
  const taskId = await openTask(db)
  const world = await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
  await seedLegacyGate(db, taskId, world.origin)
  const request = decideRequest({
    taskId,
    origin: world.origin,
    roundId: world.roundId,
    actorUserId: 'u1',
    answers: [ans('q1')],
    taskRevision: await lifecycleRevision(db, taskId),
    gateRevision: 1,
  })
  await seedDecideOperation(db, {
    id: 'op_rfc693_preparing',
    request,
    idempotencyKey: deriveHumanGateCompatibilityKey(request),
    state: 'preparing',
    resultGateRevision: null,
    manifestJson: canonicalHumanGateValueJson(request),
    receiptJson: null,
  })
  await call(h, 'the in-transaction replay has no receipt: 409, the seal rolls back', () =>
    decide(db, world.origin, [ans('q1')]),
  )
})
scenario('D07 an explicit key bound to an uncommitted operation', async (h) => {
  const db = h.db
  const taskId = await openTask(db)
  const world = await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
  const request = decideRequest({
    taskId,
    origin: world.origin,
    roundId: world.roundId,
    actorUserId: 'u1',
    answers: [ans('q1', 1)],
    taskRevision: await lifecycleRevision(db, taskId),
    gateRevision: 1,
  })
  await seedDecideOperation(db, {
    id: 'op_rfc693_bound_key',
    request,
    idempotencyKey: 'kx',
    state: 'preparing',
    resultGateRevision: null,
    manifestJson: canonicalHumanGateValueJson(request),
    receiptJson: null,
  })
  await call(h, 'the root replay refuses the bound key (no transaction)', () =>
    decide(db, world.origin, [ans('q1')], { idempotencyKey: 'kx' }),
  )
})
scenario('D08 the in-transaction replay of a committed operation with a receipt', async (h) => {
  const db = h.db
  const taskId = await openTask(db)
  const world = await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
  await seedLegacyGate(db, taskId, world.origin)
  const taskRevision = await lifecycleRevision(db, taskId)
  // Committed at revision 2, so the preparation captures 2: the request the command builds carries 2.
  const request = decideRequest({
    taskId,
    origin: world.origin,
    roundId: world.roundId,
    actorUserId: 'u1',
    answers: [ans('q1')],
    taskRevision,
    gateRevision: 2,
  })
  await seedDecideOperation(db, {
    id: 'op_rfc693_receipt',
    request,
    idempotencyKey: deriveHumanGateCompatibilityKey(request),
    state: 'completed',
    resultGateRevision: 2,
    // Valid JSON the root replay cannot decode as a manifest (it skips the row); the journal's begin replays it by key
    // and hash.
    manifestJson: '{"schemaVersion":2}',
    receiptJson: encodeClarifyDecisionReceipt({
      schemaVersion: 1,
      kind: 'clarify-decision',
      decision: {
        operationId: 'op_rfc693_receipt',
        gate: { kind: 'clarify', ref: `clarify:${world.origin}` },
        gateRevision: 2,
        taskRevision,
        acceptedAt: 1_780_000_500_000,
        replayed: false,
      } as never,
      result: {
        taskId,
        roundId: world.roundId,
        continuationRef: 'continuation-rfc693',
        sealedQuestionIds: ['q1'],
        roundFullySealed: true,
      },
    }),
  })
  await call(h, 'the decision takes the receipt from the journal (no new operation)', () =>
    decide(db, world.origin, [ans('q1')]),
  )
})
scenario('D09 the decision participant refuses a round it was not prepared for', async (h) => {
  const db = h.db
  const taskId = await openTask(db)
  const prepared = await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
  const sealed = await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
  const handle = {
    db,
    taskExecutionParticipants: observedParticipants(),
    taskLock: o2Ports(db).taskLock,
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
  }
  await call(h, 'stale participant: 409 inside the seal, which rolls back', async () => {
    const decision = await prepareClarifyDecision({
      ...handle,
      taskId,
      originNodeRunId: prepared.origin,
      roundId: prepared.roundId,
      actorUserId: 'u1',
      actorRole: 'owner',
      answers: [ans('q1')],
      directive: 'continue',
      taskRevision: await lifecycleRevision(db, taskId),
      decision: {},
    })
    return await autoDispatchClarifyRound({
      ...handle,
      memoryDistillEnqueuer: memory,
      originNodeRunId: sealed.origin,
      answers: [ans('q1')],
      directive: 'continue',
      actor: { userId: 'u1', role: 'owner' },
      committedOperationId: decision.operationId,
      decisionParticipant: decision.participant,
    })
  })
})
scenario('D10 a SQLite writer contention replays the seal with the decision', async (h) => {
  const db = h.db
  const taskId = await openTask(db)
  const world = await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
  // The second begin is the decision's (the first is the legacy seed's): the seal transaction runs again whole.
  state.busy = { call: 'journal.beginTx', remaining: 2 }
  await call(h, 'contention at the decision begin, then the replayed seal commits', () =>
    decide(db, world.origin, [ans('q1')]),
  )
})

// ---- the terminal sweep
/** Self (run waiting), cross (run waiting), self (run already canceled) rounds and a waiting review gate run. */
async function sweepWorld(db: PersistenceDb) {
  const taskId = await openTask(db)
  const self = await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
  const cross = await round(db, taskId, { kind: 'cross', questions: [mkQ('q2')] })
  const late = await round(db, taskId, {
    kind: 'self',
    questions: [mkQ('q3')],
    runStatus: 'canceled',
  })
  const review = fixtureId('nr')
  await nodeRunFixture(db, {
    id: review,
    taskId,
    nodeId: 'review-gate',
    status: 'awaiting_human',
    retryIndex: 0,
    iteration: 0,
  })
  return { taskId, self, cross, late, review }
}
scenario('S01 a mixed sweep with an explicit clock', async (h) => {
  const world = await sweepWorld(h.db)
  await call(h, 'cancel, abandon, an already canceled run, the review gate', () =>
    sweep(h.db, { taskId: world.taskId, cause: 'task-canceled', now: 1_780_000_900_000 }),
  )
  await call(h, 'the second sweep finds nothing', () =>
    sweep(h.db, { taskId: world.taskId, cause: 'task-canceled', now: 1_780_000_901_000 }),
  )
})
scenario('S02 nothing to sweep, without a clock', async (h) => {
  const taskId = await openTask(h.db)
  await round(h.db, taskId, { kind: 'self', status: 'answered', questions: [mkQ('q1')] })
  await call(h, 'publishes an empty list', () => sweep(h.db, { taskId, cause: 'task-done' }))
})
scenario('S03 the task-lifecycle consumer sweeps a done and a canceled task', async (h) => {
  const done = await openTask(h.db)
  await round(h.db, done, { kind: 'self', questions: [mkQ('q1')] })
  await call(h, 'done', () => terminalConsumer(h.db, done, 'done'))
  const canceled = await openTask(h.db)
  await round(h.db, canceled, { kind: 'cross', questions: [mkQ('q1')] })
  await call(h, 'canceled', () => terminalConsumer(h.db, canceled, 'canceled'))
})
scenario('S04 a round that left awaiting before its transition still counts', async (h) => {
  const db = h.db
  const taskId = await openTask(db)
  await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
  const second = await round(db, taskId, { kind: 'self', questions: [mkQ('q2')] })
  const { clarifyRounds } = tablesOf(db)
  // Between the first round's run cancel and the second round's transition, another writer answers the second round:
  // its transition changes nothing (false), and HEAD counts it anyway.
  state.hook = {
    call: 'createHumanGatePersistenceParticipantInTx.cancelClarifyRun',
    run: async () => {
      await db
        .update(clarifyRounds)
        .set({ status: 'answered' })
        .where(sql`${clarifyRounds.id} = ${second.roundId}`)
    },
  }
  await call(h, 'transition false, counted, the run canceled', () =>
    sweep(db, { taskId, cause: 'task-canceled', now: 1_780_000_902_000 }),
  )
})
scenario('S05 a SQLite writer contention replays the sweep', async (h) => {
  const world = await sweepWorld(h.db)
  state.busy = {
    call: 'createHumanGatePersistenceParticipantInTx.cancelTaskGateRuns',
    remaining: 1,
  }
  await call(h, 'the callback runs again; only the committed attempt is counted', () =>
    sweep(h.db, { taskId: world.taskId, cause: 'task-canceled', now: 1_780_000_903_000 }),
  )
})

// ---- the draft save (route operations)
scenario('W01 first save, update, another question', async (h) => {
  const db = h.db
  const taskId = await openTask(db)
  const world = await round(db, taskId, { kind: 'self', questions: [mkQ('q1'), mkQ('q2')] })
  const base = { intermediaryNodeRunId: world.origin, roundId: world.roundId }
  await call(h, 'first save (rows, ordinals, round flags)', () =>
    draft(db, { ...base, questionId: 'q1', value: { selectedOptionIndices: [0], customText: '' } }),
  )
  await call(h, 'update (revision 2, attribution)', () =>
    draft(db, {
      ...base,
      questionId: 'q1',
      value: { selectedOptionIndices: [1], customText: 'x' },
    }),
  )
  await call(h, 'another question (ordinal 1)', () =>
    draft(db, { ...base, questionId: 'q2', value: { selectedOptionIndices: [0], customText: '' } }),
  )
  await call(h, 'an answer beside a skip status is stored without the status', () =>
    draft(db, {
      ...base,
      questionId: 'q2',
      value: {
        selectedOptionIndices: [1],
        customText: '',
        decision: { status: 'deferred', rationale: 'later' },
      },
    }),
  )
})
scenario('W02 the draft refusals', async (h) => {
  const db = h.db
  const taskId = await openTask(db)
  const open = await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
  const other = await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
  const answered = await round(db, taskId, {
    kind: 'self',
    status: 'answered',
    questions: [mkQ('q1')],
  })
  const twice = await round(db, taskId, { kind: 'self', questions: [mkQ('q1'), mkQ('q1')] })
  const broken = await round(db, taskId, {
    kind: 'self',
    questions: [],
    questionsJson: '[not json',
  })
  const value = { selectedOptionIndices: [0], customText: '' }
  await call(h, 'unknown round', () =>
    draft(db, {
      intermediaryNodeRunId: open.origin,
      roundId: 'cr_missing',
      questionId: 'q1',
      value,
    }),
  )
  await call(h, "another origin's round", () =>
    draft(db, {
      intermediaryNodeRunId: open.origin,
      roundId: other.roundId,
      questionId: 'q1',
      value,
    }),
  )
  await call(h, 'not awaiting', () =>
    draft(db, {
      intermediaryNodeRunId: answered.origin,
      roundId: answered.roundId,
      questionId: 'q1',
      value,
    }),
  )
  await call(h, 'unknown question', () =>
    draft(db, {
      intermediaryNodeRunId: open.origin,
      roundId: open.roundId,
      questionId: 'zz',
      value,
    }),
  )
  await call(h, 'ambiguous question', () =>
    draft(db, {
      intermediaryNodeRunId: twice.origin,
      roundId: twice.roundId,
      questionId: 'q1',
      value,
    }),
  )
  await call(h, 'malformed questions', () =>
    draft(db, {
      intermediaryNodeRunId: broken.origin,
      roundId: broken.roundId,
      questionId: 'q1',
      value,
    }),
  )
})
scenario('W03 a question set changed under the draft (SQLite injection)', async (h) => {
  const db = h.db
  const taskId = await openTask(db)
  const world = await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
  if (h.applicationBinding.provider === 'sqlite') {
    const client = h.applicationBinding.db.$client
    // The draft's clock draw sits after its question-key lock and before its row reads: bump the round's question set
    // revision there, so the round flags' CAS finds another revision.
    state.clockHook = {
      remaining: 1,
      run: () => {
        client
          .query(
            'UPDATE clarify_rounds SET questions_revision = questions_revision + 1 WHERE id = ?',
          )
          .run(world.roundId)
      },
    }
  }
  await call(h, 'the round flags CAS refuses (SQLite), saves (PostgreSQL)', () =>
    draft(db, {
      intermediaryNodeRunId: world.origin,
      roundId: world.roundId,
      questionId: 'q1',
      value: { selectedOptionIndices: [0], customText: '' },
    }),
  )
})
scenario('W04 a SQLite writer contention replays the draft', async (h) => {
  const db = h.db
  const taskId = await openTask(db)
  const world = await round(db, taskId, { kind: 'self', questions: [mkQ('q1')] })
  state.busy = { call: 'clock', remaining: 1 }
  await call(h, 'the transaction runs again with its own clock', () =>
    draft(db, {
      intermediaryNodeRunId: world.origin,
      roundId: world.roundId,
      questionId: 'q1',
      value: { selectedOptionIndices: [0], customText: '' },
    }),
  )
})

// ---- the follow-up store
/** A mindmap round of the task's self clarify node with two questions under 'Scope'. */
async function mindmapWorld(
  db: PersistenceDb,
  options: { iteration?: number; status?: 'awaiting_human' | 'answered' } = {},
) {
  const taskId = await openTask(db, { mindmap: true })
  const questions = [mindmapQ('m1'), mindmapQ('m2')]
  const world = await round(db, taskId, {
    kind: 'self',
    questions,
    ...(options.iteration === undefined ? {} : { iteration: options.iteration }),
    ...(options.status === undefined ? {} : { status: options.status }),
  })
  return { taskId, questions, ...world }
}
/** A follow-up request against the round as it is now (the way the page builds one). */
async function followupRequest(
  db: PersistenceDb,
  origin: string,
  target: string | string[],
  requestId: string,
): Promise<ClarifyFollowup> {
  const snapshot = await createClarifyFollowupStore(
    db,
    taskExecutionParticipants,
    frames('quiet'),
  ).read(origin, target)
  return {
    requestId,
    ...(typeof target === 'string' ? { parentQuestionId: target } : { categoryPath: [...target] }),
    instruction: 'deeper',
    basis: clarifyContentKey(clarifyFollowupContext(snapshot.questions, snapshot.drafts, target)),
  }
}
const generated = (ids: string[]) =>
  ids.map((qid) => ({ ...mindmapQ(qid), id: qid }) as ClarifyQuestion)
scenario('F01 the follow-up read refusals and snapshots', async (h) => {
  const db = h.db
  const open = await mindmapWorld(db)
  const plain = await round(db, open.taskId, { kind: 'self', questions: [mkQ('p1')] })
  const later = await mindmapWorld(db, { iteration: 1 })
  const answered = await mindmapWorld(db, { status: 'answered' })
  const store = followupStore(db)
  await call(h, 'unknown round', () => store.read('missing-origin', 'm1'))
  await call(h, 'not a mindmap round', () => store.read(plain.origin, 'p1'))
  await call(h, 'unknown question', () => store.read(open.origin, 'zz'))
  await call(h, 'a question target', () => store.read(open.origin, 'm1'))
  await call(h, 'an empty configured category on the first round', () =>
    store.read(open.origin, ['Reliability']),
  )
  await call(h, 'an empty category on a later round', () =>
    store.read(later.origin, ['Reliability']),
  )
  await call(h, 'a category with questions', () => store.read(open.origin, ['Scope']))
  await call(h, 'the whole map', () => store.read(open.origin, []))
  await call(h, 'an answered round cannot append', () => store.read(answered.origin, 'm1'))
  await patchTaskFixture(db, { id: later.taskId }, { status: 'done' })
  await call(h, 'a done task cannot append', () => store.read(later.origin, 'm1'))
})
scenario('F02 the follow-up append refusals, its idempotent return and its write', async (h) => {
  const db = h.db
  const world = await mindmapWorld(db)
  const store = followupStore(db)
  const live = new AbortController().signal
  const aborted = AbortSignal.abort()
  const request = await followupRequest(db, world.origin, 'm1', 'req-1')
  await call(h, 'canceled', () =>
    store.append(world.origin, request, generated(['fq-a']), aborted, EDITOR),
  )
  await call(h, 'stale branch', () =>
    store.append(world.origin, { ...request, basis: 'stale' }, generated(['fq-a']), live, EDITOR),
  )
  await call(h, 'invalid additions (a duplicate id)', () =>
    store.append(world.origin, request, generated(['m1']), live, EDITOR),
  )
  const appended = {
    ...request,
    // The operations stamp each generated question with the request; the store reads them back on a replay.
  }
  const stamped = generated(['fq-req-1-0']).map((q) => ({
    ...q,
    mindmap: { ...q.mindmap!, requestId: 'req-1', requestBasis: clarifyContentKey(request) },
  }))
  await call(h, 'appends', () => store.append(world.origin, appended, stamped, live, EDITOR))
  await call(h, 'the same request again returns (and still publishes)', () =>
    store.append(world.origin, appended, stamped, live, EDITOR),
  )
  await call(h, 'the request id reused for another request', () =>
    store.append(world.origin, { ...appended, instruction: 'other' }, stamped, live, EDITOR),
  )
  const sealed = await mindmapWorld(db)
  const sealedRequest = await followupRequest(db, sealed.origin, 'm1', 'req-2')
  await patchClarifyRoundFixture(db, { id: sealed.roundId }, { status: 'answered' })
  await call(h, 'closed under the round lock', () =>
    store.append(sealed.origin, sealedRequest, generated(['fq-b']), live, EDITOR),
  )
})
scenario('F03 the follow-up operations generate and append', async (h) => {
  const db = h.db
  const world = await mindmapWorld(db)
  const generator = {
    async generate(input: { requestId: string }) {
      ev('generator.generate', { requestId: input.requestId })
      return (
        '<workflow-clarify>' +
        JSON.stringify({ questions: [mindmapQ('new', ['Anything'])] }) +
        '</workflow-clarify>'
      )
    },
  }
  const followups = createClarifyFollowupActivity()
  const operations = createClarifyFollowupOperations(followupStore(db), generator, followups, {
    events: { changed: (input) => ev('followup.changed', input) },
  })
  const request = await followupRequest(db, world.origin, 'm1', 'req-op')
  await call(h, 'generated under the question', () =>
    operations.append(world.origin, request, EDITOR),
  )
  await call(h, 'the same request again is done', () =>
    operations.append(world.origin, request, EDITOR),
  )
  const category = await followupRequest(db, world.origin, ['Reliability'], 'req-cat')
  await call(h, 'generated under an empty category', () =>
    operations.append(world.origin, category, EDITOR),
  )
  // The registry (RFC-697: the application's, here this scenario's) is keyed by clarify run: nothing may stay registered.
  if (followups.current(world.origin) !== undefined)
    throw new Error('rfc693 goldens: F03 left its follow-up registered')
})
scenario('F04 a SQLite writer contention replays the follow-up append', async (h) => {
  const db = h.db
  const world = await mindmapWorld(db)
  const request = await followupRequest(db, world.origin, 'm2', 'req-busy')
  const stamped = generated(['fq-req-busy-0']).map((q) => ({
    ...q,
    mindmap: { ...q.mindmap!, requestId: 'req-busy', requestBasis: clarifyContentKey(request) },
  }))
  // The second definition read is the re-read under the round lock (the first is the read before the transaction).
  state.busy = { call: 'createTaskGateQueries.listDefinitionContexts', remaining: 2 }
  await call(h, 'the append transaction runs again', () =>
    followupStore(db).append(world.origin, request, stamped, new AbortController().signal, EDITOR),
  )
})

// ---- the workgroup ask gate (through the workgroup turns persistence)
const HUMAN = [{ memberType: 'agent' as const }, { memberType: 'human' as const }]
const AGENTS = [{ memberType: 'agent' as const }]
async function selfAsk(db: PersistenceDb, taskId: string, nodeId: string, shardKey: string | null) {
  const asking = await seedRun(db, taskId, nodeId, { status: 'done' })
  const origin = await seedRun(db, taskId, CL, { status: 'done' })
  await clarifyRoundFixture(db, {
    id: fixtureId('cr'),
    taskId,
    kind: 'self',
    askingNodeId: nodeId,
    askingNodeRunId: asking,
    askingShardKey: shardKey,
    intermediaryNodeId: CL,
    intermediaryNodeRunId: origin,
    targetConsumerNodeId: null,
    iteration: 0,
    questions: '[]',
    answers: '[]',
    directive: 'continue',
    status: 'answered',
    createdAt: nextTime(),
  })
}
/** A sealed question entry of the round (the seal's row, as the answer seal leaves it), seeded directly. */
async function sealQuestion(
  db: PersistenceDb,
  world: { taskId: string; origin: string },
  questionId: string,
) {
  const { taskQuestions } = tablesOf(db)
  const at = nextTime()
  await insertOne(db, taskQuestions, {
    id: fixtureId('tq'),
    taskId: world.taskId,
    originNodeRunId: world.origin,
    questionId,
    questionTitle: `${questionId}-title`,
    sourceKind: 'self',
    roleKind: 'self',
    iteration: 0,
    loopIter: 0,
    defaultTargetNodeId: DESIGNER,
    overrideTargetNodeId: null,
    sealedAt: at,
    sealedBy: 'u1',
    dispatchedAt: null,
    dispatchedBy: null,
    stagedAt: null,
    stagedBy: null,
    createdAt: at,
    updatedAt: at,
  })
}
scenario('F05 the follow-up read: a canceled task and sealed targets cannot append', async (h) => {
  const db = h.db
  const store = followupStore(db)
  const canceled = await mindmapWorld(db)
  await patchTaskFixture(db, { id: canceled.taskId }, { status: 'canceled' })
  await call(h, 'a canceled task cannot append', () => store.read(canceled.origin, 'm1'))
  const sealed = await mindmapWorld(db)
  await sealQuestion(db, sealed, 'm1')
  await call(h, 'a sealed question cannot append', () => store.read(sealed.origin, 'm1'))
  await call(h, 'its unsealed sibling can', () => store.read(sealed.origin, 'm2'))
  await call(h, 'an empty category follows the map while a question is unsealed', () =>
    store.read(sealed.origin, ['Reliability']),
  )
  await sealQuestion(db, sealed, 'm2')
  await call(h, 'an empty category cannot append once every question is sealed', () =>
    store.read(sealed.origin, ['Reliability']),
  )
})
scenario('G01 the ask gate', async (h) => {
  const db = h.db
  const taskId = await openTask(db)
  const member = '__wg_member__'
  const leader = '__wg_leader__'
  await selfAsk(db, taskId, member, 'asg:1')
  await selfAsk(db, taskId, member, 'msg:m-1')
  await selfAsk(db, taskId, leader, null)
  const base = { taskId, nodeId: member, shardKey: 'asg:1' }
  await call(h, 'no human member', () =>
    askGate(db, { ...base, members: AGENTS, clarifyBudget: 3 }),
  )
  await call(h, 'budget 0', () => askGate(db, { ...base, members: HUMAN, clarifyBudget: 0 }))
  await call(h, 'the default budget', () =>
    askGate(db, { ...base, members: HUMAN, clarifyBudget: undefined }),
  )
  await call(h, 'below the budget', () =>
    askGate(db, { ...base, members: HUMAN, clarifyBudget: 2 }),
  )
  await call(h, 'at the budget', () => askGate(db, { ...base, members: HUMAN, clarifyBudget: 1 }))
  await call(h, 'a message shard', () =>
    askGate(db, { ...base, shardKey: 'msg:m-1', members: HUMAN, clarifyBudget: 1 }),
  )
  await call(h, 'a batch shard', () =>
    askGate(db, {
      ...base,
      shardKey: 'batch:asg:1,asg:2',
      members: HUMAN,
      clarifyBudget: 1,
    }),
  )
  await call(h, 'the leader, no shard', () =>
    askGate(db, { taskId, nodeId: leader, shardKey: null, members: HUMAN, clarifyBudget: 1 }),
  )
  await call(h, 'an empty shard', () =>
    askGate(db, { ...base, shardKey: '', members: HUMAN, clarifyBudget: 2 }),
  )
  const persistence = taskExecutionParticipants.createTaskClarifyDirectivePersistence(db)
  await persistence.set(taskId, member, 'stop', 'u1', '', nextTime())
  await call(h, 'a node-level stop', () =>
    askGate(db, { ...base, shardKey: 'asg:9', members: HUMAN, clarifyBudget: 5 }),
  )
  const other = await openTask(db)
  await persistence.set(
    other,
    member,
    'stop',
    'u1',
    wgClarifyAskerKey(member, 'asg:3', leader),
    nextTime(),
  )
  await call(h, 'a shard-level stop', () =>
    askGate(db, {
      taskId: other,
      nodeId: member,
      shardKey: 'asg:3',
      members: HUMAN,
      clarifyBudget: 5,
    }),
  )
  await call(h, "a sibling shard's stop does not apply", () =>
    askGate(db, {
      taskId: other,
      nodeId: member,
      shardKey: 'asg:4',
      members: HUMAN,
      clarifyBudget: 5,
    }),
  )
})

export const CLARIFY_REMAINDER_GOLDEN_SCENARIOS = [...scenarios.keys()]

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
export async function recordClarifyRemainderGolden(
  harness: ProviderHarness,
  name: string,
): Promise<readonly ClarifyRemainderGoldenCall[]> {
  calls = []
  full = []
  // A scenario that timed out mid-call leaves its hooks armed and its recording open: disarm them here so the next
  // scenario fails (or passes) on its own.
  state.recording?.stop()
  state.recording = null
  state.active = false
  state.hook = null
  state.clockHook = null
  state.busy = null
  await freezePlannerStatistics(harness)
  await scenarios.get(name)!(harness)
  return calls
}

/** The full normalized records of the last recorded scenario (diagnostics and the gate's deep comparison). */
export function lastClarifyRemainderFullRecords(): readonly ClarifyRemainderFullRecord[] {
  return full
}
