// RFC-658 (RFC-294 S17 batch 5) — the launches check their members with identity-access and write the member rows through collaboration.
//
// Behaviour on both providers: the owner implementations do what the removed statements did (inlined below as the oracle) — same
// rows, same SQL, same statement count, the system user active, disabled / invited / missing users excluded, member rows inside
// the caller's transaction, the room's insert skipping rows already present; the stuck-task snapshot's member check gives the
// same verdicts; and, end to end through the fusion launch, a system-owned launch passes, inactive members are refused before
// the transaction and the member rows land with the task. Source: every new dependency is required, and each consumer binds the
// ports to the handle it held (the launches' transaction; fusion and recovery the root handle — `WIRING`, with a control).
// That task execution references neither table is rfc317-table-ownership's rule.
import { blindClauses, brokenPlaces, type PlacedLock } from '../../shared/tests/helpers/sourceLock'
import { wsRef } from './helpers/workspaceRefs'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { and, eq, inArray } from 'drizzle-orm'
import { ulid } from 'ulid'
import { SYSTEM_USER_ID } from '@agent-workflow/shared'
import { createActiveUserReads } from '@/modules/identity-access/infrastructure/activeUserReads'
import { createTaskMembershipSeedParticipantInTx } from '@/modules/collaboration/infrastructure/taskMembershipSeedParticipant'
import type { createRootTaskAdmission } from '@/modules/task-execution/infrastructure/rootTaskAdmission'
import type {
  ChildExecutionLaunchBinding,
  FusionEngineTaskBinding,
} from '@/modules/task-execution/infrastructure/taskLaunchStore'
import { createFusionEngineTaskOperations } from './helpers/childFusionLaunch'
import { createWorkflowExecutionQueries } from './helpers/executionResourceQueries'
import type { TaskExecutionRuntimeParticipantsInput } from '@/modules/task-execution/composition/taskExecutionRuntimeParticipants'
import type { createTaskRecoveryAdministration } from '@/modules/task-execution/infrastructure/taskRecoveryAdministration'
import type { createWorkgroupTaskRoomTaskParticipantInTx } from '@/modules/task-execution/infrastructure/workgroupTaskRoomTaskParticipant'
import type { composeWorkgroupTaskRoomTaskParticipantFactory } from '@/modules/task-execution/composition/workgroupTaskRoomTask'
import type {
  createRootTaskLaunchKernelPorts,
  createRootTaskLaunchPorts,
} from '@/modules/task-execution/composition/taskRouteLaunch'
import type { TaskExecutionProviderRuntimeDependencies } from '@/modules/task-execution/composition/providerRuntime'
import {
  createTaskExecutionPersistence,
  type TaskExecutionPersistenceDependencies,
} from '@/modules/task-execution/composition/taskExecutionPersistence'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { databaseSessionFor } from '@/platform/persistence/databaseTransaction'
import { first } from '@/platform/persistence/queryHelpers'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { insertOne } from '@/platform/persistence/singleInsert'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { describeEachProvider } from './helpers/eachProvider'
import { o2Ports } from './helpers/o2Closure'
import { taskFixture, workflowFixture } from './helpers/model'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')
const SRC = 'packages/backend/src/'
const MODULES = `${SRC}modules/`
const TE = 'task-execution/infrastructure/'
const read = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), 'utf8')

// Compile-time: every new dependency is required (an optional one would let a construction site compile without it and
// fail — or, for the room, silently skip its members — only at run time).
type RequiredKey<T, K extends keyof T> =
  Pick<T, K> extends Required<Pick<T, K>> ? 'required' : 'optional'
type RequiredArgument<
  Args extends readonly unknown[],
  Prefix extends readonly unknown[],
> = Prefix extends Args ? 'optional' : 'required'
type AdmissionInput = Parameters<typeof createRootTaskAdmission>[0]
type KernelPortsInput = Parameters<typeof createRootTaskLaunchKernelPorts>[0]
type LaunchPortsInput = Parameters<typeof createRootTaskLaunchPorts>[0]
type RoomFactoryInput = Parameters<typeof composeWorkgroupTaskRoomTaskParticipantFactory>[0]
type RoomArgs = Parameters<typeof createWorkgroupTaskRoomTaskParticipantInTx>
type AdministrationArgs = Parameters<typeof createTaskRecoveryAdministration>

const WIRING = {
  // bootstrap binds the owners’ factories once and hands them to both roots
  crossContextClosure: {
    at: `${SRC}bootstrap/crossContextClosure.ts`,
    says: [
      /memberAdmission: Object\.freeze\(\{\n\s*activeUsers: createActiveUserReads,\n\s*seedMembers: createTaskMembershipSeedParticipantInTx,\n\s*\}\),\n/,
    ],
  },
  taskExecution: {
    at: `${SRC}bootstrap/daemonModules/taskExecution.ts`,
    says: [
      /collaborationReads: closure\.collaborationReads,\n\s*activeUsers: closure\.memberAdmission\.activeUsers,\n\s*terminalWorkspacePrune: input\.terminalWorkspacePrune,/,
      /\n\s*memberAdmission: closure\.memberAdmission,\n\s*db,\n/,
    ],
  },
  maintenanceWorkerGraph: {
    at: `${SRC}bootstrap/maintenanceWorkerGraph.ts`,
    says: [
      /collaborationReads: closure\.collaborationReads,\n\s*activeUsers: closure\.memberAdmission\.activeUsers,\n/,
    ],
  },
  // the provider runtime hands the record to the four launch-side consumers
  providerRuntime: {
    at: `${MODULES}task-execution/composition/providerRuntime.ts`,
    says: [
      /childLaunchWorkgroup: dependencies\.routeLaunch\.workgroup,\n\s*memberAdmission: dependencies\.memberAdmission,\n/,
      // RFC-676: the replay visibility also takes Collaboration's member task ids subquery.
      /createRootTaskLaunchPorts\(\{\n\s*db,\n\s*configPath,\n\s*workspaceUploads,\n\s*inputFiles,\n\s*memberAdmission: dependencies\.memberAdmission,\n\s*memberTaskIds: dependencies\.memberTaskIds,\n\s*\}\)/,
      /\.\.\.dependencies\.fusion,\n\s*memberAdmission: dependencies\.memberAdmission,\n\s*coordinator: dependencies\.coordinatorFactory\.session,/,
      // RFC-676: the room's visibility checks also take Collaboration's member task ids subquery.
      /composeWorkgroupTaskRoomTaskParticipantFactory\(\{\n\s*collaboration: dependencies\.workgroupTaskRoom\.collaboration,\n\s*seedMembers: dependencies\.memberAdmission\.seedMembers,\n\s*memberTaskIds: dependencies\.memberTaskIds,\n\s*\}\)/,
    ],
  },
  taskExecutionRuntimeParticipants: {
    at: `${MODULES}task-execution/composition/taskExecutionRuntimeParticipants.ts`,
    says: [
      /workgroup: input\.childLaunchWorkgroup,\n\s*memberAdmission: input\.memberAdmission,\n\s*\}\)/,
    ],
  },
  taskRouteLaunch: {
    at: `${MODULES}task-execution/composition/taskRouteLaunch.ts`,
    says: [
      'admission: createRootTaskAdmission({ db: input.db, memberAdmission: input.memberAdmission }),',
    ],
  },
  workgroupTaskRoomTask: {
    at: `${MODULES}task-execution/composition/workgroupTaskRoomTask.ts`,
    says: [
      /input\.collaboration\.inTransaction\(transaction\),\n\s*input\.seedMembers\(transaction\),\n/,
    ],
  },
  // RFC-665: system operations' recovery event rows follow the record as the fourth argument.
  taskExecutionPersistence: {
    at: `${MODULES}task-execution/composition/taskExecutionPersistence.ts`,
    says: [
      /createTaskRecoveryAdministration\(\s*db,\s*runtimeLifecycle,\s*\{\n\s*recovery: dependencies\.collaborationReads\.recovery,\n\s*isRecoveryDeferred: \(taskId\) => recovery\.isRecoveryDeferred\(taskId\),\n\s*members: dependencies\.collaborationReads\.members,\n\s*activeUsers: dependencies\.activeUsers,\n\s*\},\s*dependencies\.recoveryEvents,\s*\)/,
    ],
  },
  // each consumer binds the ports to the handle it held before
  // Root admission and child mint: the check and the rows inside the serializable launch transaction.
  rootTaskAdmission: {
    at: `${MODULES}${TE}rootTaskAdmission.ts`,
    says: [
      'const activeIds = new Set(await activeUsers(db).activeUserIds(userIds))',
      /withSerializableTaskExecution\(dependencies\.db, async \(tx\) => \{[\s\S]*?activeTaskMembers\(\s*tx,\s*dependencies\.memberAdmission\.activeUsers,\s*\{[\s\S]*?await dependencies\.memberAdmission\.seedMembers\(tx\)\.seed\(\n\s*activeMembers\.map\([\s\S]*?\n\s*await insertOne\(tx, taskExecutionIntents, \{/,
    ],
  },
  // RFC-695: the child and fusion launches are application use cases; the store binds the ports to the handles —
  // the launch session on the mint transaction, the fusion's reads on the root handle.
  taskLaunchStoreCreateTaskLaunchSession: {
    at: `${MODULES}${TE}taskLaunchStore.ts`,
    within: [
      'export function createTaskLaunchSession(',
      'export function createTaskLaunchTransactions(',
    ],
    says: [
      'return bindings.memberAdmission.activeUsers(tx).activeUserIds(userIds)',
      'return bindings.memberAdmission.seedMembers(tx).seed(rows)',
    ],
  },
  taskLaunchStore: {
    at: `${MODULES}${TE}taskLaunchStore.ts`,
    says: [
      'withSerializableTaskExecution(db, async (tx) => body(createTaskLaunchSession(tx, bindings)))',
    ],
  },
  taskLaunchStoreCreateFusionLaunchReads: {
    at: `${MODULES}${TE}taskLaunchStore.ts`,
    within: [
      'export function createFusionLaunchReads(',
      'export interface ChildExecutionLaunchBinding',
    ],
    says: ['return bindings.memberAdmission.activeUsers(db).activeUserIds(userIds)'],
    never: ['seedMembers'],
  },
  childTaskLaunch: {
    at: `${MODULES}task-execution/application/launch/childTaskLaunch.ts`,
    says: [
      'const active = new Set(await session.activeUserIds(requested))',
      /const members = await activeCollaborators\(session, parent\.ownerUserId, prepared\.collaborators\)/,
      /const ownerUserId = parent\.ownerUserId\n\s*await session\.seedMembers\(\n\s*members\.map\(/,
    ],
  },
  // Fusion: the check on the root handle before the transaction, the rows inside it.
  fusionEngineTasks: {
    at: `${MODULES}task-execution/application/launch/fusionEngineTasks.ts`,
    says: [
      'const activeIds = new Set(await reads.activeUserIds(userIds))',
      /const memberIds = await validateCollaborators\(dependencies\.reads, command\)\n[\s\S]*?dependencies\.transactions\.serializable\(async \(session\) => \{[\s\S]*?await session\.seedMembers\(\n\s*memberIds\.map/,
    ],
  },
  // The room: the insert that skips rows already present, in the room's transaction.
  workgroupTaskRoomTaskParticipant: {
    at: `${MODULES}${TE}workgroupTaskRoomTaskParticipant.ts`,
    says: [
      /if \(input\.newCollaborators\.length > 0\) \{\n\s*await membership\.addCollaborators\(/,
    ],
  },
  // Recovery: member rows from collaboration, then the status read on the recovery's handle.
  taskRecoveryOperations: {
    at: `${MODULES}${TE}taskRecoveryOperations.ts`,
    says: [
      'const collaborators = await reads.members.taskMembers(taskId)',
      'return !(await reads.activeUsers(db).hasActiveUser(memberIds))',
    ],
  },
} satisfies Record<string, PlacedLock>

describe('RFC-658 — the owners are bound into every consumer', () => {
  test('every new dependency is required', () => {
    expect([
      ((): RequiredKey<AdmissionInput, 'memberAdmission'> => 'required')(),
      ((): RequiredKey<KernelPortsInput, 'memberAdmission'> => 'required')(),
      ((): RequiredKey<LaunchPortsInput, 'memberAdmission'> => 'required')(),
      ((): RequiredKey<ChildExecutionLaunchBinding, 'memberAdmission'> => 'required')(),
      ((): RequiredKey<FusionEngineTaskBinding, 'memberAdmission'> => 'required')(),
      ((): RequiredKey<RoomFactoryInput, 'seedMembers'> => 'required')(),
      ((): RequiredKey<TaskExecutionRuntimeParticipantsInput, 'memberAdmission'> => 'required')(),
      ((): RequiredKey<TaskExecutionProviderRuntimeDependencies, 'memberAdmission'> =>
        'required')(),
      ((): RequiredKey<TaskExecutionPersistenceDependencies, 'activeUsers'> => 'required')(),
      ((): RequiredArgument<RoomArgs, [RoomArgs[0], RoomArgs[1]]> => 'required')(),
      ((): RequiredArgument<AdministrationArgs, [AdministrationArgs[0], AdministrationArgs[1]]> =>
        'required')(),
    ]).toEqual(Array.from({ length: 11 }, () => 'required'))
  })

  test('each consumer binds the ports to the handle it held before', () => {
    expect(brokenPlaces(read, WIRING)).toEqual([])
  })

  test('negative control: every clause of the table reports a text that breaks it', () => {
    expect(blindClauses(WIRING)).toEqual([])
  })
})

const NOW = 1_700_000_000_000

async function seedUser(
  db: PersistenceDb,
  id: string,
  status: 'active' | 'disabled' | 'invited',
): Promise<void> {
  const { users } = tablesOf(db)
  await insertOne(db, users, {
    id,
    username: id,
    displayName: `Name of ${id}`,
    role: 'user',
    status,
    createdAt: NOW,
    updatedAt: NOW,
  })
}

async function seedTask(
  db: PersistenceDb,
  ownerUserId: string | null,
  status: 'running' | 'awaiting_review' = 'running',
) {
  const id = `t_${ulid()}`
  await taskFixture(db, {
    id,
    workflowId: 'workflow',
    workflowSnapshot: '{}',
    repoPath: '/repo',
    worktreePath: `/worktree/${id}`,
    baseBranch: 'main',
    branch: id,
    status,
    inputs: '{}',
    startedAt: 1,
    ownerUserId,
  })
  return id
}

async function memberRows(db: PersistenceDb, taskId: string) {
  const { taskCollaborators } = tablesOf(db)
  const rows = await db
    .select({
      userId: taskCollaborators.userId,
      role: taskCollaborators.role,
      addedBy: taskCollaborators.addedBy,
      addedAt: taskCollaborators.addedAt,
    })
    .from(taskCollaborators)
    .where(eq(taskCollaborators.taskId, taskId))
  return [...rows].sort((a, b) => `${a.userId}|${a.role}`.localeCompare(`${b.userId}|${b.role}`))
}

describeEachProvider('RFC-658 — the owner ports do what the removed statements did', (harness) => {
  // The removed statements (rootTaskAdmission.ts, childExecutionLaunchOperations.ts, fusionEngineTaskOperations.ts and
  // taskRecoveryOperations.ts at fedfd230e — the child and fusion launches are RFC-695's taskLaunchStore.ts since), verbatim.
  const removedActiveIds = async (db: PersistenceDb, ids: string[]) => {
    const { users } = tablesOf(db)
    const rows = await db
      .select({ id: users.id })
      .from(users)
      .where(and(inArray(users.id, ids), eq(users.status, 'active')))
    return rows.map((row) => row.id)
  }
  const removedHasActive = async (db: PersistenceDb, ids: string[]) => {
    const { users } = tablesOf(db)
    const active = await first(
      db
        .select({ id: users.id })
        .from(users)
        .where(and(inArray(users.id, ids), eq(users.status, 'active')))
        .limit(1),
    )
    return active !== undefined
  }

  test('active users: same ids, same SQL, one statement; the system user counts, disabled / invited / missing do not', async () => {
    const db = harness.db
    await seedUser(db, 'u-active-a', 'active')
    await seedUser(db, 'u-active-b', 'active')
    await seedUser(db, 'u-disabled', 'disabled')
    await seedUser(db, 'u-invited', 'invited')
    const ids = ['u-active-b', 'u-disabled', 'u-invited', 'u-missing', SYSTEM_USER_ID, 'u-active-a']
    const run = async (body: () => Promise<unknown>) => {
      const recording = harness.recordStatements()
      try {
        const value = await body()
        return {
          value,
          sql: recording.selects().map((statement) => statement.sql),
          statements: recording.statements.length,
        }
      } finally {
        recording.stop()
      }
    }
    const owner = await run(() => createActiveUserReads(db).activeUserIds(ids))
    const removed = await run(() => removedActiveIds(db, ids))
    expect(owner).toEqual(removed)
    expect([...(owner.value as string[])].sort()).toEqual(
      ['u-active-a', 'u-active-b', SYSTEM_USER_ID].sort(),
    )
    expect(owner.statements).toBe(1)
    for (const probe of [
      ['u-disabled', 'u-invited', 'u-missing'],
      ['u-disabled', 'u-active-a'],
      [SYSTEM_USER_ID],
    ]) {
      const ownerProbe = await run(() => createActiveUserReads(db).hasActiveUser(probe))
      expect(ownerProbe).toEqual(await run(() => removedHasActive(db, probe)))
      expect(ownerProbe.statements).toBe(1)
    }
    expect((await run(() => createActiveUserReads(db).hasActiveUser(['u-disabled']))).value).toBe(
      false,
    )
    // Inside a transaction the read sees that transaction's writes (the launches check in their transaction).
    const inTx = await databaseSessionFor(db).transaction(async (tx) => {
      const { users } = tablesOf(tx)
      await tx.update(users).set({ status: 'disabled' }).where(eq(users.id, 'u-active-a'))
      return createActiveUserReads(tx).activeUserIds(['u-active-a', 'u-active-b'])
    })
    expect(inTx).toEqual(['u-active-b'])
    // No ids: nothing is sent (no caller passes none — the owner is always in the list — but the read stays total).
    const empty = await run(async () => [
      await createActiveUserReads(db).activeUserIds([]),
      await createActiveUserReads(db).hasActiveUser([]),
    ])
    expect(empty).toEqual({ value: [[], false], sql: [], statements: 0 })
  })

  test('member rows: one insert in the caller transaction; the room insert skips rows already present', async () => {
    const db = harness.db
    await seedUser(db, 'u-owner', 'active')
    await seedUser(db, 'u-collab', 'active')
    await seedUser(db, 'u-late', 'active')
    const taskId = await seedTask(db, 'u-owner')
    const rows = [
      { taskId, userId: 'u-owner', role: 'owner' as const, addedBy: 'u-owner', addedAt: 7 },
      { taskId, userId: 'u-collab', role: 'collaborator' as const, addedBy: 'u-owner', addedAt: 7 },
    ]
    // Rolled back with the transaction that wrote them.
    await expect(
      databaseSessionFor(db).transaction(async (tx) => {
        await createTaskMembershipSeedParticipantInTx(tx).seed(rows)
        expect(await memberRows(tx, taskId)).toHaveLength(2)
        throw new Error('rfc658-rollback')
      }),
    ).rejects.toThrow('rfc658-rollback')
    expect(await memberRows(db, taskId)).toEqual([])
    // Committed with it: exactly the rows given, by one statement whose SQL is the removed insert's.
    const sqlOf = async (body: (tx: PersistenceDb) => Promise<void>) => {
      const recording = harness.recordStatements()
      try {
        await databaseSessionFor(db).transaction(async (tx) => {
          await body(tx)
          throw new Error('rfc658-probe')
        })
      } catch (error) {
        expect(String(error)).toContain('rfc658-probe')
      } finally {
        recording.stop()
      }
      return recording.statements
        .map((statement) => statement.sql)
        .filter((sql) => /insert/i.test(sql))
    }
    const { taskCollaborators } = tablesOf(db)
    expect(await sqlOf((tx) => createTaskMembershipSeedParticipantInTx(tx).seed(rows))).toEqual(
      await sqlOf(async (tx) => {
        await tx.insert(tablesOf(tx).taskCollaborators).values(rows)
      }),
    )
    expect(
      await sqlOf((tx) => createTaskMembershipSeedParticipantInTx(tx).addCollaborators(rows)),
    ).toEqual(
      await sqlOf(async (tx) => {
        await tx.insert(tablesOf(tx).taskCollaborators).values(rows).onConflictDoNothing()
      }),
    )
    await databaseSessionFor(db).transaction((tx) =>
      createTaskMembershipSeedParticipantInTx(tx).seed(rows),
    )
    expect(await memberRows(db, taskId)).toEqual(
      rows
        .map(({ taskId: _taskId, ...row }) => row)
        .sort((a, b) => a.userId.localeCompare(b.userId)),
    )
    // A launch seeds a new task: a row already present is an error there, as before (the plain insert)…
    await expect(
      databaseSessionFor(db).transaction((tx) =>
        createTaskMembershipSeedParticipantInTx(tx).seed([rows[1]!]),
      ),
    ).rejects.toThrow()
    // …while the room adds members to a running task: present rows are skipped, new ones written.
    await databaseSessionFor(db).transaction((tx) =>
      createTaskMembershipSeedParticipantInTx(tx).addCollaborators([
        rows[1]!,
        { taskId, userId: 'u-late', role: 'collaborator', addedBy: 'u-collab', addedAt: 9 },
      ]),
    )
    expect(await memberRows(db, taskId)).toEqual([
      { userId: 'u-collab', role: 'collaborator', addedBy: 'u-owner', addedAt: 7 },
      { userId: 'u-late', role: 'collaborator', addedBy: 'u-collab', addedAt: 9 },
      { userId: 'u-owner', role: 'owner', addedBy: 'u-owner', addedAt: 7 },
    ])
    expect(
      await db.select().from(taskCollaborators).where(eq(taskCollaborators.taskId, taskId)),
    ).toHaveLength(3)
  })

  test('stuck-task snapshot: the member check gives the same verdicts through the bound ports', async () => {
    const db = harness.db
    await seedUser(db, 'u-active', 'active')
    await seedUser(db, 'u-disabled', 'disabled')
    await seedUser(db, 'u-invited', 'invited')
    const { taskCollaborators } = tablesOf(db)
    const member = async (
      taskId: string,
      userId: string,
      role: 'owner' | 'collaborator' | 'observer',
    ) => insertOne(db, taskCollaborators, { taskId, userId, role, addedBy: userId, addedAt: NOW })
    const cases: { readonly name: string; readonly taskId: string; readonly expected: boolean }[] =
      []
    const add = async (
      name: string,
      owner: string | null,
      members: readonly (readonly [string, 'owner' | 'collaborator' | 'observer'])[],
      expected: boolean,
    ) => {
      const taskId = await seedTask(db, owner, 'awaiting_review')
      for (const [userId, role] of members) await member(taskId, userId, role)
      cases.push({ name, taskId, expected })
    }
    await add('active owner', 'u-active', [['u-active', 'owner']], false)
    await add('disabled owner, no collaborator', 'u-disabled', [['u-disabled', 'owner']], true)
    await add(
      'disabled owner, active collaborator',
      'u-disabled',
      [['u-active', 'collaborator']],
      false,
    )
    // An observer cannot answer, and an owner row only counts through the task's owner column.
    await add('disabled owner, active observer', 'u-disabled', [['u-active', 'observer']], true)
    await add('system owner, active owner row', SYSTEM_USER_ID, [['u-active', 'owner']], false)
    // Discriminating owner-row cases: counting owner rows would flip both verdicts.
    await add('system owner, invited owner row', SYSTEM_USER_ID, [['u-invited', 'owner']], false)
    await add(
      'disabled owner, active owner row of another user',
      'u-disabled',
      [['u-active', 'owner']],
      true,
    )
    await add(
      'system owner, invited collaborator',
      SYSTEM_USER_ID,
      [['u-invited', 'collaborator']],
      true,
    )
    await add('system owner, no members', SYSTEM_USER_ID, [], false)
    await add('no owner, disabled collaborator', null, [['u-disabled', 'collaborator']], true)
    const ports = o2Ports(db)
    const persistence = createTaskExecutionPersistence(db, {
      terminalWorkspacePrune: neverPruneTerminalWorkspaces,
      humanGateOpen: composeHumanGateOpenParticipantFactory(),
      historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
      collaborationReads: ports.collaborationReads,
      activeUsers: ports.memberAdmission.activeUsers,
      recoveryEvents: ports.recoveryEvents,
    })
    const snapshots = await persistence.recoveryAdministration.loadStuckTaskSnapshots(
      cases.map((entry) => entry.taskId),
    )
    const verdict = new Map(snapshots.map((row) => [row.taskId, row.hasNoActiveHumanMember]))
    expect(cases.map((entry) => [entry.name, verdict.get(entry.taskId)])).toEqual(
      cases.map((entry) => [entry.name, entry.expected]),
    )
  })

  test('fusion launch: the system owner passes, inactive members are refused before the transaction, members land with the task', async () => {
    const db = harness.db
    await seedUser(db, 'u-fusion-active', 'active')
    await seedUser(db, 'u-fusion-disabled', 'disabled')
    await seedUser(db, 'u-fusion-invited', 'invited')
    const workflowId = ulid()
    await workflowFixture(db, {
      id: workflowId,
      name: workflowId,
      definition: JSON.stringify({
        $schema_version: 5,
        inputs: [],
        nodes: [{ id: 'a', kind: 'agent-single', agentName: 'merger' }],
        edges: [],
      }),
      version: 1,
      schemaVersion: 5,
    })
    const workspace = mkdtempSync(join(tmpdir(), 'aw-rfc658-fusion-'))
    try {
      const submitted: string[] = []
      const operations = createFusionEngineTaskOperations({
        db,
        createWorkflowExecutionQueries,
        // The ports exactly as bootstrap binds them (the closure).
        memberAdmission: o2Ports(db).memberAdmission,
        workspaces: {
          prepare: async () => ({ worktreePath: wsRef(workspace), baseCommit: 'base-commit' }),
          collect: async () => {
            throw new Error('unused collection')
          },
          release: async () => {},
        },
        coordinator: {
          async submit({ taskId }) {
            submitted.push(taskId)
            return { kind: 'accepted', taskId }
          },
        },
        cancellation: { async cancel() {} },
      })
      const command = (taskId: string, collaboratorUserIds: readonly string[]) => ({
        taskId,
        workflowId,
        fusionId: ulid(),
        iteration: 1,
        seed: { base: [], overlay: null },
        name: 'fusion',
        inputs: {},
        initiator: 'manual' as const,
        platformInputPaths: [],
        ownerUserId: SYSTEM_USER_ID,
        collaboratorUserIds,
      })
      const refused = ulid()
      await expect(
        operations.launch(
          command(refused, ['u-fusion-invited', 'u-fusion-active', 'u-fusion-disabled', 'u-gone']),
        ),
      ).rejects.toMatchObject({
        code: 'task-collaborator-invalid',
        message: 'inactive or missing task member(s): u-fusion-invited, u-fusion-disabled, u-gone',
      })
      expect(await operations.load(refused)).toBeNull()
      expect(await memberRows(db, refused)).toEqual([])
      const launched = ulid()
      await operations.launch(command(launched, ['u-fusion-active', SYSTEM_USER_ID]))
      expect(submitted).toEqual([launched])
      expect(
        (await memberRows(db, launched)).map(({ userId, role, addedBy }) => ({
          userId,
          role,
          addedBy,
        })),
      ).toEqual(
        [
          { userId: SYSTEM_USER_ID, role: 'owner' as const, addedBy: SYSTEM_USER_ID },
          { userId: 'u-fusion-active', role: 'collaborator' as const, addedBy: SYSTEM_USER_ID },
        ].sort((a, b) => `${a.userId}|${a.role}`.localeCompare(`${b.userId}|${b.role}`)),
      )
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  })

  test('the closure binds the same two factories the guard checks', async () => {
    const db = harness.db
    const ports = o2Ports(db)
    expect(ports.memberAdmission.activeUsers).toBe(createActiveUserReads)
    expect(ports.memberAdmission.seedMembers).toBe(createTaskMembershipSeedParticipantInTx)
  })
})
