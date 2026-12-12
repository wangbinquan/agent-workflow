// RFC-695 (RFC-294 S15 batch 10) — the child task launch's and the fusion engine task operations' dual-engine goldens:
// one world per scenario, driven through the entry points whose signatures RFC-695 keeps — the child launch through the
// `ChildExecutionLaunchOperations` port (`launchWorkflow` / `launchWorkgroup`, requests shaped by the call node's
// `inheritedCallSpace`), the fusion engine task operations through their five members (`launch`, `load`, `collect`,
// `release`, `cancel`), both built by `./childFusionLaunch` with HEAD's dependency records. Recorded at HEAD 1ac7db6
// (before the launches moved to application) into `tests/fixtures/rfc695-child-fusion-launch-goldens.json` and replayed
// on the moved code, never re-recorded.
//
// Per call it keeps the outcome (the response's hash, or the error's class, code, category, message and details), every
// side event in order — Resource Catalog's workflow read factory and its reads (with the handle they were given: root or
// transaction), identity-access's active-user reads and collaboration's member rows (factory and call, with the handle),
// the workgroup resource reads, the drive profile and the submission (with the inherited space's cleanup state at the
// submission), the after-commit publication (its handle, references and the cleanup state then), the fusion
// workspace's preparation, collection and release, the cancellation, the injected failures, clock draws (`Date.now`,
// except the PostgreSQL runtime's own connection bookkeeping) and id draws (`ulid`) made by backend source — each with the
// number of statements dispatched before it, a hash of the events' details, a hash of the whole statement stream (SQL,
// bound values, failures and — on PostgreSQL — the connection each ran on; BEGIN / COMMIT / ROLLBACK included), a hash of
// the per-table row difference (rows sorted again once their ids are numbered; committed events included) and the log
// lines. ULIDs, digests and wall-clock values are numbered or masked by first appearance (wall clock on word boundaries).
// On PostgreSQL each scenario first turns autovacuum off for its database's tables (several reads have no `ORDER BY`),
// and every scenario is its own world on a clean database. The worktree paths are fixed strings (the transferred
// workspace's artifact digest is over them). Replays are scripted, never raced: a one-shot failure thrown at a named
// participant call inside the launch transaction — `SQLITE_BUSY` on SQLite (writer contention: the transaction is run
// again) and SQLSTATE 40001 on PostgreSQL (SERIALIZABLE replays the whole callback) — after the id and clock draws.
import { mock } from 'bun:test'
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import * as ulidModule from 'ulid'
import {
  SYSTEM_USER_ID,
  TASK_DEFINITION_HOSTS,
  WORKFLOW_SCHEMA_VERSION,
  canonicalJson,
  type NodeRunStatus,
  type StartTask,
  type TaskStatus,
} from '@agent-workflow/shared'
import type { FusionEngineTaskLaunch } from '@/modules/knowledge-evolution/application/ports/fusionEngineTasks'
import { agentLaunchResourceIntegrityParticipantBrand } from '@/modules/resource-catalog/domain/participantBrands'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import type { FusionWorkspaceEffects } from '@/modules/source-control/public/participants'
import type { TaskDriveCoordinatorFactory } from '@/modules/task-execution/application/drive/taskDriveCoordinatorFactory'
import type { TaskDriveSubmission } from '@/modules/task-execution/application/drive/taskDriveTypes'
import type {
  ChildWorkflowLaunchRequest,
  ChildWorkgroupLaunchRequest,
} from '@/modules/task-execution/application/ports/childExecutionLaunchOperations'
import type { TaskMemberAdmissionPorts } from '@/modules/task-execution/application/ports/taskMemberAdmission'
import type { SchedulerDriverPort } from '@/modules/task-execution/application/ports/taskExecutionTopology'
import { inheritedCallSpace } from '@/modules/task-execution/engine/node/shared/child-call/launchChildCall'
import * as repositorySqlModule from '@/modules/task-execution/infrastructure/taskRepositorySql'
import { createWorkspacePreparationJournal } from '@/modules/task-execution/infrastructure/workspacePreparationJournal'
import type { IsoHandle } from '@/platform/contracts/isolationWorkspace'
import { sha256Hex } from '@/platform/contracts/hash'
import { ConflictError } from '@/platform/errors/domainErrors'
import * as runtimeModule from '@/platform/events/committed/runtime'
import { configureLogger, setLoggerStdoutWriterForTest } from '@/platform/logging/logger'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { buildActor } from './auth/actor'
import {
  createChildExecutionLaunchOperations,
  createFusionEngineTaskOperations,
} from './childFusionLaunch'
import type { ProviderHarness } from './eachProvider'
import {
  nodeRunFixture,
  patchNodeRunFixture,
  patchTaskFixture,
  taskFixture,
  workflowFixture,
} from './model'
import { o2Ports } from './o2Closure'
import { dispatchedConnection, type DispatchedStatement } from './statementRecorder'

// ---------------------------------------------------------------- instrumentation
type Ev = { at: number; kind: string; detail?: unknown }
type Receipt = 'accepted' | 'settled' | 'not-attached' | 'throws'
const state = {
  recording: null as null | { dispatched: DispatchedStatement[]; stop(): void },
  events: [] as Ev[],
  logs: [] as string[],
  active: false,
  db: null as object | null,
  provider: 'sqlite' as string,
  /** A one-shot failure thrown at the `remaining`-th named participant call (SQLite busy / PostgreSQL 40001). */
  inject: null as null | { call: string; remaining: number },
  /** The next read of the task's columns on the root handle throws (the fusion's failure probe). */
  probeFails: false,
  prepareFails: false,
  releaseFails: false,
  receipt: 'accepted' as Receipt,
  /** The inherited space of the child launch being recorded (its cleanup state is read at publish and submit). */
  space: null as null | { cleanup: { state: string } },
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
/**
 * The log capture: the recording writer, and a level a `LOG_LEVEL` in the environment cannot lower (it must not drop a
 * recorded line). Installed at load and again at the start of every recording — a non-isolated app-pool batch resets
 * the logger after each test (`tests/helpers/sharedPoolReset.ts`), which would send C16's and F08's retry lines to stdout.
 */
function installLogCapture(): void {
  setLoggerStdoutWriterForTest((line: string) => {
    if (!state.active || line.includes('[db-slow]')) return
    state.logs.push(`${at()} ${line.replace(/^\S+\s+/, '').trim()}`)
  })
  configureLogger({ level: 'info' })
}
installLogCapture()

/** The scripted replay: SQLite writer contention or a PostgreSQL serialization failure, thrown once at `call`. */
function injected(call: string): void {
  if (state.inject?.call !== call) return
  state.inject.remaining -= 1
  if (state.inject.remaining > 0) return
  state.inject = null
  ev(`inject.${call}`)
  throw state.provider === 'sqlite'
    ? Object.assign(new Error('injected writer contention'), { code: 'SQLITE_BUSY' })
    : Object.assign(new Error('injected serialization failure'), { code: '40001' })
}
/** A copy of an object whose methods record their calls before delegating to the original (with it as `this`). */
function delegating<T extends object>(
  target: T,
  onCall: (method: string, args: unknown[]) => void,
  before?: (method: string) => void,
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
              before?.(key)
              return (value as (...a: unknown[]) => unknown).apply(target, args)
            }
          : value
    }
  return out as T
}

const ORIGINAL = {
  ulid: ulidModule.monotonicFactory(),
  now: Date.now,
  publish: runtimeModule.publishCommittedEventsAfterCommit,
  taskReadColumns: repositorySqlModule.taskReadColumns,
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
mock.module('@/platform/events/committed/runtime', () => ({
  ...runtimeModule,
  publishCommittedEventsAfterCommit: (
    handle: object,
    eventRefs: Parameters<typeof runtimeModule.publishCommittedEventsAfterCommit>[1],
  ) => {
    ev('publish', {
      handle: handleOf(handle),
      eventRefs,
      cleanup: state.space?.cleanup.state ?? '<none>',
    })
    return ORIGINAL.publish(handle, eventRefs)
  },
}))
mock.module('@/modules/task-execution/infrastructure/taskRepositorySql', () => ({
  ...repositorySqlModule,
  taskReadColumns: (handle: Parameters<typeof repositorySqlModule.taskReadColumns>[0]) => {
    if (state.active && state.probeFails && handle === state.db) {
      state.probeFails = false
      ev('inject.probe')
      throw new Error('injected task read failure')
    }
    return ORIGINAL.taskReadColumns(handle)
  },
}))

// ---------------------------------------------------------------- ports
/** Resource Catalog's workflow read factory, observed (factory call with its handle, and each read). */
function workflowQueries(): typeof createWorkflowExecutionQueries {
  return (handle) => {
    const h = handleOf(handle)
    ev('factory.workflowQueries', { handle: h })
    return delegating(createWorkflowExecutionQueries(handle), (method, args) =>
      ev(`workflowQueries.${method}`, { handle: h, args }),
    )
  }
}
/** The owners' member admission ports as bootstrap binds them, observed. */
function memberAdmission(db: PersistenceDb): TaskMemberAdmissionPorts {
  const base = o2Ports(db).memberAdmission
  return Object.freeze({
    activeUsers: (handle: PersistenceDb) => {
      const h = handleOf(handle)
      ev('factory.activeUsers', { handle: h })
      return delegating(
        base.activeUsers(handle),
        (method, args) => ev(`activeUsers.${method}`, { handle: h, args }),
        (method) => injected(`activeUsers.${method}`),
      )
    },
    seedMembers: (handle: Parameters<TaskMemberAdmissionPorts['seedMembers']>[0]) => {
      const h = handleOf(handle)
      ev('factory.seedMembers', { handle: h })
      return delegating(
        base.seedMembers(handle),
        (method, args) => ev(`seedMembers.${method}`, { handle: h, args }),
        (method) => injected(`seedMembers.${method}`),
      )
    },
  })
}
interface WorkgroupScript {
  /** The agent ids the resource read reports existing (default: every id asked). */
  readonly existing?: readonly string[]
  /** The integrity participant refuses the agents. */
  readonly unusable?: boolean
}
function workgroupResources(script: WorkgroupScript = {}) {
  return {
    async loadExistingAgentIds(agentIds: readonly string[]): Promise<readonly string[]> {
      ev('workgroup.loadExistingAgentIds', { agentIds })
      return script.existing ?? agentIds
    },
    integrity: {
      [agentLaunchResourceIntegrityParticipantBrand]:
        'agent-launch-resource-integrity-participant' as const,
      async assertUsable(input: { readonly rootAgentIds: readonly string[] }): Promise<void> {
        ev('workgroup.assertUsable', input)
        if (script.unusable === true)
          throw new ConflictError('agent-launch-resource-unusable', 'the agents are not usable')
      },
    },
  }
}
const DRIVER: SchedulerDriverPort = Object.freeze({
  async drive() {
    throw new Error('the recording coordinator never drives')
  },
  async cancelChild() {},
  async resumeChild() {},
  isTaskActive: () => false,
})
function receipt(input: TaskDriveSubmission) {
  if (state.receipt === 'throws') return Promise.reject(new Error('injected submission failure'))
  return Promise.resolve({ kind: state.receipt, taskId: input.taskId } as const)
}
/** The session's drive factory, recording the profile and the submission instead of driving (no background writes). */
function coordinatorFactory(): TaskDriveCoordinatorFactory {
  const coordinator = (label: string) => ({
    submit(input: TaskDriveSubmission) {
      ev('submit', { coordinator: label, input, cleanup: state.space?.cleanup.state ?? '<none>' })
      return receipt(input)
    },
  })
  return {
    session: coordinator('session'),
    coordinatorFor(profile) {
      ev('coordinatorFor', {
        keys: Object.keys(profile).sort(),
        runConfig: profile.runConfig,
        failure: profile.failure,
        engine: profile.engine === DRIVER ? '<driver>' : String(profile.engine),
      })
      return coordinator('profile')
    },
  }
}
const workspaces: FusionWorkspaceEffects = {
  async prepare(request) {
    ev('fusion.prepare', {
      ...request,
      base: request.base.map((file) => file.path),
      overlay: request.overlay === null ? null : request.overlay.map((file) => file.path),
    })
    if (state.prepareFails) throw new Error('injected preparation failure')
    return {
      worktreePath: `/rfc695/fusion/${request.taskId}`,
      baseCommit: `base-${request.iteration}`,
    }
  },
  async collect(request) {
    ev('fusion.collect', request)
    return { diff: 'diff --git a/SKILL.md b/SKILL.md\n', manifest: { kind: 'missing' }, files: [] }
  },
  async release(request) {
    ev('fusion.release', request)
    if (state.releaseFails) throw new Error('injected release failure')
  },
}
const cancellation = {
  async cancel(input: { readonly taskId: string; readonly cause: unknown }) {
    ev('fusion.cancel', input)
  },
}

// ---------------------------------------------------------------- entry points
interface ChildLaunchOptions {
  readonly workgroup?: WorkgroupScript
  /** The test seams of HEAD's child launch (production passes neither). */
  readonly seams?: boolean
}
function childLaunch(w: World, options: ChildLaunchOptions = {}) {
  return createChildExecutionLaunchOperations({
    db: w.db,
    createWorkflowExecutionQueries: workflowQueries(),
    coordinatorFactory: coordinatorFactory(),
    workgroup: workgroupResources(options.workgroup),
    memberAdmission: memberAdmission(w.db),
    ...(options.seams === true
      ? {
          id: () => {
            ev('seam.id')
            return '01JRFC695SEAMINTENT0000000'
          },
          now: () => {
            ev('seam.now')
            return 1_790_000_000_000
          },
        }
      : {}),
  })
}
function fusionTasks(w: World) {
  return createFusionEngineTaskOperations({
    db: w.db,
    createWorkflowExecutionQueries: workflowQueries(),
    coordinator: {
      submit(input) {
        ev('fusion.submit', input)
        return receipt(input)
      },
    },
    cancellation,
    workspaces,
    memberAdmission: memberAdmission(w.db),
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
export interface ChildFusionLaunchGoldenCall {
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
export interface ChildFusionLaunchFullRecord {
  readonly label: string
  readonly outcome: unknown
  readonly statements: readonly unknown[]
  readonly events: readonly Ev[]
  readonly logs: readonly string[]
  readonly diff: Record<string, { removed: string[]; added: string[] }>
}
let calls: ChildFusionLaunchGoldenCall[] = []
let full: ChildFusionLaunchFullRecord[] = []

async function call(
  harness: ProviderHarness,
  label: string,
  fn: () => Promise<unknown>,
  arm: () => void = () => {},
) {
  const before = await dump(harness)
  state.events = []
  state.logs = []
  state.db = harness.db
  arm()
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
  if (state.space !== null) ev('cleanup.final', state.space.cleanup.state)
  state.active = false
  resetScript()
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
  }) as Omit<ChildFusionLaunchFullRecord, 'label'> & { statements: unknown[]; events: Ev[] }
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
function resetScript(): void {
  state.inject = null
  state.probeFails = false
  state.prepareFails = false
  state.releaseFails = false
  state.receipt = 'accepted'
  state.space = null
}

// ---------------------------------------------------------------- worlds
const OWNER = 'u-owner'
const COL1 = 'u-col-1'
const COL2 = 'u-col-2'
const OFF = 'u-off'
const WF_PARENT = 'wf-parent'
const WF_CHILD = 'wf-child'
const WF_FUSION = 'wf-fusion'
const SEED_AT = 1_780_000_000_000
const AHEAD_AT = 4_090_000_000_000
const CHILD_DEFINITION = {
  $schema_version: WORKFLOW_SCHEMA_VERSION,
  inputs: [{ kind: 'text', key: 'req', label: 'Request', required: false }],
  nodes: [],
  edges: [],
}
const FUSION_DEFINITION = {
  $schema_version: WORKFLOW_SCHEMA_VERSION,
  inputs: [],
  nodes: [{ id: 'merge', kind: 'agent-single', agentName: 'merger' }],
  edges: [],
}

interface World {
  readonly db: PersistenceDb
}
async function user(db: PersistenceDb, id: string, status: 'active' | 'disabled' = 'active') {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username: id,
    displayName: `Name of ${id}`,
    role: 'user',
    status,
    createdAt: SEED_AT,
    updatedAt: SEED_AT,
  })
}
/** PostgreSQL only: keep the planner statistics where the fixture was recorded (no autovacuum on this database). */
async function freezePlannerStatistics(harness: ProviderHarness): Promise<void> {
  if (harness.applicationBinding.provider !== 'postgresql') return
  const schema = await currentSchema(harness)
  await harness.executeFixtureDdl(
    `DO $$ DECLARE t record; BEGIN FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = '${schema}' LOOP ` +
      `EXECUTE format('ALTER TABLE %I.%I SET (autovacuum_enabled = false)', '${schema}', t.tablename); END LOOP; END $$`,
  )
}
async function currentSchema(harness: ProviderHarness): Promise<string> {
  const rows = (await (
    harness.applicationBinding.db as unknown as { execute(q: unknown): Promise<unknown[]> }
  ).execute(sql.raw('SELECT current_schema() AS name'))) as { name: string }[]
  return [...rows][0]!.name
}
async function world(harness: ProviderHarness): Promise<World> {
  const db = harness.db
  state.db = db
  state.provider = harness.applicationBinding.provider
  for (const id of [OWNER, COL1, COL2]) await user(db, id)
  await user(db, OFF, 'disabled')
  for (const [id, definition] of [
    [WF_PARENT, CHILD_DEFINITION],
    [WF_CHILD, CHILD_DEFINITION],
    [WF_FUSION, FUSION_DEFINITION],
  ] as const)
    await workflowFixture(db, {
      id,
      name: id,
      definition: JSON.stringify(definition),
      version: 3,
      schemaVersion: WORKFLOW_SCHEMA_VERSION,
    })
  return { db }
}
interface TaskSpec {
  readonly parentTaskId?: string
  readonly ownerUserId?: string | null
  readonly status?: TaskStatus
  readonly invocationDepth?: number
  readonly gitUserName?: string | null
  readonly gitUserEmail?: string | null
  readonly triggerContextJson?: string
  readonly catalogVisibility?: 'public' | 'internal'
  readonly branchStartedAt?: number
  readonly repoGroupId?: string | null
  readonly repoGroupName?: string | null
  readonly sourceTermination?: Readonly<{
    binding: string
    launchRev: number
    fence: 'closed' | 'merged' | null
    effectRev: number | null
  }>
  readonly baseCommit?: string | null
  readonly worktreePath?: string
}
async function task(w: World, id: string, spec: TaskSpec = {}) {
  await taskFixture(w.db, {
    id,
    name: `task ${id}`,
    workflowId: WF_PARENT,
    workflowSnapshot: JSON.stringify(CHILD_DEFINITION),
    workflowVersion: 3,
    repoPath: '/rfc695/repo',
    worktreePath: spec.worktreePath ?? `/rfc695/work/${id}`,
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status: spec.status ?? 'running',
    inputs: '{}',
    startedAt: SEED_AT,
    ownerUserId: spec.ownerUserId === undefined ? OWNER : spec.ownerUserId,
    launchOrigin: 'manual',
    catalogVisibility: spec.catalogVisibility ?? 'public',
    invocationDepth: spec.invocationDepth ?? 0,
    gitUserName: spec.gitUserName ?? null,
    gitUserEmail: spec.gitUserEmail ?? null,
    ...(spec.triggerContextJson === undefined
      ? {}
      : { triggerContextJson: spec.triggerContextJson }),
    ...(spec.parentTaskId === undefined ? {} : { parentTaskId: spec.parentTaskId }),
    ...(spec.branchStartedAt === undefined ? {} : { branchStartedAt: spec.branchStartedAt }),
    ...(spec.repoGroupId === undefined ? {} : { repoGroupId: spec.repoGroupId }),
    ...(spec.repoGroupName === undefined ? {} : { repoGroupName: spec.repoGroupName }),
    ...(spec.baseCommit === undefined ? {} : { baseCommit: spec.baseCommit }),
    ...(spec.sourceTermination === undefined
      ? {}
      : {
          sourceTerminationBinding: spec.sourceTermination.binding,
          sourceTerminationLaunchRev: spec.sourceTermination.launchRev,
          sourceTerminationFence: spec.sourceTermination.fence,
          sourceTerminationEffectRev: spec.sourceTermination.effectRev,
        }),
    rootTaskId: id,
    executionLineageId: id,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: id, workflowRevision: 3 },
    ]),
  })
}
interface CallRunSpec {
  readonly taskId?: string
  readonly childTaskId?: string | null
  readonly status?: NodeRunStatus
  readonly continuationSlotKey?: string | null
  readonly operationGeneration?: number
}
async function callRun(w: World, id: string, spec: CallRunSpec = {}) {
  await nodeRunFixture(w.db, {
    id,
    taskId: spec.taskId ?? 't-parent',
    nodeId: 'call-node',
    status: spec.status ?? 'running',
    retryIndex: 0,
    iteration: 0,
    startedAt: SEED_AT,
    childTaskId: spec.childTaskId === undefined ? 't-child' : spec.childTaskId,
    continuationSlotKey:
      spec.continuationSlotKey === undefined ? 'call:node-1' : spec.continuationSlotKey,
    operationGeneration: spec.operationGeneration ?? 0,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: 't-parent', workflowRevision: 3 },
      { stableNodeKey: 'call-node', frozenOccurrenceKey: '0', workflowRevision: 3 },
    ]),
  })
}
/** The usual parent: `t-parent` (running, owned, depth 0) with its call row `nr-call` reserving `t-child`. */
async function parent(w: World, spec: TaskSpec = {}, run: CallRunSpec = {}) {
  await task(w, 't-parent', spec)
  await callRun(w, 'nr-call', run)
}
function actorFor(userId: string) {
  return buildActor({
    user: { id: userId, username: userId, displayName: userId, role: 'admin', status: 'active' },
    source: 'session',
  })
}
interface SpaceSpec {
  readonly childId?: string
  readonly branch?: string | null
  readonly mounts?: readonly string[]
}
/** The call node's inherited space (`inheritedCallSpace`), on fixed paths. */
function space(spec: SpaceSpec = {}) {
  const childId = spec.childId ?? 't-child'
  const mounts = spec.mounts ?? ['']
  return inheritedCallSpace({
    parentMounts: mounts,
    parentWorktreePath: '/rfc695/work/t-parent',
    branch: spec.branch === undefined ? null : spec.branch,
    iso: {
      containerPath: `/rfc695/iso/${childId}`,
      repos: mounts.map((mountPath, index) => ({
        repoPath: `/rfc695/repo${index}`,
        isoWorktreePath: `/rfc695/iso/${childId}/${mountPath || 'root'}`,
        mountPath,
        baseBranch: 'main',
        baseSnapshot: `snap-${index}`,
      })),
    } as unknown as IsoHandle,
    childId,
  })
}
interface WorkflowRequestSpec extends SpaceSpec {
  readonly parentTaskId?: string
  readonly parentNodeRunId?: string
  readonly invocationDepth?: number
  readonly actorUserId?: string
  readonly payload?: Partial<StartTask>
  readonly frozenSnapshotJson?: string
  readonly refClosureJson?: string | null
  readonly triggerContext?: Record<string, unknown>
  readonly space?: (value: ReturnType<typeof space>) => ReturnType<typeof space>
}
function workflowRequest(spec: WorkflowRequestSpec = {}): ChildWorkflowLaunchRequest {
  const materialized = (spec.space ?? ((value) => value))(space(spec))
  state.space = materialized
  return {
    actor: actorFor(spec.actorUserId ?? OWNER),
    parentTaskId: spec.parentTaskId ?? 't-parent',
    parentNodeRunId: spec.parentNodeRunId ?? 'nr-call',
    invocationDepth: spec.invocationDepth ?? 1,
    materializedSpace: materialized,
    runtime: {
      runConfig: { appHome: '/rfc695/app' },
      actorUserId: OWNER,
      ...(spec.triggerContext === undefined
        ? {}
        : { triggerContext: spec.triggerContext as never }),
    },
    schedulerDriver: DRIVER,
    workflowId: WF_CHILD,
    frozenWorkflowVersion: 3,
    payload: {
      workflowId: WF_CHILD,
      name: 'parent › call',
      inputs: { req: 'build it' },
      autoCommitPush: false,
      ...spec.payload,
    } as StartTask,
    frozenSnapshotJson: spec.frozenSnapshotJson ?? JSON.stringify(CHILD_DEFINITION),
    refClosureJson: spec.refClosureJson === undefined ? null : spec.refClosureJson,
  }
}
interface GroupSpec {
  readonly mode?: 'leader_worker' | 'dynamic_workflow'
  readonly members?: readonly Record<string, unknown>[]
  readonly leaderMemberId?: string
  readonly frozenId?: string
}
const AGENT = (id: string, agentId: string | null, name: string) => ({
  id,
  memberType: 'agent',
  agentId,
  agentName: name,
  userId: null,
  displayName: name,
  roleDesc: '',
  sortOrder: 0,
})
const HUMAN = (id: string, userId: string) => ({
  id,
  memberType: 'human',
  agentId: null,
  agentName: null,
  userId,
  displayName: userId,
  roleDesc: '',
  sortOrder: 1,
})
function workgroupRequest(
  spec: GroupSpec & SpaceSpec & { readonly collaboratorUserIds?: readonly string[] } = {},
): ChildWorkgroupLaunchRequest {
  const materialized = space(spec)
  state.space = materialized
  return {
    actor: actorFor(OWNER),
    parentTaskId: 't-parent',
    parentNodeRunId: 'nr-call',
    invocationDepth: 1,
    materializedSpace: materialized,
    runtime: { runConfig: { appHome: '/rfc695/app' }, actorUserId: OWNER },
    schedulerDriver: DRIVER,
    frozenGroup: {
      id: spec.frozenId ?? 'group-1',
      version: 2,
      group: {
        id: 'group-1',
        name: 'Group one',
        version: 2,
        description: '',
        instructions: 'work together',
        mode: spec.mode ?? 'leader_worker',
        outputContract: 'files',
        leaderMemberId: spec.leaderMemberId ?? 'm-lead',
        switches: { shareOutputs: true, directMessages: false, blackboard: false },
        maxRounds: 3,
        completionGate: false,
        members: spec.members ?? [AGENT('m-lead', 'ag-lead', 'lead'), HUMAN('m-human', COL2)],
      },
    } as unknown as ChildWorkgroupLaunchRequest['frozenGroup'],
    goal: 'Produce the result',
    name: 'parent › group call',
    collaboratorUserIds: spec.collaboratorUserIds ?? [COL1],
    maxDurationMs: 60_000,
  }
}
/** A transferred-workspace journal row already standing for `taskId` (another request, or this one admitted). */
async function preseedJournal(
  w: World,
  taskId: string,
  artifact: Readonly<{
    kind: 'call' | 'fusion'
    worktreePath: string
    baseCommit: string | null
    ownerRef: string
  }> | null,
) {
  const journal = createWorkspacePreparationJournal(w.db)
  const artifactJson =
    artifact === null ? null : canonicalJson({ version: 1, artifact: { ...artifact, taskId } })
  const plan = await journal.prepare({
    id: taskId,
    admissionKey: `task-transferred:${artifact?.kind ?? 'call'}:${taskId}`,
    requestDigest: artifactJson === null ? 'another-request' : sha256Hex(artifactJson),
    lane: 'pre-materialized',
    operationRef: null,
    ownerFence: 0,
    now: SEED_AT,
  })
  if (artifactJson === null) return
  const prepared = await journal.advance({
    id: plan.id,
    expectedVersion: plan.version,
    ownerFence: plan.ownerFence,
    from: 'preparing',
    to: 'prepared',
    artifactJson,
    now: SEED_AT,
  })
  await journal.advance({
    id: prepared!.id,
    expectedVersion: prepared!.version,
    ownerFence: prepared!.ownerFence,
    from: 'prepared',
    to: 'admitted',
    admittedTaskId: 't-elsewhere',
    now: SEED_AT,
  })
}
function fusionCommand(
  taskId: string,
  over: Partial<FusionEngineTaskLaunch> = {},
): FusionEngineTaskLaunch {
  return {
    taskId,
    fusionId: 'fusion-1',
    iteration: 2,
    seed: {
      base: [{ path: 'SKILL.md', content: new TextEncoder().encode('# skill\n') }],
      overlay: null,
    },
    workflowId: WF_FUSION,
    name: 'fusion engine task',
    inputs: { skill: 'skill-1' },
    collaboratorUserIds: [COL1],
    ownerUserId: OWNER,
    initiator: 'manual',
    platformInputPaths: [],
    ...over,
  }
}

// ---------------------------------------------------------------- scenarios
type Scenario = (harness: ProviderHarness) => Promise<void>
const scenarios = new Map<string, Scenario>()
const scenario = (name: string, body: Scenario) => scenarios.set(name, body)

scenario(
  'C01 workflow child: members deduplicated, stored trigger context, anchor in the transaction',
  async (h) => {
    const w = await world(h)
    await parent(
      w,
      {
        catalogVisibility: 'internal',
        triggerContextJson: JSON.stringify({ trigger: { webhook: { event_type: 'note' } } }),
        gitUserName: 'Parent Bot',
        gitUserEmail: 'bot@example.invalid',
        repoGroupId: 'rg-1',
        repoGroupName: 'group',
      },
      { operationGeneration: 2 },
    )
    await call(h, 'launch the workflow child', () =>
      childLaunch(w).launchWorkflow(
        workflowRequest({ payload: { collaboratorUserIds: [COL1, OWNER, COL1, COL2] } }),
      ),
    )
  },
)

scenario(
  'C02 workflow child: runtime trigger context, two mounts, limits, a closure; then an empty branch',
  async (h) => {
    const w = await world(h)
    await parent(w, {
      triggerContextJson: JSON.stringify({ trigger: { webhook: { event_type: 'note' } } }),
    })
    await callRun(w, 'nr-call-2', { childTaskId: 't-child-2' })
    await call(h, 'launch with the runtime trigger context on a multi-repo space', () =>
      childLaunch(w).launchWorkflow(
        workflowRequest({
          mounts: ['svc-a', 'svc-b'],
          branch: 'feature/call',
          refClosureJson: JSON.stringify({ version: 2, workflows: {}, agents: {} }),
          triggerContext: {
            trigger: { webhook: { event_type: 'note' } },
            contract: {
              namespace: 'webhook',
              definitionRef: { id: 'code-host.webhook.note', revision: 1 },
              availableFields: ['event_type'],
            },
          },
          payload: { maxDurationMs: 90_000, maxTotalTokens: 5_000 },
        }),
      ),
    )
    // The task branch falls back to `agent-workflow/<id>` on an empty space branch, but the inherited mounts carry the
    // empty branch and their shape check refuses it inside the transaction (HEAD's behaviour).
    await call(h, 'an empty space branch', () =>
      childLaunch(w).launchWorkflow(
        workflowRequest({ childId: 't-child-2', parentNodeRunId: 'nr-call-2', branch: '' }),
      ),
    )
  },
)

scenario(
  'C03 workflow child of a parent without an owner: no member check, no member rows',
  async (h) => {
    const w = await world(h)
    await parent(w, { ownerUserId: null })
    await call(h, 'launch under an ownerless parent', () =>
      childLaunch(w).launchWorkflow(
        workflowRequest({ actorUserId: COL2, payload: { collaboratorUserIds: [COL1] } }),
      ),
    )
  },
)

scenario(
  'C04 three ancestors walked out of id order: locks and branch starts in sorted order',
  async (h) => {
    const w = await world(h)
    await task(w, 't-a', { branchStartedAt: AHEAD_AT })
    await task(w, 't-z', { parentTaskId: 't-a', invocationDepth: 1 })
    await task(w, 't-parent', { parentTaskId: 't-z', invocationDepth: 2 })
    await callRun(w, 'nr-call')
    await call(h, 'launch under a three-level chain', () =>
      childLaunch(w).launchWorkflow(workflowRequest({ invocationDepth: 3 })),
    )
  },
)

scenario('C05 a cycle in the parent chain stops the walk at the first repeat', async (h) => {
  const w = await world(h)
  await task(w, 't-c2')
  await task(w, 't-parent', { parentTaskId: 't-c2', invocationDepth: 1 })
  await patchTaskFixture(w.db, { id: 't-c2' }, { parentTaskId: 't-parent' })
  await callRun(w, 'nr-call')
  await call(h, 'launch under a cyclic chain', () =>
    childLaunch(w).launchWorkflow(workflowRequest({ invocationDepth: 2 })),
  )
})

scenario(
  'C06 a dangling parent pointer stops the walk (foreign key off while seeding)',
  async (h) => {
    const w = await world(h)
    await task(w, 't-parent', { invocationDepth: 1 })
    await callRun(w, 'nr-call')
    // The foreign key is restored even when the seeding write throws (a later scenario must not run without it).
    if (h.applicationBinding.provider === 'sqlite') {
      await h.executeFixtureDdl('PRAGMA foreign_keys = OFF')
      try {
        await patchTaskFixture(w.db, { id: 't-parent' }, { parentTaskId: 't-gone' })
      } finally {
        await h.executeFixtureDdl('PRAGMA foreign_keys = ON')
      }
    } else {
      const schema = await currentSchema(h)
      await h.executeFixtureDdl(`ALTER TABLE "${schema}".tasks DISABLE TRIGGER ALL`)
      try {
        await patchTaskFixture(w.db, { id: 't-parent' }, { parentTaskId: 't-gone' })
      } finally {
        await h.executeFixtureDdl(`ALTER TABLE "${schema}".tasks ENABLE TRIGGER ALL`)
      }
    }
    await call(h, 'launch under a dangling chain', () =>
      childLaunch(w).launchWorkflow(workflowRequest({ invocationDepth: 2 })),
    )
  },
)

scenario('C07 sixty-six tasks in the chain: the walk stops after sixty-four links', async (h) => {
  const w = await world(h)
  const ids = Array.from({ length: 66 }, (_, index) => `t-l${String(index).padStart(2, '0')}`)
  for (let index = ids.length - 1; index >= 0; index -= 1)
    await task(w, index === 0 ? 't-parent' : ids[index]!, {
      ...(index === ids.length - 1 ? {} : { parentTaskId: ids[index + 1]! }),
      invocationDepth: ids.length - 1 - index,
    })
  await callRun(w, 'nr-call')
  await call(h, 'launch under a sixty-six task chain', () =>
    childLaunch(w).launchWorkflow(workflowRequest({ invocationDepth: ids.length })),
  )
})

scenario('C08 workflow child refusals before the transaction', async (h) => {
  const w = await world(h)
  await parent(w)
  const launch = () => childLaunch(w)
  await call(h, 'the ref and the payload name different workflows', () =>
    launch().launchWorkflow(workflowRequest({ payload: { workflowId: 'wf-other' } })),
  )
  await call(h, 'an unparsable frozen snapshot', () =>
    launch().launchWorkflow(workflowRequest({ frozenSnapshotJson: '{not json' })),
  )
  await call(h, 'a frozen snapshot that is not a workflow', () =>
    launch().launchWorkflow(workflowRequest({ frozenSnapshotJson: '{"nodes":7}' })),
  )
  await call(h, 'a trigger field without a trigger context', () =>
    launch().launchWorkflow(
      workflowRequest({
        frozenSnapshotJson: JSON.stringify({
          ...CHILD_DEFINITION,
          nodes: [
            {
              id: 'worker',
              kind: 'agent-single',
              agentName: 'worker',
              promptTemplate: 'do {{trigger.webhook.comment_text}}',
            },
          ],
        }),
      }),
    ),
  )
  await call(h, 'a required input the payload does not give', () =>
    launch().launchWorkflow(
      workflowRequest({
        frozenSnapshotJson: JSON.stringify({
          ...CHILD_DEFINITION,
          inputs: [{ kind: 'text', key: 'needed', label: 'Needed', required: true }],
        }),
      }),
    ),
  )
  await call(h, 'a space that is not inherited', () =>
    launch().launchWorkflow(
      workflowRequest({ space: (value) => ({ ...value, spaceKind: 'local' as never }) }),
    ),
  )
  await call(h, 'a space with an early error', () =>
    launch().launchWorkflow(
      workflowRequest({ space: (value) => ({ ...value, earlyError: 'x' as never }) }),
    ),
  )
  await call(h, 'a space without repositories', () =>
    launch().launchWorkflow(workflowRequest({ space: (value) => ({ ...value, repos: [] }) })),
  )
  await call(h, 'a cleanup lease for another task', () =>
    launch().launchWorkflow(
      workflowRequest({
        space: (value) => ({ ...value, cleanup: { ...value.cleanup, taskId: 't-other' } }),
      }),
    ),
  )
})

scenario('C09 parent and run refusals in the transaction, in the admission order', async (h) => {
  const w = await world(h)
  const launch = () => childLaunch(w)
  await call(h, 'no parent task', () => launch().launchWorkflow(workflowRequest()))
  await task(w, 't-parent', {
    status: 'done',
    sourceTermination: { binding: 'pr:1', launchRev: 1, fence: 'closed', effectRev: null },
  })
  await call(h, 'no parent call row', () => launch().launchWorkflow(workflowRequest()))
  await task(w, 't-other')
  await callRun(w, 'nr-call', { taskId: 't-other', status: 'done', childTaskId: 't-else' })
  await call(h, 'parent not running wins over every other refusal', () =>
    launch().launchWorkflow(workflowRequest({ invocationDepth: 4, actorUserId: COL1 })),
  )
  await patchTaskFixture(w.db, { id: 't-parent' }, { status: 'running' })
  await call(h, 'the closed fence wins over the run refusals', () =>
    launch().launchWorkflow(workflowRequest()),
  )
  await patchTaskFixture(w.db, { id: 't-parent' }, { sourceTerminationFence: 'merged' })
  await call(h, 'the merged fence', () => launch().launchWorkflow(workflowRequest()))
  await patchTaskFixture(w.db, { id: 't-parent' }, { sourceTerminationFence: null })
  await call(h, 'a call row of another task wins over its own status', () =>
    launch().launchWorkflow(workflowRequest()),
  )
})

scenario(
  'C10 run, reservation, depth and actor refusals, then git identity and members',
  async (h) => {
    const w = await world(h)
    await parent(w, { gitUserName: 'only-name' }, { status: 'done', childTaskId: 't-else' })
    const launch = () => childLaunch(w)
    await call(h, 'the call row is not running', () => launch().launchWorkflow(workflowRequest()))
    await patchNodeRunFixture(w.db, { id: 'nr-call' }, { status: 'running' })
    await call(h, 'the call row reserved another child', () =>
      launch().launchWorkflow(workflowRequest()),
    )
    await call(h, 'a reservation for this child but a skipped depth', () =>
      launch().launchWorkflow(workflowRequest({ childId: 't-else', invocationDepth: 3 })),
    )
    await call(h, 'an actor who is not the parent owner', () =>
      launch().launchWorkflow(workflowRequest({ childId: 't-else', actorUserId: COL1 })),
    )
    await call(h, 'an incomplete git identity snapshot', () =>
      launch().launchWorkflow(workflowRequest({ childId: 't-else' })),
    )
    await patchTaskFixture(w.db, { id: 't-parent' }, { gitUserName: null })
    await call(h, 'a host definition id is never an anchor', () =>
      launch().launchWorkflow({
        ...workflowRequest({
          childId: 't-else',
          payload: { workflowId: TASK_DEFINITION_HOSTS.workgroup.id },
        }),
        workflowId: TASK_DEFINITION_HOSTS.workgroup.id,
      }),
    )
    await call(h, 'an inactive collaborator', () =>
      launch().launchWorkflow(
        workflowRequest({ childId: 't-else', payload: { collaboratorUserIds: [COL1, OFF] } }),
      ),
    )
    await call(h, 'a workflow without an anchor row', () =>
      launch().launchWorkflow({
        ...workflowRequest({ childId: 't-else', payload: { workflowId: 'wf-missing' } }),
        workflowId: 'wf-missing',
      }),
    )
  },
)

scenario(
  'C11 the transferred workspace hand-off refuses a journal row already standing',
  async (h) => {
    const w = await world(h)
    await parent(w)
    await preseedJournal(w, 't-child', null)
    await call(h, 'a journal row for another request', () =>
      childLaunch(w).launchWorkflow(workflowRequest()),
    )
    await callRun(w, 'nr-call-2', { childTaskId: 't-child-2' })
    await preseedJournal(w, 't-child-2', {
      kind: 'call',
      worktreePath: '/rfc695/iso/t-child-2/root',
      baseCommit: 'snap-0',
      ownerRef: 'nr-call-2',
    })
    await call(h, 'the same request already admitted for another task', () =>
      childLaunch(w).launchWorkflow(
        workflowRequest({ childId: 't-child-2', parentNodeRunId: 'nr-call-2' }),
      ),
    )
  },
)

scenario(
  'C12 workgroup children: leader and human members, then a dynamic workflow group',
  async (h) => {
    const w = await world(h)
    await parent(w)
    await callRun(w, 'nr-call-2', { childTaskId: 't-child-2' })
    await call(h, 'a leader-worker group with a human member', () =>
      childLaunch(w).launchWorkgroup(workgroupRequest({ collaboratorUserIds: [COL1, COL2] })),
    )
    await call(h, 'a dynamic-workflow group', () =>
      childLaunch(w).launchWorkgroup({
        ...workgroupRequest({
          childId: 't-child-2',
          mode: 'dynamic_workflow',
          members: [AGENT('m-a', 'ag-a', 'alpha'), AGENT('m-b', 'ag-b', 'beta')],
          leaderMemberId: 'm-a',
          collaboratorUserIds: [],
        }),
        parentNodeRunId: 'nr-call-2',
      }),
    )
  },
)

scenario('C13 workgroup refusals', async (h) => {
  const w = await world(h)
  await parent(w)
  await call(h, 'the frozen identity does not match its envelope', () =>
    childLaunch(w).launchWorkgroup(workgroupRequest({ frozenId: 'group-2' })),
  )
  await call(h, 'no agent member and no leader', () =>
    childLaunch(w).launchWorkgroup(
      workgroupRequest({ members: [HUMAN('m-human', COL2)], leaderMemberId: 'm-gone' }),
    ),
  )
  await call(h, 'an agent the catalog no longer has', () =>
    childLaunch(w, { workgroup: { existing: ['ag-b'] } }).launchWorkgroup(
      workgroupRequest({
        members: [AGENT('m-lead', 'ag-a', 'alpha'), AGENT('m-b', 'ag-b', 'beta')],
      }),
    ),
  )
  await call(h, 'an agent member without an agent id', () =>
    childLaunch(w).launchWorkgroup(
      workgroupRequest({
        members: [AGENT('m-lead', 'ag-a', 'alpha'), AGENT('m-b', null, 'beta')],
      }),
    ),
  )
  await call(h, 'the integrity participant refuses the agents', () =>
    childLaunch(w, { workgroup: { unusable: true } }).launchWorkgroup(workgroupRequest()),
  )
})

scenario(
  'C14 source termination inherited, a null continuation slot, a stored-only trigger context',
  async (h) => {
    const w = await world(h)
    await parent(
      w,
      {
        sourceTermination: { binding: 'pr:7', launchRev: 4, fence: null, effectRev: 2 },
        triggerContextJson: JSON.stringify({ trigger: { webhook: { event_type: 'push' } } }),
      },
      { continuationSlotKey: null, operationGeneration: 5 },
    )
    await call(h, 'launch with the parent’s source termination binding', () =>
      childLaunch(w).launchWorkflow(workflowRequest()),
    )
  },
)

scenario(
  'C15 after commit: a throwing submission propagates, a not-attached receipt is ignored',
  async (h) => {
    const w = await world(h)
    await parent(w)
    await callRun(w, 'nr-call-2', { childTaskId: 't-child-2' })
    await call(
      h,
      'the submission throws after the commit',
      () => childLaunch(w).launchWorkflow(workflowRequest()),
      () => {
        state.receipt = 'throws'
      },
    )
    await call(
      h,
      'the submission is not attached',
      () =>
        childLaunch(w).launchWorkflow(
          workflowRequest({ childId: 't-child-2', parentNodeRunId: 'nr-call-2' }),
        ),
      () => {
        state.receipt = 'not-attached'
      },
    )
  },
)

scenario('C16 a replay after the draws re-walks the chain and draws nothing new', async (h) => {
  const w = await world(h)
  await task(w, 't-root')
  await task(w, 't-parent', { parentTaskId: 't-root', invocationDepth: 1 })
  await callRun(w, 'nr-call')
  await call(
    h,
    'the member check fails once inside the transaction',
    () => childLaunch(w).launchWorkflow(workflowRequest({ invocationDepth: 2 })),
    () => {
      state.inject = { call: 'activeUsers.activeUserIds', remaining: 1 }
    },
  )
})

scenario('C17 the id and clock seams', async (h) => {
  const w = await world(h)
  await parent(w)
  await call(h, 'launch with the seams', () =>
    childLaunch(w, { seams: true }).launchWorkflow(workflowRequest()),
  )
})

scenario('F01 fusion launch: owner and a collaborator, background', async (h) => {
  const w = await world(h)
  await call(h, 'launch the fusion engine task', () =>
    fusionTasks(w).launch(fusionCommand('t-fusion', { collaboratorUserIds: [COL1, OWNER] })),
  )
})

scenario(
  'F02 fusion launch: system owner, await-settle, platform input paths, an overlay',
  async (h) => {
    const w = await world(h)
    await call(
      h,
      'launch as the system with an overlay',
      () =>
        fusionTasks(w).launch(
          fusionCommand('t-fusion', {
            ownerUserId: SYSTEM_USER_ID,
            collaboratorUserIds: [COL2, SYSTEM_USER_ID],
            completionMode: 'await-settle',
            initiator: 'api',
            platformInputPaths: ['inputs/memory.md'],
            seed: {
              base: [{ path: 'SKILL.md', content: new TextEncoder().encode('# base\n') }],
              overlay: [{ path: 'SKILL.md', content: new TextEncoder().encode('# overlay\n') }],
            },
          }),
        ),
      () => {
        state.receipt = 'settled'
      },
    )
  },
)

scenario('F03 fusion refusals before the transaction release the workspace', async (h) => {
  const w = await world(h)
  await call(h, 'an unknown fusion workflow', () =>
    fusionTasks(w).launch(fusionCommand('t-fusion-1', { workflowId: 'wf-gone' })),
  )
  await call(h, 'inactive or missing members', () =>
    fusionTasks(w).launch(
      fusionCommand('t-fusion-2', { collaboratorUserIds: [OFF, 'u-gone', COL1] }),
    ),
  )
})

scenario('F04 a refusal inside the fusion transaction releases the workspace', async (h) => {
  const w = await world(h)
  await preseedJournal(w, 't-fusion', {
    kind: 'fusion',
    worktreePath: '/rfc695/fusion/t-fusion',
    baseCommit: 'base-2',
    ownerRef: 't-fusion',
  })
  await call(h, 'the hand-off is already admitted', () =>
    fusionTasks(w).launch(fusionCommand('t-fusion')),
  )
})

scenario(
  'F05 fusion after admission: not attached (409) and a throwing submission keep the workspace',
  async (h) => {
    const w = await world(h)
    await call(
      h,
      'the launch intent is not attached',
      () => fusionTasks(w).launch(fusionCommand('t-fusion-1')),
      () => {
        state.receipt = 'not-attached'
      },
    )
    await call(
      h,
      'the submission throws',
      () => fusionTasks(w).launch(fusionCommand('t-fusion-2')),
      () => {
        state.receipt = 'throws'
      },
    )
  },
)

scenario(
  'F06 fusion failure handling: a throwing probe keeps, a throwing release is swallowed',
  async (h) => {
    const w = await world(h)
    await call(
      h,
      'the probe throws after a refusal',
      () => fusionTasks(w).launch(fusionCommand('t-fusion-1', { workflowId: 'wf-gone' })),
      () => {
        state.probeFails = true
      },
    )
    await call(
      h,
      'the abandon release throws',
      () => fusionTasks(w).launch(fusionCommand('t-fusion-2', { workflowId: 'wf-gone' })),
      () => {
        state.releaseFails = true
      },
    )
    await call(
      h,
      'the preparation throws',
      () => fusionTasks(w).launch(fusionCommand('t-fusion-3')),
      () => {
        state.prepareFails = true
      },
    )
  },
)

scenario('F07 fusion load, collect, release and cancel', async (h) => {
  const w = await world(h)
  await task(w, 't-done', {
    status: 'done',
    baseCommit: 'base-9',
    worktreePath: '/rfc695/fusion/t-done',
  })
  await task(w, 't-nobase', { status: 'failed', worktreePath: '/rfc695/fusion/t-nobase' })
  const tasks = () => fusionTasks(w)
  await call(h, 'load a task', () => tasks().load('t-done'))
  await call(h, 'load a missing task', () => tasks().load('t-gone'))
  await call(h, 'collect a settled task', () => tasks().collect('t-done'))
  await call(h, 'collect a missing task', () => tasks().collect('t-gone'))
  await call(h, 'collect a task without a baseline', () => tasks().collect('t-nobase'))
  await call(h, 'release a settled task', () => tasks().release('t-done'))
  await call(h, 'release a missing task', () => tasks().release('t-gone'))
  await call(h, 'cancel a task', () => tasks().cancel('t-done'))
})

scenario('F08 a fusion replay after the draws draws nothing new', async (h) => {
  const w = await world(h)
  await call(
    h,
    'the member rows fail once inside the transaction',
    () => fusionTasks(w).launch(fusionCommand('t-fusion')),
    () => {
      state.inject = { call: 'seedMembers.seed', remaining: 1 }
    },
  )
})

export const CHILD_FUSION_LAUNCH_GOLDEN_SCENARIOS = [...scenarios.keys()]

/** Records one scenario on the harness's engine (each scenario its own world on a clean database). */
export async function recordChildFusionLaunchGolden(
  harness: ProviderHarness,
  name: string,
): Promise<readonly ChildFusionLaunchGoldenCall[]> {
  calls = []
  full = []
  // One-shot hooks and scripts from a timed-out earlier scenario must not leak into this recording.
  resetScript()
  installLogCapture()
  await freezePlannerStatistics(harness)
  state.db = harness.db
  state.provider = harness.applicationBinding.provider
  try {
    await scenarios.get(name)!(harness)
  } finally {
    resetScript()
  }
  return calls
}

/** The full normalized records of the last recorded scenario (diagnostics and the gate's deep comparison). */
export function lastChildFusionLaunchFullRecords(): readonly ChildFusionLaunchFullRecord[] {
  return full
}
