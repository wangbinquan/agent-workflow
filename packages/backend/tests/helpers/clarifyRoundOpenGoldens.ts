// RFC-684 (RFC-294 S15 batch 5b) — the clarify round use cases' dual-engine goldens: one world per scenario, driven through
// the entry points whose signatures RFC-684 keeps — the collaboration runtime mechanics (`openAgentClarify`,
// `inspectCrossClarify`, `isTaskClarifySuppressed`, `dismissOpenClarifyParksForAutonomous`) and the question dispatch
// (`dispatchTaskQuestions`, whose designer gate runs the readiness) — plus the readiness entry the suites call directly
// (its `sources` have no production reader: the dispatch only reads `ready` and the pending ids). Recorded at HEAD
// 752ef5deb (before the use cases moved to application) into `tests/fixtures/rfc684-clarify-round-open-goldens.json` and
// replayed on the moved code, never re-recorded. (At HEAD the readiness entry is `clarify/service.ts`'s export; the
// recording run reached it through `./clarifyUseCases`, which then re-exported it.)
//
// Per call it keeps the outcome (the response's hash, or the error's class, code, category, message and details), every
// side event in order — the gate open preparation (its input), the command context factory, the park (its argument
// object: the handle, the gate-open scope, the policies, the prepared ref, the execution context, the clock), the
// ambient execution context lookup, the write fence and the write primitive, task-execution's participant calls (with
// the handle they were given: root or transaction), the answer write port's transition, the realtime frames, clock
// draws (`Date.now`) and id draws (`ulid`) made by backend source — each with the number of statements dispatched before
// it, a hash of the events' details, a hash of the whole statement stream (SQL, bound values, failures and — on
// PostgreSQL — the connection each ran on: the pool, a reserved connection or a transaction's; BEGIN / isolation / COMMIT
// / ROLLBACK included), a hash of the per-table row difference (rows sorted again once their ids are numbered, RFC-681
// §7) and the log lines (the slow-statement logger is timing, not behaviour, and is dropped). ULIDs, digests and
// wall-clock values are numbered or masked by first appearance; zod's issue wording is the toolchain's and is masked
// (RFC-682 §7 item 4). On PostgreSQL each scenario first turns autovacuum off for its database's tables (RFC-681 §7: the
// dismissal's open-round read has no `ORDER BY`). Worlds never tie an `ORDER BY … LIMIT 1` read (RFC-683 §7): rounds of
// one node and loop iteration in one frame carry distinct iterations and creation times.
import { mock } from 'bun:test'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import * as ulidModule from 'ulid'
import {
  buildBatchShardKey,
  buildMsgShardKey,
  type ClarifyQuestion,
  type TaskWsMessage,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@agent-workflow/shared'
import * as commandEntries from '@/modules/collaboration/application/commandEntries'
import * as commandContextModule from '@/modules/collaboration/infrastructure/collaborationCommandContext'
import * as answerWriteModule from '@/modules/collaboration/infrastructure/clarifyAnswerWrite'
import * as taskCommands from '@/modules/task-execution/public/commands'
import * as taskParticipants from '@/modules/task-execution/public/participants'
import { createCollaborationRuntimeMechanics } from '@/modules/collaboration/infrastructure/collaborationRuntimeMechanics'
import { dispatchTaskQuestions } from '@/modules/collaboration/infrastructure/taskQuestionDispatch'
import type { TaskExecutionParticipantBindings } from '@/modules/collaboration/infrastructure/taskExecutionParticipantBindings'
import { composeCollaborationTaskRolePolicy } from '@/modules/resource-catalog/composition'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { encodeLineageSlotPath } from '@/modules/task-execution/domain/executionIntent'
import { configureLogger, setLoggerStdoutWriterForTest } from '@/platform/logging/logger'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { evaluateDesignerRerunReadiness } from './clarifyUseCases'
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
import { testTaskRealtimeTopic } from './realtimeTopics'
import { taskExecutionParticipants } from './taskExecutionParticipantBindings'
import type { ProviderHarness } from './eachProvider'

// ---------------------------------------------------------------- instrumentation
type Ev = { at: number; kind: string; detail?: unknown }
/** What the entry point was built with (the park and command context arguments are compared against it). */
interface Ports {
  readonly participants: TaskExecutionParticipantBindings
  readonly taskLock: unknown
  readonly content: unknown
  readonly historyRestrictions: unknown
}
const state = {
  ports: undefined as Ports | undefined,
  /** A trusted execution context, when a scenario runs inside one. */
  context: undefined as unknown,
  recording: null as null | {
    dispatched: DispatchedStatement[]
    stop(): void
  },
  events: [] as Ev[],
  logs: [] as string[],
  active: false,
  db: null as object | null,
}
const at = () => state.recording?.dispatched.length ?? -1
function clone(value: unknown): unknown {
  try {
    return JSON.parse(
      JSON.stringify(value, (_k, v) =>
        typeof v === 'bigint'
          ? `${v}n`
          : v instanceof Uint8Array
            ? `bytes:${Buffer.from(v).toString('hex')}`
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
setLoggerStdoutWriterForTest((line: string) => {
  if (!state.active || line.includes('[db-slow]')) return
  state.logs.push(`${at()} ${line.replace(/^\S+\s+/, '').trim()}`)
})
// The recorded log lines include the question dispatch's INFO line: a `LOG_LEVEL` in the environment must not drop it.
configureLogger({ level: 'info' })
const root = (handle: unknown) => handle === state.db
/**
 * A copy of an object whose methods record their calls before delegating to the original (with it as `this`). Not a
 * `Proxy`: the participants and ports are frozen, and a proxy may not return another function for a frozen property.
 */
function delegating<T extends object>(
  target: T,
  onCall: (method: string, args: unknown[]) => void,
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
              return (value as (...args: unknown[]) => unknown).apply(target, args)
            }
          : value
    }
  return out as T
}

const ORIGINAL = {
  prepare: commandEntries.prepareClarifyGateOpen,
  park: taskCommands.parkPreparedHumanGate,
  commandContext: commandContextModule.createCollaborationCommandContext,
  answerWrite: answerWriteModule.createClarifyAnswerWritePort,
  current: taskParticipants.currentTaskExecutionContext,
  fence: taskParticipants.fenceTaskWrite,
  write: taskParticipants.withTaskExecutionWrite,
  // Monotonic, so two ids drawn in one millisecond sort in draw order.
  ulid: ulidModule.monotonicFactory(),
  now: Date.now,
}
mock.module('@/modules/collaboration/application/commandEntries', () => ({
  ...commandEntries,
  prepareClarifyGateOpen: async (
    context: Parameters<typeof commandEntries.prepareClarifyGateOpen>[0],
    input: Parameters<typeof commandEntries.prepareClarifyGateOpen>[1],
  ) => {
    ev('prepare', { context: context === lastContext, input })
    const receipt = await ORIGINAL.prepare(context, input)
    ev('prepared', { kind: receipt.kind })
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
      taskLock: input.taskLock === state.ports?.taskLock,
      content: input.content === state.ports?.content,
      historyRestrictions: input.historyRestrictions === state.ports?.historyRestrictions,
      participants: input.taskExecutionParticipants === state.ports?.participants,
    })
    const context = ORIGINAL.commandContext(input)
    lastContext = context
    return context
  },
}))
mock.module('@/modules/task-execution/public/commands', () => ({
  ...taskCommands,
  parkPreparedHumanGate: async (
    input: Parameters<typeof taskCommands.parkPreparedHumanGate>[0],
  ) => {
    ev('park', {
      keys: Object.keys(input),
      root: root(input.db),
      humanGateOpen: (input.humanGateOpen as { name?: string }).name,
      historyRestrictions: input.historyRestrictions === state.ports?.historyRestrictions,
      content: input.content === state.ports?.content,
      workspacePresence: input.workspacePresence === state.ports?.participants?.workspacePresence,
      terminalWorkspacePrune:
        input.terminalWorkspacePrune === state.ports?.participants?.terminalWorkspacePrune,
      prepared: input.prepared,
      executionContext:
        input.executionContext === undefined
          ? 'absent'
          : input.executionContext === state.context
            ? 'the trusted context'
            : 'another context',
      now: input.now,
    })
    return await ORIGINAL.park(input)
  },
}))
mock.module('@/modules/task-execution/public/participants', () => ({
  ...taskParticipants,
  currentTaskExecutionContext: (taskId?: string) => {
    const context = ORIGINAL.current(taskId)
    if (drawnBySource())
      ev('ambientContext', {
        taskId,
        found: context === undefined ? 'none' : context === state.context ? 'trusted' : 'other',
      })
    return context
  },
  fenceTaskWrite: async (
    tx: Parameters<typeof taskParticipants.fenceTaskWrite>[0],
    input: Parameters<typeof taskParticipants.fenceTaskWrite>[1],
  ) => {
    ev('fence', {
      root: root(tx),
      taskId: input.taskId,
      context:
        input.context === undefined
          ? 'absent'
          : input.context === state.context
            ? 'the trusted context'
            : 'another context',
      now: input.now,
      keys: Object.keys(input),
    })
    return await ORIGINAL.fence(tx, input)
  },
  withTaskExecutionWrite: <T>(
    db: Parameters<typeof taskParticipants.withTaskExecutionWrite>[0],
    body: (
      tx: Parameters<Parameters<typeof taskParticipants.withTaskExecutionWrite>[1]>[0],
    ) => Promise<T>,
  ) => {
    ev('write.open', { root: root(db) })
    return ORIGINAL.write(db, async (tx) => {
      ev('write.body', { root: root(tx) })
      return await body(tx)
    })
  },
}))
mock.module('@/modules/collaboration/infrastructure/clarifyAnswerWrite', () => ({
  ...answerWriteModule,
  createClarifyAnswerWritePort: (
    db: Parameters<typeof answerWriteModule.createClarifyAnswerWritePort>[0],
  ) =>
    delegating(ORIGINAL.answerWrite(db), (method, args) =>
      ev(`answerWrite.${method}`, {
        portRoot: root(db),
        input: args[0],
        tx: args[1] === undefined ? 'none' : root(args[1]) ? 'root' : 'tx',
      }),
    ),
}))
mock.module('ulid', () => ({
  ...ulidModule,
  ulid: (seedTime?: number) => {
    if (state.active && drawnBySource()) ev('id', { seeded: seedTime !== undefined })
    return ORIGINAL.ulid(seedTime)
  },
}))
Date.now = function now(): number {
  if (state.active && drawnBySource()) ev('clock')
  return ORIGINAL.now.call(Date)
}

/** The test bindings with every task-execution participant call observed, with the handle it was given. */
function participants(): TaskExecutionParticipantBindings {
  const base = taskExecutionParticipants
  const observedCalls = (factory: string, handle: unknown, participant: object): object =>
    delegating(participant, (method, args) =>
      ev(`participant.${factory}.${method}`, { root: root(handle), args }),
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
    createHumanGateNodeRunStateParticipantInTx: observed(
      'createHumanGateNodeRunStateParticipantInTx',
    ),
    createWorkgroupAssignmentRequeueParticipantInTx: observed(
      'createWorkgroupAssignmentRequeueParticipantInTx',
    ),
    createTaskGateQueries: observed('createTaskGateQueries'),
    createNodeRunQueries: observed('createNodeRunQueries'),
    createTaskClarifyDirectivePersistence: observed('createTaskClarifyDirectivePersistence'),
  }) as TaskExecutionParticipantBindings
}

// ---------------------------------------------------------------- entry points
function mechanics(db: PersistenceDb) {
  const bound = participants()
  const runtime = epoch2RuntimeTestPorts(db)
  const lock = o2Ports(db).taskLock
  state.ports = {
    participants: bound,
    taskLock: lock,
    content: runtime.content,
    historyRestrictions: runtime.historyRestrictions,
  }
  const realtime = delegating(testTaskRealtimeTopic(), (method, args) => {
    if (method === 'publish') ev('frame', { taskId: args[0], message: args[1] as TaskWsMessage })
  })
  return createCollaborationRuntimeMechanics(db, {
    portArtifactReaderFor: (appHome: string) =>
      composePortArtifactOperations(createFilePortArtifactContent(appHome)),
    taskExecutionParticipants: bound,
    taskRolePolicy: composeCollaborationTaskRolePolicy(),
    ...runtime,
    taskLock: lock,
    upstreamAgents: o2Ports(db).upstreamAgents,
    realtime,
  })
}
const DISPATCH_ACTOR = { userId: 'u1', role: 'owner' as const }
function dispatch(db: PersistenceDb, taskId: string, entryIds: string[]) {
  const bound = participants()
  state.ports = {
    participants: bound,
    taskLock: undefined,
    content: undefined,
    historyRestrictions: undefined,
  }
  return dispatchTaskQuestions(db, bound, taskId, entryIds, DISPATCH_ACTOR)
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
    // zod's issue wording is the toolchain's, not the code's (RFC-682 §7 item 4).
    message: cls === 'ZodError' ? '<ZOD>' : (e.message ?? String(error)),
    details: cls === 'ZodError' ? null : clone(e.details ?? null),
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

/** One recorded call: outcome, side events (with the statements before each), hashes, logs. */
export interface ClarifyRoundOpenGoldenCall {
  readonly label: string
  readonly outcome: unknown
  readonly steps: readonly (readonly [number, string])[]
  readonly stepDetails: string
  readonly statementCount: number
  readonly statements: string
  readonly rows: string
  readonly logs: readonly string[]
}
/** The full normalized record of a call (outcome, statements, events, logs, row difference) — for diagnosing a mismatch. */
export interface ClarifyRoundOpenFullRecord {
  readonly label: string
  readonly outcome: unknown
  readonly statements: readonly unknown[]
  readonly events: readonly Ev[]
  readonly logs: readonly string[]
  readonly diff: Record<string, { removed: string[]; added: string[] }>
}
let calls: ClarifyRoundOpenGoldenCall[] = []
let full: ClarifyRoundOpenFullRecord[] = []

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
  state.active = false
  const statements = state.recording!.dispatched.map((s) => ({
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
    statements,
    events: state.events,
    logs: state.logs,
    outcome,
    diff: diff(before, after),
  }) as Omit<ClarifyRoundOpenFullRecord, 'label'> & { statements: unknown[]; events: Ev[] }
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
/** A creation time per seeded round, strictly increasing (no `ORDER BY created_at` tie). */
let tick = 1_780_000_000_000
const nextTime = () => (tick += 1_000)

const ASKER = 'asker'
const DESIGNER = 'designer'
const OTHER = 'other'
const CL = 'cl'
const MINDMAP = 'mm'
const CC = 'cc'
const LOOP = 'loop1'
const WG_LEADER = '__wg_leader__'
const WG_CLARIFY = '__wg_clarify__'

function question(qid: string, extra: Partial<ClarifyQuestion> = {}): ClarifyQuestion {
  return {
    id: qid,
    title: `${qid}-title`,
    kind: 'single',
    recommended: false,
    options: [
      { label: 'A', description: '', recommended: false, recommendationReason: '' },
      { label: 'B', description: '', recommended: false, recommendationReason: '' },
    ],
    ...extra,
  } as ClarifyQuestion
}

/** asker →(clarify) cl, asker →(cross) cc… → designer; `siblings` extra cross-clarify nodes also feed the designer. */
function definition(siblings: readonly string[] = [CC], questioner = true): WorkflowDefinition {
  const nodes: WorkflowNode[] = [
    { id: ASKER, kind: 'agent-single', agentName: 'agent-asker' } as WorkflowNode,
    { id: DESIGNER, kind: 'agent-single', agentName: 'agent-designer' } as WorkflowNode,
    { id: OTHER, kind: 'agent-single', agentName: 'agent-other' } as WorkflowNode,
    { id: CL, kind: 'clarify', title: 'cl' } as WorkflowNode,
    {
      id: MINDMAP,
      kind: 'clarify',
      title: 'mm',
      interactionMode: 'mindmap',
    } as unknown as WorkflowNode,
    ...siblings.map(
      (node) => ({ id: node, kind: 'clarify-cross-agent', title: node }) as WorkflowNode,
    ),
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
      ...siblings.flatMap((node) => [
        ...(questioner
          ? [
              {
                id: `e_asker_${node}`,
                source: { nodeId: ASKER, portName: '__clarify__' },
                target: { nodeId: node, portName: 'questions' },
              },
              {
                id: `e_${node}_questioner`,
                source: { nodeId: node, portName: 'to_questioner' },
                target: { nodeId: ASKER, portName: '__clarify_response__' },
              },
            ]
          : []),
        {
          id: `e_${node}_designer`,
          source: { nodeId: node, portName: 'to_designer' },
          target: { nodeId: DESIGNER, portName: '__external_feedback__' },
        },
      ]),
    ],
    outputs: [],
  } as unknown as WorkflowDefinition
}

async function seedTask(
  db: PersistenceDb,
  options: {
    definition?: WorkflowDefinition
    status?: string
    workgroupConfigJson?: string
  } = {},
): Promise<string> {
  const taskId = id('t')
  const snapshot = JSON.stringify(options.definition ?? definition())
  await workflowFixture(db, {
    id: `wf_${taskId}`,
    name: 'rfc684-goldens',
    description: '',
    definition: snapshot,
    version: 1,
    schemaVersion: 6,
  })
  await taskFixture(db, {
    id: taskId,
    name: 'rfc684 goldens',
    workflowId: `wf_${taskId}`,
    workflowSnapshot: snapshot,
    repoPath: '/tmp/aw-rfc684-goldens',
    worktreePath: '',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: (options.status ?? 'running') as 'running',
    inputs: '{}',
    startedAt: 1_780_000_000_000,
    executionLineageId: taskId,
    lineageSlotPathJson: encodeLineageSlotPath([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
    ...(options.workgroupConfigJson === undefined
      ? {}
      : { workgroupId: 'wg-rfc684', workgroupConfigJson: options.workgroupConfigJson }),
  })
  return taskId
}
async function seedRun(
  db: PersistenceDb,
  taskId: string,
  nodeId: string,
  options: {
    status?: string
    iteration?: number
    containerRunId?: string | null
    shardKey?: string | null
    hasOutput?: boolean
  } = {},
): Promise<string> {
  const runId = id('nr')
  await nodeRunFixture(db, {
    id: runId,
    taskId,
    nodeId,
    status: (options.status ?? 'done') as 'done',
    retryIndex: 0,
    iteration: options.iteration ?? 0,
    ...(options.containerRunId === undefined ? {} : { containerRunId: options.containerRunId }),
    ...(options.shardKey === undefined ? {} : { shardKey: options.shardKey }),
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
    node: string
    asking?: string
    gateStatus?: string
    gateIteration?: number
    status?: 'awaiting_human' | 'answered' | 'canceled' | 'abandoned'
    directive?: 'continue' | 'stop'
    iteration?: number
    loopIter?: number
    containerRunId?: string | null
    shardKey?: string | null
    designerRunTriggeredAt?: number | null
    questions?: ClarifyQuestion[]
  },
): Promise<{ roundId: string; origin: string }> {
  const askingNodeId = spec.asking ?? ASKER
  const askingRun = await seedRun(db, taskId, askingNodeId, {
    containerRunId: spec.containerRunId ?? null,
  })
  const status = spec.status ?? 'awaiting_human'
  const origin = await seedRun(db, taskId, spec.node, {
    status: spec.gateStatus ?? (status === 'awaiting_human' ? 'awaiting_human' : 'done'),
    iteration: spec.gateIteration ?? 0,
    containerRunId: spec.containerRunId ?? null,
  })
  const roundId = id('cr')
  const questions = spec.questions ?? [question('q1')]
  await clarifyRoundFixture(db, {
    id: roundId,
    taskId,
    kind: spec.kind,
    askingNodeId,
    askingNodeRunId: askingRun,
    askingShardKey: spec.shardKey ?? null,
    intermediaryNodeId: spec.node,
    intermediaryNodeRunId: origin,
    targetConsumerNodeId: spec.kind === 'cross' ? DESIGNER : null,
    loopIter: spec.loopIter ?? 0,
    containerRunId: spec.containerRunId ?? null,
    iteration: spec.iteration ?? 0,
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
    directive: spec.directive ?? 'continue',
    status,
    createdAt: nextTime(),
    answeredAt: status === 'answered' ? nextTime() : null,
    ...(status === 'abandoned' ? { abandonedAt: nextTime() } : {}),
    ...(spec.designerRunTriggeredAt === undefined
      ? {}
      : { designerRunTriggeredAt: spec.designerRunTriggeredAt }),
  })
  return { roundId, origin }
}
async function insertEntry(
  db: PersistenceDb,
  taskId: string,
  entry: { origin: string; questionId: string; target: string; loopIter?: number },
): Promise<string> {
  const entryId = id('tq')
  const now = nextTime()
  const { taskQuestions } = tablesOf(db)
  await insertOne(db, taskQuestions, {
    id: entryId,
    taskId,
    originNodeRunId: entry.origin,
    questionId: entry.questionId,
    questionTitle: `${entry.questionId}-title`,
    sourceKind: 'cross',
    roleKind: 'designer',
    iteration: 0,
    loopIter: entry.loopIter ?? 0,
    defaultTargetNodeId: entry.target,
    overrideTargetNodeId: null,
    sealedAt: now,
    sealedBy: 'u1',
    dispatchedAt: null,
    dispatchedBy: null,
    stagedAt: null,
    stagedBy: null,
    createdAt: now,
    updatedAt: now,
  })
  return entryId
}
async function directive(
  db: PersistenceDb,
  taskId: string,
  nodeId: string,
  value: 'stop' | 'continue',
  shardKey = '',
) {
  const { taskNodeClarifyDirectives } = tablesOf(db)
  await insertOne(db, taskNodeClarifyDirectives, {
    taskId,
    nodeId,
    shardKey,
    directive: value,
    updatedAt: nextTime(),
  })
}
async function assignment(db: PersistenceDb, taskId: string, nodeRunId: string | null, extra = {}) {
  const assignmentId = id('wga')
  const { workgroupAssignments } = tablesOf(db)
  await insertOne(db, workgroupAssignments, {
    id: assignmentId,
    taskId,
    round: 0,
    source: 'leader',
    title: assignmentId,
    status: 'awaiting_human',
    nodeRunId,
    createdAt: nextTime(),
    updatedAt: nextTime(),
    ...extra,
  })
  return assignmentId
}

// ---------------------------------------------------------------- scenarios
type Scenario = (harness: ProviderHarness) => Promise<void>
const scenarios = new Map<string, Scenario>()
const scenario = (name: string, run: Scenario) => scenarios.set(name, run)

const openSelf = (
  taskId: string,
  extra: Partial<{
    questions: ClarifyQuestion[]
    iteration: number
    askingShardKey: string | null
    frame: { containerRunId: string | null; iteration: number }
    truncationWarnings: { code: string; questionId?: string }[]
    executionContext: unknown
    intermediaryNodeId: string
    parentNodeRunId: string | null
    askingNodeRunId: string
  }> = {},
) => ({
  kind: 'self' as const,
  taskId,
  askingNodeId: ASKER,
  askingNodeRunId: extra.askingNodeRunId ?? 'asking-run',
  intermediaryNodeId: extra.intermediaryNodeId ?? CL,
  questions: extra.questions ?? [question('q1')],
  askingShardKey: extra.askingShardKey ?? null,
  iteration: extra.iteration ?? 0,
  ...(extra.frame === undefined ? {} : { frame: extra.frame }),
  ...(extra.truncationWarnings === undefined
    ? {}
    : { truncationWarnings: extra.truncationWarnings }),
  ...(extra.executionContext === undefined ? {} : { executionContext: extra.executionContext }),
  ...(extra.parentNodeRunId === undefined ? {} : { parentNodeRunId: extra.parentNodeRunId }),
})

scenario('S01 self open: fresh round, replay, reshaped re-emit, parent passthrough', async (h) => {
  const db = h.db
  const taskId = await seedTask(db)
  const asking = await seedRun(db, taskId, ASKER, { status: 'running' })
  const open = mechanics(db)
  const first = openSelf(taskId, {
    askingNodeRunId: asking,
    truncationWarnings: [{ code: 'option-truncated', questionId: 'q1' }],
    parentNodeRunId: asking,
  })
  await call(h, 'fresh self round with truncation warnings', () =>
    open.openAgentClarify(first as never),
  )
  await call(h, 'the same envelope again (already committed)', () =>
    open.openAgentClarify(first as never),
  )
  await call(h, 'a reshaped envelope in the same round (reuses the parked gate run)', () =>
    open.openAgentClarify(
      openSelf(taskId, {
        askingNodeRunId: asking,
        questions: [question('q1'), question('q2')],
      }) as never,
    ),
  )
})

scenario('S02 self reuse by gate run status; a settled gate run refuses', async (h) => {
  const db = h.db
  for (const gateStatus of ['pending', 'running', 'awaiting_human', 'done']) {
    const taskId = await seedTask(db)
    const asking = await seedRun(db, taskId, ASKER, { status: 'running' })
    await seedRound(db, taskId, { kind: 'self', node: CL, gateStatus, status: 'awaiting_human' })
    await call(h, `a round whose gate run is ${gateStatus}`, () =>
      mechanics(db).openAgentClarify(
        openSelf(taskId, { askingNodeRunId: asking, questions: [question('n1')] }) as never,
      ),
    )
  }
})

scenario(
  'S03 self frames: another frame, another round index, a frame-round mismatch',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    const wrapper = await seedRun(db, taskId, LOOP, { status: 'running' })
    const asking = await seedRun(db, taskId, ASKER, {
      status: 'running',
      containerRunId: wrapper,
      iteration: 2,
    })
    // Same node, shard and round index: one in the top scope, one in the wrapper whose gate run is another loop round
    // (iteration 1, not 2), then the one in the wrapper's round 2 — the lookup walks them oldest first.
    await seedRound(db, taskId, { kind: 'self', node: CL, gateStatus: 'awaiting_human' })
    await seedRound(db, taskId, {
      kind: 'self',
      node: CL,
      gateStatus: 'awaiting_human',
      gateIteration: 1,
      containerRunId: wrapper,
    })
    await seedRound(db, taskId, {
      kind: 'self',
      node: CL,
      gateStatus: 'running',
      gateIteration: 2,
      containerRunId: wrapper,
    })
    // Another round index and another shard: not this round's.
    await seedRound(db, taskId, { kind: 'self', node: CL, iteration: 3, containerRunId: wrapper })
    await seedRound(db, taskId, { kind: 'self', node: CL, shardKey: 'a1', containerRunId: wrapper })
    await call(h, 'the wrapper round 2 gate run is reused', () =>
      mechanics(db).openAgentClarify(
        openSelf(taskId, {
          askingNodeRunId: asking,
          frame: { containerRunId: wrapper, iteration: 2 },
          questions: [question('f1')],
        }) as never,
      ),
    )
    await call(h, 'round 4 in the wrapper mints a fresh gate run', () =>
      mechanics(db).openAgentClarify(
        openSelf(taskId, {
          askingNodeRunId: asking,
          iteration: 4,
          frame: { containerRunId: wrapper, iteration: 2 },
          questions: [question('f2')],
        }) as never,
      ),
    )
    await call(h, 'a sharded asker in round 0 of the wrapper (frame round 5) mints fresh', () =>
      mechanics(db).openAgentClarify(
        openSelf(taskId, {
          askingNodeRunId: asking,
          askingShardKey: 'a1',
          frame: { containerRunId: wrapper, iteration: 5 },
          questions: [question('f3')],
        }) as never,
      ),
    )
  },
)

scenario(
  'S04 cross open: derived iteration, frame and loop isolation, truncation log',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    const wrapper = await seedRun(db, taskId, LOOP, { status: 'running' })
    const asking = await seedRun(db, taskId, ASKER, { status: 'running' })
    const crossOpen = (extra: Record<string, unknown>) => ({
      kind: 'cross' as const,
      taskId,
      askingNodeId: ASKER,
      askingNodeRunId: asking,
      intermediaryNodeId: CC,
      questions: [question('c1')],
      targetConsumerNodeId: DESIGNER,
      loopIter: 0,
      ...extra,
    })
    await call(h, 'first cross round of the node', () =>
      mechanics(db).openAgentClarify(crossOpen({ questions: [question('c0')] }) as never),
    )
    await seedRound(db, taskId, { kind: 'cross', node: CC, status: 'answered', iteration: 2 })
    await seedRound(db, taskId, {
      kind: 'cross',
      node: CC,
      status: 'answered',
      iteration: 7,
      loopIter: 1,
    })
    await seedRound(db, taskId, {
      kind: 'cross',
      node: CC,
      status: 'answered',
      iteration: 9,
      containerRunId: wrapper,
    })
    await call(
      h,
      'the next round after iteration 2 (other loop and frame rounds ignored), truncated',
      () =>
        mechanics(db).openAgentClarify(
          crossOpen({
            questions: [
              question('c1'),
              question('c2'),
              question('c3'),
              question('c4'),
              question('c5'),
              question('c6'),
            ],
            truncationWarnings: [{ code: 'question-truncated' }],
          }) as never,
        ),
    )
    await call(h, 'loop iteration 1 continues after its own iteration 7', () =>
      mechanics(db).openAgentClarify(
        crossOpen({ loopIter: 1, questions: [question('c7')] }) as never,
      ),
    )
    await call(h, 'the wrapper frame continues after its own iteration 9', () =>
      mechanics(db).openAgentClarify(
        crossOpen({
          frame: { containerRunId: wrapper, iteration: 0 },
          questions: [question('c8')],
        }) as never,
      ),
    )
  },
)

scenario(
  'S05 mindmap gate: a valid map passes, a broken one refuses; plain gates drop the map',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    const asking = await seedRun(db, taskId, ASKER, { status: 'running' })
    const mapped = [
      question('m1', { mindmap: { categoryPath: ['Scope'] } } as never),
      question('m2', {
        mindmap: { categoryPath: ['Scope', 'Deep'], parentQuestionId: 'm1' },
      } as never),
    ]
    await call(h, 'a mindmap round with a parent link', () =>
      mechanics(db).openAgentClarify(
        openSelf(taskId, {
          askingNodeRunId: asking,
          intermediaryNodeId: MINDMAP,
          questions: mapped,
        }) as never,
      ),
    )
    await call(h, 'a mindmap round without categories refuses', () =>
      mechanics(db).openAgentClarify(
        openSelf(taskId, {
          askingNodeRunId: asking,
          intermediaryNodeId: MINDMAP,
          iteration: 1,
          questions: [question('m3')],
        }) as never,
      ),
    )
    await call(h, 'a plain gate drops the map', () =>
      mechanics(db).openAgentClarify(
        openSelf(taskId, { askingNodeRunId: asking, iteration: 2, questions: mapped }) as never,
      ),
    )
  },
)

scenario('S06 refusals: a missing task, malformed envelopes', async (h) => {
  const db = h.db
  await call(h, 'self round of a missing task', () =>
    mechanics(db).openAgentClarify(openSelf('t_missing_rfc684') as never),
  )
  await call(h, 'cross round of a missing task', () =>
    mechanics(db).openAgentClarify({
      kind: 'cross',
      taskId: 't_missing_rfc684',
      askingNodeId: ASKER,
      askingNodeRunId: 'r',
      intermediaryNodeId: CC,
      questions: [question('c1')],
      targetConsumerNodeId: DESIGNER,
      loopIter: 0,
    } as never),
  )
  const taskId = await seedTask(db)
  await call(h, 'a self envelope over the question cap', () =>
    mechanics(db).openAgentClarify(
      openSelf(taskId, {
        questions: ['a', 'b', 'c', 'd', 'e', 'f'].map((q) => question(q)),
      }) as never,
    ),
  )
  await call(h, 'a cross question without options', () =>
    mechanics(db).openAgentClarify({
      kind: 'cross',
      taskId,
      askingNodeId: ASKER,
      askingNodeRunId: 'r',
      intermediaryNodeId: CC,
      questions: [{ id: 'x', title: 'x', kind: 'single' }],
      targetConsumerNodeId: DESIGNER,
      loopIter: 0,
    } as never),
  )
})

scenario(
  'S07 execution context: an explicit foreign context refuses the park and the fence',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    const asking = await seedRun(db, taskId, ASKER, { status: 'running' })
    const foreign = Object.freeze({ token: { taskId } })
    await call(h, 'self round with an explicit foreign context', () =>
      mechanics(db).openAgentClarify(
        openSelf(taskId, { askingNodeRunId: asking, executionContext: foreign }) as never,
      ),
    )
    const stopTask = await seedTask(db)
    const pending = await seedRun(db, stopTask, CC, { status: 'pending' })
    await directive(db, stopTask, ASKER, 'stop')
    await call(h, 'short circuit with an explicit foreign context', () =>
      mechanics(db).inspectCrossClarify({
        taskId: stopTask,
        crossClarifyNodeId: CC,
        nodeRunId: pending,
        definition: definition(),
        executionContext: foreign,
      } as never),
    )
  },
)

scenario(
  'S08 cross short circuit: no questioner, awaiting, continue, stop, a run already moved on',
  async (h) => {
    const db = h.db
    const taskId = await seedTask(db)
    const run = await seedRun(db, taskId, CC, { status: 'pending' })
    await call(h, 'no questioner edge', () =>
      mechanics(db).inspectCrossClarify({
        taskId,
        crossClarifyNodeId: CC,
        nodeRunId: run,
        definition: definition([CC], false),
      }),
    )
    await call(h, 'no directive: awaiting', () =>
      mechanics(db).inspectCrossClarify({
        taskId,
        crossClarifyNodeId: CC,
        nodeRunId: run,
        definition: definition(),
      }),
    )
    const continued = await seedTask(db)
    const continuedRun = await seedRun(db, continued, CC, { status: 'pending' })
    await directive(db, continued, ASKER, 'continue')
    await call(h, 'a continue directive: awaiting', () =>
      mechanics(db).inspectCrossClarify({
        taskId: continued,
        crossClarifyNodeId: CC,
        nodeRunId: continuedRun,
        definition: definition(),
      }),
    )
    const stopped = await seedTask(db)
    const stoppedRun = await seedRun(db, stopped, CC, { status: 'pending' })
    await directive(db, stopped, ASKER, 'stop')
    await call(h, 'a stop directive closes the pending run', () =>
      mechanics(db).inspectCrossClarify({
        taskId: stopped,
        crossClarifyNodeId: CC,
        nodeRunId: stoppedRun,
        definition: definition(),
      }),
    )
    const moved = await seedTask(db)
    const movedRun = await seedRun(db, moved, CC, { status: 'running' })
    await directive(db, moved, ASKER, 'stop')
    await call(h, 'a stop directive on a running run refuses and rolls back', () =>
      mechanics(db).inspectCrossClarify({
        taskId: moved,
        crossClarifyNodeId: CC,
        nodeRunId: movedRun,
        definition: definition(),
      }),
    )
  },
)

scenario('S09 live clarify permit', async (h) => {
  const db = h.db
  const permit = (taskId: string, nodeId?: string, shardKey?: string | null) =>
    mechanics(db).isTaskClarifySuppressed({
      taskId,
      ...(nodeId === undefined ? {} : { nodeId }),
      ...(shardKey === undefined ? {} : { shardKey }),
    })
  const plain = await seedTask(db)
  await call(h, 'no workgroup configuration', () => permit(plain, WG_LEADER))
  await call(h, 'a missing task', () => permit('t_missing_rfc684', WG_LEADER))
  const agents = await seedTask(db, {
    workgroupConfigJson: JSON.stringify({ members: [{ memberType: 'agent' }] }),
  })
  await call(h, 'no human member', () => permit(agents, WG_LEADER))
  const human = JSON.stringify({
    members: [{ memberType: 'human' }, { memberType: 'agent' }],
    clarifyBudget: 2,
  })
  const humans = await seedTask(db, { workgroupConfigJson: human })
  await call(h, 'a human member and no asking node', () => permit(humans))
  await call(h, 'under the budget', () => permit(humans, WG_LEADER, null))
  const zero = await seedTask(db, {
    workgroupConfigJson: JSON.stringify({ members: [{ memberType: 'human' }], clarifyBudget: 0 }),
  })
  await call(h, 'a zero budget', () => permit(zero, WG_LEADER))
  const stopped = await seedTask(db, { workgroupConfigJson: human })
  await directive(db, stopped, WG_LEADER, 'stop', 'leader')
  await call(h, 'a stop directive on the asker', () => permit(stopped, WG_LEADER, null))
  const spent = await seedTask(db, { workgroupConfigJson: human })
  await seedRound(db, spent, {
    kind: 'self',
    node: WG_CLARIFY,
    asking: WG_LEADER,
    status: 'answered',
  })
  await seedRound(db, spent, {
    kind: 'self',
    node: WG_CLARIFY,
    asking: WG_LEADER,
    status: 'answered',
    iteration: 1,
  })
  // Another member's message round: its own asker (`mem:member-x`), not the leader's — the leader is exactly at its cap.
  await seedRound(db, spent, {
    kind: 'self',
    node: WG_CLARIFY,
    asking: 'member-x',
    status: 'answered',
    shardKey: buildMsgShardKey('member-x', '0'),
  })
  await call(h, 'the budget spent by this asker', () => permit(spent, WG_LEADER, null))
  await call(h, 'another asker under the budget', () => permit(spent, 'member-y', 's1'))
  const broken = await seedTask(db, { workgroupConfigJson: '"broken"' })
  await call(h, 'a broken configuration is not suppressed', () => permit(broken, WG_LEADER))
  const noMembers = await seedTask(db, {
    workgroupConfigJson: JSON.stringify({ mode: 'leader_worker' }),
  })
  await call(h, 'a configuration without members', () => permit(noMembers, WG_LEADER))
})

/**
 * One dismissal world: a parked round on a single assignment, a batch round whose gate run already left
 * `awaiting_human`, a message round, a shardless round and an answered one. Each dismissal call runs in its own scenario
 * (fresh tables): the open-round read has no `ORDER BY`, and an earlier call's updates in the same scenario let
 * PostgreSQL place a later world's rows out of insertion order (seen: two dump rounds of one helper disagreed).
 */
async function dismissalWorld(db: PersistenceDb, config: string | undefined) {
  const taskId = await seedTask(db, config === undefined ? {} : { workgroupConfigJson: config })
  const parked = await seedRun(db, taskId, WG_CLARIFY, { status: 'awaiting_human' })
  const single = await assignment(db, taskId, parked, { assigneeMemberId: 'm1' })
  await seedRound(db, taskId, {
    kind: 'self',
    node: WG_CLARIFY,
    asking: WG_LEADER,
    gateStatus: 'awaiting_human',
    shardKey: single,
  })
  // A batch shard of two assignments; its gate run already left awaiting_human (no cancel, still requeued).
  const a = await assignment(db, taskId, null)
  const b = await assignment(db, taskId, null)
  await seedRound(db, taskId, {
    kind: 'self',
    node: WG_CLARIFY,
    asking: WG_LEADER,
    gateStatus: 'pending',
    iteration: 1,
    shardKey: buildBatchShardKey('m1', [a, b]),
  })
  // A message shard and no shard: cancelled, nothing requeued. An answered round: untouched.
  await seedRound(db, taskId, {
    kind: 'self',
    node: WG_CLARIFY,
    asking: WG_LEADER,
    iteration: 2,
    shardKey: buildMsgShardKey('m1', '0'),
  })
  await seedRound(db, taskId, {
    kind: 'self',
    node: WG_CLARIFY,
    asking: WG_LEADER,
    iteration: 3,
  })
  await seedRound(db, taskId, {
    kind: 'self',
    node: WG_CLARIFY,
    asking: WG_LEADER,
    iteration: 4,
    status: 'answered',
  })
  return taskId
}

scenario(
  'S10 autonomous dismissal: leader mode read from the configuration, then nothing open',
  async (h) => {
    const db = h.db
    const leader = await dismissalWorld(db, JSON.stringify({ mode: 'leader_worker', members: [] }))
    await call(h, 'leader mode read from the configuration', () =>
      mechanics(db).dismissOpenClarifyParksForAutonomous({ taskId: leader }),
    )
    await call(h, 'nothing open any more', () =>
      mechanics(db).dismissOpenClarifyParksForAutonomous({ taskId: leader }),
    )
  },
)

scenario('S11 autonomous dismissal: free collaboration given by the caller', async (h) => {
  const db = h.db
  const free = await dismissalWorld(db, JSON.stringify({ mode: 'leader_worker', members: [] }))
  await call(h, 'free collaboration given by the caller', () =>
    mechanics(db).dismissOpenClarifyParksForAutonomous({ taskId: free, mode: 'free_collab' }),
  )
})

scenario('S12 autonomous dismissal without a configuration: leader mode', async (h) => {
  const db = h.db
  const unconfigured = await dismissalWorld(db, undefined)
  await call(h, 'no configuration: leader mode', () =>
    mechanics(db).dismissOpenClarifyParksForAutonomous({ taskId: unconfigured }),
  )
})

// The production caller (`runWorkgroupHost.ts`) passes no mode: the mode is the launch configuration's. S10's
// configured `leader_worker` equals the default, so only a configured `free_collab` tells the read from the default.
scenario('S18 autonomous dismissal: free collaboration read from the configuration', async (h) => {
  const db = h.db
  const configured = await dismissalWorld(db, JSON.stringify({ mode: 'free_collab', members: [] }))
  await call(h, 'free collaboration read from the configuration', () =>
    mechanics(db).dismissOpenClarifyParksForAutonomous({ taskId: configured }),
  )
})

const SIBLINGS = ['cc', 'cc2', 'cc3', 'cc4', 'cc5', 'cc6']
/** A designer world: the designer ran (with output) and each sibling's rounds are seeded by the caller. */
async function designerWorld(db: PersistenceDb) {
  const taskId = await seedTask(db, { definition: definition(SIBLINGS), status: 'awaiting_human' })
  await seedRun(db, taskId, DESIGNER, { status: 'done', hasOutput: true })
  await seedRun(db, taskId, OTHER, { status: 'done', hasOutput: true })
  return taskId
}
scenario(
  'S13 designer readiness through the question dispatch: every sibling resolved',
  async (h) => {
    const db = h.db
    // Every sibling resolved: the dispatched source (awaiting), continue, stop, abandoned, consumed, and a newer round.
    const ready = await designerWorld(db)
    const source = await seedRound(db, ready, { kind: 'cross', node: 'cc' })
    await seedRound(db, ready, { kind: 'cross', node: 'cc2', status: 'answered' })
    await seedRound(db, ready, {
      kind: 'cross',
      node: 'cc3',
      status: 'answered',
      directive: 'stop',
    })
    await seedRound(db, ready, { kind: 'cross', node: 'cc4', status: 'abandoned' })
    await seedRound(db, ready, {
      kind: 'cross',
      node: 'cc5',
      status: 'answered',
      designerRunTriggeredAt: 1_780_000_500_000,
    })
    await seedRound(db, ready, {
      kind: 'cross',
      node: 'cc6',
      status: 'awaiting_human',
      iteration: 0,
    })
    await seedRound(db, ready, { kind: 'cross', node: 'cc6', status: 'answered', iteration: 1 })
    const entry = await insertEntry(db, ready, {
      origin: source.origin,
      questionId: 'q1',
      target: DESIGNER,
    })
    await call(h, 'every sibling resolved: the designer is dispatched', () =>
      dispatch(db, ready, [entry]),
    )
  },
)

scenario(
  'S14 designer readiness through the question dispatch: missing and awaiting siblings',
  async (h) => {
    const db = h.db
    // A missing sibling round and an undispatched awaiting one hold the designer back (pending in sibling order).
    const blocked = await designerWorld(db)
    const blockedSource = await seedRound(db, blocked, { kind: 'cross', node: 'cc' })
    await seedRound(db, blocked, { kind: 'cross', node: 'cc3', status: 'answered' })
    await seedRound(db, blocked, { kind: 'cross', node: 'cc4', status: 'awaiting_human' })
    await seedRound(db, blocked, { kind: 'cross', node: 'cc5', status: 'answered', iteration: 0 })
    await seedRound(db, blocked, {
      kind: 'cross',
      node: 'cc5',
      status: 'awaiting_human',
      iteration: 1,
    })
    await seedRound(db, blocked, { kind: 'cross', node: 'cc6', status: 'answered' })
    const blockedEntry = await insertEntry(db, blocked, {
      origin: blockedSource.origin,
      questionId: 'q1',
      target: DESIGNER,
    })
    await call(h, 'missing and awaiting siblings block the dispatch', () =>
      dispatch(db, blocked, [blockedEntry]),
    )
  },
)

scenario(
  'S15 designer readiness through the question dispatch: a handler without siblings',
  async (h) => {
    const db = h.db
    // A handler with no cross-clarify sibling is ready at once.
    const handler = await designerWorld(db)
    const handlerSource = await seedRound(db, handler, {
      kind: 'cross',
      node: 'cc',
      status: 'answered',
    })
    const handlerEntry = await insertEntry(db, handler, {
      origin: handlerSource.origin,
      questionId: 'q1',
      target: OTHER,
    })
    await call(h, 'a handler without siblings is ready', () =>
      dispatch(db, handler, [handlerEntry]),
    )
  },
)

scenario('S16 designer readiness through the question dispatch: the source frame', async (h) => {
  const db = h.db
  // Frames: the source runs in a wrapper; only the wrapper's rounds count (a newer awaiting round elsewhere does not).
  const framed = await designerWorld(db)
  const wrapper = await seedRun(db, framed, LOOP, { status: 'running' })
  const framedSource = await seedRound(db, framed, {
    kind: 'cross',
    node: 'cc',
    containerRunId: wrapper,
  })
  for (const node of SIBLINGS.slice(1)) {
    await seedRound(db, framed, {
      kind: 'cross',
      node,
      status: 'answered',
      containerRunId: wrapper,
    })
    await seedRound(db, framed, { kind: 'cross', node, status: 'awaiting_human', iteration: 5 })
  }
  const framedEntry = await insertEntry(db, framed, {
    origin: framedSource.origin,
    questionId: 'q1',
    target: DESIGNER,
  })
  await call(h, 'only the source frame rounds count', () => dispatch(db, framed, [framedEntry]))
})

scenario('S17 designer readiness entry: sources, pending and frames', async (h) => {
  const db = h.db
  const taskId = await designerWorld(db)
  const wrapper = await seedRun(db, taskId, LOOP, { status: 'running' })
  const source = await seedRound(db, taskId, { kind: 'cross', node: 'cc' })
  await seedRound(db, taskId, { kind: 'cross', node: 'cc2', status: 'answered' })
  await seedRound(db, taskId, { kind: 'cross', node: 'cc3', status: 'answered', directive: 'stop' })
  await seedRound(db, taskId, { kind: 'cross', node: 'cc4', status: 'abandoned' })
  await seedRound(db, taskId, {
    kind: 'cross',
    node: 'cc5',
    status: 'answered',
    designerRunTriggeredAt: 1_780_000_500_000,
  })
  await seedRound(db, taskId, { kind: 'cross', node: 'cc6', status: 'answered', iteration: 0 })
  await seedRound(db, taskId, {
    kind: 'cross',
    node: 'cc6',
    status: 'answered',
    iteration: 2,
    loopIter: 1,
  })
  await seedRound(db, taskId, {
    kind: 'cross',
    node: 'cc2',
    status: 'awaiting_human',
    iteration: 4,
    containerRunId: wrapper,
  })
  const readiness = (extra: Record<string, unknown>) =>
    evaluateDesignerRerunReadiness({
      db,
      taskId,
      designerNodeId: DESIGNER,
      definition: definition(SIBLINGS),
      loopIter: 0,
      ...extra,
    } as never)
  await call(h, 'the awaiting source pends without the dispatched origins', () => readiness({}))
  await call(h, 'the dispatched origin, not frame-scoped: the wrapper round of cc2 pends', () =>
    readiness({ dispatchedOrigins: new Set([source.origin]) }),
  )
  await call(h, 'top-scope frame: the wrapper round is not read', () =>
    readiness({ containerRunId: null, dispatchedOrigins: new Set([source.origin]) }),
  )
  await call(h, 'the wrapper frame: siblings without a round there pend', () =>
    readiness({ containerRunId: wrapper, dispatchedOrigins: new Set([source.origin]) }),
  )
  await call(h, 'loop iteration 1: only cc6 has a round', () =>
    readiness({ loopIter: 1, dispatchedOrigins: new Set([source.origin]) }),
  )
  await call(h, 'no siblings: ready without a read', () =>
    evaluateDesignerRerunReadiness({
      db,
      taskId,
      designerNodeId: OTHER,
      definition: definition(SIBLINGS),
      loopIter: 0,
    } as never),
  )
})

export const CLARIFY_ROUND_OPEN_GOLDEN_SCENARIOS = [...scenarios.keys()]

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
export async function recordClarifyRoundOpenGolden(
  harness: ProviderHarness,
  name: string,
): Promise<readonly ClarifyRoundOpenGoldenCall[]> {
  calls = []
  full = []
  await freezePlannerStatistics(harness)
  await scenarios.get(name)!(harness)
  return calls
}

/** The full normalized records of the last recorded scenario (diagnostics). */
export function lastClarifyRoundOpenFullRecords(): readonly ClarifyRoundOpenFullRecord[] {
  return full
}
