import { withTargetMintIdentity } from './helpers/rfc395Mint'
// RFC-098 WP-10 T-a — mintNodeRun factory contract.
//
// Pins:
//   1. Field resolution order: overrides ≻ inheritFrom ≻ defaults, with
//      inheritFrom limited to THE single inheritance list
//      (reviewIteration / shardKey / parentNodeRunId / preSnapshot).
//   2. startedAt/finishedAt defaults: startedAt=now unless overridden
//      (explicit null preserved — legacy rerun-mint shape); finishedAt=now
//      only for status 'done'.
//   3. Born-running invariant (RFC-098 对抗检视修订 #10): status==='running'
//      requires a container for node attempts — an uncontained running
//      node attempt would enter deriveFrontier's in-flight set and freeze the
//      frontier. Violation throws BEFORE any row is written.
//   4. (T-b) `cause` persists to node_runs.rerun_cause.
//   5. schedulerMintCause merge rule (对抗检视修订 #11) branch-by-branch —
//      see also rfc098-rerun-cause-gates.test.ts for the gate truth table.

import { taskFixture, workflowFixture, readNodeRunFixtures } from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { beforeEach, describe, expect, test } from 'bun:test'
import { describeEachProvider } from './helpers/eachProvider'
import { eq } from 'drizzle-orm'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { mintNodeRun } from '../src/modules/task-execution/infrastructure/legacyNodeRunMint'
import { schedulerMintCause } from '../src/modules/task-execution/application/resolveSchedulerRunRow'

const TASK_ID = 'task-mint'

let db: PersistenceDb

describeEachProvider('node run persistence', (harness) => {
  beforeEach(async () => {
    db = harness.db
    await workflowFixture(db, { id: 'wf', name: 'f', definition: '{}' })
    await taskFixture(db, {
      id: TASK_ID,
      name: 'mint',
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
      executionLineageId: TASK_ID,
      lineageSlotPathJson: JSON.stringify([
        { stableNodeKey: 'task-root', frozenOccurrenceKey: TASK_ID, workflowRevision: null },
      ]),
    })
  })

  async function readRow(id: string) {
    const row = (await readNodeRunFixtures(db, { id }))[0]
    expect(row).toBeDefined()
    return row!
  }

  describe('mintNodeRun — defaults', () => {
    test('minimal pending mint: column defaults match the old half-factory', async () => {
      const before = Date.now()
      const id = await mintNodeRun(
        db,
        withTargetMintIdentity({
          role: 'node-attempt',
          syntheticKind: null,
          taskId: TASK_ID,
          nodeId: 'n1',
          status: 'pending',
          cause: 'initial',
        }),
      )
      const row = await readRow(id)
      expect(row.status).toBe('pending')
      expect(row.retryIndex).toBe(0)
      expect(row.iteration).toBe(0)
      expect(row.reviewIteration).toBe(0)
      expect(row.shardKey).toBeNull()
      expect(row.parentNodeRunId).toBeNull()
      expect(
        row.checkpoints.find((checkpoint) => checkpoint.mountPath === '')?.preSnapshot ?? null,
      ).toBeNull()
      expect(row.shardValueHash).toBeNull()
      expect(row.consumedEdges).toBeUndefined()
      expect(row.errorMessage).toBeNull()
      expect(row.startedAt).toBeGreaterThanOrEqual(before)
      expect(row.finishedAt).toBeNull()
      // T-b: the factory is THE single rerun_cause write point (migration 0044).
      expect(row.rerunCause).toBe('initial')
    })

    test('every mint persists its cause to node_runs.rerun_cause (T-b)', async () => {
      const id = await mintNodeRun(
        db,
        withTargetMintIdentity({
          role: 'node-attempt',
          syntheticKind: null,
          taskId: TASK_ID,
          nodeId: 'n1',
          status: 'pending',
          cause: 'cross-clarify-questioner-rerun',
        }),
      )
      expect((await readRow(id)).rerunCause).toBe('cross-clarify-questioner-rerun')
    })

    test("status 'done' defaults finishedAt to now; explicit override wins", async () => {
      const doneId = await mintNodeRun(
        db,
        withTargetMintIdentity({
          role: 'node-attempt',
          syntheticKind: null,
          taskId: TASK_ID,
          nodeId: 'n1',
          status: 'done',
          cause: 'io-virtual',
        }),
      )
      expect((await readRow(doneId)).finishedAt).not.toBeNull()

      const pinned = await mintNodeRun(
        db,
        withTargetMintIdentity({
          role: 'node-attempt',
          syntheticKind: null,
          taskId: TASK_ID,
          nodeId: 'n1',
          status: 'failed',
          cause: 'retry-node',
          overrides: {
            identity: {
              finishedAt: 1234,
              errorMessage: 'queued for retry',
            },
          },
        }),
      )
      const row = await readRow(pinned)
      expect(row.finishedAt).toBe(1234)
      expect(row.errorMessage).toBe('queued for retry')
    })

    test('startedAt: explicit null is preserved (legacy rerun-mint shape)', async () => {
      const id = await mintNodeRun(
        db,
        withTargetMintIdentity({
          role: 'node-attempt',
          syntheticKind: null,
          taskId: TASK_ID,
          nodeId: 'n1',
          status: 'pending',
          cause: 'clarify-answer',
          overrides: {
            identity: {
              startedAt: null,
            },
          },
        }),
      )
      expect((await readRow(id)).startedAt).toBeNull()
    })
  })

  describe('mintNodeRun — inheritance (single list) and override precedence', () => {
    const inheritFrom = {
      reviewIteration: 3,
      shardKey: 'src/a.ts',
      parentNodeRunId: 'parent-1',
      checkpointInheritance: [{ mountPath: '', preSnapshot: 'stash-sha' }],
    }

    test('inheritFrom carries exactly reviewIteration/shardKey/parentNodeRunId/preSnapshot', async () => {
      const id = await mintNodeRun(
        db,
        withTargetMintIdentity({
          role: 'node-attempt',
          syntheticKind: null,
          taskId: TASK_ID,
          nodeId: 'n1',
          status: 'pending',
          cause: 'cross-clarify-answer',
          retryIndex: 5,
          iteration: 2,
          inheritFrom,
        }),
      )
      const row = await readRow(id)
      expect(row.reviewIteration).toBe(3)
      expect(row.shardKey).toBe('src/a.ts')
      expect(row.parentNodeRunId).toBe('parent-1')
      expect(
        row.checkpoints.find((checkpoint) => checkpoint.mountPath === '')?.preSnapshot ?? null,
      ).toBe('stash-sha')
      expect(row.retryIndex).toBe(5)
      expect(row.iteration).toBe(2)
    })

    test('overrides beat inheritFrom, including explicit null (review-rerun shape)', async () => {
      const id = await mintNodeRun(
        db,
        withTargetMintIdentity({
          role: 'node-attempt',
          syntheticKind: null,
          taskId: TASK_ID,
          nodeId: 'n1',
          status: 'pending',
          cause: 'review-iterate',
          inheritFrom,
          overrides: {
            identity: {
              parentNodeRunId: null,
              shardKey: null,
              reviewIteration: 0,
            },
          },
        }),
      )
      const row = await readRow(id)
      expect(row.parentNodeRunId).toBeNull()
      expect(row.shardKey).toBeNull()
      expect(row.reviewIteration).toBe(0)
      // not overridden → still inherited
      expect(
        row.checkpoints.find((checkpoint) => checkpoint.mountPath === '')?.preSnapshot ?? null,
      ).toBe('stash-sha')
    })

    test('overrides work without inheritFrom (shard-child shape)', async () => {
      const id = await mintNodeRun(
        db,
        withTargetMintIdentity({
          role: 'node-attempt',
          syntheticKind: null,
          taskId: TASK_ID,
          nodeId: 'inner',
          status: 'pending',
          cause: 'fanout-shard',
          iteration: 1,
          overrides: {
            identity: {
              parentNodeRunId: 'wrapper-run',
              shardKey: 'k0',
            },
            config: {
              shardValueHash: 'h1',
            },
          },
        }),
      )
      const row = await readRow(id)
      expect(row.parentNodeRunId).toBe('wrapper-run')
      expect(row.shardKey).toBe('k0')
      expect(row.shardValueHash).toBe('h1')
    })
  })

  describe('mintNodeRun — born-running invariant (RFC-098 对抗检视修订 #10)', () => {
    test("status 'running' with a parent (commit&push container shape) mints fine", async () => {
      const id = await mintNodeRun(
        db,
        withTargetMintIdentity({
          role: 'synthetic',
          syntheticKind: 'commit-push',
          taskId: TASK_ID,
          nodeId: '__commit_push__:agent-1',
          status: 'running',
          cause: 'commit-push',
          overrides: {
            identity: {
              parentNodeRunId: 'trigger-run',
            },
          },
        }),
      )
      const row = await readRow(id)
      expect(row.status).toBe('running')
      expect(row.parentNodeRunId).toBe('trigger-run')
    })

    test("status 'running' node attempt WITHOUT a container throws and writes nothing", async () => {
      await expect(
        mintNodeRun(
          db,
          withTargetMintIdentity({
            role: 'node-attempt',
            syntheticKind: null,
            taskId: TASK_ID,
            nodeId: 'n1',
            status: 'running',
            cause: 'initial',
          }),
        ),
      ).rejects.toThrow(/frontier invisibility/)
      const { nodeRuns } = tablesOf(db)
      const rows = await db.select().from(nodeRuns).where(eq(nodeRuns.taskId, TASK_ID))
      expect(rows.length).toBe(0)
    })

    test("status 'running' with overrides.identity.parentNodeRunId explicitly null throws (resolution-order aware)", async () => {
      await expect(
        mintNodeRun(
          db,
          withTargetMintIdentity({
            role: 'node-attempt',
            syntheticKind: null,
            taskId: TASK_ID,
            nodeId: 'n1',
            status: 'running',
            cause: 'initial',
            inheritFrom: {
              reviewIteration: 0,
              shardKey: null,
              parentNodeRunId: 'would-be-parent',
              checkpointInheritance: [],
            },
            overrides: {
              identity: {
                parentNodeRunId: null,
              },
            },
          }),
        ),
      ).rejects.toThrow(/frontier invisibility/)
    })
  })
})

describe('schedulerMintCause — 对抗检视修订 #11 merge rule (pinned)', () => {
  test('no existing row → initial', () => {
    expect(schedulerMintCause(undefined)).toBe('initial')
  })
  test('done (stale) → stale-redispatch', () => {
    expect(schedulerMintCause({ status: 'done' })).toBe('stale-redispatch')
  })
  test('terminal-failure family → revival', () => {
    expect(schedulerMintCause({ status: 'failed' })).toBe('revival')
    expect(schedulerMintCause({ status: 'interrupted' })).toBe('revival')
    expect(schedulerMintCause({ status: 'canceled' })).toBe('revival')
    expect(schedulerMintCause({ status: 'exhausted' })).toBe('revival')
  })
  test('stale parked awaiting_* → stale-redispatch (re-dispatch over a parked row)', () => {
    expect(schedulerMintCause({ status: 'awaiting_review' })).toBe('stale-redispatch')
    expect(schedulerMintCause({ status: 'awaiting_human' })).toBe('stale-redispatch')
  })
})

// ── RFC-284 T21 —— nextRetryIndex：七处手写「下一个 retry_index」口径的唯一实现 ──
import { nextRetryIndex } from '../src/modules/task-execution/application/nextRetryIndex'
import { readFileSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'

describe('RFC-284 T21 — nextRetryIndex 口径矩阵', () => {
  const rows = [
    { retryIndex: 0, parentNodeRunId: null, iteration: 0 },
    { retryIndex: 2, parentNodeRunId: null, iteration: 0 },
    { retryIndex: 5, parentNodeRunId: 'child-parent', iteration: 0 }, // child 行
    { retryIndex: 3, parentNodeRunId: null, iteration: 1 }, // 别的迭代
  ]

  test('空集 → 0（reduce(-1)+1 与 length-guard 两种历史写法的共同值）', () => {
    expect(nextRetryIndex([])).toBe(0)
    expect(nextRetryIndex([], { topLevelOnly: true, iteration: 7 })).toBe(0)
  })

  test('默认口径 = 全行集（task.ts retry-cascade：刻意含 child rows）', () => {
    expect(nextRetryIndex(rows)).toBe(6) // child 的 5 参与
  })

  test('topLevelOnly + iteration（taskQuestionDispatch 口径）', () => {
    expect(nextRetryIndex(rows, { topLevelOnly: true, iteration: 0 })).toBe(3) // child 5 被滤掉
    expect(nextRetryIndex(rows, { topLevelOnly: true, iteration: 1 })).toBe(4)
    expect(nextRetryIndex(rows, { topLevelOnly: true, iteration: 9 })).toBe(0)
  })

  test('单行集（review.ts latest+1 特例）', () => {
    expect(nextRetryIndex([{ retryIndex: 7 }])).toBe(8)
  })

  test('parentNodeRunId 缺省字段的行按顶层计（scheduler 行集不带该列时不误滤）', () => {
    expect(nextRetryIndex([{ retryIndex: 4 }], { topLevelOnly: true })).toBe(5)
  })

  test('结构锁：五文件全部经 nextRetryIndex，手写 max-over-retryIndex 归零', () => {
    const files = [
      // RFC-478: the deferred repository preparation left services/task.ts.
      'modules/task-execution/infrastructure/deferredRepositoryPreparation.ts',
      // RFC-685: the review rerun plan moved with the decision into collaboration's application layer.
      'modules/collaboration/application/review/reviewDecision.ts',
      // RFC-689: the frontier mint plan moved with the question dispatch into collaboration's application layer.
      'modules/collaboration/application/questions/questionDispatch.ts',
      // RFC-405: the agent-single run row moved out of nodeMechanics.ts with its body.
      'modules/task-execution/engine/node/agent-single/runAgentSingleNode.ts',
      'modules/task-execution/engine/node/script/runScriptNode.ts',
      'modules/task-execution/engine/node/code-host-call/runCodeHostCallNode.ts',
      // RFC-404: the call-workflow / call-workgroup run row moved out of nodeMechanics.ts.
      'modules/task-execution/engine/node/shared/child-call/runChildCallNode.ts',
    ]
    for (const f of files) {
      const src = readFileSync(resolvePath(import.meta.dir, '..', 'src', f), 'utf8')
      // RFC-287 T8：nodeMechanics.ts 的取行前奏收编进 resolveSchedulerRunRow（与
      // nextRetryIndex 同在 task-execution application），因此它**不再直接调**——改为经收编函数
      // 到达。锁的不变量（铸点一律经单一实现、手写 max-over-retryIndex 归零）没
      // 变，反而更强：nodeMechanics.ts 现在连 retryIndex 都不自己算。
      expect(src).toMatch(/nextRetryIndex\(|resolveSchedulerRunRow\(/)
      // 铸点惯用式归零：max-扫描 与 length-guard 三元。展示/遥测语义的
      // `processRetryIndex: x.retryIndex + 1`（0 基转 1 基）不在锁面。
      expect(/Math\.max\([^)]*retryIndex/.test(src)).toBe(false)
      expect(/length === 0 \? 0 :.*retryIndex/.test(src)).toBe(false)
      expect(/retryIndex: \w+\.retryIndex \+ 1/.test(src)).toBe(false)
    }
    // RFC-405 / RFC-406: the workgroup host (moved out of nodeMechanics.ts) mints no row and must not
    // regrow one.
    const mechanics = readFileSync(
      resolvePath(
        import.meta.dir,
        '..',
        'src',
        'modules/task-execution/engine/node/agent-single/runWorkgroupHost.ts',
      ),
      'utf8',
    )
    expect(/Math\.max\([^)]*retryIndex/.test(mechanics)).toBe(false)
    expect(/length === 0 \? 0 :.*retryIndex/.test(mechanics)).toBe(false)
    expect(
      readFileSync(
        resolvePath(
          import.meta.dir,
          '..',
          'src',
          'modules/task-execution/application/nextRetryIndex.ts',
        ),
        'utf8',
      ),
    ).toContain('export function nextRetryIndex')
  })
})
