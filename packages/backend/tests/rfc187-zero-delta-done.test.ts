import { NODE_EXECUTION_SOURCE } from './helpers/executionMechanismSources'
// RFC-187 §4 (audit design/workgroup-e2e-audit.md §4, new finding) — probe A: a fan-out
// where both writers wrote to the LEADER's iso via an absolute path baked into the briefs;
// their own isos stayed empty → merge-back merged nothing → canonical empty but the task
// reported `done`. Silent zero-delta success with no guard. Fix: detect done-with-zero-
// canonical-delta and post a non-blocking warn, plus tell the leader (protocol) to brief
// RELATIVE paths so workers write inside their own worktree.

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
// RFC-359 W4-D19c-tail：判据改指生产那份（中立回合驱动）。
import {
  detectZeroDeltaDone,
  warnIfZeroDelta,
} from '@/modules/task-execution/engine/task/workgroup/workgroupTurns'

describe('RFC-187 §4 — detectZeroDeltaDone', () => {
  test('zero files + completed work = suspect (probe A shape)', () => {
    expect(detectZeroDeltaDone(0, 1)).toBe(true)
    expect(detectZeroDeltaDone(0, 3)).toBe(true)
  })

  test('zero files + NO completed work = not suspect (nothing was expected)', () => {
    expect(detectZeroDeltaDone(0, 0)).toBe(false)
  })

  test('files changed = not suspect (outputs merged)', () => {
    expect(detectZeroDeltaDone(1, 1)).toBe(false)
    expect(detectZeroDeltaDone(5, 3)).toBe(false)
  })
})

describe('RFC-187 §4 — source locks', () => {
  test('RFC-274 discussion output skips the hook before any git work; files preserves it', async () => {
    let calls = 0
    const host = {
      getCanonicalFilesChanged: async () => {
        calls += 1
        return 1
      },
    }
    const snapshot = {
      taskId: 't1',
      config: { mode: 'leader_worker', outputContract: 'discussion' },
      assignments: [{ status: 'done' }],
      messages: [],
    }
    const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    const persistence = { commit: async () => ({ committed: true, mintedRuns: [] }) }
    const call = async (): Promise<void> => {
      await warnIfZeroDelta({
        persistence: persistence as never,
        snapshot: snapshot as never,
        host: host as never,
        log: log as never,
      })
    }
    await call()
    expect(calls).toBe(0)

    snapshot.config.outputContract = 'files'
    await call()
    expect(calls).toBe(1)
  })

  test('the leader protocol tells briefs to use relative, not absolute, paths', () => {
    // RFC-359 T7e：协议块渲染器迁到 application/workgroups/workgroupProtocol.ts（两 provider 共用），锁跟着搬。
    const ctx = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'domain',
        'workgroup',
        'protocol.ts',
      ),
      'utf8',
    )
    expect(ctx).toContain('RELATIVE path')
    expect(ctx).toMatch(/never[\s\S]{0,40}absolute path/)
  })

  test('the engine wires a zero-delta warn on done (both the gated and un-gated finish)', () => {
    // RFC-359 W4-D19c-tail：legacy 工作组引擎岛已退役，两条收场路径都在中立驱动里。
    const runner = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'engine',
        'task',
        'workgroup',
        'workgroupTurns.ts',
      ),
      'utf8',
    )
    // 自主 done 与闸门批准 done 两条收场路径各叫一次。
    const calls = runner.split('warnIfZeroDelta(').length - 1
    expect(calls).toBeGreaterThanOrEqual(3) // 1 处定义 + 2 处调用
    // The canonical-diff hook is provided by task-execution node mechanics, not the engine.
    // RFC-406: it moved with the workgroup engine hooks into composition/nodeExecution.ts.
    const nodeMechanics = NODE_EXECUTION_SOURCE
    expect(nodeMechanics).toContain('getCanonicalFilesChanged')
  })

  // Codex impl-gate P1 — the hook used to diff `task.worktreePath`, which for a MULTI-REPO
  // task is a non-git parent container: git threw, warnIfZeroDeltaDone swallowed it, and
  // the warning silently never fired for multi-repo tasks at all. It must diff EVERY repo
  // at its own worktree/base.
  test('the hook sums the delta per-repo (not the non-git multi-repo parent container)', () => {
    const nodeMechanics = NODE_EXECUTION_SOURCE
    // RFC-414: the per-repo git reads are infrastructure/local/canonicalDelta.ts; the hook hands it the
    // execution state's repositories.
    const canonicalDelta = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'infrastructure',
        'local',
        'canonicalDelta.ts',
      ),
      'utf8',
    )
    // RFC-725: through the deployment's workspace git operations the drive carries.
    expect(nodeMechanics).toContain(
      'countCanonicalFilesChanged(state.repos, state.opts.workspaceGitOperations)',
    )
    // per-repo worktree+base, not the task-level parent.
    // RFC-727: the engine's mounts carry the workspace reference (minted where the drive loads them); compared without
    // whitespace, the call still diffs every repository at its own worktree and base.
    expect(canonicalDelta.replace(/\s+/g, '')).toContain(
      'git.filesChanged(r.worktreePath,r.baseCommitasstring)',
    )
    expect(`${nodeMechanics}\n${canonicalDelta}`).not.toContain(
      'filesChanged(task.worktreePath, task.baseCommit)',
    )
    // and SchedulerState.repos carries the per-repo base that makes it possible.
    // RFC-412: the execution state type moved into task-execution composition (assembly only).
    const mechanicsState = readFileSync(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'composition',
        'taskMechanicsState.ts',
      ),
      'utf8',
    )
    // RFC-395 II-a A2: per-repository base comes from the shared TaskRepo contract. RFC-727: the engine's own mount type
    // (task-execution ports) keeps every field of the domain's mount but the two references, which it brands.
    expect(mechanicsState).toContain('readonly repos: TaskEngineMount[]')
    const engineMount = readFileSync(
      resolve(
        import.meta.dir,
        '../src/modules/task-execution/application/ports/taskEngineMount.ts',
      ),
      'utf8',
    )
    expect(engineMount).toContain(
      "TaskEngineMount extends Omit<TaskRepositoryMount, 'repoPath' | 'worktreePath'>",
    )
    const repositoryContract = readFileSync(
      resolve(import.meta.dir, '../src/modules/task-execution/domain/taskRepository.ts'),
      'utf8',
    )
    expect(repositoryContract).toContain(
      "TaskRepositoryMount extends Omit<TaskRepo, 'repoIndex' | 'worktreeDirName'>",
    )
    const taskRepo = readFileSync(
      resolve(import.meta.dir, '../../shared/src/schemas/task.ts'),
      'utf8',
    )
    expect(taskRepo).toContain('baseCommit: z.string().nullable()')
    expect(canonicalDelta).toContain('repos.filter((r) => r.baseCommit !== null)')
  })
})
