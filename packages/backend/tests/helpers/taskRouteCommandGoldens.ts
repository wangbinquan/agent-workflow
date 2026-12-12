// RFC-681 (RFC-294 S15 batch 4a) — the task route commands' dual-engine goldens: one world per scenario (retry: the normal
// cascade, no cascade, history-only in either transaction, the active / status / admission-CAS 409s, the PostgreSQL 40001
// replay of the admission, missing run / task, the child cancel cascade and its failure close, the mint loop with frames,
// inheritance, review / clarify skips and a run-less node, the skipped target, the wrapper revivals, the baseline check,
// the call row gates, the repository preparation branch, the trigger preflight and source fence, an unparsable snapshot,
// a failing resume hand-over; sync: the rollback paths, each of the seven gates, both stale checks, invalid / warning-only
// / no-op / wrapper blockers, the admission CAS miss; the preview's branches; the manual-execution gate's branches),
// driven through the public factory `createTaskRouteOperations` (whose signature RFC-681 keeps), recorded at HEAD
// 68a8a1b0 (before the commands moved to application) into `tests/fixtures/rfc681-task-route-command-goldens.json` and
// replayed on the moved commands, never re-recorded.
//
// Per call it keeps the outcome (the response's hash, or the error's class, code, category, message and details), every
// side event in order — history restriction checks and decisions, activity, trigger preflight, the rollback target load,
// the `git cat-file` baseline check, the process-tree kill, the worktree reset (with the target's keys: no `db`), the
// after-commit publication (and whether it was handed the root handle), child cancels, the resume hand-over, the
// repository preparation retry, `trySet` / recovery events, workflow reads, visibility, validation, the resource authority,
// clock and id draws — each with the number of statements dispatched before it, a hash of the events' details, a hash of
// the whole statement stream (SQL, bound values and failures, BEGIN / isolation / COMMIT / ROLLBACK included), a hash of
// the per-table row difference, the committed events' identities and the log lines. The workspace effects and the
// publication are observed through `mock.module` wrappers (the effects are scripted per scenario: no real git or process);
// ULIDs, random nonces, digests and wall-clock values are numbered or masked by first appearance.
import { mock } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq, sql } from 'drizzle-orm'
import * as nodeRollback from '@/modules/task-execution/infrastructure/nodeRollback'
import * as processModule from '@/platform/execution/local/process'
import * as committedRuntime from '@/platform/events/committed/runtime'
import * as triggerModule from '@/modules/task-execution/application/taskRoutes/taskRouteGates'
import * as commandSessionModule from '@/modules/task-execution/infrastructure/taskRouteCommandSession'
import { configureLogger, setLoggerStdoutWriterForTest } from '@/platform/logging/logger'
import { testTaskCommandContext } from './taskCommandContext'
import { testExecutionPermits } from './executionPermits'
import { composeTaskMemorySnapshotPort } from '@/modules/memory/composition'
import {
  composeHumanGateOpenParticipantFactory,
  composeTaskReviewersPort,
} from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { withO2Closure, o2Ports, o2TaskMembership } from './o2Closure'
import {
  nodeRunFixture,
  nodeRunOutputFixture,
  patchTaskFixture,
  patchWorkflowFixture,
  taskFixture,
  workflowFixture,
} from './model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { composeAgentLaunchResourceOperations } from '@/modules/resource-catalog/composition/agentLaunchResources'
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/providerOperations'
import { composeTaskRouteOperations } from '@/modules/task-execution/composition/taskRouteOperations'
import type { ProviderHarness } from './eachProvider'
import type { Actor } from './auth/actor'
import type { PersistenceDb, PersistenceTx } from '@/platform/persistence/persistenceDb'
import type { HistoryRestrictionRequest } from '@/platform/contracts/historyRestriction'
import type { TaskRouteOperations } from '@/modules/task-execution/public/commands'
import { createTaskDeletionCollaborationParticipantInTx } from '@/modules/collaboration/infrastructure/taskDeletionParticipant'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { composeStandaloneTaskDeletionEffects } from './standaloneTaskDeletionEffects'
import { Paths } from '@/platform/configuration/installationPaths'
import { createFileRepositoryWorkspaceReadQueries } from '@/modules/source-control/composition'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import {
  workflowNameExpression,
  createWorkflowExecutionQueries,
} from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { testTasksListRealtimeTopic } from './realtimeTopics'
import { taskMembershipSubquery } from './taskMembershipFacts'
import { TASK_DEFINITION_HOSTS } from '@/modules/task-execution/domain/taskSubject'
import { ConflictError, NotFoundError } from '@/platform/errors/domainErrors'
import { minimalNodeOfKind } from './nodeKindFixtures'

// ---------------------------------------------------------------- instrumentation
type Ev = { at: number; kind: string; detail?: unknown }
interface Script {
  denyHistory?: number[]
  historyHook?: (call: number, tx: PersistenceDb) => Promise<void>
  active?: string[]
  cancel?: Record<string, 'ok' | 'notfound' | 'notcancelable' | 'boom'>
  kill?: Record<string, string>
  baselineMissing?: string[]
  resetMissing?: string[]
  validate?: { ok: boolean; issues: unknown[] }
  validateHook?: () => Promise<void>
  canView?: boolean
  resumeThrows?: boolean
}
const state = {
  recording: null as null | {
    dispatched: { sql: string; values: readonly unknown[]; failedWith?: string }[]
    stop(): void
  },
  events: [] as Ev[],
  logs: [] as string[],
  active: false,
  clock: 0,
  ids: 0,
  history: 0,
  script: {} as Script,
  db: null as object | null,
}
const at = () => state.recording?.dispatched.length ?? -1
function ev(kind: string, detail?: unknown) {
  if (!state.active) return
  state.events.push(
    detail === undefined ? { at: at(), kind } : { at: at(), kind, detail: clone(detail) },
  )
}
function clone(value: unknown): unknown {
  try {
    return JSON.parse(
      JSON.stringify(value, (_k, v) =>
        typeof v === 'bigint'
          ? `${v}n`
          : v instanceof Uint8Array
            ? `bytes:${Buffer.from(v).toString('hex')}`
            : typeof v === 'function'
              ? '<fn>'
              : v,
      ),
    )
  } catch {
    return String(value)
  }
}
setLoggerStdoutWriterForTest((line: string) => {
  if (state.active) state.logs.push(`${at()} ${line.replace(/^\S+\s+/, '').trim()}`)
})
// RFC-684 implementation gate: the recorded log lines must not depend on a `LOG_LEVEL` in the environment.
configureLogger({ level: 'info' })

const ORIGINAL = {
  loadRollbackTargetFrom: nodeRollback.loadRollbackTargetFrom,
  rollbackNodeRunWorktrees: nodeRollback.rollbackNodeRunWorktrees,
  killStaleRunProcessTree: processModule.killStaleRunProcessTree,
  publish: committedRuntime.publishCommittedEventsAfterCommit,
  trigger: triggerModule.assertFrozenTaskTriggerPreflight,
  commandStore: commandSessionModule.createTaskRouteCommandStore,
}
mock.module('@/modules/task-execution/infrastructure/nodeRollback', () => ({
  ...nodeRollback,
  loadRollbackTargetFrom: async (
    queries: Parameters<typeof nodeRollback.loadRollbackTargetFrom>[0],
    taskId: string,
  ) => {
    ev('rollback.loadTarget', { taskId })
    const target = await ORIGINAL.loadRollbackTargetFrom(queries, taskId)
    ev(
      'rollback.loadTarget.result',
      target === null ? null : { keys: Object.keys(target).sort(), ...target },
    )
    return target
  },
  rollbackNodeRunWorktrees: async (
    target: Parameters<typeof nodeRollback.rollbackNodeRunWorktrees>[0],
    run: Parameters<typeof nodeRollback.rollbackNodeRunWorktrees>[1],
    opts: Parameters<typeof nodeRollback.rollbackNodeRunWorktrees>[2],
  ) => {
    const checkOnly = opts?.checkOnly === true
    ev(checkOnly ? 'git.checkBaseline' : 'git.reset', {
      runId: run.id,
      targetKeys: Object.keys(target).sort(),
      hasDb: target.db !== undefined,
      opts,
    })
    const missing = checkOnly ? state.script.baselineMissing : state.script.resetMissing
    if (missing?.includes(run.id))
      return {
        attempted: false,
        failures: [{ code: 'snapshot-missing', message: `snapshot of ${run.id} not found` }],
      }
    return { attempted: !checkOnly, failures: [] }
  },
}))
mock.module('@/platform/execution/local/process', () => ({
  ...processModule,
  killStaleRunProcessTree: async (
    run: Parameters<typeof processModule.killStaleRunProcessTree>[0] & { readonly id?: string },
    opts?: Parameters<typeof processModule.killStaleRunProcessTree>[1],
  ) => {
    const scripted = run.id === undefined ? undefined : state.script.kill?.[run.id]
    const outcome =
      (scripted as Awaited<ReturnType<typeof processModule.killStaleRunProcessTree>> | undefined) ??
      (await ORIGINAL.killStaleRunProcessTree(run, opts))
    ev('process.kill', { runId: run.id, pid: run.pid ?? null, outcome })
    return outcome
  },
}))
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
// RFC-694: the trigger preflight decides in application (`application/taskRoutes/taskRouteGates.ts`) over the commands'
// read port, whose `frozenTrigger` row read runs on the handle the store was built on; `root` records whether that handle
// is the harness's root handle (HEAD handed the preflight the root handle itself: `db === state.db`). The event is
// unchanged.
const commandReadsHandle = new WeakMap<object, unknown>()
mock.module('@/modules/task-execution/infrastructure/taskRouteCommandSession', () => ({
  ...commandSessionModule,
  createTaskRouteCommandStore: (
    dependencies: Parameters<typeof commandSessionModule.createTaskRouteCommandStore>[0],
  ) => {
    const store = ORIGINAL.commandStore(dependencies)
    // The handle is compared when the preflight runs (the operations are built before a call sets `state.db`).
    commandReadsHandle.set(store.reads, dependencies.db)
    return store
  },
}))
mock.module('@/modules/task-execution/application/taskRoutes/taskRouteGates', () => ({
  ...triggerModule,
  assertFrozenTaskTriggerPreflight: async (
    reads: Parameters<typeof triggerModule.assertFrozenTaskTriggerPreflight>[0],
    taskId: string,
    candidate?: Parameters<typeof triggerModule.assertFrozenTaskTriggerPreflight>[2],
  ) => {
    ev('triggerPreflight', {
      taskId,
      root: commandReadsHandle.has(reads) && commandReadsHandle.get(reads) === state.db,
      candidate: candidate ?? null,
    })
    return await ORIGINAL.trigger(reads, taskId, candidate)
  },
}))

function allKeys(object: object): string[] {
  const keys = new Set<string>()
  for (
    let current: object | null = object;
    current !== null && current !== Object.prototype;
    current = Object.getPrototypeOf(current)
  )
    for (const key of Object.getOwnPropertyNames(current)) if (key !== 'constructor') keys.add(key)
  return [...keys]
}
function spy<T extends object>(name: string, target: T, methods: readonly string[]): T {
  const out: Record<string, unknown> = {}
  for (const key of allKeys(target)) {
    const value = (target as Record<string, unknown>)[key]
    if (typeof value !== 'function') {
      out[key] = value
      continue
    }
    out[key] = methods.includes(key)
      ? async (...args: unknown[]) => {
          ev(`${name}.${key}`, args[0])
          const result = await (value as (...a: unknown[]) => unknown).apply(target, args)
          ev(`${name}.${key}.result`, result)
          return result
        }
      : (value as (...a: unknown[]) => unknown).bind(target)
  }
  return out as T
}

// ---------------------------------------------------------------- world
const USER = 'gate_user'
// A real directory: the faithful resume's revival checks the worktree is present (its name is in no record).
const REPO = mkdtempSync(join(tmpdir(), 'aw-rfc681-golden-'))
/** Removes the scenarios' worktree directory (the goldens file calls it once all scenarios ran). */
export function disposeTaskRouteGoldenWorld(): void {
  rmSync(REPO, { recursive: true, force: true })
}
const HOSTS = TASK_DEFINITION_HOSTS
const SNAP = (n: number) => n.toString(16).padStart(40, 'a')

function def(nodes: Record<string, unknown>[], edges: [string, string][] = []) {
  return {
    $schema_version: 2,
    inputs: [],
    nodes,
    edges: edges.map(([s, t]) => ({
      id: `${s}-${t}`,
      source: { nodeId: s, portName: 'out' },
      target: { nodeId: t, portName: 'in' },
    })),
  }
}
const agent = (id: string) => minimalNodeOfKind(id, 'agent-single', '')
const LINEAR = def(
  [agent('a'), agent('b'), agent('c')],
  [
    ['a', 'b'],
    ['b', 'c'],
  ],
)
const LINEAR2 = def(
  [agent('a'), agent('b'), agent('c'), agent('d')],
  [
    ['a', 'b'],
    ['b', 'c'],
    ['c', 'd'],
  ],
)
const CASCADE = def(
  [
    { ...minimalNodeOfKind('L', 'wrapper-loop', ''), nodeIds: ['a', 'b'] },
    agent('a'),
    agent('b'),
    minimalNodeOfKind('r', 'review', 'b'),
    minimalNodeOfKind('q', 'clarify', 'b'),
    agent('x'),
    agent('y'),
  ],
  [
    ['a', 'b'],
    ['b', 'r'],
    ['b', 'q'],
    ['r', 'x'],
    ['x', 'y'],
  ],
)

async function seedUser(db: PersistenceDb) {
  const { users } = tablesOf(db)
  const existing = await db.select({ id: users.id }).from(users).where(eq(users.id, USER)).limit(1)
  if (existing.length === 0)
    await insertOne(db, users, {
      id: USER,
      username: USER,
      displayName: USER,
      role: 'admin',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
    })
}
async function seedWorkflow(
  db: PersistenceDb,
  id: string,
  definition: unknown,
  version = 1,
  builtin = false,
) {
  await workflowFixture(db, {
    id,
    name: `w-${id}`,
    definition: JSON.stringify(definition),
    version,
    ...(builtin ? { builtin: true } : {}),
  } as never)
}
async function seedTask(db: PersistenceDb, spec: Record<string, unknown>) {
  const id = spec['id'] as string
  await taskFixture(db, {
    name: id,
    workflowId: 'wf',
    workflowSnapshot: JSON.stringify(LINEAR),
    workflowVersion: 1,
    repoPath: REPO,
    worktreePath: REPO,
    baseBranch: 'main',
    branch: `agent-workflow/${id}`,
    status: 'failed',
    inputs: '{}',
    ownerUserId: USER,
    executionLineageId: id,
    startedAt: 1_000,
    finishedAt: 2_000,
    ...spec,
  } as never)
}
async function seedRun(db: PersistenceDb, spec: Record<string, unknown>) {
  await nodeRunFixture(db, { startedAt: 1_100, finishedAt: 1_200, ...spec } as never)
}

// ---------------------------------------------------------------- factory
function operations(harness: ProviderHarness): TaskRouteOperations {
  const db = harness.db
  const realHistory = epoch2RuntimeTestPorts(db).historyRestrictions
  const persistence = createTaskExecutionPersistence(db, {
    workspacePresence: createFileWorkspacePresenceQueries(),
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: realHistory,
    collaborationReads: o2Ports(db).collaborationReads,
    activeUsers: o2Ports(db).memberAdmission.activeUsers,
    recoveryEvents: o2Ports(db).recoveryEvents,
  })
  const spiedPersistence: Record<string, unknown> = {}
  for (const key of allKeys(persistence)) {
    const value = (persistence as unknown as Record<string, unknown>)[key]
    spiedPersistence[key] =
      key === 'runtimeLifecycle'
        ? spy('runtimeLifecycle', value as object, ['trySet'])
        : key === 'recoveryAdministration'
          ? spy('recoveryAdministration', value as object, ['recordEvent'])
          : typeof value === 'function'
            ? value.bind(persistence)
            : value
  }
  const seam = composeAgentLaunchResourceOperations({ db })
  return composeTaskRouteOperations(
    withO2Closure({
      executionPermits: testExecutionPermits,
      taskMembership: o2TaskMembership(db),
      taskDeletionCollaboration: createTaskDeletionCollaborationParticipantInTx,
      tasksList: testTasksListRealtimeTopic(),
      memorySnapshots: composeTaskMemorySnapshotPort(),
      historyRestrictions: {
        async check(tx: PersistenceTx, request: HistoryRestrictionRequest) {
          state.history += 1
          const call = state.history
          ev('history.check', { call, root: tx === db, request })
          if (state.script.historyHook !== undefined) await state.script.historyHook(call, tx)
          if (state.script.denyHistory?.includes(call)) {
            const decision = {
              allowed: false,
              code: 'history-only',
              restrictions: [{ runId: request.nodeRunIds[0] ?? null, execution: 'history-only' }],
            }
            ev('history.decision', decision)
            return decision
          }
          const decision = await realHistory.check(tx, request)
          ev('history.decision', decision)
          return decision
        },
      },
      clarifyNav: o2Ports(db).collaborationReads.clarifyNav,
      db,
      createWorkflowExecutionQueries: (handle: PersistenceDb) => {
        ev('workflowQueries.create', { root: handle === db })
        return createWorkflowExecutionQueries(handle)
      },
      workflowName: workflowNameExpression,
      memberTaskIds: taskMembershipSubquery,
      nodeRunPrompts: composeNodeRunPromptOperations(createFileNodeRunPromptContent(Paths.runsDir)),
      effects: composeStandaloneTaskDeletionEffects(),
      workspaceReads: createFileRepositoryWorkspaceReadQueries(),
      collaboration: {} as never,
      reviewers: composeTaskReviewersPort({} as never, {} as never),
      owners: composeOwnerIdentityQueries(db),
      activity: {
        isActive: (taskId: string) => {
          const active = (state.script.active ?? []).includes(taskId)
          ev('activity.isActive', { taskId, active })
          return active
        },
        awaitReleasedSettled: async (taskId: string) => {
          ev('activity.awaitReleasedSettled', { taskId })
        },
      },
      validateHostWorkflow: async (definition: unknown, candidate?: unknown) => {
        ev('validateHostWorkflow', { definition, candidate: candidate ?? null })
        if (state.script.validateHook !== undefined) await state.script.validateHook()
        return state.script.validate ?? { ok: true, issues: [] }
      },
      canViewWorkflow: async (
        actor: Parameters<typeof seam.canViewWorkflow>[0],
        workflow: Parameters<typeof seam.canViewWorkflow>[1],
      ) => {
        const visible =
          state.script.canView === undefined
            ? await seam.canViewWorkflow(actor, workflow)
            : state.script.canView
        ev('canViewWorkflow', { workflowId: workflow.id, visible })
        return visible
      },
      readWorkflow: async (workflowId: string) => {
        const row = await seam.readWorkflow(workflowId)
        ev('readWorkflow', { workflowId, found: row !== null })
        return row
      },
      resourceAuthorityFor: (actor: Actor) => {
        ev('resourceAuthorityFor', { actor: actor.user.id })
        return {
          resources: {
            async loadAuthorized(
              _authority: unknown,
              requests: readonly { kind: string; workflowId: string }[],
            ) {
              ev('resources.loadAuthorized', requests)
              const request = requests[0]
              if (request === undefined) return []
              const { workflows } = tablesOf(db)
              const rows = await db
                .select()
                .from(workflows)
                .where(eq(workflows.id, request.workflowId))
                .limit(1)
              const row = rows[0]
              if (row === undefined)
                throw new NotFoundError(
                  'workflow-not-found',
                  `workflow ${request.workflowId} not found`,
                )
              return [
                {
                  kind: 'workflow-launch',
                  workflow: {
                    id: row.id,
                    name: row.name,
                    version: row.version,
                    definition: JSON.parse(row.definition),
                  },
                },
              ]
            },
            async freezeCallClosure(_authority: unknown, root: unknown) {
              ev('resources.freezeCallClosure', root)
              return null
            },
          },
        } as never
      },
      launches: {
        launch: async () => {
          throw new Error('unused launches')
        },
      } as never,
      persistence: spiedPersistence,
      children: {
        resume: async (
          input: { taskId: string; runtime: unknown; context?: unknown },
          _topology: unknown,
        ) => {
          ev('children.resume', {
            taskId: input.taskId,
            runtime: input.runtime,
            context: input.context !== undefined,
          })
          if (state.script.resumeThrows === true)
            throw new ConflictError('task-not-resumable', 'gate resume refused')
          const moved = await persistence.runtimeLifecycle.trySet({
            taskId: input.taskId,
            to: 'pending',
            allowedFrom: ['interrupted'],
            allowTerminal: true,
            now: 7,
            extra: { finishedAt: null, errorSummary: null, errorMessage: null, failedNodeId: null },
            reason: 'gate-resume',
          })
          ev('children.resume.moved', moved)
        },
        cancel: async (input: { taskId: string; cause: unknown; context?: unknown }) => {
          const mode = state.script.cancel?.[input.taskId] ?? 'ok'
          ev('children.cancel', {
            taskId: input.taskId,
            cause: input.cause,
            context: input.context !== undefined,
            mode,
          })
          if (mode === 'notfound')
            throw new NotFoundError('task-not-found', `task ${input.taskId} gone`)
          if (mode === 'notcancelable')
            throw new ConflictError('task-not-cancelable', 'terminal child')
          if (mode === 'boom') throw new Error('child cancel exploded')
        },
      },
      topology: {} as never,
      resumeRuntimeFor: (actor: Actor, taskId: string) => {
        ev('resumeRuntimeFor', { actor: actor.user.id, taskId })
        return { gate: 'runtime' } as never
      },
      repositoryPreparationRetry: {
        async retry(taskId: string, authorization?: { actorUserId?: string; context?: unknown }) {
          ev('repositoryPreparationRetry.retry', {
            taskId,
            actorUserId: authorization?.actorUserId,
            context: authorization?.context !== undefined,
          })
        },
      },
      repair: { collaborationRuntime: {} as never, clarify: {} as never, review: {} as never },
      appHome: '/tmp/gate-app-home',
      now: () => {
        state.clock += 1
        ev('clock', state.clock)
        return 1_600_000_000_000 + state.clock * 1000
      },
      id: () => {
        state.ids += 1
        ev('id', state.ids)
        return `01GATE${String(state.ids).padStart(20, '0')}`
      },
    } as never),
  )
}

const actor = {
  user: { id: USER, username: USER, displayName: USER, role: 'admin', status: 'active' },
  source: 'session',
  permissions: new Set(['tasks:read:all']),
} as never

// ---------------------------------------------------------------- recording
/** The PostgreSQL client's raw statement entry (the fixture dumps read every table outside the recording window). */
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
  const e = error as {
    name?: string
    code?: unknown
    category?: unknown
    message?: string
    details?: unknown
  }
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
  const text = (value: string): string =>
    value
      .replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, (m) =>
        m.startsWith('01GATE')
          ? m
          : (ulids.get(m) ?? (ulids.set(m, `<ulid${ulids.size}>`), ulids.get(m)!)),
      )
      .replace(/\b[0-9a-f]{16}\b/g, '<hex16>')
      // RFC-684 implementation gate: wall-clock values are epoch milliseconds from 2023-11 to 2099-11 and ISO times
      // from 2025 to 2099 (the earlier ceilings, 1.9e12 and 2029, would have broken the golden in 2030).
      .replace(/\b(?:1[7-9]|[23]\d|40)\d{11}\b/g, '<wall>')
      .replace(/20(2[5-9]|[3-9]\d)-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, '<wallIso>')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>')
      .split(REPO)
      .join('<repo>')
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
/** 64-hex digests (event ids, payload digests) carry the request's random ids: numbered by first appearance. */
function numberDigests(value: unknown): unknown {
  const seen = new Map<string, string>()
  const fix = (text: string) =>
    text.replace(
      /\b[0-9a-f]{64}\b/g,
      (m) => seen.get(m) ?? (seen.set(m, `<sha${seen.size}>`), seen.get(m)!),
    )
  const walk = (inner: unknown): unknown =>
    typeof inner === 'string'
      ? fix(inner)
      : Array.isArray(inner)
        ? inner.map(walk)
        : inner !== null && typeof inner === 'object'
          ? Object.fromEntries(Object.entries(inner).map(([k, v]) => [fix(k), walk(v)]))
          : inner
  return walk(value)
}

/** One recorded call: its outcome, the side events in order (each with the statements before it), hashes of the statement stream, the event details and the row difference, the committed event identities, the log lines. */
export interface TaskRouteGoldenCall {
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
let calls: TaskRouteGoldenCall[] = []

async function call(
  harness: ProviderHarness,
  label: string,
  script: Script,
  fn: () => Promise<unknown>,
) {
  const before = await dump(harness)
  state.events = []
  state.logs = []
  state.clock = 0
  state.ids = 0
  state.history = 0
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
  const changes = diff(before, after)
  const record = numberDigests(
    normalize({ outcome, statements, events: state.events, logs: state.logs, diff: changes }),
  ) as {
    outcome: unknown
    statements: unknown[]
    events: Ev[]
    logs: string[]
    diff: Record<string, { removed: string[]; added: string[] }>
  }
  // `dump` orders a table's rows by their raw text, whose ULIDs are random within one millisecond: two runs minted in
  // the same millisecond change places from one run to the next. Order the rows again once their ids are numbered.
  for (const table of Object.values(record.diff)) {
    table.removed.sort()
    table.added.sort()
  }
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

const ctx = () => testTaskCommandContext()
const retry = (ops: TaskRouteOperations, taskId: string, nodeRunId: string, cascade = true) =>
  ops.retry({ actor, taskId, nodeRunId, cascade, context: ctx() })
const sync = (ops: TaskRouteOperations, taskId: string, expectedVersion: number) =>
  ops.syncWorkflow({ actor, taskId, expectedVersion, context: ctx() })

// ---------------------------------------------------------------- scenarios
type Scenario = (harness: ProviderHarness, ops: TaskRouteOperations) => Promise<void>
const SCENARIOS: Record<string, Scenario> = {}
const scenario = (name: string, body: Scenario) => (SCENARIOS[name] = body)

// ---- retry
scenario('R01 retry linear cascade', async (h, ops) => {
  await seedTask(h.db, { id: 'T' })
  await seedRun(h.db, { id: 'Ra', taskId: 'T', nodeId: 'a', status: 'done' })
  await seedRun(h.db, { id: 'Rb', taskId: 'T', nodeId: 'b', status: 'failed' })
  await call(h, 'retry', {}, () => retry(ops, 'T', 'Rb'))
})
scenario('R02 retry no cascade', async (h, ops) => {
  await seedTask(h.db, { id: 'T' })
  await seedRun(h.db, { id: 'Ra', taskId: 'T', nodeId: 'a', status: 'failed' })
  await call(h, 'retry', {}, () => retry(ops, 'T', 'Ra', false))
})
scenario('R03 history-only in snapshot read', async (h, ops) => {
  await seedTask(h.db, { id: 'T' })
  await seedRun(h.db, { id: 'Ra', taskId: 'T', nodeId: 'a', status: 'failed' })
  await call(h, 'retry', { denyHistory: [1] }, () => retry(ops, 'T', 'Ra'))
})
scenario('R04 history-only in admission', async (h, ops) => {
  await seedTask(h.db, { id: 'T' })
  await seedRun(h.db, { id: 'Ra', taskId: 'T', nodeId: 'a', status: 'failed' })
  await call(h, 'retry', { denyHistory: [2] }, () => retry(ops, 'T', 'Ra'))
})
scenario('R05 active scheduler 409', async (h, ops) => {
  await seedTask(h.db, { id: 'T' })
  await seedRun(h.db, { id: 'Ra', taskId: 'T', nodeId: 'a', status: 'failed' })
  await call(h, 'retry', { active: ['T'] }, () => retry(ops, 'T', 'Ra'))
})
scenario('R06 running status 409', async (h, ops) => {
  await seedTask(h.db, { id: 'T', status: 'running', finishedAt: null })
  await seedRun(h.db, { id: 'Ra', taskId: 'T', nodeId: 'a', status: 'failed' })
  await call(h, 'retry', {}, () => retry(ops, 'T', 'Ra'))
})
scenario('R07 admission CAS miss 409', async (h, ops) => {
  await seedTask(h.db, { id: 'T' })
  await seedRun(h.db, { id: 'Ra', taskId: 'T', nodeId: 'a', status: 'failed' })
  await call(
    h,
    'retry',
    {
      historyHook: async (callNo, tx) => {
        if (callNo !== 2) return
        const { tasks } = tablesOf(tx)
        await tx
          .update(tasks)
          .set({ lifecycleEventRevision: sql`${tasks.lifecycleEventRevision} + 5` })
          .where(eq(tasks.id, 'T'))
      },
    },
    () => retry(ops, 'T', 'Ra'),
  )
})
scenario('R08 PostgreSQL 40001 replay of the admission', async (h, ops) => {
  if (h.applicationBinding.provider !== 'postgresql') return
  await seedTask(h.db, { id: 'T' })
  await seedRun(h.db, { id: 'Ra', taskId: 'T', nodeId: 'a', status: 'failed' })
  await call(
    h,
    'retry',
    {
      historyHook: async (callNo) => {
        if (callNo !== 2) return
        const { tasks } = tablesOf(h.db)
        await h.db.update(tasks).set({ errorMessage: 'concurrent writer' }).where(eq(tasks.id, 'T'))
      },
    },
    () => retry(ops, 'T', 'Ra'),
  )
})
scenario('R09 node run not found 404 and task not found 404', async (h, ops) => {
  await seedTask(h.db, { id: 'T' })
  await seedRun(h.db, { id: 'Ra', taskId: 'T', nodeId: 'a', status: 'failed' })
  await call(h, 'retry-missing-run', {}, () => retry(ops, 'T', 'NOPE'))
  await call(h, 'retry-missing-task', {}, () => retry(ops, 'MISSING', 'Ra'))
})
scenario('R10 child cancel cascade ok / not found / not cancelable', async (h, ops) => {
  await seedTask(h.db, { id: 'T' })
  for (const child of ['C1', 'C2', 'C3'])
    await seedTask(h.db, {
      id: child,
      parentTaskId: 'T',
      rootTaskId: 'T',
      invocationDepth: 1,
      status: 'running',
      finishedAt: null,
    })
  await seedRun(h.db, { id: 'Ra', taskId: 'T', nodeId: 'a', status: 'failed', childTaskId: 'C1' })
  await seedRun(h.db, { id: 'Rb', taskId: 'T', nodeId: 'b', status: 'done', childTaskId: 'C2' })
  await seedRun(h.db, { id: 'Rc', taskId: 'T', nodeId: 'c', status: 'done', childTaskId: 'C3' })
  await call(h, 'retry', { cancel: { C1: 'ok', C2: 'notfound', C3: 'notcancelable' } }, () =>
    retry(ops, 'T', 'Ra'),
  )
})
scenario('R11 child cancel failure closes the task', async (h, ops) => {
  await seedTask(h.db, { id: 'T' })
  for (const child of ['C1', 'C2'])
    await seedTask(h.db, {
      id: child,
      parentTaskId: 'T',
      rootTaskId: 'T',
      invocationDepth: 1,
      status: 'running',
      finishedAt: null,
    })
  await seedRun(h.db, { id: 'Ra', taskId: 'T', nodeId: 'a', status: 'failed', childTaskId: 'C1' })
  await seedRun(h.db, { id: 'Rb', taskId: 'T', nodeId: 'b', status: 'done', childTaskId: 'C2' })
  await call(h, 'retry', { cancel: { C1: 'ok', C2: 'boom' } }, () => retry(ops, 'T', 'Ra'))
})
scenario('R12 mint loop: frames, inheritance, skips, review and clarify', async (h, ops) => {
  await seedTask(h.db, { id: 'T', workflowSnapshot: JSON.stringify(CASCADE) })
  await seedRun(h.db, { id: 'RL', taskId: 'T', nodeId: 'L', status: 'done' })
  await seedRun(h.db, {
    id: 'RA0',
    taskId: 'T',
    nodeId: 'a',
    status: 'failed',
    containerRunId: 'RL',
    iteration: 0,
  })
  await seedRun(h.db, {
    id: 'RA1',
    taskId: 'T',
    nodeId: 'a',
    status: 'done',
    containerRunId: 'RL',
    iteration: 1,
    retryIndex: 0,
  })
  await seedRun(h.db, {
    id: 'RB0',
    taskId: 'T',
    nodeId: 'b',
    status: 'done',
    containerRunId: 'RL',
    iteration: 0,
    reviewIteration: 2,
    shardKey: 's0',
  })
  await seedRun(h.db, {
    id: 'RB1',
    taskId: 'T',
    nodeId: 'b',
    status: 'done',
    containerRunId: 'RL',
    iteration: 1,
  })
  await seedRun(h.db, { id: 'RR', taskId: 'T', nodeId: 'r', status: 'done' })
  await seedRun(h.db, { id: 'RQ', taskId: 'T', nodeId: 'q', status: 'done' })
  await seedRun(h.db, { id: 'RX', taskId: 'T', nodeId: 'x', status: 'done' })
  await call(h, 'retry', {}, () => retry(ops, 'T', 'RA0'))
})
scenario('R13 skipped target is force-activated', async (h, ops) => {
  await seedTask(h.db, { id: 'T' })
  await seedRun(h.db, { id: 'Ra', taskId: 'T', nodeId: 'a', status: 'skipped' })
  await call(h, 'retry', {}, () => retry(ops, 'T', 'Ra'))
})
scenario('R14 canceled wrapper revival skips baseline and target mint', async (h, ops) => {
  await seedTask(h.db, { id: 'T', workflowSnapshot: JSON.stringify(CASCADE), status: 'canceled' })
  await seedRun(h.db, {
    id: 'RL',
    taskId: 'T',
    nodeId: 'L',
    status: 'canceled',
    checkpoints: [{ mountPath: '', preSnapshot: SNAP(1) }],
  })
  await seedRun(h.db, {
    id: 'RA0',
    taskId: 'T',
    nodeId: 'a',
    status: 'canceled',
    containerRunId: 'RL',
    iteration: 0,
  })
  await call(h, 'retry', { baselineMissing: ['RL'] }, () => retry(ops, 'T', 'RL'))
})
scenario(
  'R15 interrupted wrapper target (not canceled) checks baseline, skips mint',
  async (h, ops) => {
    await seedTask(h.db, {
      id: 'T',
      workflowSnapshot: JSON.stringify(CASCADE),
      status: 'interrupted',
    })
    await seedRun(h.db, {
      id: 'RL',
      taskId: 'T',
      nodeId: 'L',
      status: 'interrupted',
      checkpoints: [{ mountPath: '', preSnapshot: SNAP(2) }],
    })
    await call(h, 'retry', {}, () => retry(ops, 'T', 'RL'))
  },
)
scenario('R16 baseline missing escalates snapshot-lost', async (h, ops) => {
  await seedTask(h.db, { id: 'T' })
  await seedRun(h.db, {
    id: 'Ra',
    taskId: 'T',
    nodeId: 'a',
    status: 'failed',
    checkpoints: [{ mountPath: '', preSnapshot: SNAP(3) }],
  })
  await call(h, 'retry', { baselineMissing: ['Ra'] }, () => retry(ops, 'T', 'Ra'))
})
scenario('R17 baseline present passes', async (h, ops) => {
  await seedTask(h.db, { id: 'T' })
  await seedRun(h.db, {
    id: 'Ra',
    taskId: 'T',
    nodeId: 'a',
    status: 'failed',
    checkpoints: [{ mountPath: '', preSnapshot: SNAP(4) }],
  })
  await call(h, 'retry', {}, () => retry(ops, 'T', 'Ra'))
})
scenario('R18 call row finalized / running / missing', async (h, ops) => {
  await seedTask(h.db, { id: 'P' })
  await seedRun(h.db, { id: 'PC1', taskId: 'P', nodeId: 'a', status: 'done' })
  await seedRun(h.db, { id: 'PC2', taskId: 'P', nodeId: 'b', status: 'running' })
  await seedTask(h.db, {
    id: 'K1',
    parentTaskId: 'P',
    parentNodeRunId: 'PC1',
    rootTaskId: 'P',
    invocationDepth: 1,
  })
  await seedRun(h.db, { id: 'K1a', taskId: 'K1', nodeId: 'a', status: 'failed' })
  await seedTask(h.db, {
    id: 'K2',
    parentTaskId: 'P',
    parentNodeRunId: 'PC2',
    rootTaskId: 'P',
    invocationDepth: 1,
  })
  await seedRun(h.db, { id: 'K2a', taskId: 'K2', nodeId: 'a', status: 'failed' })
  await call(h, 'retry-finalized', {}, () => retry(ops, 'K1', 'K1a'))
  await call(h, 'retry-running-call', {}, () => retry(ops, 'K2', 'K2a'))
})
scenario('R19 repository preparation branch', async (h, ops) => {
  await seedTask(h.db, { id: 'T1', worktreePath: '' })
  await seedRun(h.db, { id: 'P1', taskId: 'T1', nodeId: '__repo_prep__', status: 'failed' })
  await call(h, 'prep-ok', {}, () => retry(ops, 'T1', 'P1'))
  await seedTask(h.db, { id: 'T2', worktreePath: '' })
  await seedRun(h.db, { id: 'P2', taskId: 'T2', nodeId: '__repo_prep__', status: 'done' })
  await call(h, 'prep-done', {}, () => retry(ops, 'T2', 'P2'))
  await seedTask(h.db, { id: 'T3', worktreePath: '' })
  await seedRun(h.db, {
    id: 'P3a',
    taskId: 'T3',
    nodeId: '__repo_prep__',
    status: 'failed',
    retryIndex: 0,
  })
  await seedRun(h.db, {
    id: 'P3b',
    taskId: 'T3',
    nodeId: '__repo_prep__',
    status: 'failed',
    retryIndex: 1,
  })
  await call(h, 'prep-superseded', {}, () => retry(ops, 'T3', 'P3a'))
  await seedTask(h.db, { id: 'T4' })
  await seedRun(h.db, { id: 'P4', taskId: 'T4', nodeId: '__repo_prep__', status: 'failed' })
  await call(h, 'prep-complete', {}, () => retry(ops, 'T4', 'P4'))
})
scenario('R20 trigger preflight and source fence', async (h, ops) => {
  await seedTask(h.db, { id: 'T1', triggerContextJson: '{not json' })
  await seedRun(h.db, { id: 'A1', taskId: 'T1', nodeId: 'a', status: 'failed' })
  await call(h, 'trigger-invalid', {}, () => retry(ops, 'T1', 'A1'))
  await seedTask(h.db, {
    id: 'T2',
    sourceTerminationFence: 'merged',
    sourceTerminationEffectRev: 1,
  })
  await seedRun(h.db, { id: 'A2', taskId: 'T2', nodeId: 'a', status: 'failed' })
  await call(h, 'fenced', {}, () => retry(ops, 'T2', 'A2'))
})
scenario('R21 frozen snapshot unparsable', async (h, ops) => {
  const broken = JSON.parse(JSON.stringify(LINEAR))
  delete broken.edges[0].id
  await seedTask(h.db, { id: 'T', workflowSnapshot: JSON.stringify(broken) })
  await seedRun(h.db, { id: 'Ra', taskId: 'T', nodeId: 'a', status: 'failed' })
  await call(h, 'retry', {}, () => retry(ops, 'T', 'Ra'))
})
scenario('R22 resume hand-over fails after commit', async (h, ops) => {
  await seedTask(h.db, { id: 'T' })
  await seedRun(h.db, { id: 'Ra', taskId: 'T', nodeId: 'a', status: 'failed' })
  await call(h, 'retry', { resumeThrows: true }, () => retry(ops, 'T', 'Ra'))
})

// ---- sync
async function syncWorld(
  h: ProviderHarness,
  extra: Record<string, unknown> = {},
  nextDefinition: unknown = LINEAR2,
) {
  await seedWorkflow(h.db, 'wf', LINEAR, 1)
  await seedTask(h.db, { id: 'T', ...extra })
  await seedRun(h.db, { id: 'Ra', taskId: 'T', nodeId: 'a', status: 'done' })
  await nodeRunOutputFixture(h.db, { nodeRunId: 'Ra', portName: 'out', content: 'x' } as never)
  await seedRun(h.db, {
    id: 'Rb',
    taskId: 'T',
    nodeId: 'b',
    status: 'canceled',
    checkpoints: [{ mountPath: '', preSnapshot: SNAP(9) }],
    pid: 4242,
    startedAt: 1_500,
  })
  await seedRun(h.db, { id: 'Rc', taskId: 'T', nodeId: 'c', status: 'failed' })
  await patchWorkflowFixture(h.db, { id: 'wf' }, {
    definition: JSON.stringify(nextDefinition),
    version: 2,
  } as never)
}
scenario('S01 sync with rollback and resume', async (h, ops) => {
  await syncWorld(h)
  await call(h, 'sync', {}, () => sync(ops, 'T', 2))
})
scenario('S02 sync rollback kill succeeded (log)', async (h, ops) => {
  await syncWorld(h)
  await call(h, 'sync', { kill: { Rb: 'killed' } }, () => sync(ops, 'T', 2))
})
scenario('S03 sync rollback kill failed', async (h, ops) => {
  await syncWorld(h)
  await call(h, 'sync', { kill: { Rb: 'kill-failed' } }, () => sync(ops, 'T', 2))
})
scenario('S04 sync rollback reset missing', async (h, ops) => {
  await syncWorld(h)
  await call(h, 'sync', { resetMissing: ['Rb'] }, () => sync(ops, 'T', 2))
})
scenario('S05 sync baseline missing before admission', async (h, ops) => {
  await syncWorld(h)
  await call(h, 'sync', { baselineMissing: ['Rb'] }, () => sync(ops, 'T', 2))
})
scenario('S06 gate 1 task missing', async (h, ops) => {
  await seedWorkflow(h.db, 'wf', LINEAR, 1)
  await call(h, 'sync', {}, () => sync(ops, 'MISSING', 1))
})
scenario('S07 gate 2 host task unsupported / digital employee builtin', async (h, ops) => {
  await seedTask(h.db, {
    id: 'TA',
    workflowId: HOSTS.agent.id,
    sourceAgentId: 'agent',
    sourceAgentName: 'writer',
  })
  await call(h, 'agent', {}, () => sync(ops, 'TA', 1))
  await seedTask(h.db, { id: 'TD', workflowId: HOSTS['digital-employee'].id })
  await call(h, 'digital', {}, () => sync(ops, 'TD', 1))
  await seedTask(h.db, { id: 'TW', workflowId: HOSTS.workgroup.id, workgroupId: 'group' })
  await call(h, 'workgroup', {}, () => sync(ops, 'TW', 1))
})
scenario('S08 gate 3 builtin workflow', async (h, ops) => {
  await seedWorkflow(h.db, 'wf', LINEAR, 1, true)
  await seedTask(h.db, { id: 'T', status: 'running', finishedAt: null })
  await call(h, 'sync', { active: ['T'] }, () => sync(ops, 'T', 1))
})
scenario('S09 gate 4 active / gate 5 status', async (h, ops) => {
  await seedWorkflow(h.db, 'wf', LINEAR, 2)
  await seedTask(h.db, { id: 'T1' })
  await call(h, 'active', { active: ['T1'] }, () => sync(ops, 'T1', 2))
  await seedTask(h.db, { id: 'T2', status: 'running', finishedAt: null })
  await call(h, 'running', {}, () => sync(ops, 'T2', 2))
})
scenario('S10 gate 6 worktree missing / pruned', async (h, ops) => {
  await seedWorkflow(h.db, 'wf', LINEAR, 2)
  await seedTask(h.db, { id: 'T1', worktreePath: '' })
  await call(h, 'unbound', {}, () => sync(ops, 'T1', 2))
  await seedTask(h.db, { id: 'T2', workspacePrunedAt: 5 })
  await call(h, 'pruned', {}, () => sync(ops, 'T2', 2))
})
scenario('S11 gate 7 workflow deleted / not visible', async (h, ops) => {
  await seedTask(h.db, { id: 'T1', workflowId: 'gone' })
  await call(h, 'deleted', {}, () => sync(ops, 'T1', 2))
  await seedWorkflow(h.db, 'wf', LINEAR, 2)
  await seedTask(h.db, { id: 'T2' })
  await call(h, 'invisible', { canView: false }, () => sync(ops, 'T2', 2))
})
scenario('S12 stale preview / TOCTOU stale', async (h, ops) => {
  await syncWorld(h)
  await call(h, 'stale', {}, () => sync(ops, 'T', 1))
  await call(
    h,
    'toctou',
    {
      validateHook: async () => {
        await patchWorkflowFixture(h.db, { id: 'wf' }, { version: 3 } as never)
      },
    },
    () => sync(ops, 'T', 2),
  )
})
scenario('S13 invalid / noop / blockers', async (h, ops) => {
  await syncWorld(h)
  await call(
    h,
    'invalid',
    { validate: { ok: false, issues: [{ code: 'x', message: 'bad', severity: 'error' }] } },
    () => sync(ops, 'T', 2),
  )
  await call(
    h,
    'warning-only',
    {
      validate: { ok: false, issues: [{ code: 'w', message: 'warn', severity: 'warning' }] },
      baselineMissing: ['Rb'],
    },
    () => sync(ops, 'T', 2),
  )
  await patchWorkflowFixture(h.db, { id: 'wf' }, {
    definition: JSON.stringify(LINEAR),
    version: 3,
  } as never)
  await call(h, 'noop', {}, () => sync(ops, 'T', 3))
})
scenario('S14 wrapper structure changed with live state', async (h, ops) => {
  await seedWorkflow(h.db, 'wf', CASCADE, 1)
  await seedTask(h.db, { id: 'T', workflowSnapshot: JSON.stringify(CASCADE) })
  await seedRun(h.db, {
    id: 'RL',
    taskId: 'T',
    nodeId: 'L',
    status: 'canceled',
    wrapperProgressJson: JSON.stringify({ iteration: 1 }),
  })
  const changed = JSON.parse(JSON.stringify(CASCADE))
  changed.nodes[0].nodeIds = ['a']
  await patchWorkflowFixture(h.db, { id: 'wf' }, {
    definition: JSON.stringify(changed),
    version: 2,
  } as never)
  await call(h, 'sync', {}, () => sync(ops, 'T', 2))
})
scenario('S15 sync CAS miss in the admission', async (h, ops) => {
  await syncWorld(h)
  await call(
    h,
    'sync',
    {
      validateHook: async () => {
        await patchTaskFixture(h.db, { id: 'T' }, { status: 'canceled' } as never)
      },
    },
    () => sync(ops, 'T', 2),
  )
})

// ---- preview / manual gate
scenario('P01 preview', async (h, ops) => {
  await call(h, 'missing', {}, () => ops.workflowSyncPreview(actor, 'MISSING'))
  await seedTask(h.db, {
    id: 'TA',
    workflowId: HOSTS.agent.id,
    sourceAgentId: 'agent',
    sourceAgentName: 'writer',
  })
  await call(h, 'agent', {}, () => ops.workflowSyncPreview(actor, 'TA'))
  await seedTask(h.db, { id: 'TD', workflowId: HOSTS['digital-employee'].id })
  await call(h, 'digital-active', { active: ['TD'] }, () => ops.workflowSyncPreview(actor, 'TD'))
  await call(h, 'digital', {}, () => ops.workflowSyncPreview(actor, 'TD'))
  await seedTask(h.db, { id: 'TG', workflowId: 'gone' })
  await call(h, 'deleted', {}, () => ops.workflowSyncPreview(actor, 'TG'))
  await syncWorld(h)
  await call(h, 'invisible', { canView: false }, () => ops.workflowSyncPreview(actor, 'T'))
  await call(h, 'computed', {}, () => ops.workflowSyncPreview(actor, 'T'))
  await seedWorkflow(h.db, 'wfb', LINEAR, 1, true)
  await seedTask(h.db, { id: 'TB', workflowId: 'wfb' })
  await call(h, 'builtin', {}, () => ops.workflowSyncPreview(actor, 'TB'))
})
scenario('M01 manual execution gate', async (h, ops) => {
  await call(h, 'missing', {}, () => ops.assertManualExecutionAllowed(actor, 'MISSING'))
  await seedTask(h.db, {
    id: 'TA',
    workflowId: HOSTS.agent.id,
    sourceAgentId: 'agent',
    sourceAgentName: 'writer',
  })
  await call(h, 'agent', {}, () => ops.assertManualExecutionAllowed(actor, 'TA'))
  await seedTask(h.db, {
    id: 'TW',
    workflowId: HOSTS.workgroup.id,
    workgroupId: 'g',
    workgroupConfigJson: JSON.stringify({ mode: 'free_collab' }),
  })
  await call(h, 'workgroup-free', {}, () => ops.assertManualExecutionAllowed(actor, 'TW'))
  await seedTask(h.db, {
    id: 'TY',
    workflowId: HOSTS.workgroup.id,
    workgroupId: 'g2',
    workgroupConfigJson: JSON.stringify({ mode: 'dynamic_workflow' }),
  })
  await call(h, 'workgroup-dynamic', {}, () => ops.assertManualExecutionAllowed(actor, 'TY'))
  await seedTask(h.db, { id: 'TD', workflowId: HOSTS['digital-employee'].id })
  await call(h, 'digital', {}, () => ops.assertManualExecutionAllowed(actor, 'TD'))
  await seedWorkflow(h.db, 'wfb', LINEAR, 1, true)
  await seedTask(h.db, { id: 'TB', workflowId: 'wfb' })
  await call(h, 'builtin', {}, () => ops.assertManualExecutionAllowed(actor, 'TB'))
  await seedWorkflow(h.db, 'wf', LINEAR, 1)
  await seedTask(h.db, { id: 'TO', workflowId: 'wf' })
  await call(h, 'ok', {}, () => ops.assertManualExecutionAllowed(actor, 'TO'))
  await seedTask(h.db, { id: 'TX', workflowId: 'gone' })
  await call(h, 'workflow-gone', {}, () => ops.assertManualExecutionAllowed(actor, 'TX'))
})

export const TASK_ROUTE_GOLDEN_SCENARIOS: readonly string[] = Object.keys(SCENARIOS)

/**
 * PostgreSQL only: several reads these commands issue have no `ORDER BY` (HEAD's `listWithCheckpoints({ taskId })`), so
 * the order of their rows — and the bound values of the statements built from them — follows the plan, which an
 * autoanalyze of this file's database can change between two scenarios (the statistics survive the per-test TRUNCATE).
 * Keep the planner statistics where the fixture was recorded: no autovacuum on this database's tables.
 */
async function freezePlannerStatistics(harness: ProviderHarness): Promise<void> {
  if (harness.applicationBinding.provider !== 'postgresql') return
  const [schema] = [
    ...(await (harness.applicationBinding.db as unknown as RawExecute).execute(
      sql.raw('SELECT current_schema() AS name'),
    )),
  ].map((row) => (row as { name: string }).name)
  // One statement for every table of the business schema (the reloption survives the per-test TRUNCATE; idempotent).
  await harness.executeFixtureDdl(
    `DO $$ DECLARE t record; BEGIN FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = '${schema}' LOOP ` +
      `EXECUTE format('ALTER TABLE %I.%I SET (autovacuum_enabled = false)', '${schema}', t.tablename); END LOOP; END $$`,
  )
}

/** Runs one scenario on a fresh world of the harness and returns what each of its calls did. */
export async function recordTaskRouteGolden(
  harness: ProviderHarness,
  name: string,
): Promise<readonly TaskRouteGoldenCall[] | 'not-on-this-engine'> {
  calls = []
  await seedUser(harness.db)
  await freezePlannerStatistics(harness)
  await SCENARIOS[name]!(harness, operations(harness))
  return calls.length === 0 ? 'not-on-this-engine' : calls
}
