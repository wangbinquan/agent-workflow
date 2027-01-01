// RFC-682 (RFC-294 S15 batch 4b) — the task route read surface's dual-engine goldens: one world per scenario (the list
// summaries and items under every filter, the single-flight merge with identical / reordered / different keys, the task
// detail, the access gates and the member panel for owner / collaborator / stranger / read-all actors, the node-run
// projection with review rounds, clarify navigation, prompts, memories, outputs and the branch trace, the event page and
// the stdout tail with and without an archive reader, the diff's 404 / 409 / 410 / single-root / multi-root branches, the
// multipart launch's three validation errors, the source task visibility and the form error, and the factory's other
// wiring — cancel / resume re-reads, the manual-execution gate, the repair options, the deletion), driven through the
// route operations' public assembly (`composeTaskRouteOperations`; at HEAD 48971783 the infrastructure factory
// `createTaskRouteOperations` with the same dependencies), recorded at HEAD into
// `tests/fixtures/rfc682-task-route-read-goldens.json` and replayed on the moved code. Re-recorded once, on 2026-12-31: a task says
// whether it can be run again (`canRunAgain`; D01, W01 and the first call of F01). Without that field every old recording
// replayed on both engines.
//
// Per call it keeps the outcome (the response's hash, or the error's class, code, category, message and details' hash),
// the number of statements and a hash of the statement stream (SQL, bound values and failures in dispatch order — the
// order the reads of each `Promise.all` start in), and every port call with the number of statements dispatched before it
// (membership, owner identities, clarify statuses, prompts, launches, the resource authority, workspace reads, the
// archive reader, activity, children). ULIDs are numbered by first appearance; the application home, wall-clock values
// and content digests are masked, and so is what the toolchain words rather than the code: the multipart parser's
// message after the route's own prefix (Bun's text) and the message of every schema issue but a custom one (zod's text)
// — a Bun or zod upgrade does not move the fixture (RFC-682 implementation gate N4).
import { createHash } from 'node:crypto'
import { productionTaskStatement } from './productionTaskGolden'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { sql } from 'drizzle-orm'
import { SYSTEM_DECIDER } from '@agent-workflow/shared'
import { buildActor, type Actor } from './auth/actor'
import { testExecutionPermits } from './executionPermits'
import { composeTaskMemorySnapshotPort } from '@/modules/memory/composition'
import {
  composeHumanGateOpenParticipantFactory,
  composeTaskReviewersPort,
} from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './epoch2RuntimePorts'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { withO2Closure, o2Ports, o2TaskMembership } from './o2Closure'
import {
  clarifyRoundFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  taskFixture,
  taskRepoFixture,
  workflowFixture,
} from './model'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import { composeOwnerIdentityQueries } from '@/modules/identity-access/composition/ownerIdentityQueries'
import { createTaskDeletionCollaborationParticipantInTx } from '@/modules/collaboration/infrastructure/taskDeletionParticipant'
import {
  composeNodeRunPromptOperations,
  createFileNodeRunPromptContent,
} from '@/modules/task-execution/composition/nodeRunPrompts'
import { composeStandaloneTaskDeletionEffects } from './standaloneTaskDeletionEffects'
import { Paths } from '@/platform/configuration/installationPaths'
import { eventArchivePath } from '@/platform/content/locations/eventArchive'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import {
  workflowNameExpression,
  createWorkflowExecutionQueries,
} from '@/modules/resource-catalog/infrastructure/executionResourceQueries'
import { testTasksListRealtimeTopic } from './realtimeTopics'
import { taskMembershipSubquery } from './taskMembershipFacts'
import { TASK_DEFINITION_HOSTS } from '@/modules/task-execution/domain/taskSubject'
import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { testTaskCommandContext } from './taskCommandContext'
import { composeTaskRouteOperations } from '@/modules/task-execution/composition/taskRouteOperations'
import { primeClarifyHistory } from '@/modules/collaboration/infrastructure/clarifyHistoryProjection'
import type { TaskRouteOperations } from '@/modules/task-execution/public/commands'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { ProviderHarness } from './eachProvider'
import type { StatementRecording } from './statementRecorder'

type Ev = { readonly at?: number; readonly kind: string; readonly detail?: unknown }
export interface TaskRouteReadGoldenCall {
  readonly call: string
  readonly outcome: unknown
  readonly statements: number
  readonly stream: string
  readonly events: readonly Ev[]
}
const state: {
  recording: StatementRecording | null
  events: Ev[]
  active: boolean
} = { recording: null, events: [], active: false }
const at = () => state.recording?.dispatched.length ?? -1
function plain(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value ?? null, (_k, v) =>
      typeof v === 'bigint'
        ? `${v}n`
        : v instanceof Uint8Array
          ? `bytes:${Buffer.from(v).toString('hex')}`
          : typeof v === 'function'
            ? '<fn>'
            : v instanceof Map
              ? { map: [...v.entries()] }
              : v instanceof Set
                ? { set: [...v] }
                : v,
    ),
  )
}
function ev(kind: string, detail?: unknown) {
  if (!state.active) return
  state.events.push(
    detail === undefined ? { at: at(), kind } : { at: at(), kind, detail: plain(detail) },
  )
}

/** ULIDs numbered by first appearance; the application home, wall-clock values and digests masked. */
function normalize(text: string, ulids: Map<string, string>): string {
  return text
    .split(Paths.root)
    .join('<HOME>')
    .replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, (id) => {
      if (!ulids.has(id)) ulids.set(id, `<ULID${ulids.size + 1}>`)
      return ulids.get(id)!
    })
    .replace(/\b1[789]\d{11}\b/g, '<NOW>')
    .replace(/\b[0-9a-f]{64}\b/g, '<SHA>')
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 24)
/** The multipart parser's message after the route's own prefix is Bun's wording. */
const toolchainMasked = (message: string) =>
  message.replace(/^(failed to parse multipart body: ).*$/s, '$1<BUN>')
/** A schema issue keeps its code and path; its message only when the schema wrote it (a custom issue), not zod. */
function issuesMasked(details: unknown): unknown {
  const issues = (details as { issues?: unknown } | null)?.issues
  if (!Array.isArray(issues)) return details
  return {
    ...(details as object),
    issues: issues.map((issue: { code?: unknown; path?: unknown; message?: unknown }) =>
      issue.code === 'custom'
        ? { code: issue.code, path: issue.path, message: issue.message }
        : { code: issue.code, path: issue.path },
    ),
  }
}

const actorOf = (id: string, role: 'user' | 'admin' = 'user'): Actor =>
  buildActor({
    user: { id, username: id, displayName: id, role, status: 'active' } as never,
    source: 'session',
  })
const OWNER = actorOf('u_owner')
const MEMBER = actorOf('u_member')
const OTHER = actorOf('u_other')
const ADMIN = actorOf('u_admin', 'admin')
const EMPTY = JSON.stringify({ $schema_version: 2, inputs: [], nodes: [], edges: [] })

async function seedWorld(db: PersistenceDb) {
  const { users, docVersions, lifecycleAlerts, taskCollaborators, nodeRunEvents } = tablesOf(db)
  for (const id of ['u_owner', 'u_member', 'u_other', 'u_admin'])
    await insertOne(db, users, {
      id,
      username: id,
      displayName: id,
      role: id === 'u_admin' ? 'admin' : 'user',
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
    })
  await workflowFixture(db, {
    id: 'wf1',
    name: 'workflow one',
    definition: EMPTY,
    version: 3,
  } as never)
  await workflowFixture(db, {
    id: 'wf-builtin',
    name: 'builtin flow',
    definition: EMPTY,
    version: 1,
    builtin: true,
  } as never)
  const task = async (id: string, spec: Record<string, unknown>) =>
    await taskFixture(db, {
      id,
      name: `task ${id}`,
      workflowId: 'wf1',
      workflowSnapshot: EMPTY,
      workflowVersion: 3,
      repoPath: `/repo/${id}`,
      worktreePath: `/wt/${id}`,
      baseBranch: 'main',
      branch: `agent-workflow/${id}`,
      status: 'running',
      inputs: JSON.stringify({ topic: 'x', n: 2 }),
      ownerUserId: 'u_owner',
      executionLineageId: id,
      startedAt: 1_000,
      ...spec,
    } as never)
  await task('t1', {
    startedAt: 5_000,
    scheduledTaskId: 'sched-1',
    launchOrigin: 'scheduled',
    baseCommit: 'c'.repeat(40),
  })
  await task('t2', {
    startedAt: 4_000,
    status: 'failed',
    failedNodeId: 'b',
    errorSummary: 'boom',
    errorMessage: 'boom long',
    finishedAt: 4_500,
    launchOrigin: 'api',
  })
  await task('t3', { startedAt: 3_000, parentTaskId: 't1', ownerUserId: 'u_member' })
  await task('t4', {
    startedAt: 2_000,
    status: 'canceled',
    ownerUserId: 'u_other',
    catalogVisibility: 'internal',
    finishedAt: 2_500,
  })
  await task('t5', {
    startedAt: 1_500,
    workflowId: TASK_DEFINITION_HOSTS.agent.id,
    sourceName: 'agent-x',
    status: 'done',
    ownerUserId: null,
  })
  await task('t6', { startedAt: 1_200, workflowId: 'wf-builtin', status: 'done' })
  await insertOne(db, taskCollaborators, {
    taskId: 't1',
    userId: 'u_member',
    role: 'collaborator',
    addedBy: 'u_owner',
    addedAt: 10,
  } as never)
  const run = async (id: string, taskId: string, spec: Record<string, unknown>) =>
    await nodeRunFixture(db, {
      id,
      taskId,
      iteration: 0,
      retryIndex: 0,
      startedAt: 5_100,
      finishedAt: null,
      ...spec,
    } as never)
  await run('r-a', 't1', {
    nodeId: 'a',
    status: 'done',
    finishedAt: 5_200,
    injectedMemories: JSON.stringify([{ id: 'm1', scope: 'global', title: 'mem' }]),
    commitPush: JSON.stringify({ status: 'pushed', commit: 'f'.repeat(40) }),
    promptText: 'prompt of a',
  })
  await run('r-rev1', 't1', { nodeId: 'r', status: 'awaiting_review', startedAt: 5_150 })
  await run('r-rev2', 't1', { nodeId: 'r2', status: 'done', startedAt: 5_160, reviewIteration: 1 })
  await run('r-rev3', 't1', { nodeId: 'r3', status: 'done', startedAt: 5_170 })
  await run('r-clr', 't1', { nodeId: 'clr', status: 'awaiting_human', startedAt: 5_180 })
  await run('r-fail', 't1', {
    nodeId: 'b',
    status: 'failed',
    startedAt: 5_190,
    errorMessage: 'b failed',
  })
  await run('r4-clr', 't4', { nodeId: 'clr', status: 'canceled', startedAt: 2_100 })
  await run('r2-b', 't2', {
    nodeId: 'b',
    status: 'failed',
    startedAt: 4_100,
    finishedAt: 4_200,
    failureCode: 'agent-exit-nonzero',
  })
  await nodeRunOutputFixture(db, { nodeRunId: 'r-a', portName: 'out', content: 'hello out' })
  await nodeRunOutputFixture(db, {
    nodeRunId: 'r-a',
    portName: 'old',
    content: 'stale',
    kind: 'markdown',
    active: false,
  } as never)
  const doc = async (id: string, reviewNodeRunId: string, spec: Record<string, unknown>) =>
    await insertOne(db, docVersions, {
      id,
      taskId: 't1',
      reviewNodeId: 'r',
      reviewNodeRunId,
      sourceNodeId: 'a',
      sourcePortName: 'out',
      versionIndex: 1,
      reviewIteration: 0,
      ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', `reviews/${id}.md`)),
      decision: 'pending',
      decidedBy: null,
      itemIndex: null,
      roundGeneration: null,
      createdAt: 5_300,
      decidedAt: null,
      ...spec,
    } as never)
  await doc('dv1', 'r-rev1', { versionIndex: 1, decision: 'superseded', createdAt: 5_210 })
  await doc('dv2', 'r-rev1', { versionIndex: 2, createdAt: 5_220 })
  await doc('dv3', 'r-rev2', {
    decision: 'approved',
    decidedBy: 'u_owner',
    decidedAt: 5_400,
    createdAt: 5_230,
    reviewIteration: 1,
  })
  await doc('dv4', 'r-rev3', {
    decision: 'rejected',
    decidedBy: SYSTEM_DECIDER,
    decidedAt: 5_410,
    createdAt: 5_240,
  })
  await doc('dv5', 'r-rev3', {
    versionIndex: 2,
    itemIndex: 0,
    roundGeneration: 1,
    createdAt: 5_250,
  })
  await doc('dv6', 'r-rev3', {
    versionIndex: 3,
    decision: 'iterated',
    decidedBy: 'u_member',
    itemIndex: 1,
    roundGeneration: 1,
    decidedAt: 5_420,
    createdAt: 5_260,
  })
  const QUESTIONS = JSON.stringify([
    { id: 'q1', title: 'Q?', kind: 'single', recommended: false, options: [] },
  ])
  for (const [id, taskId, runId, createdAt] of [
    ['cr1', 't1', 'r-clr', 5_500],
    ['cr4', 't4', 'r4-clr', 2_200],
  ] as const)
    await clarifyRoundFixture(db, {
      id,
      taskId,
      kind: 'self',
      askingNodeId: 'a',
      askingNodeRunId: runId,
      intermediaryNodeId: 'clr',
      intermediaryNodeRunId: runId,
      questions: QUESTIONS,
      answers: null,
      directive: null,
      status: 'awaiting_human',
      createdAt,
    } as never)
  for (const [id, taskId, resolvedAt] of [
    ['al1', 't2', null],
    ['al2', 't2', null],
    ['al3', 't1', 99],
    ['al4', 't3', null],
  ] as const)
    await insertOne(db, lifecycleAlerts, {
      id,
      taskId,
      rule: 'stuck-running',
      severity: 'warning',
      detail: '{}',
      detectedAt: 1,
      resolvedAt,
    } as never)
  let ts = 6_000
  for (const [kind, payload] of [
    ['text', 'line one'],
    ['stderr', 'err line'],
    ['text', 'line two'],
    ['tool_use', JSON.stringify({ chunk: 3 })],
    ['text', 'line three'],
  ] as const)
    await insertOne(db, nodeRunEvents, { nodeRunId: 'r-a', ts: ++ts, kind, payload } as never)
}

async function seedDiffWorld(db: PersistenceDb) {
  const task = async (id: string, spec: Record<string, unknown>) =>
    await taskFixture(db, {
      id,
      name: id,
      workflowId: 'wf1',
      workflowSnapshot: EMPTY,
      repoPath: `/repo/${id}`,
      worktreePath: `/wt/${id}`,
      baseBranch: 'main',
      branch: `agent-workflow/${id}`,
      status: 'done',
      inputs: '{}',
      executionLineageId: id,
      startedAt: 1_000,
      ...spec,
    } as never)
  await workflowFixture(db, {
    id: 'wf1',
    name: 'workflow one',
    definition: EMPTY,
    version: 1,
  } as never)
  await task('d-nobase', { baseCommit: null })
  await task('d-nogit', { baseCommit: 'b'.repeat(40) })
  await task('d-gone', { baseCommit: 'b'.repeat(40) })
  await task('d-ok', { baseCommit: 'b'.repeat(40) })
  await task('d-multi', {})
  for (const [index, mount, extra] of [
    [0, 'svc-a', { baseCommit: 'a'.repeat(40) }],
    [1, 'svc-b', { baseCommit: 'b'.repeat(40) }],
    [2, 'svc-ro', { baseCommit: 'c'.repeat(40), readonly: true }],
    [3, 'svc-nobase', { baseCommit: null }],
    [4, 'svc-gone', { baseCommit: 'd'.repeat(40) }],
  ] as const)
    await taskRepoFixture(db, {
      taskId: 'd-multi',
      repoIndex: index,
      repoPath: `/repo/${mount}`,
      branch: `b-${mount}`,
      worktreePath: `/wt/d-multi/${mount}`,
      mountPath: mount,
      ...extra,
    } as never)
  await task('d-multi-none', {})
  for (const [index, mount] of [
    [0, 'x1'],
    [1, 'x2'],
  ] as const)
    await taskRepoFixture(db, {
      taskId: 'd-multi-none',
      repoIndex: index,
      repoPath: `/repo/${mount}`,
      branch: `b-${mount}`,
      worktreePath: `/wt/d-multi-none/${mount}`,
      mountPath: mount,
      baseCommit: null,
    } as never)
}

/** The diff's scripted workspace (no git): which paths exist and which are git worktrees. */
function workspaceReads() {
  const exists = new Set([
    '/wt/d-nogit',
    '/wt/d-ok',
    '/wt/d-multi',
    '/wt/d-multi/svc-a',
    '/wt/d-multi/svc-b',
    '/wt/d-multi/svc-ro',
    '/wt/d-multi/svc-nobase',
    '/wt/d-multi-none',
    '/wt/d-multi-none/x1',
  ])
  const git = new Set(['/wt/d-ok', '/wt/d-multi/svc-a', '/wt/d-multi/svc-ro'])
  return {
    exists(path: string) {
      ev('workspace.exists', path)
      return exists.has(path)
    },
    isGitWorkTree(path: string) {
      ev('workspace.isGitWorkTree', path)
      return Promise.resolve(git.has(path))
    },
    async gitDiffSnapshot(path: string, base: string) {
      ev('workspace.gitDiffSnapshot', { path, base })
      return path.endsWith('svc-a') ? 'diff --git a/x b/x\n+added' : ''
    },
    async worktreeDiff(path: string, base: string) {
      ev('workspace.worktreeDiff', { path, base })
      return { diff: `single diff of ${path}`, truncated: false }
    },
    isolationRoot: () => '/iso',
  }
}

function spyAsync<T extends object>(name: string, target: T, methods: readonly string[]): T {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(target)) {
    const value = (target as Record<string, unknown>)[key]
    out[key] =
      typeof value === 'function' && methods.includes(key)
        ? async (...args: unknown[]) => {
            ev(
              `${name}.${key}`,
              args.map((a) =>
                typeof a === 'object' && a !== null && 'user' in a ? (a as Actor).user.id : a,
              ),
            )
            try {
              const result = await (value as (...a: unknown[]) => unknown).apply(target, args)
              ev(`${name}.${key}.result`, result)
              return result
            } catch (error) {
              ev(`${name}.${key}.error`, (error as { code?: string }).code ?? String(error))
              throw error
            }
          }
        : typeof value === 'function'
          ? (value as (...a: unknown[]) => unknown).bind(target)
          : value
  }
  return out as T
}

function operations(
  harness: ProviderHarness,
  archive: boolean,
  extra: Readonly<Record<string, unknown>> = {},
): TaskRouteOperations {
  const db = harness.db
  const history = epoch2RuntimeTestPorts(db).historyRestrictions
  const ports = o2Ports(db)
  const persistence = createTaskExecutionPersistence(db, {
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: history,
    collaborationReads: ports.collaborationReads,
    activeUsers: ports.memberAdmission.activeUsers,
    recoveryEvents: ports.recoveryEvents,
  })
  const nav = ports.collaborationReads.clarifyNav
  const prompts = composeNodeRunPromptOperations(createFileNodeRunPromptContent(Paths.runsDir))
  return composeTaskRouteOperations(
    withO2Closure({
      executionPermits: testExecutionPermits,
      taskMembership: spyAsync('membership', o2TaskMembership(db), [
        'canViewTask',
        'getTaskMembers',
        'requireTaskOperator',
        'updateTaskMembers',
        'assertCanReplaySourceTask',
      ]),
      taskDeletionCollaboration: createTaskDeletionCollaborationParticipantInTx,
      tasksList: testTasksListRealtimeTopic(),
      memorySnapshots: composeTaskMemorySnapshotPort(),
      historyRestrictions: history,
      // Not async (no extra tick): the call is recorded and the port's own promise / query handed back.
      clarifyNav: {
        ...nav,
        latestRoundStatusByRun: (taskId: string) => {
          ev('clarifyNav.latestRoundStatusByRun', taskId)
          return nav.latestRoundStatusByRun(taskId)
        },
      },
      db,
      createWorkflowExecutionQueries,
      workflowName: workflowNameExpression,
      memberTaskIds: taskMembershipSubquery,
      nodeRunPrompts: {
        ...prompts,
        read: async (row: Parameters<typeof prompts.read>[0]) => {
          ev('prompts.read', row?.promptText ?? null)
          return await prompts.read(row)
        },
      },
      effects: composeStandaloneTaskDeletionEffects(),
      workspaceReads: workspaceReads(),
      ...(archive
        ? {
            archivedEvents: {
              async read(taskId: string, nodeRunId: string, since: number, limit: number) {
                ev('archive.read', { taskId, nodeRunId, since, limit })
                return [
                  { id: 1, ts: 10, kind: 'text', payload: 'archived one' },
                  { id: 2, ts: 11, kind: 'stderr', payload: 'archived err' },
                  { id: 3, ts: 12, kind: 'text', payload: '{"bad json' },
                ]
                  .filter((row) => row.id > since)
                  .slice(0, limit)
              },
            },
          }
        : {}),
      reviewers: composeTaskReviewersPort({} as never, {} as never),
      owners: spyAsync('owners', composeOwnerIdentityQueries(db), ['loadOwnerIdentities']),
      activity: {
        isActive: (taskId: string) => {
          ev('activity.isActive', taskId)
          return false
        },
        awaitReleasedSettled: async (taskId: string) => {
          ev('activity.awaitReleasedSettled', taskId)
        },
      },
      validateHostWorkflow: async () => ({ ok: true, issues: [] }),
      canViewWorkflow: async () => true,
      readWorkflow: async () => null,
      resourceAuthorityFor: (actor: Actor) => {
        ev('resourceAuthorityFor', actor.user.id)
        return { marker: `authority:${actor.user.id}` } as never
      },
      launches: {
        launch: async (input: Record<string, unknown>) => {
          const uploads = input['uploads'] as
            | { parts: { inputKey: string; filename: string }[] }
            | undefined
          ev('launches.launch', {
            actor: (input['actor'] as Actor).user.id,
            target: input['target'],
            invoker: input['invoker'],
            resources: input['resources'],
            uploads: uploads?.parts.map((part) => [part.inputKey, part.filename]) ?? null,
            deferRepoPreparation: input['deferRepoPreparation'] ?? null,
            context: input['context'] !== undefined && input['context'] !== null,
          })
          return { id: 'launched-task' } as never
        },
      } as never,
      persistence,
      children: {
        resume: async (input: { taskId: string }) => ev('children.resume', input.taskId),
        cancel: async (input: { taskId: string; cause: unknown }) =>
          ev('children.cancel', { taskId: input.taskId, cause: input.cause }),
      } as never,
      topology: {} as never,
      resumeRuntimeFor: async () => ({}) as never,
      repositoryPreparationRetry: {} as never,
      repair: { collaborationRuntime: {} as never, clarify: {} as never, review: {} as never },
      ...extra,
    } as never),
  )
}

let calls: TaskRouteReadGoldenCall[] = []
let ulids = new Map<string, string>()
async function call(harness: ProviderHarness, name: string, run: () => Promise<unknown>) {
  state.events = []
  const recording = harness.recordStatements()
  state.recording = recording
  state.active = true
  let outcome: unknown
  try {
    outcome = { ok: hash(normalize(JSON.stringify(plain(await run())), ulids)) }
  } catch (error) {
    const e = error as Record<string, unknown>
    outcome = {
      error: {
        class: (error as Error)?.constructor?.name,
        code: e['code'] ?? null,
        category: e['category'] ?? null,
        message: normalize(toolchainMasked(String((error as Error)?.message)), ulids),
        details:
          e['details'] === undefined
            ? null
            : hash(JSON.stringify(plain(issuesMasked(e['details'])))),
      },
    }
  } finally {
    state.active = false
  }
  const dispatched = recording.dispatched.map((d) => {
    const statement = productionTaskStatement(d)
    return [statement.sql, plain(statement.values), d.failedWith ?? null]
  })
  recording.stop()
  state.recording = null
  // SQLite runs a statement when its query is awaited, so the dispatch order is the program's order. On PostgreSQL the
  // reads started together (a `Promise.all`, two concurrent list calls) continue in the order their replies arrive:
  // there the statements and the port calls are kept as multisets, the port calls without their positions (the start order of the
  // first wave is pinned by the RFC-682 guard's behaviour test on both engines).
  const ordered = harness.applicationBinding.provider === 'sqlite'
  const stream = ordered
    ? dispatched.map((statement) => JSON.stringify(statement))
    : dispatched.map((statement) => JSON.stringify(statement)).sort()
  calls.push({
    call: name,
    outcome,
    statements: dispatched.length,
    stream: hash(normalize(JSON.stringify(stream), ulids)),
    events: ordered
      ? (JSON.parse(normalize(JSON.stringify(state.events), ulids)) as Ev[])
      : (JSON.parse(normalize(JSON.stringify(state.events), ulids)) as Ev[])
          .map((event) => ({
            kind: event.kind,
            ...(event.detail === undefined ? {} : { detail: event.detail }),
          }))
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  })
}

function multipart(payload: unknown, files: [string, string][] = []): Request {
  const form = new FormData()
  form.set('payload', JSON.stringify(payload))
  for (const [key, name] of files) form.append(`files[${key}][]`, new Blob(['x']), name)
  return new Request('http://local/api/tasks', { method: 'POST', body: form })
}

type Scenario = (harness: ProviderHarness) => Promise<void>
const SCENARIOS: Record<string, Scenario> = {}
const scenario = (name: string, run: Scenario) => {
  SCENARIOS[name] = run
}
const FILTERS = [
  ['all', {}],
  ['status', { status: 'failed' }],
  ['workflow', { workflowId: 'wf1' }],
  ['repo', { repoPath: '/repo/t1' }],
  ['catalog', { catalogVisibility: 'internal' }],
  ['scheduled', { scheduledTaskId: 'sched-1' }],
  ['origin-scheduled', { origin: 'scheduled' }],
  ['origin-api', { origin: 'api' }],
  ['origin-manual', { origin: 'manual' }],
  ['top', { topLevelOnly: true }],
  ['parent', { parentTaskId: 't1' }],
  ['mine', { visibility: { actorUserId: 'u_member', scope: 'mine' } }],
  ['shared', { visibility: { actorUserId: 'u_member', scope: 'shared' } }],
  ['limit', { limit: 2 }],
  [
    'combo',
    {
      status: 'running',
      topLevelOnly: true,
      limit: 3,
      visibility: { actorUserId: 'u_owner', scope: 'mine' },
    },
  ],
] as const

scenario('L01 list summaries', async (h) => {
  await seedWorld(h.db)
  const ops = operations(h, false)
  for (const [label, filters] of FILTERS) await call(h, label, () => ops.list(filters as never))
})
scenario('L02 list items', async (h) => {
  await seedWorld(h.db)
  const ops = operations(h, false)
  for (const [label, filters] of FILTERS)
    await call(h, label, () => ops.listItems(filters as never))
})
scenario('L03 single-flight merge', async (h) => {
  await seedWorld(h.db)
  const ops = operations(h, false)
  await call(h, 'same key', async () => {
    const [a, b] = await Promise.all([
      ops.list({ status: 'running' }),
      ops.list({ status: 'running' }),
    ])
    return { same: a === b, a }
  })
  await call(h, 'same key, other order and an undefined field', async () => {
    const [a, b] = await Promise.all([
      ops.list({ status: 'running', limit: 5 }),
      ops.list({ limit: 5, status: 'running', workflowId: undefined } as never),
    ])
    return { same: a === b, a }
  })
  await call(h, 'different keys', async () => {
    const [a, b] = await Promise.all([
      ops.list({ status: 'running' }),
      ops.list({ status: 'failed' }),
    ])
    return { same: a === b, a, b }
  })
  await call(h, 'origins differ', async () => {
    const [a, b] = await Promise.all([
      ops.list({ origin: 'scheduled' }),
      ops.list({ origin: 'api' }),
    ])
    return { same: a === b, a, b }
  })
  await call(h, 'items are not merged', async () => {
    const [a, b] = await Promise.all([ops.listItems({}), ops.listItems({})])
    return { same: a === b }
  })
  await call(h, 'settled flights are not reused', async () => {
    const a = await ops.list({ status: 'running' })
    const b = await ops.list({ status: 'running' })
    return { same: a === b }
  })
})
scenario('D01 detail', async (h) => {
  await seedWorld(h.db)
  const ops = operations(h, false)
  for (const id of ['t1', 't2', 't3', 't4', 't5', 'missing']) await call(h, id, () => ops.get(id))
})
scenario('A01 access gates and the member panel', async (h) => {
  await seedWorld(h.db)
  const ops = operations(h, false)
  for (const [label, actor] of [
    ['owner', OWNER],
    ['member', MEMBER],
    ['other', OTHER],
    ['admin', ADMIN],
  ] as const) {
    for (const id of ['t1', 't4', 'missing']) {
      await call(h, `assertVisible ${label} ${id}`, () => ops.assertVisible(actor, id))
      await call(h, `requireOperator ${label} ${id}`, () => ops.requireOperator(actor, id))
      await call(h, `getMembers ${label} ${id}`, () => ops.getMembers(actor, id))
    }
    await call(h, `assertReplayVisible ${label}`, () => ops.assertReplayVisible(actor, 't4'))
  }
  await call(h, 'replaceMembers other', () =>
    ops.replaceMembers(OTHER, 't1', { collaborators: [] } as never),
  )
  await call(h, 'replaceMembers missing', () =>
    ops.replaceMembers(OWNER, 'missing', { collaborators: [] } as never),
  )
})
scenario('N01 node runs', async (h) => {
  await seedWorld(h.db)
  const ops = operations(h, false)
  for (const id of ['t1', 't2', 't4', 't5', 'missing']) await call(h, id, () => ops.nodeRuns(id))
})
for (const archive of [false, true])
  scenario(
    archive ? 'E02 events and stdout with an archive reader' : 'E01 events and stdout',
    async (h) => {
      await seedWorld(h.db)
      const ops = operations(h, archive)
      await call(h, 'events default', () => ops.events('t1', 'r-a', {}))
      await call(h, 'events since', () => ops.events('t1', 'r-a', { since: 2 }))
      await call(h, 'events limit', () => ops.events('t1', 'r-a', { limit: 2 }))
      await call(h, 'events limit clamp', () => ops.events('t1', 'r-a', { since: 0, limit: 5000 }))
      await call(h, 'events wrong task', () => ops.events('t2', 'r-a', {}))
      await call(h, 'events missing run', () => ops.events('t1', 'nope', {}))
      await call(h, 'stdout', () => ops.stdout('t1', 'r-a'))
      await call(h, 'stdout wrong task', () => ops.stdout('t2', 'r-a'))
      await call(h, 'stdout empty', () => ops.stdout('t1', 'r-rev1'))
      if (archive) return
      // A dependency object that carries an archive directory (the read adapter's tests' knob): the route reads the
      // archive where HEAD did (`Paths.logsDir`, empty here), never from it (RFC-682 implementation gate N3).
      const logsDir = mkdtempSync(join(tmpdir(), 'rfc682-logs-'))
      try {
        const file = eventArchivePath(logsDir, 't1', 'r-a')
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(
          file,
          `${JSON.stringify({ id: 1, ts: 10, kind: 'text', payload: 'stray' })}\n`,
        )
        const stray = operations(h, false, { logsDir })
        await call(h, 'events with a stray archive directory', () => stray.events('t1', 'r-a', {}))
        await call(h, 'stdout with a stray archive directory', () => stray.stdout('t1', 'r-a'))
      } finally {
        rmSync(logsDir, { recursive: true, force: true })
      }
    },
  )
scenario('F01 diff', async (h) => {
  await seedDiffWorld(h.db)
  const ops = operations(h, false)
  await call(h, 'detail of a multi-repository task', () => ops.get('d-multi'))
  for (const id of ['d-nobase', 'd-nogit', 'd-gone', 'd-ok', 'd-multi', 'd-multi-none', 'missing'])
    await call(h, id, () => ops.diff(id))
})
scenario('M01 multipart launch', async (h) => {
  await seedWorld(h.db)
  const ops = operations(h, false)
  const ctx = testTaskCommandContext()
  const ok = { workflowId: 'wf1', name: 'n', inputs: {} }
  await call(h, 'ok', () =>
    ops.launchMultipart(multipart({ ...ok, scratch: true }, [['doc', 'a.txt']]), OWNER, ctx),
  )
  await call(h, 'no space source', () =>
    ops.launchMultipart(multipart(ok, [['doc', 'a.txt']]), OWNER, ctx),
  )
  await call(h, 'assignments', () =>
    ops.launchMultipart(multipart({ ...ok, assignments: {} }), OWNER, ctx),
  )
  await call(h, 'assignments and a retired key', () =>
    ops.launchMultipart(multipart({ ...ok, assignments: {}, repoPath: '/x' }), OWNER, ctx),
  )
  await call(h, 'git identity', () =>
    ops.launchMultipart(multipart({ ...ok, gitUserName: 'x' }), OWNER, ctx),
  )
  await call(h, 'path retired', () =>
    ops.launchMultipart(multipart({ ...ok, repoPath: '/x' }), OWNER, ctx),
  )
  await call(h, 'invalid', () => ops.launchMultipart(multipart({ nope: 1 }), OWNER, ctx))
  for (const [label, actor, source] of [
    ['source visible', MEMBER, 't1'],
    ['source hidden', MEMBER, 't4'],
    ['source read-all', ADMIN, 't4'],
    ['source missing', OWNER, 'missing'],
  ] as const)
    await call(h, label, () =>
      ops.launchMultipart(multipart({ ...ok, sourceTaskId: source }), actor, ctx),
    )
  await call(h, 'form error', () =>
    ops.launchMultipart(
      new Request('http://local/api/tasks', { method: 'POST', body: 'x' }),
      OWNER,
      ctx,
    ),
  )
  await call(h, 'json launch', () => ops.launchWorkflow(OWNER, ok as never, ctx))
})
scenario('W01 factory wiring', async (h) => {
  await seedWorld(h.db)
  const ops = operations(h, false)
  await call(h, 'cancel', () => ops.cancel('t3', null))
  await call(h, 'cancel missing', () => ops.cancel('missing', null))
  await call(h, 'resume', () => ops.resume({ actor: OWNER, taskId: 't3', context: null }))
  await call(h, 'resume missing', () =>
    ops.resume({ actor: OWNER, taskId: 'missing', context: null }),
  )
  await call(h, 'manual gate missing', () => ops.assertManualExecutionAllowed(OWNER, 'missing'))
  await call(h, 'manual gate builtin', () => ops.assertManualExecutionAllowed(OWNER, 't6'))
  await call(h, 'repair options missing alert', () =>
    ops.repairOptions({ taskId: 't1', alertId: 'nope' } as never),
  )
  await call(h, 'delete', () => ops.delete('t5', testTaskCommandContext()))
  await call(h, 'delete missing', () => ops.delete('missing', testTaskCommandContext()))
})

export const TASK_ROUTE_READ_GOLDEN_SCENARIOS: readonly string[] = Object.keys(SCENARIOS)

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
export async function recordTaskRouteReadGolden(
  harness: ProviderHarness,
  name: string,
): Promise<readonly TaskRouteReadGoldenCall[]> {
  calls = []
  ulids = new Map()
  await freezePlannerStatistics(harness)
  // The daemon primes the clarify history index once before it serves (`bootstrap/daemonApplication.ts`,
  // `initializeClarifyHistory`), so no route call ever runs its lineage read. The index is cached per database handle for
  // the life of the process: without this priming, the first call of a scenario to read clarify navigation ran that read
  // only when no earlier file of the same process had (a fresh process recorded it, a shared nightly PostgreSQL batch did
  // not — `N01`'s first call, 18 statements against 17). Priming here, unrecorded, records what the daemon does in any
  // process.
  await primeClarifyHistory(harness.db)
  await SCENARIOS[name]!(harness)
  return calls
}
