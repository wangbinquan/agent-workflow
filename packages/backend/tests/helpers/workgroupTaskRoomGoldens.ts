// RFC-678 (RFC-294 S17 batch 12, entry G) — the workgroup task room's HEAD goldens: one world, the room's seven commands and
// three queries over it, and what each call did, recorded the same way at HEAD d661055b (before the room moved from
// resource-catalog into task-execution) and on the moved room. The caller hands in the composition, so this helper names
// neither location; `tests/fixtures/rfc678-workgroup-task-room-goldens.json` holds what HEAD recorded on both engines.
//
// Per call it keeps:
//   · the receipt or the error (class, code, category, message, details);
//   · every side event in order — frames, the room's fact changes, task-execution's after-commit fact changes, drives,
//     resumability checks and the collaborator calls — each stamped with the number of room statements dispatched before
//     it (`at`), so a frame published inside the transaction or a drive moved ahead of the frames shows;
//   · the identities of the committed events the call appended (operation ref, event group id, ordinal, correlation ref
//     and — RFC-722 — causation ref);
//   · the task status transitions;
//   · a SHA-256 of the room's statement stream: the statements that name one of the room's four tables, the agent / grant
//     read of the visibility check, and the transaction framing (SQL text and bound values, in order);
//   · a SHA-256 of the before / after difference of the room's four tables.
// Task-execution's own statements (continuation, events, intents) are left to their owners' guards: the goldens freeze
// the room, not the participant behind it. ULIDs (the continuation intents' ids) and wall-clock times are replaced by
// placeholders in order of appearance; the room's clock and id source are deterministic.
//
// Row order the room does not choose is recorded order-free (HEAD behaviour, unchanged by RFC-678): the pending queries'
// active tasks and a roster change's assignments come back in the order the database's plan returns them (no ORDER BY;
// PostgreSQL's plan switches between an index and a sequential scan), so those steps keep their items sorted and no
// statement hash, and every run of consecutive `wg.assignment.updated` / `node.status` frames is kept sorted by its id
// (the order of the runs against the other events is kept).
import { createHash } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { buildNonEmptyTablesProbeSql, GOLDEN_NON_EMPTY_PROBE_CHUNK_SIZE } from './goldenDbSnapshot'
import { productionTaskStatement } from './productionTaskGolden'
import { persistenceSchema } from '@/bootstrap/persistenceSchema'
import type { DirectAuthenticatedAuthority } from '@/modules/identity-access/public/participants'
import { mintNodeRun } from '@/modules/task-execution/infrastructure/singleNodeRunMint'
import { attachTaskFactChanges } from '@/modules/task-execution/infrastructure/taskFactChanges'
import type { ProcessFactChangeSink } from '@/platform/contracts/processFactChanges'
import { ConflictError, DomainError } from '@/platform/errors/domainErrors'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import { insertClarifyRoundRaw } from '../clarify-fixtures'
import { buildActor } from './auth/actor'
import type { ProviderHarness } from './eachProvider'
import { casGateStatus, setDwStateTx, setPauseReason } from './legacyWorkgroupState'
import {
  nodeRunFixture,
  patchAgentFixture,
  patchTaskFixture,
  taskFixture,
  workflowFixture,
} from './model'
import { createAgent } from './model/resourceWrites'
import { withTargetMintIdentity } from './rfc395Mint'

export const ROOM_GOLDEN_CLOCK = 1_600_000_000_000
const T = ROOM_GOLDEN_CLOCK

/**
 * RFC-722: the command context every golden call runs with (the room's routes create one per request). Fixed ids, so
 * the recorded identities are deterministic: RFC-722 moved the room events' correlation ref from the per-call event
 * group id to this correlation id and set their causation ref to this operation id (`rfc678` maps HEAD's fixture).
 */
export const ROOM_GOLDEN_COMMAND_CONTEXT = Object.freeze({
  operation: Object.freeze({
    authority: Object.freeze({}),
    operationId: 'rfc722-golden-operation',
    correlationId: 'rfc722-golden-correlation',
    causationId: 'rfc722-golden-cause',
    now: 0,
  }),
  transport: 'http' as const,
})

/** What the room's composition takes besides its participant factories and the two resource-catalog parts. */
export interface RoomGoldenDependencies {
  readonly db: PersistenceDb
  readonly activeUsers: { findActiveUserIds(ids: readonly string[]): Promise<ReadonlySet<string>> }
  readonly dynamicWorkflow: {
    validateGenerated(authority: never, input: never): Promise<never>
    create(authority: never, input: never): Promise<{ id: string; name: string }>
  }
  readonly continuation: {
    assertResumable(taskId: string, verb: string): Promise<void>
    canResume(taskId: string): Promise<boolean>
    driveAfterCommit(continuation: { taskId: string; intentId: string }): Promise<void>
  }
  readonly broadcast: (taskId: string, event: never) => void
  readonly processFactChanges: ProcessFactChangeSink
  readonly now: () => number
  readonly id: () => string
  readonly systemUserId: string
}

type Call = (authority: never, input: never) => Promise<unknown>
/** RFC-722: a room command also takes its route's command context. */
type CommandCall = (authority: never, input: never, context: never) => Promise<unknown>
export interface RoomUnderTest {
  readonly commands: Readonly<
    Record<
      | 'postMessage'
      | 'deliverAssignment'
      | 'confirmGate'
      | 'confirmDynamicWorkflow'
      | 'saveDynamicWorkflow'
      | 'updateConfig'
      | 'cancelAssignment',
      CommandCall
    >
  >
  readonly queries: Readonly<Record<'pendingCount' | 'pending' | 'room', Call>>
}
export type RoomComposer = (dependencies: RoomGoldenDependencies) => RoomUnderTest

/** One recorded call, as the fixture holds it. */
export interface RoomGoldenRecord {
  readonly label: string
  readonly result: unknown
  readonly events: unknown[]
  readonly identities: unknown[]
  readonly taskStatus: unknown[]
  readonly roomStatements: string | null
  readonly roomRows: string
}

// ---------------------------------------------------------------------------------------------------------------------
// normalisation

const ROOM_TABLES = [
  'workgroup_task_state',
  'workgroup_assignments',
  'workgroup_messages',
  'workgroup_member_cursors',
] as const
const ROOM_SQL =
  /"(?:workgroup_task_state|workgroup_assignments|workgroup_messages|workgroup_member_cursors|agents|resource_grants)"/
const FRAMING = /^\s*(?:begin|commit|rollback|savepoint|release|set transaction)\b/i
const ULID = /[0-9A-HJKMNP-TV-Z]{26}/g
const WALL = /(?<![0-9])(1[7-9][0-9]{11})(?![0-9])/g

function stringify(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'bigint'
      ? `${item}n`
      : item instanceof Uint8Array
        ? `bytes:${Buffer.from(item).toString('hex')}`
        : item,
  )
}

/** ULIDs → `<U#>` by first appearance, wall-clock epoch ms → `<wall>` (a bare number becomes a string). */
export function normaliseRoomGolden(value: unknown): unknown {
  const ulids = new Map<string, string>()
  return JSON.parse(
    stringify(value)
      .replace(ULID, (match) => {
        if (!ulids.has(match)) ulids.set(match, `<U${ulids.size + 1}>`)
        return ulids.get(match)!
      })
      .replace(/(?<=[:,[])(1[7-9][0-9]{11})(?=[,\]}])/g, '"<wall>"')
      .replace(WALL, '<wall>'),
  ) as unknown
}

const sha = (value: unknown): string => createHash('sha256').update(stringify(value)).digest('hex')

export function isRoomStatement(sql: string): boolean {
  return ROOM_SQL.test(sql) || FRAMING.test(sql)
}

interface RawSqliteClient {
  query(statement: string): { all(): unknown[]; get(): unknown }
}

interface RawPgExecute {
  execute(query: ReturnType<typeof sql.raw>): Promise<Iterable<unknown>>
}

const roomSnapshotSqliteCache = new WeakMap<
  object,
  { readonly totalChanges: number; readonly snapshot: Map<string, string[]> }
>()

async function nonEmptyRoomTableSet(
  db: PersistenceDb,
  tableIds: readonly string[],
): Promise<ReadonlySet<string> | null> {
  const maybeClient = (db as unknown as { $client?: RawSqliteClient }).$client
  const isSqlite = typeof maybeClient?.query === 'function'
  const rawPg = db as unknown as Partial<RawPgExecute>
  if (!isSqlite && typeof rawPg.execute !== 'function') return null
  const present = new Set<string>()
  for (let start = 0; start < tableIds.length; start += GOLDEN_NON_EMPTY_PROBE_CHUNK_SIZE) {
    const chunk = tableIds.slice(start, start + GOLDEN_NON_EMPTY_PROBE_CHUNK_SIZE)
    const probeSql = buildNonEmptyTablesProbeSql(chunk)
    const rows = isSqlite
      ? (maybeClient.query(probeSql).all() as { name: string }[])
      : ([...(await rawPg.execute!(sql.raw(probeSql)))] as { name: string }[])
    for (const row of rows) present.add(row.name)
  }
  return present
}

async function snapshot(db: PersistenceDb): Promise<Map<string, string[]>> {
  // RFC-705 T2c: Reuse `total_changes()` + batched `UNION ALL EXISTS` empty-table probing while
  // keeping Drizzle `db.select().from(handle)` for every non-empty table so every camelCase JS
  // column value and committed `roomRows` SHA-256 golden hash stays byte-for-byte identical.
  const maybeClient = (db as unknown as { $client?: RawSqliteClient }).$client
  const isSqlite = typeof maybeClient?.query === 'function'
  let sqliteTotalChanges = -1
  if (isSqlite) {
    const row = maybeClient.query('SELECT total_changes() AS n').get() as { n: number } | null
    sqliteTotalChanges = Number(row?.n ?? -1)
    const cached = roomSnapshotSqliteCache.get(maybeClient)
    if (cached && cached.totalChanges === sqliteTotalChanges) return cached.snapshot
  }

  const handles = tablesOf(db) as unknown as Record<string, unknown>
  const activeTables = persistenceSchema.tables.filter(
    (table) => handles[table.schemaSymbol] !== undefined,
  )
  const nonEmpty = await nonEmptyRoomTableSet(
    db,
    activeTables.map((table) => table.id),
  )
  const out = new Map<string, string[]>()
  for (const table of activeTables) {
    if (nonEmpty !== null && !nonEmpty.has(table.id)) {
      out.set(table.id, [])
      continue
    }
    const handle = handles[table.schemaSymbol]
    const rows = (await db.select().from(handle as never)) as unknown[]
    out.set(table.id, rows.map(stringify))
  }
  if (isSqlite && sqliteTotalChanges >= 0) {
    roomSnapshotSqliteCache.set(maybeClient, { totalChanges: sqliteTotalChanges, snapshot: out })
  }
  return out
}

function difference(before: Map<string, string[]>, after: Map<string, string[]>) {
  const masked = (row: string) => row.replace(ULID, '<U>').replace(WALL, '<W>')
  const diff: Record<string, { removed: unknown[]; added: unknown[] }> = {}
  for (const [table, rows] of after) {
    const prior = [...(before.get(table) ?? [])]
    const added: string[] = []
    for (const row of rows) {
      const at = prior.indexOf(row)
      if (at >= 0) prior.splice(at, 1)
      else added.push(row)
    }
    if (added.length === 0 && prior.length === 0) continue
    const order = (a: string, b: string) => masked(a).localeCompare(masked(b))
    diff[table] = {
      removed: prior.sort(order).map((row) => JSON.parse(row) as unknown),
      added: added.sort(order).map((row) => JSON.parse(row) as unknown),
    }
  }
  return diff
}

function errorOf(error: unknown): unknown {
  if (error instanceof DomainError)
    return {
      error: error.constructor.name,
      code: error.code,
      category: error.category,
      message: error.message,
      details: error.details ?? null,
    }
  return { error: 'raw', message: error instanceof Error ? error.message : String(error) }
}

// ---------------------------------------------------------------------------------------------------------------------
// the world

export const ROOM_GOLDEN_USERS = {
  owner: 'u-owner',
  h1: 'u-h1',
  h2: 'u-h2',
  inactive: 'u-inactive',
  admin: 'u-admin',
  guest: 'u-guest',
  stranger: 'u-stranger',
  agentOwner: 'u-agentowner',
} as const
const U = ROOM_GOLDEN_USERS
const ROLE: Record<string, 'user' | 'admin' | 'guest'> = { [U.admin]: 'admin', [U.guest]: 'guest' }

function authorityOf(id: string): DirectAuthenticatedAuthority {
  const actor = buildActor({
    source: 'session',
    user: { id, username: id, displayName: id, role: ROLE[id] ?? 'user', status: 'active' },
  })
  return Object.freeze({ ...actor, userId: id }) as unknown as DirectAuthenticatedAuthority
}

const member = (
  id: string,
  type: 'agent' | 'human',
  displayName: string,
  ref: string,
  agentName: string | null = null,
) => ({
  id,
  memberType: type,
  agentName: type === 'agent' ? agentName : null,
  agentId: type === 'agent' ? ref : null,
  userId: type === 'human' ? ref : null,
  displayName,
  roleDesc: '',
})

const LW_CONFIG = {
  workgroupId: 'wg-678',
  workgroupName: 'squad',
  mode: 'leader_worker',
  leaderMemberId: 'm-lead',
  switches: { shareOutputs: true, directMessages: false, blackboard: false },
  maxRounds: 10,
  completionGate: true,
  instructions: '',
  goal: 'g',
  members: [
    member('m-lead', 'agent', 'lead', 'ag-lead', 'lead'),
    member('m-coder', 'agent', 'coder', 'ag-coder', 'coder'),
    member('m-h1', 'human', 'alice', U.h1),
  ],
}
const FC_CONFIG = {
  ...LW_CONFIG,
  mode: 'free_collab',
  leaderMemberId: null,
  completionGate: false,
  members: [
    member('m-a1', 'agent', 'worker', 'ag-coder', 'coder'),
    member('m-a2', 'agent', 'helper', 'ag-lead', 'lead'),
    member('m-h1', 'human', 'alice', U.h1),
  ],
}
const DW_CONFIG = {
  ...LW_CONFIG,
  mode: 'dynamic_workflow',
  leaderMemberId: null,
  completionGate: false,
  members: [member('m-p1', 'agent', 'planner', 'ag-lead', 'lead')],
}
const DW_HUMAN_CONFIG = {
  ...DW_CONFIG,
  members: [...DW_CONFIG.members, member('m-h9', 'human', 'bob', U.h2)],
}
const GENERATED = {
  $schema_version: 4,
  inputs: [],
  nodes: [
    { id: 'p1', kind: 'agent-single', agentName: 'lead', agentId: 'ag-lead', promptTemplate: 'x' },
  ],
  edges: [],
}

/** Users, agents (public / granted / hidden / own), nine tasks in every room shape, cards, messages, host runs, parks. */
export async function seedRoomGoldenWorld(db: PersistenceDb): Promise<void> {
  const { users, taskCollaborators, resourceGrants, workgroupAssignments, workgroupMessages } =
    tablesOf(db)
  for (const id of Object.values(U))
    await insertOne(db, users, {
      id,
      username: id,
      displayName: id,
      role: ROLE[id] ?? 'user',
      createdAt: T,
      updatedAt: T,
    })
  const agent = async (
    id: string,
    name: string,
    owner: string,
    visibility: 'public' | 'private',
  ) => {
    await createAgent(
      db,
      {
        name,
        description: '',
        outputs: ['result'],
        syncOutputsOnIterate: true,
        permission: {},
        skills: [],
        dependsOn: [],
        mcp: [],
        plugins: [],
        frontmatterExtra: {},
        bodyMd: 'room golden agent',
      },
      { id, ownerUserId: owner },
    )
    if (visibility === 'public') await patchAgentFixture(db, { id }, { visibility: 'public' })
  }
  await agent('ag-lead', 'lead', U.agentOwner, 'public')
  await agent('ag-coder', 'coder', U.agentOwner, 'public')
  await agent('ag-pub', 'pub', U.agentOwner, 'public')
  await agent('ag-granted', 'granted', U.agentOwner, 'private')
  await agent('ag-hidden', 'hidden', U.agentOwner, 'private')
  await agent('ag-mine', 'mine', U.owner, 'private')
  await insertOne(db, resourceGrants, {
    resourceType: 'agent',
    resourceId: 'ag-granted',
    userId: U.owner,
    addedBy: U.agentOwner,
    addedAt: T,
    level: 'read',
  })

  const task = async (id: string, config: unknown, status: string) => {
    await workflowFixture(db, { id: `wf-${id}`, name: `wf-${id}`, definition: '{}', builtin: true })
    await taskFixture(db, {
      id,
      name: id,
      workflowId: `wf-${id}`,
      workflowSnapshot: '{"$schema_version":1,"inputs":[],"nodes":[],"edges":[]}',
      repoPath: '/tmp/rfc678-never',
      worktreePath: '/tmp/rfc678-never-wt',
      baseBranch: 'main',
      branch: `agent-workflow/${id}`,
      status: status as never,
      inputs: '{}',
      startedAt: T,
      ownerUserId: U.owner,
      ...(config === null
        ? {}
        : { workgroupId: 'wg-678', workgroupConfigJson: JSON.stringify(config) }),
    })
    await insertOne(db, taskCollaborators, {
      taskId: id,
      userId: U.owner,
      role: 'owner',
      addedBy: U.owner,
      addedAt: T,
    })
  }
  await task('task-lw-run', LW_CONFIG, 'running')
  await task('task-lw-park', LW_CONFIG, 'awaiting_human')
  await task('task-fc-park', FC_CONFIG, 'awaiting_human')
  await task('task-fc-run', FC_CONFIG, 'running')
  await task('task-gate', LW_CONFIG, 'awaiting_review')
  await task('task-dw', DW_CONFIG, 'awaiting_review')
  await task('task-dw-9', DW_CONFIG, 'awaiting_review')
  await task('task-done', LW_CONFIG, 'done')
  await task('task-plain', null, 'running')
  // A gate left awaiting confirmation on a task that is running again (not pending), and a dynamic workflow with a human
  // member (removing that human dismisses nothing: the dismissal skips dynamic workflows).
  await task('task-gate-stale', LW_CONFIG, 'running')
  await task('task-dw-human', DW_HUMAN_CONFIG, 'awaiting_review')
  for (const [taskId, userId] of [
    ['task-lw-run', U.h1],
    ['task-fc-park', U.h1],
    ['task-gate', U.h1],
    ['task-lw-run', U.guest],
  ] as const)
    await insertOne(db, taskCollaborators, {
      taskId,
      userId,
      role: 'collaborator',
      addedBy: U.owner,
      addedAt: T,
    })

  const hostRun = (
    id: string,
    taskId: string,
    nodeId: string,
    status: string,
    extra: Record<string, unknown> = {},
  ) =>
    nodeRunFixture(db, {
      id,
      taskId,
      nodeId,
      status,
      retryIndex: 0,
      iteration: 0,
      reviewIteration: 0,
      startedAt: T + 1,
      ...extra,
    } as never)
  // Leader rounds 1 and 2 (the leader_worker tasks' message round is 2), the gate's two open holders, a running member
  // run on the free-collab task and the two dynamic-workflow holders.
  for (const taskId of ['task-lw-run', 'task-lw-park', 'task-gate'])
    for (const round of [1, 2])
      await hostRun(`run-${taskId}-lead-${round}`, taskId, '__wg_leader__', 'done', {
        finishedAt: T + 2,
        wgRound: round,
      })
  for (const n of [1, 2])
    await hostRun(`run-task-gate-holder-${n}`, 'task-gate', '__wg_leader__', 'awaiting_review', {
      rerunCause: 'wg-gate',
    })
  await hostRun('run-task-fc-run-member', 'task-fc-run', '__wg_member__', 'running', {
    shardKey: 'asg-fcr-run',
    rerunCause: 'wg-assignment',
    agentOverrideId: 'ag-coder',
  })
  for (const taskId of ['task-dw', 'task-dw-9'])
    await hostRun(`run-${taskId}-holder`, taskId, '__dw_orchestrator__', 'awaiting_review', {
      rerunCause: 'dw-gate',
    })

  await casGateStatus(db, 'task-gate', { from: ['idle'], to: 'declared', summary: 'all done' })
  await casGateStatus(db, 'task-gate', { from: ['declared'], to: 'awaiting_confirmation' })
  await casGateStatus(db, 'task-gate-stale', { from: ['idle'], to: 'declared', summary: 'stale' })
  await casGateStatus(db, 'task-gate-stale', { from: ['declared'], to: 'awaiting_confirmation' })
  await setPauseReason(db, 'task-lw-park', 'waiting for alice')
  await setDwStateTx(db, 'task-dw', {
    phase: 'awaiting_confirm',
    generateAttempts: 1,
    rejectRounds: 0,
    rejectionComment: 'older',
    generatedDef: GENERATED,
  })
  await setDwStateTx(db, 'task-dw-9', {
    phase: 'awaiting_confirm',
    generateAttempts: 0,
    rejectRounds: 9,
    generatedDef: GENERATED,
  })

  const card = (
    taskId: string,
    id: string,
    assignee: string,
    status: string,
    extra: Record<string, unknown> = {},
  ) =>
    insertOne(db, workgroupAssignments, {
      id,
      taskId,
      round: 1,
      source: 'leader',
      assigneeMemberId: assignee,
      title: `card ${id}`,
      briefMd: `brief ${id}`,
      status: status as never,
      createdAt: T,
      updatedAt: T,
      ...extra,
    })
  await card('task-lw-run', 'asg-lw-h1-disp', 'm-h1', 'dispatched')
  await card('task-lw-run', 'asg-lw-coder-open', 'm-coder', 'open')
  await card('task-lw-run', 'asg-lw-coder-disp', 'm-coder', 'dispatched')
  await card('task-lw-run', 'asg-lw-h1-done', 'm-h1', 'done')
  await card('task-lw-park', 'asg-lwp-h1-disp', 'm-h1', 'dispatched')
  await card('task-lw-park', 'asg-lwp-coder-ah', 'm-coder', 'awaiting_human')
  await card('task-fc-park', 'asg-fc-h1-disp', 'm-h1', 'dispatched')
  await card('task-fc-park', 'asg-fc-h1-ah', 'm-h1', 'awaiting_human')
  await card('task-fc-park', 'asg-fc-a1-ah', 'm-a1', 'awaiting_human', { nodeRunId: 'x-run' })
  await card('task-fc-park', 'asg-fc-a2-ah', 'm-a2', 'awaiting_human')
  await card('task-fc-run', 'asg-fcr-run', 'm-a1', 'running', {
    nodeRunId: 'run-task-fc-run-member',
  })
  await card('task-fc-run', 'asg-fcr-h1-disp', 'm-h1', 'dispatched')

  const message = (taskId: string, id: string, kind: string, extra: Record<string, unknown> = {}) =>
    insertOne(db, workgroupMessages, {
      id,
      taskId,
      round: 1,
      authorKind: 'system',
      kind: kind as never,
      bodyMd: `seeded ${id}`,
      mentionsJson: '[]',
      createdAt: T,
      ...extra,
    })
  await message('task-lw-run', 'msg-0001', 'chat')
  await message('task-lw-run', 'msg-0002', 'dispatch', {
    authorKind: 'member',
    authorMemberId: 'm-lead',
    mentionsJson: '["m-h1","m-coder"]',
    assignmentId: 'asg-lw-h1-disp',
  })
  await message('task-fc-park', 'msg-0101', 'chat')
  await message('task-lw-run', 'msg-0003', 'system', {
    templateKey: 'assignmentCanceledByMember',
    templateParamsJson: JSON.stringify({ title: 'old' }),
  })

  // Parks (the RFC-181 / RFC-669 / RFC-677 fixture shape): two member parks on the free-collab task (an assignment shard and
  // a message shard), one on the parked leader_worker task.
  const park = async (taskId: string, roundId: string, shard: string) => {
    const runId = await mintNodeRun(
      db,
      withTargetMintIdentity({
        role: 'synthetic',
        syntheticKind: 'workgroup-host',
        taskId,
        nodeId: '__wg_clarify__',
        status: 'awaiting_human',
        cause: 'clarify-park',
        overrides: { identity: { shardKey: shard, startedAt: T } },
      }),
    )
    await insertClarifyRoundRaw(db, {
      id: roundId,
      taskId,
      kind: 'self',
      askingNodeId: '__wg_member__',
      askingNodeRunId: runId,
      askingShardKey: shard,
      intermediaryNodeId: '__wg_clarify__',
      intermediaryNodeRunId: runId,
      loopIter: 0,
      iteration: 0,
      questions: JSON.stringify([{ id: 'q1', question: 'which?' }]),
      status: 'awaiting_human',
      createdAt: T,
    })
  }
  await park('task-fc-park', 'round-fc-1', 'asg-fc-a1-ah')
  await park('task-fc-park', 'round-fc-2', 'msg:m-a2:msg-0101')
  await park('task-lw-park', 'round-lw-1', 'asg-lwp-coder-ah')
}

// ---------------------------------------------------------------------------------------------------------------------
// the recorder

export interface RoomGoldenContext {
  readonly room: RoomUnderTest
  readonly db: PersistenceDb
  /** The test doubles' behaviour, switchable between calls. */
  readonly behaviours: {
    resumable: (taskId: string, verb: string) => Promise<void>
    validate: (input: { readonly definition: unknown }) => Promise<unknown>
  }
  run(
    label: string,
    call: () => Promise<unknown>,
    options?: { readonly settleMs?: number; readonly unordered?: boolean },
  ): Promise<void>
}

export interface RoomGoldenScenario {
  readonly name: string
  readonly prepare?: (db: PersistenceDb) => Promise<void>
  readonly calls: (context: RoomGoldenContext) => Promise<void>
}

const body = (value: unknown) =>
  Object.freeze({ kind: 'json-body' as const, body: JSON.stringify(value) })
const A = {
  owner: authorityOf(U.owner),
  h1: authorityOf(U.h1),
  admin: authorityOf(U.admin),
  guest: authorityOf(U.guest),
  stranger: authorityOf(U.stranger),
}
const command =
  (context: RoomGoldenContext, name: keyof RoomUnderTest['commands']) =>
  (authority: DirectAuthenticatedAuthority, input: unknown) =>
    context.room.commands[name](
      authority as never,
      input as never,
      ROOM_GOLDEN_COMMAND_CONTEXT as never,
    )

export const ROOM_GOLDEN_SCENARIOS: readonly RoomGoldenScenario[] = [
  {
    name: 'postMessage',
    async calls(context) {
      const post = command(context, 'postMessage')
      const run = context.run
      await run('mentions, running leader_worker', () =>
        post(A.owner, {
          taskId: 'task-lw-run',
          submission: body({ body: '@coder please and @alice too; @coder again @ghost\nsecond' }),
        }),
      )
      await run('chat', () =>
        post(A.owner, { taskId: 'task-lw-run', submission: body({ body: 'plain note' }) }),
      )
      await run('long first line', () =>
        post(A.h1, {
          taskId: 'task-lw-run',
          submission: body({ body: `@lead ${'x'.repeat(200)}` }),
        }),
      )
      await run('parked leader_worker → continuation', () =>
        post(A.owner, { taskId: 'task-lw-park', submission: body({ body: '@alice over to you' }) }),
      )
      await run('parked free_collab → continuation, round 0', () =>
        post(A.owner, { taskId: 'task-fc-park', submission: body({ body: 'hello @worker' }) }),
      )
      await run('terminal', () =>
        post(A.owner, { taskId: 'task-done', submission: body({ body: 'x' }) }),
      )
      await run('empty body', () =>
        post(A.owner, { taskId: 'task-lw-run', submission: body({ body: '   ' }) }),
      )
      await run('malformed json', () =>
        post(A.owner, { taskId: 'task-lw-run', submission: { kind: 'json-body', body: '{x' } }),
      )
      await run('stranger', () =>
        post(A.stranger, { taskId: 'task-lw-run', submission: body({ body: 'x' }) }),
      )
      await run('not a workgroup task', () =>
        post(A.owner, { taskId: 'task-plain', submission: body({ body: 'x' }) }),
      )
      await run('admin', () =>
        post(A.admin, { taskId: 'task-fc-run', submission: body({ body: 'admin note' }) }),
      )
    },
  },
  {
    name: 'deliverAssignment',
    async calls(context) {
      const deliver = command(context, 'deliverAssignment')
      const run = context.run
      const at = (taskId: string, assignmentId: string, value: unknown) => ({
        taskId,
        assignmentId,
        submission: body(value),
      })
      await run('body, running', () =>
        deliver(A.h1, at('task-lw-run', 'asg-lw-h1-disp', { body: 'here it is' })),
      )
      await run('again → conflict', () =>
        deliver(A.h1, at('task-lw-run', 'asg-lw-h1-disp', { body: 'twice' })),
      )
      await run('summary + detail, parked → continuation', () =>
        deliver(A.owner, at('task-lw-park', 'asg-lwp-h1-disp', { summary: 'sum', detail: 'det' })),
      )
      await run('agent card', () =>
        deliver(A.owner, at('task-lw-run', 'asg-lw-coder-disp', { body: 'x' })),
      )
      await run('missing card', () =>
        deliver(A.owner, at('task-lw-run', 'asg-none', { body: 'x' })),
      )
      await run("another task's card", () =>
        deliver(A.owner, at('task-lw-run', 'asg-fc-h1-ah', { body: 'x' })),
      )
      await run('invalid', () => deliver(A.owner, at('task-lw-run', 'asg-lw-h1-disp', {})))
    },
  },
  {
    name: 'confirmGate',
    async calls(context) {
      const confirm = command(context, 'confirmGate')
      const run = context.run
      const at = (taskId: string, value: unknown) => ({ taskId, submission: body(value) })
      await run('invalid', () => confirm(A.owner, at('task-gate', { decision: 'maybe' })))
      await run('reject without comment', () =>
        confirm(A.owner, at('task-gate', { decision: 'reject' })),
      )
      await run('not open', () => confirm(A.owner, at('task-lw-run', { decision: 'approve' })))
      context.behaviours.resumable = async () => {
        throw new ConflictError('task-worktree-gone', 'gone (golden double)')
      }
      await run('not resumable → rollback', () =>
        confirm(A.owner, at('task-gate', { decision: 'approve' })),
      )
      context.behaviours.resumable = async () => {}
      await run('approve, two holders', () =>
        confirm(A.owner, at('task-gate', { decision: 'approve' })),
      )
      await run('approve again → not open', () =>
        confirm(A.owner, at('task-gate', { decision: 'approve' })),
      )
    },
  },
  {
    name: 'confirmGateReject',
    async calls(context) {
      await context.run('reject with comment', () =>
        command(context, 'confirmGate')(A.h1, {
          taskId: 'task-gate',
          submission: body({ decision: 'reject', comment: 'redo the tests' }),
        }),
      )
    },
  },
  {
    name: 'confirmDynamicWorkflow',
    async calls(context) {
      const confirm = command(context, 'confirmDynamicWorkflow')
      const run = context.run
      const at = (taskId: string, value: unknown) => ({ taskId, submission: body(value) })
      await run('invalid', () => confirm(A.owner, at('task-dw', { decision: 'nah' })))
      await run('not a dynamic workflow', () =>
        confirm(A.owner, at('task-gate', { decision: 'approve' })),
      )
      context.behaviours.validate = async () => {
        throw new ConflictError('dw-generated-def-stale', 'stale (golden double)', { issues: [] })
      }
      await run('approve, stale', () => confirm(A.owner, at('task-dw', { decision: 'approve' })))
      context.behaviours.validate = async (input) => input.definition
      context.behaviours.resumable = async () => {
        throw new ConflictError('task-worktree-gone', 'gone (golden double)')
      }
      await run('approve, not resumable', () =>
        confirm(A.owner, at('task-dw', { decision: 'approve' })),
      )
      await run('reject, not resumable', () =>
        confirm(A.owner, at('task-dw', { decision: 'reject', comment: 'again' })),
      )
      await run('reject exhausted (no resumability check)', () =>
        confirm(A.owner, at('task-dw-9', { decision: 'reject', comment: 'tenth' })),
      )
      context.behaviours.resumable = async () => {}
      await run('reject → regenerate', () =>
        confirm(A.owner, at('task-dw', { decision: 'reject', comment: 'more steps' })),
      )
    },
  },
  {
    name: 'confirmDynamicWorkflowApprove',
    async calls(context) {
      const confirm = command(context, 'confirmDynamicWorkflow')
      const approve = { taskId: 'task-dw', submission: body({ decision: 'approve' }) }
      await context.run('approve', () => confirm(A.owner, approve))
      await context.run('approve again → not open', () => confirm(A.owner, approve))
    },
  },
  {
    name: 'saveDynamicWorkflow',
    async calls(context) {
      const save = command(context, 'saveDynamicWorkflow')
      const run = context.run
      const at = (taskId: string, value: unknown) => ({ taskId, submission: body(value) })
      await run('save', () => save(A.owner, at('task-dw', { name: 'saved-wf', description: 'd' })))
      await run('save, no description', () =>
        save(A.owner, at('task-dw-9', { name: 'saved-wf-2' })),
      )
      await run('invalid name', () => save(A.owner, at('task-dw', { name: '' })))
      await run('not a dynamic workflow', () => save(A.owner, at('task-lw-run', { name: 'x-wf' })))
    },
  },
  {
    name: 'updateConfig',
    async calls(context) {
      const update = command(context, 'updateConfig')
      const run = context.run
      const at = (taskId: string, value: unknown) => ({ taskId, submission: body(value) })
      const agents = (...rows: Array<[string, string]>) =>
        rows.map(([agentId, displayName]) => ({ memberType: 'agent', agentId, displayName }))
      await run('terminal', () => update(A.owner, at('task-done', { maxRounds: 3 })))
      await run('invalid', () => update(A.owner, at('task-lw-run', { maxRounds: -1 })))
      await run('empty', () => update(A.owner, at('task-lw-run', {})))
      await run('hidden + missing → hidden first', () =>
        update(
          A.owner,
          at('task-lw-run', {
            addMembers: agents(['ag-missing', 'm1'], ['ag-hidden', 'm2'], ['ag-pub', 'm3']),
          }),
        ),
      )
      await run('missing only', () =>
        update(
          A.owner,
          at('task-lw-run', { addMembers: agents(['ag-missing', 'm1'], ['ag-missing-2', 'm2']) }),
        ),
      )
      await run('guest: a private agent granted to someone else is hidden', () =>
        update(A.guest, at('task-lw-run', { addMembers: agents(['ag-granted', 'g1']) })),
      )
      await run('guest: a public agent', () =>
        update(A.guest, at('task-lw-run', { addMembers: agents(['ag-lead', 'lead2']) })),
      )
      await run('leader immutable', () =>
        update(A.owner, at('task-lw-run', { removeMemberIds: ['m-lead'] })),
      )
      await run('duplicate name', () =>
        update(A.owner, at('task-lw-run', { addMembers: agents(['ag-pub', 'coder']) })),
      )
      await run('system user', () =>
        update(
          A.owner,
          at('task-lw-run', {
            addMembers: [{ memberType: 'human', userId: 'system', displayName: 'sys' }],
          }),
        ),
      )
      await run('inactive human', () =>
        update(
          A.owner,
          at('task-lw-run', {
            addMembers: [{ memberType: 'human', userId: U.inactive, displayName: 'zed' }],
          }),
        ),
      )
      await run('agents (public, granted, own, repeated) + humans + every switch', () =>
        update(
          A.owner,
          at('task-lw-run', {
            switches: { shareOutputs: false, directMessages: true, blackboard: true },
            maxRounds: 7,
            completionGate: false,
            clarifyBudget: 3,
            fanOut: true,
            outputContract: 'markdown',
            addMembers: [
              { memberType: 'agent', agentId: 'ag-pub', displayName: 'pubby', roleDesc: 'r1' },
              { memberType: 'agent', agentId: 'ag-granted', displayName: 'granty' },
              { memberType: 'agent', agentId: 'ag-mine', displayName: 'miney' },
              { memberType: 'agent', agentId: 'ag-pub', displayName: 'pubby2' },
              { memberType: 'human', userId: U.h2, displayName: 'bob' },
              { memberType: 'human', userId: U.owner, displayName: 'me' },
            ],
          }),
        ),
      )
      await run('free_collab: a member with a running card', () =>
        update(A.owner, at('task-fc-run', { removeMemberIds: ['m-a1'] })),
      )
      await run('free_collab: no agent left', () =>
        update(A.owner, at('task-fc-run', { removeMemberIds: ['m-a1', 'm-a2'] })),
      )
      await run(
        'leader_worker: remove coder → cards canceled',
        () => update(A.owner, at('task-lw-run', { removeMemberIds: ['m-coder'] })),
        { unordered: true },
      )
      await run('free_collab: a human without messages (no cursor)', () =>
        update(
          A.owner,
          at('task-fc-run', {
            addMembers: [{ memberType: 'human', userId: U.h2, displayName: 'bob' }],
          }),
        ),
      )
      await run('admin: a hidden agent', () =>
        update(A.admin, at('task-fc-run', { addMembers: agents(['ag-hidden', 'hid']) })),
      )
      await run('stranger', () => update(A.stranger, at('task-lw-run', { maxRounds: 2 })))
    },
  },
  {
    name: 'updateConfigDismissalFreeCollab',
    async calls(context) {
      await context.run(
        'free_collab: remove the last human (cards open, parks dismissed, continuation, kicks)',
        () =>
          command(context, 'updateConfig')(A.owner, {
            taskId: 'task-fc-park',
            submission: body({ removeMemberIds: ['m-h1'] }),
          }),
        { settleMs: 2_800, unordered: true },
      )
    },
  },
  {
    name: 'updateConfigDismissalLateKick',
    async prepare(db) {
      await patchTaskFixture(db, { id: 'task-lw-park' }, { status: 'running' })
    },
    async calls(context) {
      await context.run(
        'leader_worker: remove the last human while running; the park lands after; the late kick continues',
        async () => {
          const receipt = await command(context, 'updateConfig')(A.owner, {
            taskId: 'task-lw-park',
            submission: body({ removeMemberIds: ['m-h1'] }),
          })
          await patchTaskFixture(context.db, { id: 'task-lw-park' }, { status: 'awaiting_human' })
          return receipt
        },
        { settleMs: 2_800 },
      )
    },
  },
  {
    name: 'updateConfigDynamicWorkflowHuman',
    async calls(context) {
      await context.run(
        'dynamic_workflow: remove the last human (no dismissal, no kick)',
        () =>
          command(context, 'updateConfig')(A.owner, {
            taskId: 'task-dw-human',
            submission: body({ removeMemberIds: ['m-h9'] }),
          }),
        { settleMs: 2_800 },
      )
    },
  },
  {
    name: 'cancelAssignment',
    async calls(context) {
      const cancel = command(context, 'cancelAssignment')
      const run = context.run
      await run('open', () =>
        cancel(A.owner, { taskId: 'task-lw-run', assignmentId: 'asg-lw-coder-open' }),
      )
      await run('dispatched', () =>
        cancel(A.h1, { taskId: 'task-lw-run', assignmentId: 'asg-lw-coder-disp' }),
      )
      await run('done → not cancelable', () =>
        cancel(A.owner, { taskId: 'task-lw-run', assignmentId: 'asg-lw-h1-done' }),
      )
      await run('running → not cancelable', () =>
        cancel(A.owner, { taskId: 'task-fc-run', assignmentId: 'asg-fcr-run' }),
      )
      await run('missing', () =>
        cancel(A.owner, { taskId: 'task-lw-run', assignmentId: 'asg-none' }),
      )
      await run('stranger', () =>
        cancel(A.stranger, { taskId: 'task-lw-run', assignmentId: 'asg-lw-h1-disp' }),
      )
    },
  },
  {
    name: 'queries',
    async calls(context) {
      const { pendingCount, pending, room } = context.room.queries
      for (const [who, authority] of Object.entries(A)) {
        await context.run(
          `pendingCount ${who}`,
          () => pendingCount(authority as never, undefined as never),
          {
            unordered: true,
          },
        )
        await context.run(`pending ${who}`, () => pending(authority as never, undefined as never), {
          unordered: true,
        })
      }
      for (const taskId of [
        'task-lw-run',
        'task-lw-park',
        'task-fc-park',
        'task-gate',
        'task-dw',
        'task-done',
        'task-plain',
      ])
        await context.run(`room ${taskId}`, () => room(A.owner as never, { taskId } as never))
      await context.run('room, stranger', () =>
        room(A.stranger as never, { taskId: 'task-lw-run' } as never),
      )
    },
  },
]

/** Consecutive frames of the same kind (assignment or node status) sorted by their id; everything else in place. */
function framesInRunOrder(events: Array<{ kind: string; payload: unknown }>): unknown[] {
  const keyOf = (event: { kind: string; payload: unknown }): string | null => {
    if (event.kind !== 'frame') return null
    const frame = (event.payload as { event: Record<string, unknown> }).event
    if (frame.type === 'wg.assignment.updated') return `a:${String(frame.assignmentId)}`
    if (frame.type === 'node.status') return `n:${String(frame.nodeRunId)}`
    return null
  }
  const out = [...events]
  for (let start = 0; start < out.length; ) {
    const kind = keyOf(out[start]!)?.slice(0, 2)
    let end = start + 1
    while (kind !== undefined && end < out.length && keyOf(out[end]!)?.slice(0, 2) === kind) end++
    if (kind !== undefined && end - start > 1) {
      const run = out.slice(start, end).sort((a, b) => keyOf(a)!.localeCompare(keyOf(b)!))
      out.splice(start, end - start, ...run)
    }
    start = end
  }
  return out
}

/** Pending documents are order-free on PostgreSQL: their items sorted by task. */
function orderFree(result: unknown): unknown {
  const ok = (result as { ok?: { kind?: string; body?: string } }).ok
  if (ok?.kind !== 'json-document' || ok.body === undefined) return result
  const parsed = JSON.parse(ok.body) as { items?: Array<{ taskId: string }> }
  if (parsed.items === undefined) return result
  return {
    ok: {
      ...ok,
      body: JSON.stringify({
        ...parsed,
        items: [...parsed.items].sort((a, b) => a.taskId.localeCompare(b.taskId)),
      }),
    },
  }
}

/** A room projection is kept as the SHA-256 and length of its normalised body (the short documents stay readable). */
function compactDocument(result: unknown): unknown {
  const ok = (result as { ok?: { kind?: string; body?: string } }).ok
  if (ok?.kind !== 'json-document' || ok.body === undefined || ok.body.length <= 400) return result
  return { ok: { kind: ok.kind, bodySha256: sha(ok.body), bodyLength: ok.body.length } }
}

/** Seeds the world, composes the room with recording doubles and runs one scenario; returns its records. */
export async function recordRoomGolden(
  harness: ProviderHarness,
  compose: RoomComposer,
  scenario: RoomGoldenScenario,
): Promise<RoomGoldenRecord[]> {
  await seedRoomGoldenWorld(harness.db)
  await scenario.prepare?.(harness.db)
  let tick = 0
  let sequence = 0
  let recording: ReturnType<ProviderHarness['recordStatements']> | null = null
  const events: unknown[] = []
  const at = () =>
    recording?.dispatched.filter((statement) => isRoomStatement(statement.sql)).length ?? -1
  const push = (kind: string, payload: unknown) => events.push({ at: at(), kind, payload })
  const behaviours: RoomGoldenContext['behaviours'] = {
    resumable: async () => {},
    validate: async (input) => input.definition,
  }
  const room = compose({
    db: harness.db,
    activeUsers: {
      async findActiveUserIds(ids) {
        push('activeUsers', [...ids])
        return new Set(ids.filter((id) => id !== U.inactive))
      },
    },
    dynamicWorkflow: {
      async validateGenerated(authority: unknown, input: unknown) {
        push('dw.validate', { authority: (authority as { userId: string }).userId, input })
        return (await behaviours.validate(input as { definition: unknown })) as never
      },
      async create(authority: unknown, input: unknown) {
        push('dw.create', { authority: (authority as { userId: string }).userId, input })
        return { id: 'wf-created', name: (input as { name: string }).name }
      },
    } as RoomGoldenDependencies['dynamicWorkflow'],
    continuation: {
      async assertResumable(taskId, verb) {
        push('assertResumable', { taskId, verb })
        await behaviours.resumable(taskId, verb)
      },
      // Asked since 2026-12-23 before a room change wakes a stopped task. HEAD's goldens know no such question, so it is
      // not an event here: that they still hold says a task that can run is woken exactly as before
      // (`rfc187-room-change-on-unrunnable-task.test.ts` has the tasks that cannot).
      async canResume() {
        return true
      },
      async driveAfterCommit(continuation) {
        push('drive', continuation)
      },
    },
    broadcast(taskId, event) {
      push('frame', { taskId, event })
    },
    processFactChanges: {
      changed(change: unknown) {
        push('facts', change)
      },
    } as ProcessFactChangeSink,
    now: () => T + ++tick,
    id: () => `rid-${String(++sequence).padStart(4, '0')}`,
    systemUserId: 'system',
  })
  const detach = attachTaskFactChanges(harness.db, {
    changed(change: unknown) {
      push('te-facts', change)
    },
  } as ProcessFactChangeSink)
  const records: RoomGoldenRecord[] = []
  const context: RoomGoldenContext = {
    room,
    db: harness.db,
    behaviours,
    async run(label, call, options = {}) {
      const before = await snapshot(harness.db)
      events.length = 0
      recording = harness.recordStatements()
      let result: unknown
      try {
        const value = await call()
        result = { ok: value === undefined ? '<void>' : value }
      } catch (error) {
        result = errorOf(error)
      }
      if (options.settleMs !== undefined) await Bun.sleep(options.settleMs)
      const statements = recording.dispatched
        .filter((statement) => isRoomStatement(statement.sql))
        .map((statement) => ({
          ...productionTaskStatement(statement),
          ...(statement.failedWith === undefined ? {} : { failedWith: statement.failedWith }),
        }))
      recording.stop()
      recording = null
      const diff = difference(before, await snapshot(harness.db))
      const normalised = normaliseRoomGolden({
        result: options.unordered === true ? orderFree(result) : result,
        events: framesInRunOrder(events as Array<{ kind: string; payload: unknown }>),
        statements,
        identities: (diff.committed_events?.added ?? []).map((row) => {
          const event = row as Record<string, unknown>
          return {
            operationRef: event.operationRef,
            eventGroupId: event.eventGroupId,
            eventGroupOrdinal: event.eventGroupOrdinal,
            correlationRef: event.correlationRef,
            causationRef: event.causationRef,
            eventType: event.eventType,
          }
        }),
        taskStatus: (diff.tasks?.added ?? []).map((row) => {
          const task = row as Record<string, unknown>
          return { id: task.id, status: task.status }
        }),
        roomRows: Object.fromEntries(ROOM_TABLES.map((table) => [table, diff[table] ?? null])),
      }) as {
        result: unknown
        events: unknown[]
        statements: unknown[]
        identities: unknown[]
        taskStatus: unknown[]
        roomRows: unknown
      }
      records.push({
        label,
        result: compactDocument(normalised.result),
        events: normalised.events,
        identities: normalised.identities,
        taskStatus: normalised.taskStatus,
        roomStatements: options.unordered === true ? null : sha(normalised.statements),
        roomRows: sha(normalised.roomRows),
      })
    },
  }
  try {
    await scenario.calls(context)
  } finally {
    detach()
  }
  return records
}
