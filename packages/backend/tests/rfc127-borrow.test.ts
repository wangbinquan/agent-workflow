import { withTargetMintIdentity } from './helpers/rfc395Mint'
// RFC-127 借壳顶替 — RFC-132 ③ 收官后的残余锁。
//
// 借壳机制已整体删除(RFC-131 T4 dispatched 账本去借壳 → RFC-132 ③ 删 immediate 账本 +
// buildBorrowedAgent + execution borrow 分支):节点恒跑自己的 agent,改派 = move(rerun 落
// target 节点)。本文件保留两条仍然成立的锁:
//   1. node_runs.agent_override_name (migration 0067) 列仍在(历史 audit,新行恒 null——
//      TaskExecution retry/revival 也写 null);mint 工厂 override 写入/默认 null 的持久化契约不变。
//   2. RFC-127 AC-9 / RFC-099 铁律:borrow 解析残余(resolveBorrowForNode 的多账本冲突
//      reject)只读图上 node id,绝不读归属列(confirmedBy/displayName/...)。
// 原 buildBorrowedAgent 纯函数锁 + execution wiring 锁随函数/分支删除。

import { taskFixture, workflowFixture, readNodeRunFixtures } from './helpers/model'
import { beforeEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { mintNodeRun } from '../src/modules/task-execution/infrastructure/legacyNodeRunMint'
import { AGENT_MECHANICS_SOURCE } from './helpers/executionMechanismSources'

describeEachProvider(
  'RFC-127 node_runs.agent_override_name persistence (migration 0067)',
  (harness) => {
    const TASK_ID = 'task-borrow'
    let db: PersistenceDb
    beforeEach(async () => {
      db = harness.db
      await workflowFixture(db, { id: 'wf', name: 'f', definition: '{}' })
      await taskFixture(db, {
        id: TASK_ID,
        name: 'b',
        workflowId: 'wf',
        workflowSnapshot: '{}',
        repoPath: '/tmp/r',
        worktreePath: '/tmp/w',
        baseBranch: 'main',
        branch: 'b',
        status: 'running',
        inputs: '{}',
        startedAt: 1,
        schemaVersion: 1,
      })
    })

    test('override persists; default null', async () => {
      const id = await mintNodeRun(
        db,
        withTargetMintIdentity({
          role: 'node-attempt',
          syntheticKind: null,
          taskId: TASK_ID,
          nodeId: 'n1',
          status: 'pending',
          cause: 'initial',
          overrides: {
            config: {
              agentOverrideName: 'agent-x',
            },
          },
        }),
      )
      const row = (await readNodeRunFixtures(db, { id }))[0]!
      expect(row.agentOverrideName).toBe('agent-x')

      const id2 = await mintNodeRun(
        db,
        withTargetMintIdentity({
          role: 'node-attempt',
          syntheticKind: null,
          taskId: TASK_ID,
          nodeId: 'n2',
          status: 'pending',
          cause: 'initial',
        }),
      )
      const row2 = (await readNodeRunFixtures(db, { id: id2 }))[0]!
      expect(row2.agentOverrideName).toBeNull()
    })
  },
)

// RFC-132 ③: TaskExecution 不再应用 borrow(节点恒跑自己的 agent);retry/revival 行的
// override 恒 null。锁定 buildBorrowedAgent 与 borrow 应用分支不复活。
describe('RFC-132 ③ — TaskExecution 无 borrow 应用(source-level lock)', () => {
  test('node mechanics 不再 buildBorrowedAgent / isBorrowed;retry 行 override 恒 null', () => {
    const src = AGENT_MECHANICS_SOURCE
    expect(src).not.toContain('buildBorrowedAgent')
    expect(src).not.toContain('isBorrowed')
    // RFC-287 T8：取行前奏（含「retry/revival 行的 agentOverrideName 恒 null」这条）
    // 收编进 task-execution 的 resolveSchedulerRunRow，nodeMechanics.ts 只保留**表态**。
    // 不变量没变，事实源反而更硬：以前四条线各写一遍、漏一条无人知；现在漏表态
    // 直接是编译错（必填布尔）。两处一起锁——node mechanics 表态 + 收编函数落实。
    expect(src).toMatch(/clearAgentOverride: true/)
    const mint = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'application',
        'resolveSchedulerRunRow.ts',
      ),
      'utf8',
    )
    expect(mint).toContain('agentOverrideName: null')
    // 多账本冲突 reject 仍在(resolveBorrowForNode 的残余职责)。
    expect(src).toContain('await collaboration.resolveBorrowForNode(')
  })
})

// RFC-127 AC-9 / RFC-099 铁律 — borrow 解析残余只读图 node id,归属列绝不进该路径。
describe('RFC-127 AC-9 — borrow 残余 prompt isolation(attribution never enters)', () => {
  test('source: resolveBorrowForNode 区域无归属列引用', () => {
    const src = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'collaboration',
        // RFC-689: the borrow resolution moved with the question dispatch into collaboration's application layer.
        'application',
        'questions',
        'questionDispatch.ts',
      ),
      'utf8',
    )
    const i = src.indexOf('export async function resolveBorrowForNode')
    const j = src.indexOf('function buildFrontierMintPlan')
    expect(i).toBeGreaterThan(-1)
    expect(j).toBeGreaterThan(i)
    const region = src.slice(i, j)
    expect(region).not.toMatch(/confirmedBy|confirmed_by|confirmedByRole|displayName/i)
  })
})
