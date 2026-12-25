import { testExecutionPermits } from './helpers/executionPermits'
import { createTaskDeletionCollaborationParticipantInTx } from '@/modules/collaboration/composition'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { bootDeclaration, bootImplementation, expectBootOrder } from './helpers/daemonProgramSource'
import { readTaskFixtures, taskFixture, workflowFixture } from './helpers/model'
import { o2Ports } from './helpers/o2Closure'
// RFC-359 W1-T7c —— 任务删除认领的崩溃恢复，两个引擎各跑一遍。
//
// dual-provider-parity-audit-2026-09-04 T7c：`recoverInterruptedTaskDeletes` 形参是
// `LegacySqliteTaskDatabase`（dbTxSync + SQLite 递归 CTE + 同步 store），PostgreSQL daemon 就算修好
// 启动序列也接不上——崩溃留下的 delete 认领在 PG 上永远没人续做。恢复现在是
// `infrastructure/taskDeleteRecovery.ts` 一份实现，认领的事务内 CAS 是
// `infrastructure/terminalMaintenanceClaim.ts` 一份实现；场景移植自 rfc328-durable-ownership
// 的 SQLite 黄金锁（仍保留），并补齐 claimed / recovery-required / 计划损坏 / 树变化 / 清理挂起分支。

import { expect, test } from 'bun:test'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ulid } from 'ulid'

import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import type { TaskDeletionObservationPort } from '@/modules/task-execution/composition/taskArchiveMaintenance'
import { recoverInterruptedTaskDeletes } from '@/modules/task-execution/infrastructure/taskDeleteRecovery'
import { recordedLog } from './helpers/recordedLog'
import { databaseTransactionIsActive } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { composeStandaloneTaskDeletionEffects } from './helpers/standaloneTaskDeletionEffects'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { testTasksListRealtimeTopic } from './helpers/realtimeTopics'
import { NO_DELETION_STATISTICS } from './helpers/taskDeletionStatistics'

async function seedTask(
  db: PersistenceDb,
  taskId: string,
  over: { readonly parentTaskId?: string; readonly status?: 'done' | 'running' } = {},
): Promise<void> {
  const snapshot = '{"$schema_version":2,"inputs":[],"nodes":[],"edges":[]}'
  await workflowFixture(db, {
    id: `wf_${taskId}`,
    name: 'rfc359-t7c',
    description: '',
    definition: snapshot,
    version: 1,
    schemaVersion: 2,
  })
  await taskFixture(db, {
    id: taskId,
    name: taskId,
    workflowId: `wf_${taskId}`,
    workflowSnapshot: snapshot,
    workflowVersion: 1,
    repoPath: '/tmp/repo',
    worktreePath: '/tmp/worktree',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: over.status ?? 'done',
    inputs: '{}',
    startedAt: 1,
    finishedAt: 2,
    ...(over.parentTaskId === undefined ? {} : { parentTaskId: over.parentTaskId }),
  })
}

function plan(taskId: string, over: Partial<Record<'worktrees', unknown>> = {}): string {
  return JSON.stringify({
    v: 2,
    taskId,
    parentTaskId: null,
    worktrees: over.worktrees ?? [],
    directories: [],
  })
}

async function claimTree(db: PersistenceDb, rootTaskId: string, cleanupPlanJson: string) {
  const persistence = createTaskExecutionPersistence(db, {
    terminalWorkspacePrune: neverPruneTerminalWorkspaces,
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
    collaborationReads: o2Ports(db).collaborationReads,
    activeUsers: o2Ports(db).memberAdmission.activeUsers,
    recoveryEvents: o2Ports(db).recoveryEvents,
  })
  const members = await persistence.terminalMaintenance.snapshotTree(rootTaskId)
  const claim = await persistence.terminalMaintenance.claim({
    rootTaskId,
    operation: 'delete',
    members,
    cleanupPlanJson,
    now: 50,
  })
  return { persistence, members, claim }
}

async function claimState(db: PersistenceDb, claimId: string) {
  const { taskExecutionMaintenanceClaims } = tablesOf(db)
  return (
    await db
      .select({ state: taskExecutionMaintenanceClaims.state })
      .from(taskExecutionMaintenanceClaims)
      .where(eq(taskExecutionMaintenanceClaims.id, claimId))
  )[0]?.state
}

async function taskExists(db: PersistenceDb, taskId: string): Promise<boolean> {
  return (
    (await readTaskFixtures(db, { id: taskId }).then((rows) => rows.map((row) => ({ id: row.id }))))
      .length > 0
  )
}

describeEachProvider('RFC-359 T7c —— 删除认领崩溃恢复', (harness) => {
  /** 一次启动的恢复。RFC-739：收拾了什么由它自己记一行（三张名单都在），没有可收拾的就不记。 */
  async function recovered(
    db: PersistenceDb,
    observation: TaskDeletionObservationPort = NO_DELETION_STATISTICS,
  ) {
    const log = recordedLog()
    const result = await recoverInterruptedTaskDeletes({
      db,
      executionPermits: testExecutionPermits,
      effects: composeStandaloneTaskDeletionEffects(),
      collaboration: createTaskDeletionCollaborationParticipantInTx,
      tasksList: testTasksListRealtimeTopic(),
      observation,
      log,
    })
    const nothing = Object.values(result).every((taskIds) => taskIds.length === 0)
    expect(log.lines).toEqual(
      nothing
        ? []
        : [{ level: 'info', message: 'terminal task delete recovery', fields: { ...result } }],
    )
    return result
  }

  test('io-complete 之后崩溃 → 恢复删掉整棵树、认领 completed、成员占位释放', async () => {
    const db = harness.db
    const root = `t7c_${ulid()}`
    const child = `${root}_child`
    await seedTask(db, root)
    await seedTask(db, child, { parentTaskId: root })
    const { persistence, claim } = await claimTree(db, root, plan(root))
    await persistence.terminalMaintenance.transition({ claim, to: 'io-complete', now: 51 })

    expect(await recovered(db)).toEqual({
      completed: [root],
      cleanupPending: [],
      recoveryRequired: [],
    })
    expect(await taskExists(db, root)).toBe(false)
    expect(await taskExists(db, child)).toBe(false)
    expect(await claimState(db, claim.claimId)).toBe('completed')
    const { taskExecutionMaintenanceMembers } = tablesOf(db)
    const active = await db
      .select({ taskId: taskExecutionMaintenanceMembers.taskId })
      .from(taskExecutionMaintenanceMembers)
      .where(
        and(
          eq(taskExecutionMaintenanceMembers.claimId, claim.claimId),
          isNull(taskExecutionMaintenanceMembers.releasedAt),
        ),
      )
    expect(active).toHaveLength(0)
    expect(await recovered(db)).toEqual({ completed: [], cleanupPending: [], recoveryRequired: [] })
  })

  test('还停在 claimed（IO 前崩溃）→ 先推到 io-complete 再收尾', async () => {
    const db = harness.db
    const root = `t7c_${ulid()}`
    await seedTask(db, root)
    const { claim } = await claimTree(db, root, plan(root))
    expect(await recovered(db)).toEqual({
      completed: [root],
      cleanupPending: [],
      recoveryRequired: [],
    })
    expect(await taskExists(db, root)).toBe(false)
    expect(await claimState(db, claim.claimId)).toBe('completed')
  })

  // RFC-633 §7.2：与没中断的删除一样（`rfc633-task-deletion-statistics`）。RFC-739 之前，续做时漏了这一步没有用例会红。
  test('续做的删除同样带走统计：删行的事务里报整棵子树和它上面的任务，提交之后再报一次', async () => {
    const db = harness.db
    const above = `t7c_${ulid()}`
    const root = `${above}_root`
    const child = `${root}_child`
    await seedTask(db, above)
    await seedTask(db, root, { parentTaskId: above })
    await seedTask(db, child, { parentTaskId: root })
    await claimTree(db, root, plan(root))
    const told: unknown[] = []
    await recovered(db, {
      async deletedInTx(tx, { taskIds, ancestorTaskIds }) {
        const { tasks } = tablesOf(tx)
        const still = await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(inArray(tasks.id, [...taskIds]))
        told.push({
          inTransaction: databaseTransactionIsActive(tx),
          deleting: [...taskIds].sort(),
          still: still.length,
          above: ancestorTaskIds,
        })
      },
      afterDeletedCommit: (taskIds) => void told.push({ deleted: [...taskIds].sort() }),
    })
    expect(told).toEqual([
      { inTransaction: true, deleting: [root, child], still: 2, above: [above] },
      { deleted: [root, child] },
    ])
    expect(await taskExists(db, above)).toBe(true)
  })

  test('recovery-required 且行已不在 → 视作 db-finalized 直接清理收尾', async () => {
    const db = harness.db
    const root = `t7c_${ulid()}`
    await seedTask(db, root)
    const { persistence, claim } = await claimTree(db, root, plan(root))
    await persistence.terminalMaintenance.transition({ claim, to: 'recovery-required', now: 51 })
    const { tasks } = tablesOf(db)
    await db.delete(tasks).where(eq(tasks.id, root))
    expect(await recovered(db)).toEqual({
      completed: [root],
      cleanupPending: [],
      recoveryRequired: [],
    })
    expect(await claimState(db, claim.claimId)).toBe('completed')
  })

  test('清理计划损坏 → 认领进 recovery-required，再跑一次不重复转移', async () => {
    const db = harness.db
    const root = `t7c_${ulid()}`
    await seedTask(db, root)
    const { claim } = await claimTree(db, root, '{"v":9}')
    expect(await recovered(db)).toEqual({
      completed: [],
      cleanupPending: [],
      recoveryRequired: [root],
    })
    expect(await claimState(db, claim.claimId)).toBe('recovery-required')
    expect(await taskExists(db, root)).toBe(true)
    expect((await recovered(db)).recoveryRequired).toEqual([root])
    expect(await claimState(db, claim.claimId)).toBe('recovery-required')
  })

  test('认领后树变了（多出一个子任务）→ ConflictError，行原样保留', async () => {
    const db = harness.db
    const root = `t7c_${ulid()}`
    await seedTask(db, root)
    const { persistence, claim } = await claimTree(db, root, plan(root))
    await persistence.terminalMaintenance.transition({ claim, to: 'io-complete', now: 51 })
    await seedTask(db, `${root}_late`, { parentTaskId: root })
    await expect(
      recoverInterruptedTaskDeletes({
        db,
        executionPermits: testExecutionPermits,
        effects: composeStandaloneTaskDeletionEffects(),
        collaboration: createTaskDeletionCollaborationParticipantInTx,
        tasksList: testTasksListRealtimeTopic(),
        observation: NO_DELETION_STATISTICS,
        log: recordedLog(),
      }),
    ).rejects.toMatchObject({
      code: 'task-terminal-maintenance-conflict',
    })
    expect(await taskExists(db, root)).toBe(true)
    expect(await claimState(db, claim.claimId)).toBe('io-complete')
  })

  test('磁盘清理失败 → 行已删、认领停在 cleanup-pending 等下次', async () => {
    const db = harness.db
    const root = `t7c_${ulid()}`
    await seedTask(db, root)
    const missingRepo = `/nonexistent/aw-rfc359-t7c-${ulid()}`
    const { claim } = await claimTree(
      db,
      root,
      plan(root, {
        worktrees: [{ repoPath: missingRepo, worktreePath: `${missingRepo}/wt` }],
      }),
    )
    expect(await recovered(db)).toEqual({
      completed: [],
      cleanupPending: [root],
      recoveryRequired: [],
    })
    expect(await taskExists(db, root)).toBe(false)
    expect(await claimState(db, claim.claimId)).toBe('cleanup-pending')
  })
})

test('源码锁：PG daemon 在可用性闸之后、HTTP 之前续做 delete 认领；删除实现只取恢复、不自己定义', () => {
  const src = resolve(import.meta.dir, '..', 'src')
  const daemon = readFileSync(resolve(src, 'bootstrap', 'daemonApplication.ts'), 'utf8')
  expectBootOrder(['skill-availability-gate', 'task-execution-recovery', 'task-delete-recovery'])
  expect(bootDeclaration('task-delete-recovery')).toMatchObject({
    phase: 'execution-recovery',
    failure: 'best-effort',
  })
  // RFC-739: most of what the recovery works with is required by its type. Only the text shows that the application's own
  // task list hears of a resumed deletion (RFC-671) and that the statistics' share goes with it (RFC-633 §7.2: optional,
  // since a deletion outside a daemon has none).
  expect(bootImplementation(daemon, 'task-delete-recovery')).toMatch(
    /^\(\) =>\s*recoverInterruptedTaskDeletes\(\{[\s\S]*\btasksList: realtimeTopics\.tasksList,[\s\S]*\bobservation: statistics\.deletion,[\s\S]*\}\)$/,
  )
  // RFC-476: the deletion moved into task-execution (`infrastructure/taskDelete.ts`); the boot step takes the
  // recovery from task-execution's boot recovery composition, which re-exports the one implementation.
  expect(daemon).toMatch(
    /import \{[^}]*\brecoverInterruptedTaskDeletes\b[^}]*\} from '@\/modules\/task-execution\/composition\/bootRecovery'/,
  )
  const bootRecovery = readFileSync(
    resolve(src, 'modules', 'task-execution', 'composition', 'bootRecovery.ts'),
    'utf8',
  )
  expect(bootRecovery).toContain(
    "export { recoverInterruptedTaskDeletes } from '../infrastructure/taskDeleteRecovery'",
  )
  // RFC-692: the deletion's store (its use case is task-execution's application; `taskDelete.ts` is deleted).
  const service = readFileSync(
    resolve(src, 'modules', 'task-execution', 'infrastructure', 'taskDeletionStore.ts'),
    'utf8',
  )
  expect(service).toContain("from './taskDeleteRecovery'")
  expect(service).not.toContain('export async function recoverInterruptedTaskDeletes(')
})
