import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// RFC-089 P3 — getTaskStructuralDiff node scope must work for multi-repo tasks.
// RFC-165: multi-repo/pre-created PATH bodies are the framework-internal face
// now (the wire is URL-only) — bodies are cast through the internal
// RepoSourceSpec widening; runtime behavior is byte-identical to pre-165.
// It threw `structural-node-scope-multi-repo-unsupported` before; it now resolves
// + computes per repo (reusing resolveNodeScope over each repo's
// `pre_snapshot_repos_json` column via perRepoNodeRuns) and merges. This locks:
//   (1) the unsupported throw is GONE,
//   (2) the multi-repo branch runs and degrades gracefully when a snapshot isn't
//       resolvable (instead of 500-ing),
//   (3) an unknown nodeRunId is a clean 404, not the old blanket throw.
// The happy-path per-repo resolution + prefixed merge are unit-covered in
// structural-diff-refselect.test.ts and structural-diff-multi-repo-merge.test.ts.

import { nodeRunFixture, workflowFixture } from './helpers/model'
import { afterEach, describe, expect, test } from 'bun:test'
import type { StartTask } from '@agent-workflow/shared'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { removeTempDirSync } from './fixtures/tempDir'
import { getTaskStructuralDiff as getTaskStructuralDiffWithPort } from '../src/modules/workspace-insight/application/structuralDiff/taskStructuralDiff'
import { localCodeReviewReads } from './helpers/workspaceInsightReads'
import { createTaskInsightSnapshotQuery } from '@/modules/task-execution/infrastructure/taskInsightSnapshotQuery'
import { launchTestTask } from './helpers/productionTaskLaunch'
import { runGit } from '../src/platform/execution/local/gitProcess'
import { seedRepoGroup } from './helpers/repoGroupFixture'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'

const getTaskStructuralDiff = (
  db: DbClient,
  ...args: Parameters<typeof getTaskStructuralDiffWithPort> extends [unknown, ...infer Rest]
    ? Rest
    : never
) =>
  getTaskStructuralDiffWithPort(localCodeReviewReads(createTaskInsightSnapshotQuery(db)), ...args)

interface Harness {
  db: DbClient
  appHome: string
  repos: string[]
  cleanup: () => void
}

async function buildHarness(repoCount: number): Promise<Harness> {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc089-node-home-'))
  const reposParent = mkdtempSync(join(tmpdir(), 'aw-rfc089-node-repos-'))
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
    id: 'wf-node',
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

async function twoRepoTask(h: Harness) {
  return launchTestTask(
    {
      workflowId: 'wf-node',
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
}

// RFC-254: file:// git clone is slow on Windows; the default 5s timeout kills
// the in-flight clone (reported as 'git clone failed'). 60s gives it headroom.

describe('RFC-089 P3 — structural node scope, multi-repo', () => {
  let h: Harness
  afterEach(() => h?.cleanup())

  test('per-repo branch runs (no `unsupported` throw) and degrades gracefully', async () => {
    h = await buildHarness(2)
    const task = await twoRepoTask(h)
    expect(task.repos.length).toBe(2)
    // A node_run with a per-repo snapshot map. The shas are not real git objects,
    // so per-repo compute fails → caught → graceful 'pruned'. The POINT is the
    // multi-repo branch runs at all instead of throwing unsupported.
    const nrId = 'nr-multi'
    await nodeRunFixture(h.db, {
      id: nrId,
      taskId: task.id,
      nodeId: 'n1',
      status: 'done',
      startedAt: Date.now(),
      checkpoints: [
        { mountPath: task.repos[0]!.worktreeDirName, preSnapshot: 'deadbeef'.repeat(5) },
        { mountPath: task.repos[1]!.worktreeDirName, preSnapshot: 'deadbeef'.repeat(5) },
      ],
    })

    const diff = await getTaskStructuralDiff(h.db, task.id, 'node', nrId)
    expect(diff.scope).toBe('node')
    expect(diff.nodeRunId).toBe(nrId)
    // All repos' snapshots unresolvable → pruned (graceful), not a 500/throw.
    expect(diff.status).toBe('pruned')
    expect(diff.degradedReason).toBe('snapshot-pruned')
  }, 60_000)

  test('a node that wrote no repo (no snapshot map) → readonly, not unsupported', async () => {
    h = await buildHarness(2)
    const task = await twoRepoTask(h)
    const nrId = 'nr-readonly'
    await nodeRunFixture(h.db, {
      id: nrId,
      taskId: task.id,
      nodeId: 'n1',
      status: 'done',
      startedAt: Date.now(),
      // No checkpoint → the node wrote nothing → readonly per repo.
    })
    const diff = await getTaskStructuralDiff(h.db, task.id, 'node', nrId)
    expect(diff.scope).toBe('node')
    expect(diff.degradedReason).toBe('readonly-node-no-snapshot')
  }, 60_000)

  test('unknown nodeRunId in a multi-repo task → node-run-not-found (not unsupported)', async () => {
    h = await buildHarness(2)
    const task = await twoRepoTask(h)
    await expect(getTaskStructuralDiff(h.db, task.id, 'node', 'does-not-exist')).rejects.toThrow(
      /not found/,
    )
  }, 60_000)
})
