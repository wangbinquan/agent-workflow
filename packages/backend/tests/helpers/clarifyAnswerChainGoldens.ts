// RFC-683 (RFC-294 S15 batch 5a) — the clarify answer chain's dual-engine goldens: one world per scenario (the seal's
// seven refusals, the answer normalization's two and the follow-up registry's one, partial / completing / auto-staged /
// re-answered / stop seals with the deferred flip's events; the quick decision channel fresh, replayed, refused, with a
// stale gate revision that rolls the seal back, with a recoverable and a non-recoverable post-seal conflict (the latter
// still publishes in `finally`), with the self rollback (lock A
// around lock B; the open-ledger deferral and a failing rollback; a workgroup member's rollback scoped to its shard; the
// isolated default when the clarify node is missing), the whole-round finalize's blank padding, on a cross round with
// designer aggregation; the
// committed convergence and the old operation's finish; the scheduler tick's deferred dispatch), driven through the
// collaboration adapters whose signatures RFC-683 keeps (the route operations' `clarify.seal`, the clarify decision
// command, the clarify continuation convergence, the task DAG collaboration operations), recorded at HEAD da32c89e7 (before
// the chain moved to application) into `tests/fixtures/rfc683-clarify-answer-chain-goldens.json` and replayed on the moved
// code. Two were recorded again on 2026-12-27: C01, which lost the call about undispatched work together with that
// question, and D05, where an answer whose round waits on the board goes to 待下发 at once. Without the latter the code of
// that day replayed the old recording of D05 on both engines. Four on 2026-12-31 (D03, D04, D05, D07): an answer whose node
// still owes a run to an earlier question waits in the queue, to be sent by itself, where it was left on the board. The code
// of that day replayed the old ones on both engines with that taken out. D04 and D07 became seven scenarios the same day, one
// world each: of the unhashed records only the numbers of the runs differed (they count on from world to world), and the
// order of two reads without `ORDER BY` in D07. The last time that day, 14 scenarios: the read of the asker's entries brings
// two columns more, by which a later try leaves out what a person has taken out of 待下发. Without those two, the old
// recordings replayed on both engines.
//
// Per call it keeps the outcome (the response's hash, or the error's class, code, category, message and details), every
// side event in order — lock A / lock B enter, hold and exit, the task-execution participant factories with the handle
// they were given (root or transaction), the node-run workspace rollback load and run, memory distillation, the commit
// barrier, the after-commit publication (and whether it was handed the root handle), clock draws (`Date.now`) and id
// draws (`ulid`, `monotonicFactory`) made by backend source — each with the number of statements dispatched before it, a
// hash of the events' details, a hash of the whole statement stream (SQL, bound values and failures, BEGIN / isolation / COMMIT / ROLLBACK
// included), a hash of the per-table row difference (rows sorted again once their ids are numbered, RFC-681 §7), the
// committed events' identities and the log lines (the slow-statement logger is timing, not behaviour, and is dropped).
// ULIDs, digests, envelope nonces and wall-clock values are numbered or masked by first appearance; so is what the toolchain words rather
// than the code (zod's message after the seal's own `answer for question '…': ` prefix, RFC-682 §7 item 4). On PostgreSQL
// each scenario first turns autovacuum off for its database's tables (RFC-681 §7: several reads have no `ORDER BY`).
// First: the source must not be loaded before its id draws are observed.
import { observeIds } from './observedIds'
import { mock } from 'bun:test'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import * as committedRuntime from '@/platform/events/committed/runtime'
import * as barrierModule from '@/modules/collaboration/infrastructure/humanGateDecisionE2eBarrier'
import { configureLogger, setLoggerStdoutWriterForTest } from '@/platform/logging/logger'
import { tablesOf } from '@/platform/persistence/sessionTables'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  clarifyAnswerBasis,
  clarifyQuestionSetKey,
  type ClarifyAnswer,
  type ClarifyQuestion,
} from '@agent-workflow/shared'
import { canonicalHumanGateRequestHash } from '@/modules/collaboration/domain/canonicalGateRequest'
import {
  decodeClarifyDecisionManifest,
  encodeClarifyDecisionManifest,
} from '@/modules/collaboration/domain/clarifyDecision'
import { createClarifyFollowupActivity } from '@/modules/collaboration/infrastructure/clarifyFollowupActivity'
import { createClarifyContinuationConvergence } from '@/modules/collaboration/infrastructure/clarifyContinuationConvergence'
import { createClarifyDecisionCommand } from '@/modules/collaboration/infrastructure/clarifyDecisionCommand'
import { createCollaborationRouteOperations } from '@/modules/collaboration/infrastructure/collaborationRouteOperations'
import { createTaskDagCollaborationOperations } from '@/modules/collaboration/infrastructure/taskDagCollaborationOperations'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import type { ClarifyDecisionCommandPort } from '@/modules/collaboration/application/ports/clarifyDecisionCommand'
import type { CollaborationMemoryDistillPort } from '@/modules/collaboration/application/ports/taskFeedbackMemoryDistill'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { o2Ports } from './o2Closure'
import { patchClarifyRoundFixture, patchNodeRunFixture, patchTaskFixture } from './model'
import {
  ASKER,
  CL,
  DESIGNER,
  freshTaskId,
  insertEntry,
  liveDef,
  mkQ,
  seedRound,
  seedRun,
  seedTask,
} from './questionDispatchFixture'
import { taskExecutionParticipants } from './taskExecutionParticipantBindings'
import type { ProviderHarness } from './eachProvider'
import { dumpGoldenDb } from './goldenDbSnapshot'
import { productionTaskSnapshot } from './productionTaskGolden'

// ---------------------------------------------------------------- instrumentation
type Ev = { at: number; kind: string; detail?: unknown }
interface Script {
  rollback?: 'scope' | 'none' | 'throw'
  distill?: 'ok' | 'throw'
  /** Runs once, the first time lock B is held under lock A (a concurrent dispatch landing in the preflight window). */
  insideB?: () => Promise<void>
}
const state = {
  recording: null as null | {
    dispatched: { sql: string; values: readonly unknown[]; failedWith?: string }[]
    stop(): void
  },
  events: [] as Ev[],
  logs: [] as string[],
  active: false,
  script: {} as Script,
  db: null as object | null,
}
const at = () => state.recording?.dispatched.length ?? -1
function cloneJson(value: unknown): string {
  try {
    const text = JSON.stringify(value, (_k, v) =>
      typeof v === 'bigint'
        ? `${v}n`
        : v instanceof Uint8Array
          ? `bytes:${Buffer.from(v).toString('hex')}`
          : typeof v === 'function'
            ? '<fn>'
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
setLoggerStdoutWriterForTest((line: string) => {
  if (!state.active || line.includes('[db-slow]')) return
  state.logs.push(`${at()} ${line.replace(/^\S+\s+/, '').trim()}`)
})
// RFC-684 implementation gate: the recorded log lines must not depend on a `LOG_LEVEL` in the environment.
configureLogger({ level: 'info' })

const ORIGINAL = {
  publish: committedRuntime.publishCommittedEventsAfterCommit,
  barrier: barrierModule.waitAtHumanGateDecisionCommitBarrier,
  now: Date.now,
}
mock.module('@/platform/events/committed/runtime', () => ({
  ...committedRuntime,
  publishCommittedEventsAfterCommit: async (
    handle: object,
    refs: Parameters<typeof committedRuntime.publishCommittedEventsAfterCommit>[1],
  ) => {
    ev('publish', { root: handle === state.db, refs })
    return await ORIGINAL.publish(handle, refs)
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
observeIds((seeded) => {
  ev('id', { seeded })
  return undefined
})
Date.now = function now(): number {
  if (state.active && drawnBySource()) ev('clock')
  return ORIGINAL.now.call(Date)
}

/** Lock A (task write) and lock B (question write) as the chain sees them: enter, hold and exit around the work. */
function instrumentedLock(
  name: 'A' | 'B',
  taskId: string,
  lock: ReturnType<TaskExecutionParticipantBindings['executionPermits']['getTaskWriteSem']>,
) {
  return {
    acquire: async () => {
      ev(`lock${name}.acquire`, { taskId })
      const release = await lock.acquire()
      ev(`lock${name}.held`, { taskId })
      return () => {
        ev(`lock${name}.release`, { taskId })
        release()
      }
    },
    run: async <T>(work: () => Promise<T>): Promise<T> => {
      ev(`lock${name}.enter`, { taskId })
      return await lock.run(async () => {
        ev(`lock${name}.held`, { taskId })
        const hook = name === 'B' ? state.script.insideB : undefined
        if (hook !== undefined) {
          state.script.insideB = undefined
          const active = state.active
          state.active = false
          await hook()
          state.active = active
        }
        try {
          return await work()
        } finally {
          ev(`lock${name}.exit`, { taskId })
        }
      })
    },
  }
}

/** The test bindings with the locks, the participant factories (and their handle) and the workspace rollback observed. */
function participants(): TaskExecutionParticipantBindings {
  const base = taskExecutionParticipants
  const observed = <K extends keyof TaskExecutionParticipantBindings>(key: K) =>
    ((handle: object) => {
      ev(`participant.${String(key)}`, { root: handle === state.db })
      return (base[key] as (handle: object) => unknown)(handle)
    }) as unknown as TaskExecutionParticipantBindings[K]
  return Object.freeze({
    ...base,
    executionPermits: {
      getTaskWriteSem: (taskId: string) =>
        instrumentedLock('A', taskId, base.executionPermits.getTaskWriteSem(taskId)),
      getTaskQuestionWriteSem: (taskId: string) =>
        instrumentedLock('B', taskId, base.executionPermits.getTaskQuestionWriteSem(taskId)),
    },
    createNodeRunWorkspaceRollback: (handle: PersistenceDb) => ({
      async load(taskId: string) {
        ev('rollback.load', { taskId, root: handle === state.db })
        if (state.script.rollback === 'none') return null
        return {
          plan: () => [],
          async rollback(run: { readonly id: string; readonly checkpoints: readonly unknown[] }) {
            ev('rollback.run', { runId: run.id, checkpoints: run.checkpoints })
            if (state.script.rollback === 'throw') throw new Error('scripted rollback failure')
            return { attempted: true, failures: [] }
          },
        }
      },
    }),
    createHumanGatePersistenceParticipantInTx: observed(
      'createHumanGatePersistenceParticipantInTx',
    ),
    createTaskGateQueries: observed('createTaskGateQueries'),
    createNodeRunQueries: observed('createNodeRunQueries'),
    createNodeOutputQueries: observed('createNodeOutputQueries'),
    createTaskClarifyDirectivePersistence: observed('createTaskClarifyDirectivePersistence'),
    createTaskNodeStatusEventsParticipantInTx: observed(
      'createTaskNodeStatusEventsParticipantInTx',
    ),
    createTaskDecisionParticipantInTx: observed('createTaskDecisionParticipantInTx'),
    createRunSelectionReader: observed('createRunSelectionReader'),
  }) as TaskExecutionParticipantBindings
}

const memory: CollaborationMemoryDistillPort = {
  async enqueue(input) {
    ev('memory.enqueue', input)
    if (state.script.distill === 'throw') throw new Error('scripted distill failure')
    return { jobId: 'job' }
  },
}

// ---------------------------------------------------------------- adapters (the public entry points)
const actor = { user: { id: 'u1' } } as Parameters<ClarifyDecisionCommandPort['submit']>[0]['actor']
// RFC-697: each adapter takes the follow-up registry the application builds; a scenario that holds a generation hands
// the route seal the registry it registered it in (S01).
function decisions(db: PersistenceDb): ClarifyDecisionCommandPort {
  return createClarifyDecisionCommand(db, memory, o2Ports(db).taskLock, {
    taskExecutionParticipants: participants(),
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    clarifyFollowups: createClarifyFollowupActivity(),
  })
}
function routeSeal(db: PersistenceDb, clarifyFollowups = createClarifyFollowupActivity()) {
  return createCollaborationRouteOperations({
    taskExecutionParticipants: participants(),
    taskRolePolicy: {} as never,
    historyRestrictions: {} as never,
    taskLock: {} as never,
    db,
    clarifyDraftEvents: {} as never,
    clarifyFollowups,
  }).clarify.seal
}
function convergence(db: PersistenceDb) {
  return createClarifyContinuationConvergence({
    taskExecutionParticipants: participants(),
    db,
    memoryDistillEnqueuer: memory,
    clarifyFollowups: createClarifyFollowupActivity(),
  })
}
function tick(db: PersistenceDb) {
  const operations = createTaskDagCollaborationOperations(db, participants())
  return (taskId: string) => operations.autoDispatchDeferredQuestions(taskId, new Set())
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
/** zod's issue wording after the seal's own prefix is the toolchain's, not the code's (RFC-682 §7 item 4). */
const toolchainMasked = (message: string) =>
  message.replace(/^(answer for question '[^']*': ).*$/s, '$1<ZOD>')
function describeError(error: unknown) {
  const e = error as { code?: unknown; category?: unknown; message?: string; details?: unknown }
  return {
    class: (error as object)?.constructor?.name ?? typeof error,
    code: e.code ?? null,
    category: e.category ?? null,
    message: toolchainMasked(e.message ?? String(error)),
    details: clone(e.details ?? null),
  }
}
function normalize(record: unknown): unknown {
  const ulids = new Map<string, string>()
  const digests = new Map<string, string>()
  const text = (value: string): string =>
    value
      // A ULID may follow an id prefix (`t_<ulid>`), so the boundary is any non-alphanumeric character.
      .replace(
        /(?<![0-9A-Za-z])[0-9A-HJKMNP-TV-Z]{26}(?![0-9A-Za-z])/g,
        (m) => ulids.get(m) ?? (ulids.set(m, `<ulid${ulids.size}>`), ulids.get(m)!),
      )
      .replace(
        /\b[0-9a-f]{64}\b/g,
        (m) => digests.get(m) ?? (digests.set(m, `<sha${digests.size}>`), digests.get(m)!),
      )
      // The minted run's random envelope nonce.
      .replace(/\b[0-9a-f]{16}\b/g, '<hex16>')
      // A wall-clock millisecond inside text (a dumped row's JSON) becomes 0, so the row stays JSON.
      // RFC-684 implementation gate: wall-clock values are epoch milliseconds from 2023-11 to 2099-11 and ISO times
      // from 2025 to 2099 (the earlier ceilings, 1.9e12 and 2029, would have broken the golden in 2030).
      .replace(/\b(?:1[7-9]|[23]\d|40)\d{11}\b/g, '0')
      .replace(/20(2[5-9]|[3-9]\d)-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<wallIso>')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>')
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

/** One recorded call: outcome, side events (with the statements before each), hashes, committed identities, logs. */
export interface ClarifyAnswerChainGoldenCall {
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
/** The full normalized record of a call (outcome, statements, events, logs, row difference) — for diagnosing a mismatch. */
export interface ClarifyAnswerChainFullRecord {
  readonly label: string
  readonly outcome: unknown
  readonly statements: readonly unknown[]
  readonly events: readonly Ev[]
  readonly logs: readonly string[]
  readonly diff: Record<string, { removed: string[]; added: string[] }>
}
let calls: ClarifyAnswerChainGoldenCall[] = []
let full: ClarifyAnswerChainFullRecord[] = []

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
  state.db = harness.db
  state.recording = harness.recordStatements()
  state.active = true
  let outcome: unknown
  try {
    outcome = { ok: clone(await fn()) }
  } catch (error) {
    outcome = { error: describeError(error) }
  }
  state.active = false
  const statements = state.recording!.dispatched.map((s) => ({
    sql: s.sql,
    values: clone(s.values),
    ...(s.failedWith === undefined ? {} : { failedWith: s.failedWith }),
  }))
  state.recording!.stop()
  state.recording = null
  state.script = {}
  const after = await dump(harness)
  // Numbered in program order: the statements first (a response or a row dump may order ids by their random text).
  const record = normalize({
    statements,
    events: state.events,
    logs: state.logs,
    outcome,
    diff: diff(productionTaskSnapshot(before), productionTaskSnapshot(after)),
  }) as Omit<ClarifyAnswerChainFullRecord, 'label'> & { statements: unknown[]; events: Ev[] }
  // `dump` orders a table's rows by their raw text, whose ULIDs are random within one millisecond (RFC-681 §7): order the
  // rows again once their ids are numbered.
  for (const table of Object.values(record.diff)) {
    table.removed.sort()
    table.added.sort()
  }
  full.push({ label, ...record })
  const committed = (record.diff['committed_events']?.added ?? []).map((row) => {
    const parsed = JSON.parse(row) as Record<string, unknown>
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

// ---------------------------------------------------------------- world
const ans = (questionId: string, index = 0): ClarifyAnswer => ({
  questionId,
  selectedOptionIndices: [index],
  selectedOptionLabels: [index === 0 ? 'A' : 'B'],
  customText: '',
})
const mindmapQ = (id: string): ClarifyQuestion => ({
  ...mkQ(id),
  mindmap: { categoryPath: ['Scope'] },
})
const confirmed = (question: ClarifyQuestion): ClarifyAnswer => {
  const answer = ans(question.id)
  return { ...answer, confirmedBasis: clarifyAnswerBasis(question, answer) }
}
async function openRound(
  db: PersistenceDb,
  kind: 'self' | 'cross',
  questions: ClarifyQuestion[],
  taskId = freshTaskId(),
) {
  await seedTask(db, taskId)
  await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
  const round = await seedRound(db, taskId, kind, questions, { status: 'awaiting_human' })
  return { taskId, ...round }
}
async function selfRollbackWorld(db: PersistenceDb) {
  const world = await openRound(db, 'self', [mkQ('q1')])
  await patchTaskFixture(db, { id: world.taskId }, { worktreePath: '/tmp/aw-rfc683-worktree' })
  const { clarifyRounds } = tablesOf(db)
  const [round] = await db
    .select({ asking: clarifyRounds.askingNodeRunId })
    .from(clarifyRounds)
    .where(sql`${clarifyRounds.id} = ${world.roundId}`)
  await patchNodeRunFixture(
    db,
    { id: round!.asking },
    { checkpoints: [{ mountPath: '', preSnapshot: 'a'.repeat(40) }] },
  )
  return world
}
/** A dispatched, unconsumed self entry on the designer home (it owns the home: a same-home mint is in flight). */
async function inFlightOnDesigner(db: PersistenceDb, taskId: string) {
  const priorOrigin = await seedRun(db, taskId, CL, { status: 'done' })
  const id = await insertEntry(db, taskId, {
    originNodeRunId: priorOrigin,
    questionId: 'prior',
    roleKind: 'self',
    sourceKind: 'self',
    defaultTargetNodeId: DESIGNER,
  })
  const { taskQuestions } = tablesOf(db)
  await db
    .update(taskQuestions)
    .set({ dispatchedAt: 1_700_000_000_000, dispatchedBy: 'u1' })
    .where(sql`${taskQuestions.id} = ${id}`)
  await seedRun(db, taskId, DESIGNER, { status: 'pending', rerunCause: 'clarify-answer' })
}
const submit = (
  db: PersistenceDb,
  origin: string,
  answers: ClarifyAnswer[],
  extra: Partial<Parameters<ClarifyDecisionCommandPort['submit']>[0]> = {},
) =>
  decisions(db).submit({
    actor,
    actorRole: 'owner',
    nodeRunId: origin,
    answers,
    directive: 'continue',
    ...extra,
  })
async function latestOperation(db: PersistenceDb, taskId: string) {
  const { collaborationGateOperations } = tablesOf(db)
  const rows = await db
    .select()
    .from(collaborationGateOperations)
    .where(sql`${collaborationGateOperations.taskId} = ${taskId}`)
  return rows
    .filter((row) => row.gateKind === 'clarify' && row.operationKind === 'decide')
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .at(-1)!
}

type Scenario = (harness: ProviderHarness) => Promise<void>
const SCENARIOS: Record<string, Scenario> = {}
const scenario = (name: string, body: Scenario) => (SCENARIOS[name] = body)

// ---- the seal (route operations `clarify.seal`)
scenario('S01 seal refusals', async (h) => {
  const db = h.db
  const followups = createClarifyFollowupActivity()
  const seal = routeSeal(db, followups)
  await call(h, 'round not found', {}, () =>
    seal({ originNodeRunId: 'missing-origin', answers: [ans('q1')] }),
  )
  const canceled = await openRound(db, 'self', [mkQ('q1')])
  await patchClarifyRoundFixture(db, { id: canceled.roundId }, { status: 'canceled' })
  await call(h, 'terminal round', {}, () =>
    seal({ originNodeRunId: canceled.origin, answers: [ans('q1')] }),
  )
  const done = await openRound(db, 'self', [mkQ('q1')])
  await patchTaskFixture(db, { id: done.taskId }, { status: 'done' })
  await call(h, 'terminal task', {}, () =>
    seal({ originNodeRunId: done.origin, answers: [ans('q1')] }),
  )
  const open = await openRound(db, 'self', [mkQ('q1'), mkQ('q2')])
  await call(h, 'no known question', {}, () =>
    seal({ originNodeRunId: open.origin, answers: [ans('zz')] }),
  )
  // `clarify-answers-not-array` is unreachable here: the adapters spread the answers into an array first.
  await call(h, 'malformed answer', {}, () =>
    seal({
      originNodeRunId: open.origin,
      answers: [{ questionId: 'q1', selectedOptionIndices: 'x' } as never],
    }),
  )
  await call(h, 'first seal of q1', {}, () =>
    seal({ originNodeRunId: open.origin, answers: [ans('q1')], sealedBy: 'u1' }),
  )
  await call(h, 'q1 again without a declaration', {}, () =>
    seal({ originNodeRunId: open.origin, answers: [ans('q1', 1)], sealedBy: 'u1' }),
  )
  const mindmap = await openRound(db, 'self', [mindmapQ('m1')])
  const release = followups.begin(mindmap.origin, {
    requestId: 'r1',
    abort: new AbortController(),
  } as never)
  try {
    await call(h, 'follow-up in flight', {}, () =>
      seal({ originNodeRunId: mindmap.origin, answers: [ans('m1')] }),
    )
  } finally {
    release()
  }
})
scenario('S02 seal paths', async (h) => {
  const db = h.db
  const seal = routeSeal(db)
  const self = await openRound(db, 'self', [mkQ('q1'), mkQ('q2')])
  await call(h, 'partial', {}, () =>
    seal({ originNodeRunId: self.origin, answers: [ans('q1')], sealedBy: 'u1' }),
  )
  await call(h, 're-answer of a pending question', {}, () =>
    seal({
      originNodeRunId: self.origin,
      answers: [ans('q1', 1)],
      sealedBy: 'u1',
      allowResealFor: ['q1'],
    }),
  )
  await call(h, 'completing seal flips the round (deferred events)', {}, () =>
    seal({
      originNodeRunId: self.origin,
      answers: [ans('q2')],
      sealedBy: 'u1',
      sealedByRole: 'owner',
    }),
  )
  const staged = await openRound(db, 'self', [mkQ('q1')])
  await call(h, 'auto-staged full seal', {}, () =>
    seal({ originNodeRunId: staged.origin, answers: [ans('q1')], sealedBy: 'u1', autoStage: true }),
  )
  const stop = await openRound(db, 'cross', [mkQ('q1')])
  await call(h, 'stop seal writes the directive', {}, () =>
    seal({ originNodeRunId: stop.origin, answers: [ans('q1')], sealedBy: 'u1', directive: 'stop' }),
  )
  const anonymous = await openRound(db, 'self', [mkQ('q1')])
  await call(h, 'seal without a setter', {}, () =>
    seal({ originNodeRunId: anonymous.origin, answers: [ans('q1')] }),
  )
})

// ---- the quick decision channel (the clarify decision command)
scenario('D01 fresh decision, then its replay', async (h) => {
  const db = h.db
  const world = await openRound(db, 'self', [mkQ('q1'), mkQ('q2')])
  await call(h, 'fresh', {}, () =>
    submit(db, world.origin, [ans('q1'), ans('q2')], { ifMatchIteration: 0, idempotencyKey: 'k1' }),
  )
  await call(h, 'replay', {}, () =>
    submit(db, world.origin, [ans('q1'), ans('q2')], { ifMatchIteration: 0, idempotencyKey: 'k1' }),
  )
  await call(h, 'same key, another request', {}, () =>
    submit(db, world.origin, [ans('q1', 1), ans('q2')], { idempotencyKey: 'k1' }),
  )
  await call(h, 'answered round, new key', {}, () =>
    submit(db, world.origin, [ans('q1'), ans('q2')], { idempotencyKey: 'k2' }),
  )
})
scenario('D02 decision refusals', async (h) => {
  const db = h.db
  await call(h, 'round not found', {}, () => submit(db, 'missing-origin', [ans('q1')]))
  const world = await openRound(db, 'self', [mkQ('q1')])
  await call(h, 'iteration mismatch', {}, () =>
    submit(db, world.origin, [ans('q1')], { ifMatchIteration: 7 }),
  )
  await call(h, 'stale gate revision rolls the seal back', {}, () =>
    submit(db, world.origin, [ans('q1')], { expectedGateRevision: 99 }),
  )
  await call(h, 'stale task revision', {}, () =>
    submit(db, world.origin, [ans('q1')], { expectedTaskRevision: 99 }),
  )
  const mindmap = await openRound(db, 'self', [mindmapQ('m1'), mindmapQ('m2')])
  const questions = [mindmapQ('m1'), mindmapQ('m2')]
  await call(h, 'mindmap question set changed', {}, () =>
    submit(db, mindmap.origin, questions.map(confirmed), { questionSetKey: 'stale-key' }),
  )
  await call(h, 'mindmap answer not confirmed', {}, () =>
    submit(db, mindmap.origin, [confirmed(questions[0]!), ans('m2')], {
      questionSetKey: clarifyQuestionSetKey(questions),
    }),
  )
  await call(h, 'mindmap confirmed', {}, () =>
    submit(db, mindmap.origin, questions.map(confirmed), {
      questionSetKey: clarifyQuestionSetKey(questions),
    }),
  )
  const canceled = await openRound(db, 'self', [mkQ('q1')])
  await patchClarifyRoundFixture(db, { id: canceled.roundId }, { status: 'canceled' })
  await call(h, 'canceled round', {}, () => submit(db, canceled.origin, [ans('q1')]))
})
scenario('D03 recoverable post-seal conflict and distillation failure', async (h) => {
  const db = h.db
  const world = await openRound(db, 'self', [mkQ('q1')])
  await inFlightOnDesigner(db, world.taskId)
  await call(h, 'same-home in-flight rerun defers the dispatch', { distill: 'throw' }, () =>
    submit(db, world.origin, [ans('q1')]),
  )
})
// Each of these has a world of its own: with several in one scenario the rows of the later ones lay on two pages, and in what
// order PostgreSQL gives them then depends on whether it could reuse the space of old row versions meanwhile.
scenario('D04a self rollback, then the dispatch', async (h) => {
  const world = await selfRollbackWorld(h.db)
  await call(h, 'rollback under lock A and lock B, then dispatch', { rollback: 'scope' }, () =>
    submit(h.db, world.origin, [ans('q1')]),
  )
})
scenario('D04b a self rollback that fails', async (h) => {
  const world = await selfRollbackWorld(h.db)
  await call(
    h,
    'a failing rollback is logged and the dispatch goes on',
    { rollback: 'throw' },
    () => submit(h.db, world.origin, [ans('q1')]),
  )
})
scenario('D04c a self rollback without a workspace record', async (h) => {
  const world = await selfRollbackWorld(h.db)
  await call(h, 'no workspace record', { rollback: 'none' }, () =>
    submit(h.db, world.origin, [ans('q1')]),
  )
})
scenario('D04d no self rollback: an open ledger on the same home', async (h) => {
  const world = await selfRollbackWorld(h.db)
  await inFlightOnDesigner(h.db, world.taskId)
  await call(h, 'an open same-home ledger defers without rolling back', { rollback: 'scope' }, () =>
    submit(h.db, world.origin, [ans('q1')]),
  )
})
scenario('D04e no self rollback: a dispatch claimed in the preflight window', async (h) => {
  const db = h.db
  const claimed = await selfRollbackWorld(db)
  const { taskQuestions } = tablesOf(db)
  await call(
    h,
    'a dispatch claimed in the preflight window defers without rolling back',
    {
      rollback: 'scope',
      insideB: async () => {
        await db
          .update(taskQuestions)
          .set({ dispatchedAt: 1_700_000_000_000, dispatchedBy: 'other' })
          .where(sql`${taskQuestions.originNodeRunId} = ${claimed.origin}`)
      },
    },
    () => submit(db, claimed.origin, [ans('q1')]),
  )
})
/** A cross round whose q1 already had its asker dispatched and carries a designer on the designer home. */
async function crossWithDesigner(db: PersistenceDb) {
  const world = await openRound(db, 'cross', [mkQ('q1')])
  const asker = await insertEntry(db, world.taskId, {
    originNodeRunId: world.origin,
    questionId: 'q1',
    roleKind: 'questioner',
    defaultTargetNodeId: ASKER,
  })
  const { taskQuestions } = tablesOf(db)
  await db
    .update(taskQuestions)
    .set({ sealedAt: null, dispatchedAt: 1_700_000_000_000, dispatchedBy: 'u1' })
    .where(sql`${taskQuestions.id} = ${asker}`)
  // Unsealed until the decision's seal stamps every entry of the question.
  const designer = await insertEntry(db, world.taskId, {
    originNodeRunId: world.origin,
    questionId: 'q1',
    roleKind: 'designer',
    defaultTargetNodeId: DESIGNER,
  })
  await db
    .update(taskQuestions)
    .set({ sealedAt: null, sealedBy: null })
    .where(sql`${taskQuestions.id} = ${designer}`)
  return world
}
scenario('D05 cross decision with designer aggregation', async (h) => {
  const db = h.db
  const world = await openRound(db, 'cross', [mkQ('q1'), mkQ('q2')])
  // A reassign-added designer beside q2's asker: q2's asker is parked and its designer target is blocked.
  await insertEntry(db, world.taskId, {
    originNodeRunId: world.origin,
    questionId: 'q2',
    roleKind: 'designer',
    defaultTargetNodeId: DESIGNER,
  })
  // Another round's designer entry on the asker home: not a target of this round.
  const sibling = await seedRound(db, world.taskId, 'cross', [mkQ('s1')])
  await insertEntry(db, world.taskId, {
    originNodeRunId: sibling.origin,
    questionId: 's1',
    roleKind: 'designer',
    defaultTargetNodeId: ASKER,
  })
  await call(h, 'blocked designer target parks', {}, () =>
    submit(db, world.origin, [ans('q1'), ans('q2')]),
  )
  const ready = await crossWithDesigner(db)
  await call(h, 'unblocked designer target is dispatched', {}, () =>
    submit(db, ready.origin, [ans('q1')]),
  )
  const waiting = await crossWithDesigner(db)
  // The awaiting round is the cross node's newer round: the readiness read takes the node's latest round by iteration
  // (`ORDER BY iteration DESC LIMIT 1`), and two rounds of iteration 0 tie — SQLite then took the awaiting one and
  // PostgreSQL the answered one (dispatching the designer), which a change of plan could flip.
  const newer = await seedRound(db, waiting.taskId, 'cross', [mkQ('o1')], {
    status: 'awaiting_human',
  })
  await patchClarifyRoundFixture(db, { id: newer.roundId }, { iteration: 1 })
  await call(h, 'designer sibling round still awaiting parks the designer', {}, () =>
    submit(db, waiting.origin, [ans('q1')]),
  )
  const busy = await crossWithDesigner(db)
  await inFlightOnDesigner(db, busy.taskId)
  await call(h, 'designer home in flight parks the designer', {}, () =>
    submit(db, busy.origin, [ans('q1')]),
  )
})

/**
 * A self round of workgroup member `a1` (its asking run and round carry the shard) whose home holds another round's
 * dispatched, unconsumed entry of `shard`, with an in-flight rerun of that shard on the home.
 */
async function shardedSelfRollbackWorld(db: PersistenceDb, shard: string) {
  const world = await selfRollbackWorld(db)
  const { clarifyRounds, taskQuestions } = tablesOf(db)
  const [round] = await db
    .select({ asking: clarifyRounds.askingNodeRunId })
    .from(clarifyRounds)
    .where(sql`${clarifyRounds.id} = ${world.roundId}`)
  await patchNodeRunFixture(db, { id: round!.asking }, { shardKey: 'a1' })
  await patchClarifyRoundFixture(db, { id: world.roundId }, { askingShardKey: 'a1' })
  const other = await seedRound(db, world.taskId, 'self', [mkQ('o1')])
  await patchClarifyRoundFixture(db, { id: other.roundId }, { askingShardKey: shard })
  const entry = await insertEntry(db, world.taskId, {
    originNodeRunId: other.origin,
    questionId: 'o1',
    roleKind: 'self',
    sourceKind: 'self',
    defaultTargetNodeId: DESIGNER,
  })
  await db
    .update(taskQuestions)
    .set({ dispatchedAt: 1_700_000_000_000, dispatchedBy: 'u1' })
    .where(sql`${taskQuestions.id} = ${entry}`)
  const rerun = await seedRun(db, world.taskId, DESIGNER, {
    status: 'pending',
    rerunCause: 'clarify-answer',
  })
  await patchNodeRunFixture(db, { id: rerun }, { shardKey: shard })
  return world
}
// The shard-scoped open-ledger preflight reads the dispatched entries' round shards (`roundShards`): only a sharded self
// run takes that read, and no other scenario or behaviour suite drives it.
scenario("D07a sharded self rollback beside a sibling member's open ledger", async (h) => {
  const world = await shardedSelfRollbackWorld(h.db, 'a2')
  await call(
    h,
    "a sibling member's open ledger does not block the rollback",
    { rollback: 'scope' },
    () => submit(h.db, world.origin, [ans('q1')]),
  )
})
scenario("D07b no sharded self rollback: the member's own open ledger", async (h) => {
  const world = await shardedSelfRollbackWorld(h.db, 'a1')
  await call(
    h,
    "the member's own open ledger defers without rolling back",
    { rollback: 'scope' },
    () => submit(h.db, world.origin, [ans('q1')]),
  )
})

// The whole-round finalize pads a question the decision omits with a blank answer, and the self rollback treats a clarify
// node missing from the task's workflow snapshot as isolated (it rolls back): no other scenario or behaviour suite takes
// either branch.
scenario('D08 finalize padding and the isolated default', async (h) => {
  const db = h.db
  const padded = await openRound(db, 'self', [mkQ('q1'), mkQ('q2')])
  await call(h, 'an omitted question is sealed blank', {}, () =>
    submit(db, padded.origin, [ans('q1')]),
  )
  const stale = await selfRollbackWorld(db)
  const definition = liveDef() as unknown as { nodes: readonly { id: string }[] }
  await patchTaskFixture(
    db,
    { id: stale.taskId },
    {
      workflowSnapshot: JSON.stringify({
        ...definition,
        nodes: definition.nodes.filter((node) => node.id !== CL),
      }),
    },
  )
  await call(
    h,
    'a snapshot without the clarify node rolls back (isolated by default)',
    { rollback: 'scope' },
    () => submit(db, stale.origin, [ans('q1')]),
  )
})

scenario('D06 a non-recoverable dispatch conflict after the seal commits', async (h) => {
  const db = h.db
  const world = await openRound(db, 'self', [mkQ('q1')])
  // The dispatch cannot compute its frontier: it refuses after the seal committed; the decision's committed events are
  // still published (the quick channel's `finally`).
  await patchTaskFixture(db, { id: world.taskId }, { workflowSnapshot: '{not json' })
  await call(h, 'the dispatch refusal surfaces after the publication', {}, () =>
    submit(db, world.origin, [ans('q1')]),
  )
})

// ---- the committed convergence and the old operation's finish
scenario('C01 convergence', async (h) => {
  const db = h.db
  const world = await openRound(db, 'self', [mkQ('q1')])
  const decided = (await submit(db, world.origin, [ans('q1')])) as {
    readonly receipt: { readonly operationId: string }
  }
  const operation = await latestOperation(db, world.taskId)
  const receipt = JSON.parse(operation.receiptJson!) as { result: { continuationRef: string } }
  const finish = convergence(db).finish
  await call(h, 'finish the committed decision', {}, () =>
    finish({
      operationId: decided.receipt.operationId,
      expectedTaskId: world.taskId,
      expectedOriginNodeRunId: world.origin,
      expectedContinuationRef: receipt.result.continuationRef,
    }),
  )
  await call(h, 'unknown operation', {}, () =>
    finish({
      operationId: 'missing-operation',
      expectedTaskId: world.taskId,
      expectedOriginNodeRunId: world.origin,
      expectedContinuationRef: receipt.result.continuationRef,
    }),
  )
  await call(h, 'another continuation', {}, () =>
    finish({
      operationId: decided.receipt.operationId,
      expectedTaskId: world.taskId,
      expectedOriginNodeRunId: world.origin,
      expectedContinuationRef: 'another-continuation',
    }),
  )
  await patchClarifyRoundFixture(db, { id: world.roundId }, { status: 'awaiting_human' })
  await call(h, 'the round no longer answered', {}, () =>
    finish({
      operationId: decided.receipt.operationId,
      expectedTaskId: world.taskId,
      expectedOriginNodeRunId: world.origin,
      expectedContinuationRef: receipt.result.continuationRef,
    }),
  )
})
scenario('C02 old operation finish', async (h) => {
  const db = h.db
  const world = await openRound(db, 'self', [mkQ('q1')])
  await submit(db, world.origin, [ans('q1')])
  // A decision committed before the manifest carried the actor role: drop it and re-hash the request, as such a row reads.
  const operation = await latestOperation(db, world.taskId)
  const manifest = decodeClarifyDecisionManifest(operation.manifestJson)
  const payload = { ...manifest.request.payload } as Record<string, unknown>
  delete payload['actorRole']
  const legacy = {
    ...manifest,
    request: { ...manifest.request, payload },
  } as typeof manifest
  const { collaborationGateOperations } = tablesOf(db)
  await db
    .update(collaborationGateOperations)
    .set({
      manifestJson: encodeClarifyDecisionManifest(legacy),
      requestHash: canonicalHumanGateRequestHash(legacy.request),
    })
    .where(sql`${collaborationGateOperations.id} = ${operation.id}`)
  const receipt = JSON.parse(operation.receiptJson!) as { result: { continuationRef: string } }
  const finish = () =>
    convergence(db).finish({
      operationId: operation.id,
      expectedTaskId: world.taskId,
      expectedOriginNodeRunId: world.origin,
      expectedContinuationRef: receipt.result.continuationRef,
    })
  await call(h, 'old operation rebuilds its dispatch', {}, finish)
  const { taskQuestions } = tablesOf(db)
  await db
    .update(taskQuestions)
    .set({ dispatchedAt: null })
    .where(sql`${taskQuestions.originNodeRunId} = ${world.origin}`)
  await call(h, 'old operation with unfinished work', {}, finish)
  await db
    .update(taskQuestions)
    .set({ dispatchedAt: 1_700_000_000_000 })
    .where(sql`${taskQuestions.originNodeRunId} = ${world.origin}`)
  await patchClarifyRoundFixture(db, { id: world.roundId }, { status: 'awaiting_human' })
  await call(h, 'old operation lost its answered round', {}, finish)
})

// ---- the scheduler tick's deferred dispatch
scenario('T01 deferred dispatch', async (h) => {
  const db = h.db
  const { taskQuestions } = tablesOf(db)
  const mark = async (ids: readonly string[]) => {
    for (const id of ids)
      await db
        .update(taskQuestions)
        .set({ autoDispatchDeferredAt: 1_700_000_000_000, stagedAt: 1_700_000_000_000 })
        .where(sql`${taskQuestions.id} = ${id}`)
  }
  const empty = freshTaskId()
  await seedTask(db, empty)
  await call(h, 'nothing queued', {}, () => tick(db)(empty))
  const ready = freshTaskId()
  await seedTask(db, ready)
  await seedRun(db, ready, DESIGNER, { status: 'done', hasOutput: true })
  const cross = await seedRound(db, ready, 'cross', [mkQ('dq1')])
  await mark([
    await insertEntry(db, ready, {
      originNodeRunId: cross.origin,
      questionId: 'dq1',
      roleKind: 'designer',
      defaultTargetNodeId: DESIGNER,
      stagedAt: 1_700_000_000_000,
    }),
  ])
  await call(h, 'a queued designer entry is redispatched', {}, () => tick(db)(ready))
  const busy = freshTaskId()
  await seedTask(db, busy)
  await seedRun(db, busy, DESIGNER, { status: 'done', hasOutput: true })
  const busyRound = await seedRound(db, busy, 'cross', [mkQ('dq1')])
  await mark([
    await insertEntry(db, busy, {
      originNodeRunId: busyRound.origin,
      questionId: 'dq1',
      roleKind: 'designer',
      defaultTargetNodeId: DESIGNER,
      stagedAt: 1_700_000_000_000,
    }),
  ])
  await inFlightOnDesigner(db, busy)
  await call(h, 'an in-flight home keeps the marker', {}, () => tick(db)(busy))
  const closed = freshTaskId()
  await seedTask(db, closed)
  const closedRound = await seedRound(db, closed, 'cross', [mkQ('dq1')])
  await mark([
    await insertEntry(db, closed, {
      originNodeRunId: closedRound.origin,
      questionId: 'dq1',
      roleKind: 'designer',
      defaultTargetNodeId: DESIGNER,
      stagedAt: 1_700_000_000_000,
    }),
  ])
  await patchTaskFixture(db, { id: closed }, { status: 'canceled' })
  await call(h, 'a closed task clears the marker', {}, () => tick(db)(closed))
})

export const CLARIFY_ANSWER_CHAIN_GOLDEN_SCENARIOS: readonly string[] = Object.keys(SCENARIOS)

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

/** Runs one scenario on a fresh world of the harness and returns what each of its calls did. */
export async function recordClarifyAnswerChainGolden(
  harness: ProviderHarness,
  name: string,
): Promise<readonly ClarifyAnswerChainGoldenCall[]> {
  calls = []
  full = []
  await freezePlannerStatistics(harness)
  await SCENARIOS[name]!(harness)
  return calls
}

/** The full normalized records of the last recorded scenario (for diagnosing a mismatch). */
export function lastClarifyAnswerChainFullRecords(): readonly ClarifyAnswerChainFullRecord[] {
  return full
}
