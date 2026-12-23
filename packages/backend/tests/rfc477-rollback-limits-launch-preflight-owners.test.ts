// RFC-477 — 节点回滚的作用域（RFC-294 W9-D）。
//
// 任务不在时为 null；`plan` 与 `rollback` 落到同一个目标（与直接调规划 / 回滚相同的结果）；作用域装载的是带 `db` 的目标（源码锁，带负对照：
// `db` 是可选字段，丢了 `tsc` 不报，在任务执行上下文里的回滚就不再写 RFC-328 effect）。
// 归位本身（旧文件、谁取谁、public 面）由一般规则管：顶层名单、RFC-376 的跨模块门、未消费 public 符号为零。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  blindClauses,
  brokenClauses,
  regionOf,
  type SourceLock,
} from '../../shared/tests/helpers/sourceLock'
import { describeEachProvider } from './helpers/eachProvider'
import { seedTask } from './helpers/questionDispatchFixture'
import {
  createNodeRunWorkspaceRollback,
  loadRollbackTarget,
  planNodeRunRollbackTargets,
  rollbackNodeRunWorktrees,
} from '@/modules/task-execution/infrastructure/nodeRollback'
import { localWorkspaceGitOperations } from './helpers/workspaceGitOperations'
const SRC = resolve(import.meta.dir, '..', 'src')

/**
 * The effect journal runs only when the target carries `db` and an execution context is current: a scope that planned or
 * rolled back against a target without it would stop journaling without a word, and `RollbackTarget.db` is optional, so
 * `tsc` would not notice. `loadRollbackTargetFrom` is the provider-neutral loader that builds such a target.
 */
const LOCKS = {
  scope: {
    says: [
      'const target = await loadRollbackTarget(db, taskId)',
      'plan: (run: RollbackRunRow) => planNodeRunRollbackTargets(target, run),',
      // RFC-725: on the deployment's workspace git operations the scope was built with.
      'rollbackNodeRunWorktrees(target, run, {}, log, git),',
    ],
    never: ['loadRollbackTargetFrom('],
  },
} satisfies Record<string, SourceLock>

describe('RFC-477 —— 作用域对着带 db 的目标', () => {
  test('规划与回滚都用装载带 db 的那个目标（在任务执行上下文里回滚照旧写 RFC-328 effect）', () => {
    const text = readFileSync(
      join(SRC, 'modules/task-execution/infrastructure/nodeRollback.ts'),
      'utf8',
    )
    const scope = regionOf(text, 'export function createNodeRunWorkspaceRollback(', '\n}\n')
    expect(brokenClauses(scope, LOCKS.scope)).toEqual([])
    expect(text).toContain('export async function loadRollbackTargetFrom(')
  })

  test('负对照：换成不带 db 的装载，或规划与回滚各取各的目标，都会被认出', () => {
    expect(blindClauses(LOCKS)).toEqual([])
    expect(
      brokenClauses(
        'const target = await loadRollbackTargetFrom(reads, taskId)\nreturn { plan: (run: RollbackRunRow) => planNodeRunRollbackTargets(target, run), rollback: (run, log) => rollbackNodeRunWorktrees(target, run, {}, log, git), }',
        LOCKS.scope,
      ),
    ).toEqual([
      'missing: const target = await loadRollbackTarget(db, taskId)',
      'forbidden: loadRollbackTargetFrom(',
    ])
  })
})

describeEachProvider('RFC-477 —— 回滚作用域', (harness) => {
  const run = { id: 'rfc477-run', checkpoints: [] } as const
  const warnings: string[] = []
  const log = { warn: (msg: string) => void warnings.push(msg) }

  test('任务不在时为 null', async () => {
    expect(
      await createNodeRunWorkspaceRollback(harness.db, localWorkspaceGitOperations).load(
        'rfc477-missing-task',
      ),
    ).toBeNull()
  })

  test('plan 与 rollback 落到同一个目标：与直接规划 / 回滚的结果相同', async () => {
    const taskId = `rfc477-task-${process.pid}`
    await seedTask(harness.db, taskId)
    const scope = await createNodeRunWorkspaceRollback(
      harness.db,
      localWorkspaceGitOperations,
    ).load(taskId)
    expect(scope).not.toBeNull()
    const target = (await loadRollbackTarget(harness.db, taskId))!
    // The loader the scope uses (source lock above) returns the db-bearing target the RFC-328 effect journal needs.
    expect(target.taskId).toBe(taskId)
    expect(target.db).toBe(harness.db)
    expect(scope!.plan(run)).toEqual(planNodeRunRollbackTargets(target, run))
    warnings.length = 0
    const viaScope = await scope!.rollback(run, log)
    const direct = await rollbackNodeRunWorktrees(target, run, {}, log, localWorkspaceGitOperations)
    // No recorded checkpoint: both are the same no-op outcome, and neither warns.
    expect(viaScope).toEqual(direct)
    expect(viaScope).toEqual({ attempted: false, failures: [] })
    expect(warnings).toEqual([])
  })
})
