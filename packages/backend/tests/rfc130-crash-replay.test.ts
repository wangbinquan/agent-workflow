// RFC-585: these handles come straight from createNodeIso (no Source Control scope); the helper binds the native discard.
import { nativeIsolationCleanup } from './helpers/nativeIsolationCleanup'
import { engineIsoHandle } from './helpers/workspaceRefs'
// RFC-130 D15 / T3c2 — crash-safety: the deriveFrontier merge_state gate + the
// resume-time pending-merge replay.
//
// Simulates a daemon crash in the segment②→③ window: the runner wrote status='done'
// but merge-back never ran (merge_state='pending-merge', delta pinned in iso_node_tree
// only). On the next runTask (resume) the replay must merge the pinned delta into the
// canonical worktree and flip merge_state='merged' — WITHOUT re-running the agent — so
// the frontier gate (which excludes non-'merged' done rows) then lets the task finish.

import {
  agentFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'
import type { WorkflowDefinition } from '@agent-workflow/shared'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import {
  createNodeIso,
  snapshotNodeIsoFinal,
} from '@/modules/source-control/infrastructure/local/nodeIsolation'
import { discardNodeIso } from '@/modules/task-execution/engine/kernel/isolationCleanup'
import type { NativeCanonRepo as CanonRepo } from '@/modules/source-control/infrastructure/local/nativeIsolationHandle'
import { deriveFrontier } from './helpers/frontierSelection'
import { runTaskWithRealTestTopology as runTask } from './helpers/taskExecutionTestTopology'
import { runGit } from '../src/platform/execution/local/gitProcess'

interface Harness {
  db: DbClient
  appHome: string
  worktreePath: string
  cleanup: () => void
}
async function buildHarness(): Promise<Harness> {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc130-crash-'))
  const worktreePath = join(appHome, 'wt')
  mkdirSync(worktreePath, { recursive: true })
  await runGit(worktreePath, ['init', '-q', '-b', 'main'])
  await runGit(worktreePath, ['config', 'user.email', 't@e.com'])
  await runGit(worktreePath, ['config', 'user.name', 'T'])
  writeFileSync(join(worktreePath, 'base.txt'), 'base\n')
  await runGit(worktreePath, ['add', '.'])
  await runGit(worktreePath, ['commit', '-q', '-m', 'init'])
  return {
    db: createInMemoryDb(),
    appHome,
    worktreePath,
    cleanup: () => rmSync(appHome, { recursive: true, force: true }),
  }
}

describe('RFC-130 crash replay (D15 gate + T3c2 replay)', () => {
  let h: Harness
  beforeEach(async () => {
    h = await buildHarness()
  })
  afterEach(() => h.cleanup())

  test('deriveFrontier gate: a done row with merge_state != merged is NOT complete', async () => {
    const def: WorkflowDefinition = {
      $schema_version: 1,
      inputs: [],
      nodes: [
        { id: 'A', kind: 'agent-single', agentName: 'a' },
        { id: 'B', kind: 'agent-single', agentName: 'b' },
      ],
      edges: [
        {
          id: 'eAB',
          source: { nodeId: 'A', portName: 'summary' },
          target: { nodeId: 'B', portName: 'in' },
        },
      ],
    }
    const scopeNodes = def.nodes
    const scopeIds = new Set(['A', 'B'])
    const upstreamsOf = new Map([['B', ['A']]])
    const mkRow = (mergeState: string | null) =>
      ({
        seq: null,
        containerRunId: null,
        supersededByReview: null,
        wrapperProgressJson: null,

        id: 'r-A',
        taskId: 't',
        nodeId: 'A',
        status: 'done',
        cause: 'initial',
        retryIndex: 0,
        iteration: 0,
        shardKey: null,
        parentNodeRunId: null,
        reviewIteration: 0,
        consumedUpstreamRunsJson: null,
        mergeState,
      }) as unknown as Parameters<typeof deriveFrontier>[0][number]

    const empty = new Set<string>()
    const front = async (mergeState: string | null) =>
      await deriveFrontier(
        [mkRow(mergeState)],
        def,
        scopeNodes,
        scopeIds,
        { containerRunId: null, iteration: 0 },
        upstreamsOf,
        empty,
        empty,
        empty,
      )
    // pending-merge → A NOT complete → B not ready.
    expect((await front('pending-merge')).ready).not.toContain('B')
    // merged → A complete → B ready.
    expect((await front('merged')).ready).toContain('B')
    // legacy NULL → A complete (golden-lock) → B ready.
    expect((await front(null)).ready).toContain('B')
  })

  test('resume replays a pending-merge delta into canonical, then the task finishes', async () => {
    await agentFixture(h.db, {
      id: ulid(),
      name: 'a',
      description: '',
      outputs: JSON.stringify(['summary']),
      permission: '{}',
      skills: '[]',
      frontmatterExtra: '{}',
      bodyMd: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    const def: WorkflowDefinition = {
      $schema_version: 1,
      inputs: [],
      nodes: [{ id: 'A', kind: 'agent-single', agentName: 'a' }],
      edges: [],
    }
    const workflowId = ulid()
    const taskId = ulid()
    await workflowFixture(h.db, {
      id: workflowId,
      name: 'wf',
      definition: JSON.stringify(def),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
    await taskFixture(h.db, {
      id: taskId,
      name: 'fixture',
      workflowId,
      workflowSnapshot: JSON.stringify(def),
      repoPath: h.worktreePath,
      worktreePath: h.worktreePath,
      baseBranch: 'main',
      branch: `agent-workflow/${taskId}`,
      status: 'pending', // resume: runTask CAS-claims pending → running
      inputs: '{}',
      startedAt: Date.now(),
    })

    // Fabricate the crash state: build a real iso, write the node's product into it,
    // pin the node_tree, then throw away the iso worktree (as a crash would) — only
    // the pinned shas survive on the node_run row.
    const canonRepos: CanonRepo[] = [
      {
        repoPath: h.worktreePath,
        worktreePath: h.worktreePath,
        mountPath: '',
        baseBranch: 'main',
      },
    ]
    const handle = await createNodeIso({ appHome: h.appHome, taskId, nodeRunId: 'r-A', canonRepos })
    writeFileSync(join(handle.repos[0]!.isoWorktreePath, 'produced.txt'), 'by node A\n')
    const nodeTrees = await snapshotNodeIsoFinal(handle)
    await discardNodeIso(nativeIsolationCleanup(), engineIsoHandle(handle)) // simulate the worktree being gone after a crash

    const nrId = ulid()
    await nodeRunFixture(h.db, {
      id: nrId,
      taskId,
      nodeId: 'A',
      status: 'done', // runner wrote done…
      startedAt: Date.now(),
      mergeState: 'pending-merge', // …but merge-back never ran
      checkpoints: [
        { mountPath: '', isolationBase: handle.repos[0]!.baseSnapshot, nodeTree: nodeTrees[''] },
      ],
    })
    await nodeRunOutputFixture(h.db, { nodeRunId: nrId, portName: 'summary', content: 'ok' })

    // canonical does NOT yet have the produced file (delta lives only in the pin).
    expect(existsSync(join(h.worktreePath, 'produced.txt'))).toBe(false)

    await runTask({ taskId, db: h.db, appHome: h.appHome })

    // Replay merged the pinned delta into canonical + flipped merge_state; task done.
    expect(readFileSync(join(h.worktreePath, 'produced.txt'), 'utf-8')).toBe('by node A\n')
    const row = (await readNodeRunFixtures(h.db, { id: nrId }))[0]
    expect(row?.mergeState).toBe('merged')
    const t = (await readTaskFixtures(h.db, { id: taskId }))[0]
    expect(t?.status).toBe('done')
  })
})
