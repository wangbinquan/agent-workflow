import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { decodeTaskRollbackCheckpoints } from '@/modules/task-execution/infrastructure/migration/run/legacyCheckpointCodec'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// LOCKS: RFC-066 PR-B T13 — resume per-repo rollback. The single-repo path
// RFC-165: multi-repo/pre-created PATH bodies are the framework-internal face
// now (the wire is URL-only) — bodies are cast through the internal
// RepoSourceSpec widening; runtime behavior is byte-identical to pre-165.
// must stay byte-baseline (read `pre_snapshot`, roll `task.worktreePath`);
// the multi-repo path reads `pre_snapshot_repos_json` as a `{dirName: sha}`
// map and rolls each sub-worktree independently.
//
// Setup pattern for each test:
//   1. write a tracked file with a "snapshot-time" body
//   2. capture a git stash sha (non-empty because the worktree has
//      uncommitted changes vs HEAD)
//   3. mutate the file again to a "post-mutation" body
//   4. flip the task to a resumable status and call resumeTask
//   5. assert the file reverts to the snapshot-time body (rollback applied
//      the stash) — proves the helper followed the right code path.

import { legacyStashSnapshotFixture } from './helpers/legacyStashSnapshot'
import {
  nodeRunFixture,
  patchTaskFixture,
  workflowFixture,
  readNodeRunFixtures,
  checkpointValues,
} from './helpers/model'

import { afterEach, describe, expect, test } from 'bun:test'
import type { StartTask } from '@agent-workflow/shared'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { removeTempDirSync } from './fixtures/tempDir'
import { getTask } from './helpers/taskDetailRead'
import { launchTestTask, launchTestTaskWithLocalRepo } from './helpers/productionTaskLaunch'
import { runGit } from '../src/platform/execution/local/gitProcess'
import { seedRepoGroup } from './helpers/repoGroupFixture'
import { createResumeEngine } from './helpers/resumeEngine'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'

interface Harness {
  db: DbClient
  appHome: string
  repos: string[]
  cleanup: () => void
}

async function buildHarness(repoCount: number): Promise<Harness> {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc066-rb-home-'))
  const reposParent = mkdtempSync(join(tmpdir(), 'aw-rfc066-rb-repos-'))
  const repos: string[] = []
  for (let i = 0; i < repoCount; i++) {
    const repoPath = mkdtempSync(join(reposParent, `r${i}-`))
    await runGit(repoPath, ['init', '-q', '-b', 'main'])
    await runGit(repoPath, ['config', 'user.email', 't@t'])
    await runGit(repoPath, ['config', 'user.name', 'T'])
    writeFileSync(join(repoPath, 'data.txt'), `repo-${i} HEAD\n`)
    await runGit(repoPath, ['add', '.'])
    await runGit(repoPath, ['commit', '-q', '-m', 'init'])
    repos.push(repoPath)
  }
  const db = createInMemoryDb()
  await workflowFixture(db, {
    id: 'wf-rb',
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

describe('RFC-066 PR-B T13 — resume per-repo rollback', () => {
  let h: Harness
  afterEach(() => h?.cleanup())

  test('B19 single-repo: rollback uses the root checkpoint only', async () => {
    h = await buildHarness(1)
    const task = await launchTestTaskWithLocalRepo(
      {
        workflowId: 'wf-rb',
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
        awaitScheduler: true,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
      },
    )
    // Snapshot-time body: a non-trivial mutation against HEAD so the stash
    // is non-empty and the apply step is meaningful.
    writeFileSync(join(task.worktreePath, 'data.txt'), 'SNAPSHOT-TIME\n')
    const snapSha = await legacyStashSnapshotFixture(task.worktreePath)
    expect(snapSha).not.toBe('') // non-empty stash captured
    // Mutate again to a different bad state — resume must throw away this
    // body and restore the snapshot-time body.
    writeFileSync(join(task.worktreePath, 'data.txt'), 'POST-MUTATION\n')

    await nodeRunFixture(h.db, {
      id: 'nr-single',
      taskId: task.id,
      nodeId: 'fake-node',
      status: 'failed',
      checkpoints: [{ mountPath: '', preSnapshot: snapSha }],
    })
    await patchTaskFixture(h.db, { id: task.id }, { status: 'failed' })

    await createResumeEngine(h.db, {
      appHome: h.appHome,
      schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
        .schedulerDriver,
    }).resume(task.id)

    expect(readFileSync(join(task.worktreePath, 'data.txt'), 'utf-8')).toBe('SNAPSHOT-TIME\n')
    const rerow = (await readNodeRunFixtures(h.db, { id: 'nr-single' }))[0]!
    expect(rerow.checkpoints.map((checkpoint) => checkpoint.mountPath)).toEqual([''])
    expect(checkpointValues(rerow.checkpoints, 'preSnapshot')).toEqual({ '': snapSha })
  }, 60_000)

  test('B20 multi-repo: rollback honors mount checkpoints; each sub-worktree restored independently', async () => {
    h = await buildHarness(2)
    const task = await launchTestTask(
      {
        workflowId: 'wf-rb',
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
        awaitScheduler: true,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
      },
    )
    const r0 = task.repos[0]!
    const r1 = task.repos[1]!
    // Snapshot-time body per repo (different content so we can tell them apart).
    writeFileSync(join(r0.worktreePath, 'data.txt'), 'SNAP-A\n')
    writeFileSync(join(r1.worktreePath, 'data.txt'), 'SNAP-B\n')
    const shaA = await legacyStashSnapshotFixture(r0.worktreePath)
    const shaB = await legacyStashSnapshotFixture(r1.worktreePath)
    expect(shaA).not.toBe('')
    expect(shaB).not.toBe('')
    // Mutate each further.
    writeFileSync(join(r0.worktreePath, 'data.txt'), 'MUTATED-A\n')
    writeFileSync(join(r1.worktreePath, 'data.txt'), 'MUTATED-B\n')

    await nodeRunFixture(h.db, {
      id: 'nr-multi',
      taskId: task.id,
      nodeId: 'fake-node',
      status: 'failed',
      checkpoints: [
        { mountPath: r0.worktreeDirName, preSnapshot: shaA },
        { mountPath: r1.worktreeDirName, preSnapshot: shaB },
      ],
    })
    await patchTaskFixture(h.db, { id: task.id }, { status: 'failed' })

    await createResumeEngine(h.db, {
      appHome: h.appHome,
      schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
        .schedulerDriver,
    }).resume(task.id)

    expect(readFileSync(join(r0.worktreePath, 'data.txt'), 'utf-8')).toBe('SNAP-A\n')
    expect(readFileSync(join(r1.worktreePath, 'data.txt'), 'utf-8')).toBe('SNAP-B\n')
  }, 60_000)

  test('B21 multi-repo: malformed historical checkpoints decode to no rollback and resume succeeds', async () => {
    h = await buildHarness(2)
    const task = await launchTestTask(
      {
        workflowId: 'wf-rb',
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
        awaitScheduler: true,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
      },
    )
    // Epoch 1's malformed map cannot be stored in epoch 2. Keep its decode assertion,
    // then exercise resume with the resulting absence of usable checkpoint data.
    const decoded = decodeTaskRollbackCheckpoints(
      {
        id: 'nr-malformed',
        preSnapshotReposJson: '{not valid json',
        preSnapshot: '',
      },
      task.repos.map((repo) => repo.worktreeDirName),
    )
    expect(decoded.checkpointParseError).not.toBeNull()
    expect(decoded.checkpoints).toEqual([])
    await nodeRunFixture(h.db, {
      id: decoded.id,
      taskId: task.id,
      nodeId: 'fake-node',
      status: 'failed',
      checkpoints: decoded.checkpoints,
    })
    await patchTaskFixture(h.db, { id: task.id }, { status: 'failed' })

    // Should NOT throw.
    await createResumeEngine(h.db, {
      appHome: h.appHome,
      schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
        .schedulerDriver,
    }).resume(task.id)

    const t = await getTask(h.db, task.id)
    expect(t).not.toBeNull()
    // resumeTask flips status to 'pending' on successful resume entry.
    expect(t!.status).toBe('pending')
  }, 60_000)
})
