// RFC-108 PR-C T6 (AR-15) + T7 (AR-17) — resume worktree-missing 410 pre-flight
// and cross-node-run all-or-nothing rollback.
//
// 为什么这条测试存在：
//   T6 — worktreeAutoGc 的候选集含 failed/interrupted（恰是 resumable 的状态），
//   开启 GC 时会删掉一个还要 resume 的任务的 worktree。此前 resumeTask 无 worktree
//   存在性前检：CAS 翻 pending → 对不存在的 cwd kick → 脏 500。现加 410 前检（在
//   ownership CAS 之前），任务保持 failed、不被错误复活。
//   T7 — resumeKick 的逐行回滚是「行内」fail-closed，但跨多个 node_run 行时，前一行
//   已 reset（且子进程已杀）后才在后一行发现 snapshot 被 gc-prune → 升级 snapshot-lost，
//   留下半回滚的 worktree。现加跨行 checkOnly 预检：任一行快照缺失则在动任何 worktree
//   之前升级，保证 all-or-nothing。
//
// 确定性：纯本地 git（init/commit/stash create/gc/reset），无网络/clone（同
// scheduler-audit-s11 不加 RUN_GIT_NETWORK 门控）。

import { legacyStashSnapshotFixture } from './helpers/legacyStashSnapshot'
import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'

import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'

import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { createInMemoryDb } from './helpers/sqliteDatabase'

import { getTask } from './helpers/taskDetailRead'
import { snapshotRefName } from '../src/modules/source-control/infrastructure/local/gitRepository'
import { runGit } from '../src/platform/execution/local/gitProcess'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import { createResumeEngine } from './helpers/resumeEngine'

const DEPS_CMD = ['/usr/bin/env', 'true']

interface Harness {
  db: DbClient
  appHome: string
  repoPath: string
  taskId: string
  cleanup: () => void
}

async function buildHarness(): Promise<Harness> {
  const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc108-resume-'))
  const appHome = join(tmp, 'appHome')
  const repoPath = join(tmp, 'repo')
  mkdirSync(appHome, { recursive: true })
  mkdirSync(repoPath, { recursive: true })
  await runGit(repoPath, ['init', '-q', '-b', 'main'])
  await runGit(repoPath, ['config', 'user.email', 't@t.test'])
  await runGit(repoPath, ['config', 'user.name', 't'])
  writeFileSync(join(repoPath, 'README.md'), '# r\n')
  await runGit(repoPath, ['add', '.'])
  await runGit(repoPath, ['commit', '-q', '-m', 'i'])

  const db = createInMemoryDb()
  const definition: WorkflowDefinition = {
    $schema_version: 2,
    inputs: [],
    nodes: [
      { id: 'a', kind: 'agent-single', agentName: 'a', promptTemplate: '' } as WorkflowNode,
      { id: 'b', kind: 'agent-single', agentName: 'b', promptTemplate: '' } as WorkflowNode,
    ],
    edges: [],
  }
  const workflowId = ulid()
  await workflowFixture(db, {
    id: workflowId,
    name: 'w',
    definition: JSON.stringify(definition),
  })
  const taskId = ulid()
  await taskFixture(db, {
    name: 't',
    id: taskId,
    workflowId,
    workflowSnapshot: JSON.stringify(definition),
    repoPath,
    worktreePath: repoPath,
    baseBranch: 'main',
    branch: 'agent-workflow/' + taskId,
    status: 'failed',
    inputs: '{}',
    startedAt: Date.now(),
    finishedAt: Date.now(),
    errorSummary: 'boom',
  })
  return {
    db,
    appHome,
    repoPath,
    taskId,
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  }
}

async function gcPruneNow(repoPath: string): Promise<void> {
  await runGit(repoPath, ['reflog', 'expire', '--expire=now', '--expire-unreachable=now', '--all'])
  await runGit(repoPath, ['gc', '--prune=now', '--quiet'])
}

async function insertFailedRun(
  db: DbClient,
  taskId: string,
  nodeId: string,
  id: string,
  preSnapshot: string | null,
): Promise<void> {
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId,
    iteration: 0,
    retryIndex: 0,
    reviewIteration: 0,
    status: 'failed',
    startedAt: Date.now(),
    finishedAt: Date.now(),
    checkpoints: [{ mountPath: '', preSnapshot: preSnapshot ?? undefined }],
  })
}

describe('RFC-108 T6 (AR-15) — resume worktree-missing 410 pre-flight', () => {
  let h: Harness
  afterEach(() => h?.cleanup())

  test('resume on a gc-reclaimed worktree → clean 410, task NOT flipped to pending', async () => {
    h = await buildHarness()
    // Simulate worktreeAutoGc reclaiming the worktree of a resumable task.
    rmSync(h.repoPath, { recursive: true, force: true })
    // 2026-09-05（5541d8505，macos shard 3/4 单点红，前置条件本身失败：目录还在、resumeTask 没抛）：harness 落盘后
    // macOS runner 上可能还有 git 子进程在目录里收尾，一次 rmSync 赢不了这场竞态。先把「目录确实没了」钉死再讨论 410，
    // 让这条断言只剩「resume 是否重建了目录」一种含义。
    for (let attempt = 0; existsSync(h.repoPath) && attempt < 40; attempt += 1) {
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 50))
      rmSync(h.repoPath, { recursive: true, force: true })
    }
    expect(existsSync(h.repoPath), 'precondition: worktree dir removed before resume').toBe(false)

    // 2026-08-09（RFC-271 T6f2 的 push `9da5cc63`，macos shard 2/4 单点红）：这条
    // 断言此前只取 `err.code`，于是「压根没抛」与「抛了个不带 code 的错」在失败
    // 输出里长得一模一样——CI 只留下 `Expected "task-worktree-missing" / Received
    // undefined`，无从判断到底哪一种，本机 24 次并发复跑全绿也无从推进。
    // 现在把**原始异常**与前置条件一起留在断言里：下次再红，日志直接说明是哪种。
    let caught: unknown
    let threw = false
    try {
      await createResumeEngine(h.db, {
        appHome: h.appHome,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        runConfig: {
          binaryOverride: DEPS_CMD,
        },
      }).resume(h.taskId)
    } catch (err) {
      threw = true
      caught = err
    }
    const detail = threw
      ? `threw ${String((caught as { name?: string })?.name ?? typeof caught)}: ${String(
          (caught as { message?: string })?.message ?? caught,
        )} (code=${String((caught as { code?: string })?.code)})`
      : 'did NOT throw'
    // 前置条件本身也断言出来：worktree 真的没了，才轮得到讨论 410。
    expect(
      existsSync(h.repoPath),
      `precondition: worktree dir removed — resumeTask ${detail}`,
    ).toBe(false)
    expect(threw, `expected a 410 DomainError but resumeTask ${detail}`).toBe(true)
    expect((caught as { code?: string })?.code, detail).toBe('task-worktree-missing')
    expect((caught as { category?: string })?.category, detail).toBe('gone')
    // Critical: the 410 fires BEFORE the ownership CAS — the task is NOT
    // resurrected to pending; it stays failed.
    const t = await getTask(h.db, h.taskId)
    expect(t?.status).toBe('failed')
  })

  test('worktree dir present (even if not git-init) → no false 410 (existsSync gate)', async () => {
    // T6 targets the gc-reclaim case (dir DELETED); a present worktree dir must
    // not false-fire — many repair/resume paths use a present-but-bare stub dir.
    h = await buildHarness()
    rmSync(join(h.repoPath, '.git'), { recursive: true, force: true }) // dir still exists
    let code: string | undefined
    try {
      await createResumeEngine(h.db, {
        appHome: h.appHome,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        runConfig: {
          binaryOverride: DEPS_CMD,
        },
      }).resume(h.taskId)
    } catch (err) {
      code = (err as { code?: string }).code
    }
    // NOT a worktree-missing 410 — the dir exists. (Resume proceeds to pending;
    // any later git failure is a separate path.)
    expect(code).not.toBe('task-worktree-missing')
    expect((await getTask(h.db, h.taskId))?.status).toBe('pending')
  })
})

describe('RFC-108 T7 (AR-17) — cross-node-run all-or-nothing rollback', () => {
  let h: Harness
  afterEach(() => h?.cleanup())

  test('a LATER row gc-pruned snapshot escalates BEFORE the earlier row is reset', async () => {
    h = await buildHarness()
    // Make a.txt tracked so stash-create captures its changes.
    writeFileSync(join(h.repoPath, 'a.txt'), 'base\n')
    await runGit(h.repoPath, ['add', '.'])
    await runGit(h.repoPath, ['commit', '-q', '-m', 'add a'])

    const runA = ulid()
    const runB = ulid()
    // Row A snapshot: PINNED so gc keeps it (RFC-098 snapshot pin).
    writeFileSync(join(h.repoPath, 'a.txt'), 'snapshot-A\n')
    const shaA = await legacyStashSnapshotFixture(h.repoPath, {
      pinRef: snapshotRefName(h.taskId, runA),
    })
    // Row B snapshot: UNPINNED → gc-bait.
    writeFileSync(join(h.repoPath, 'a.txt'), 'snapshot-B\n')
    const shaB = await legacyStashSnapshotFixture(h.repoPath)

    // The shared source-repo odb gets gc'd: shaA (pinned) survives, shaB pruned.
    await gcPruneNow(h.repoPath)

    // The failed attempt's leftover state on disk at resume time.
    writeFileSync(join(h.repoPath, 'a.txt'), 'FAILED-LEFTOVER\n')
    writeFileSync(join(h.repoPath, 'junk.txt'), 'untracked\n')

    await insertFailedRun(h.db, h.taskId, 'a', runA, shaA) // valid snapshot
    await insertFailedRun(h.db, h.taskId, 'b', runB, shaB) // gc-pruned snapshot

    let code: string | undefined
    try {
      await createResumeEngine(h.db, {
        appHome: h.appHome,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        runConfig: {
          binaryOverride: DEPS_CMD,
        },
      }).resume(h.taskId)
    } catch (err) {
      code = (err as { code?: string }).code
    }
    expect(code).toBe('snapshot-lost')

    // Cross-row atomicity: row A's worktree was NOT reset to 'snapshot-A' — the
    // leftover survives because the pre-pass caught row B's missing snapshot
    // BEFORE touching anything.
    expect(readFileSync(join(h.repoPath, 'a.txt'), 'utf-8')).toBe('FAILED-LEFTOVER\n')
    expect(existsSync(join(h.repoPath, 'junk.txt'))).toBe(true)
    // Task ends failed (snapshot-lost), not stuck pending.
    const t = await getTask(h.db, h.taskId)
    expect(t?.status).toBe('failed')
    expect(t?.errorSummary).toBe('snapshot-lost')
  })

  test('all snapshots present → resume proceeds (rolls back, flips pending)', async () => {
    h = await buildHarness()
    writeFileSync(join(h.repoPath, 'a.txt'), 'base\n')
    await runGit(h.repoPath, ['add', '.'])
    await runGit(h.repoPath, ['commit', '-q', '-m', 'add a'])

    const runA = ulid()
    writeFileSync(join(h.repoPath, 'a.txt'), 'snapshot-A\n')
    const shaA = await legacyStashSnapshotFixture(h.repoPath, {
      pinRef: snapshotRefName(h.taskId, runA),
    })
    writeFileSync(join(h.repoPath, 'a.txt'), 'FAILED-LEFTOVER\n')
    await insertFailedRun(h.db, h.taskId, 'a', runA, shaA)

    const after = await createResumeEngine(h.db, {
      appHome: h.appHome,
      schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
        .schedulerDriver,
      runConfig: {
        binaryOverride: DEPS_CMD,
      },
    }).resume(h.taskId)
    expect(after.status).toBe('pending')
    // Row A WAS rolled back to its snapshot (no missing-snapshot escalation).
    expect(readFileSync(join(h.repoPath, 'a.txt'), 'utf-8')).toBe('snapshot-A\n')
  })
})
