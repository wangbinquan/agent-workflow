import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// LOCKS: RFC-066 PR-B T12 — getTaskDiff multi-repo concatenation.
// RFC-165: multi-repo/pre-created PATH bodies are the framework-internal face
// now (the wire is URL-only) — bodies are cast through the internal
// RepoSourceSpec widening; runtime behavior is byte-identical to pre-165.
//
// Cases covered:
//   B16 single-repo task: diff response shape byte-baseline against
//       pre-RFC-066 (baseCommit non-null, diff body contains the worktree
//       change, no `# === Repo:` header injection).
//   B17 two repos, both with changes: response wraps each repo's diff in a
//       `# === Repo: <basename> ===\n` header, repos appear in repoIndex
//       order, baseCommit is null, truncated is false.
//   B18 one repo has zero changes: that repo's section (including header)
//       is silently dropped; only the changed repo appears in output.

import { Paths } from '@/platform/configuration/installationPaths'
import { workflowFixture } from './helpers/model'
import { afterEach, describe, expect, test } from 'bun:test'
import type { StartTask } from '@agent-workflow/shared'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { removeTempDirSync } from './fixtures/tempDir'
import { launchTestTask, launchTestTaskWithLocalRepo } from './helpers/productionTaskLaunch'
import { taskDiffProjection } from '../src/modules/task-execution/application/taskRoutes/taskRouteQueries'
import { taskRouteReadsFor } from './helpers/taskRouteReads'
import { runGit } from '../src/platform/execution/local/gitProcess'
import { seedRepoGroup } from './helpers/repoGroupFixture'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import { createFileRepositoryWorkspaceReadQueries } from '@/modules/source-control/composition'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

interface Harness {
  db: DbClient
  appHome: string
  repos: string[]
  cleanup: () => void
}

async function buildHarness(repoCount: number): Promise<Harness> {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc066-diff-home-'))
  const reposParent = mkdtempSync(join(tmpdir(), 'aw-rfc066-diff-repos-'))
  const repos: string[] = []
  for (let i = 0; i < repoCount; i++) {
    const repoPath = mkdtempSync(join(reposParent, `r${i}-`))
    await runGit(repoPath, ['init', '-q', '-b', 'main'])
    await runGit(repoPath, ['config', 'user.email', 't@t'])
    await runGit(repoPath, ['config', 'user.name', 'T'])
    writeFileSync(join(repoPath, 'README.md'), `# repo-${i}\n`)
    await runGit(repoPath, ['add', '.'])
    await runGit(repoPath, ['commit', '-q', '-m', 'init'])
    repos.push(repoPath)
  }
  const db = createInMemoryDb()
  await workflowFixture(db, {
    id: 'wf-diff',
    name: 'wf',
    definition: JSON.stringify({ $schema_version: 1, inputs: [], nodes: [], edges: [] }),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  return {
    db,
    appHome,
    repos,
    cleanup: () => {
      removeTempDirSync(appHome)
      removeTempDirSync(reposParent)
    },
  }
}

// RFC-254: file:// git clone is slow on Windows; the default 5s timeout kills
// the in-flight clone (reported as 'git clone failed'). 60s gives it headroom.

describe('RFC-066 PR-B T12 — getTaskDiff multi-repo concat', () => {
  let h: Harness
  afterEach(() => h?.cleanup())

  test('B16 single-repo task: baseline diff shape (baseCommit non-null, no `# === Repo:` header)', async () => {
    h = await buildHarness(1)
    const task = await launchTestTaskWithLocalRepo(
      {
        workflowId: 'wf-diff',
        name: 't',
        repoPath: h.repos[0]!,
        baseBranch: 'main',
        inputs: {},
      },
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        appHome: h.appHome,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
      },
    )
    // Stage a change inside the worktree so the diff is non-empty.
    writeFileSync(join(task.worktreePath, 'README.md'), '# repo-0 (mutated)\n')
    const diff = await taskDiffProjection(
      {
        workspaceReads: createFileRepositoryWorkspaceReadQueries({ appHome: Paths.root }),
        reads: taskRouteReadsFor(h.db, { createWorkflowExecutionQueries }),
      },
      task.id,
    )
    expect(diff.baseCommit).not.toBeNull()
    expect(diff.truncated).toBe(false)
    expect(diff.diff).toContain('README.md')
    expect(diff.diff.includes('# === Repo:')).toBe(false)
  }, 60_000)

  test('B17 two repos both with changes: concat with `# === Repo:` headers per repo in repoIndex order, baseCommit null', async () => {
    h = await buildHarness(2)
    const task = await launchTestTask(
      {
        workflowId: 'wf-diff',
        name: 't',
        repoGroupId: await seedRepoGroup(h.db, h.appHome, [h.repos[0]!, h.repos[1]!]),
        inputs: {},
      } as unknown as StartTask,
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        appHome: h.appHome,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
      },
    )
    // Each sub-worktree gets a tracked-file mutation so the per-repo diff
    // is non-empty.
    const wtA = join(task.worktreePath, task.repos[0]!.worktreeDirName)
    const wtB = join(task.worktreePath, task.repos[1]!.worktreeDirName)
    writeFileSync(join(wtA, 'README.md'), '# repo-A mutated\n')
    writeFileSync(join(wtB, 'README.md'), '# repo-B mutated\n')

    const diff = await taskDiffProjection(
      {
        workspaceReads: createFileRepositoryWorkspaceReadQueries({ appHome: Paths.root }),
        reads: taskRouteReadsFor(h.db, { createWorkflowExecutionQueries }),
      },
      task.id,
    )
    expect(diff.baseCommit).toBeNull()
    expect(diff.truncated).toBe(false)
    // Both per-repo headers are present, in repoIndex order.
    const aHeaderIdx = diff.diff.indexOf(`# === Repo: ${task.repos[0]!.worktreeDirName} ===`)
    const bHeaderIdx = diff.diff.indexOf(`# === Repo: ${task.repos[1]!.worktreeDirName} ===`)
    expect(aHeaderIdx).toBeGreaterThanOrEqual(0)
    expect(bHeaderIdx).toBeGreaterThan(aHeaderIdx)
    // Each repo's own README change is in the diff body.
    expect(diff.diff).toContain('repo-A mutated')
    expect(diff.diff).toContain('repo-B mutated')
  }, 60_000)

  test('B18 one of two repos has zero changes → its header + section is silently dropped', async () => {
    h = await buildHarness(2)
    const task = await launchTestTask(
      {
        workflowId: 'wf-diff',
        name: 't',
        repoGroupId: await seedRepoGroup(h.db, h.appHome, [h.repos[0]!, h.repos[1]!]),
        inputs: {},
      } as unknown as StartTask,
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        appHome: h.appHome,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
      },
    )
    // Only repo A mutated; B stays clean.
    const wtA = join(task.worktreePath, task.repos[0]!.worktreeDirName)
    writeFileSync(join(wtA, 'README.md'), '# repo-A mutated\n')

    const diff = await taskDiffProjection(
      {
        workspaceReads: createFileRepositoryWorkspaceReadQueries({ appHome: Paths.root }),
        reads: taskRouteReadsFor(h.db, { createWorkflowExecutionQueries }),
      },
      task.id,
    )
    expect(diff.baseCommit).toBeNull()
    expect(diff.truncated).toBe(false)
    expect(diff.diff).toContain(`# === Repo: ${task.repos[0]!.worktreeDirName} ===`)
    // The clean repo's header is NOT emitted.
    expect(diff.diff.includes(`# === Repo: ${task.repos[1]!.worktreeDirName} ===`)).toBe(false)
    expect(diff.diff).toContain('repo-A mutated')
  }, 60_000)
})
