import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { dispatchReviewNode } from '@/modules/collaboration/infrastructure/review'
import { rowToDocVersion } from '@/modules/collaboration/domain/reviewDocumentRows'
import { DatabaseCommittedReviewArtifactReader } from '@/modules/collaboration/infrastructure/committedReviewArtifactReader'
import { createFileReviewArtifactContent } from '@/modules/collaboration/infrastructure/local/fileReviewArtifactContent'
import { withO2Closure } from './helpers/o2Closure'
// Regression: when an upstream agent has multiple done node_runs at the same
// iteration — a stale (clarifyIteration=0, retryIndex=N>0) row finished before
// a clarify session opened, plus a fresh (clarifyIteration=1, retryIndex=0)
// row that ran AFTER the user answered clarify questions — dispatchReviewNode
// must pick the freshest by the same comparator the scheduler uses
// (`isFresherNodeRun`: clarifyIteration first, then retryIndex), NOT just
// `desc(retryIndex)`.
//
// Repro from a real failure: task "贪吃蛇" (01KS1N8WVZWE8FTR4K9WSETRNW). The
// agent emitted a docpath port on the clarify-rerun (retryIndex=0,
// clarifyIteration=1), but the stale process-retry row (retryIndex=1,
// clarifyIteration=0) had no docpath — the old retryIndex-only sort picked
// the stale row and the task failed with
// `review-source-port-missing: upstream 'agent_p69bj1' did not emit port 'docpath'`.

import {
  agentFixture,
  nodeRunFixture,
  nodeRunOutputFixture,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'

import type { WorkflowDefinition, WorkflowNode } from '@agent-workflow/shared'

describeEachProvider(
  'dispatchReviewNode upstream selection — clarify rerun must beat stale process retry',
  (harness) => {
    let db: PersistenceDb
    let appHome: string
    let worktree: string

    beforeEach(() => {
      const tmp = mkdtempSync(join(tmpdir(), 'aw-rev-cl-'))
      appHome = join(tmp, 'appHome')
      worktree = join(tmp, 'worktree')
      mkdirSync(appHome, { recursive: true })
      mkdirSync(worktree, { recursive: true })
      db = harness.db
    })

    afterEach(() => {
      rmSync(appHome, { recursive: true, force: true })
      rmSync(worktree, { recursive: true, force: true })
    })

    test('picks the (clarifyIteration=1, retryIndex=0) run over the stale (clarifyIteration=0, retryIndex=1) run', async () => {
      const agentId = ulid()
      const { docVersions } = tablesOf(db)
      await agentFixture(db, {
        id: agentId,
        name: 'doc',
        description: '',
        outputs: JSON.stringify(['docpath']),
        permission: '{}',
        skills: '[]',
        frontmatterExtra: '{}',
        bodyMd: '',
      })

      const definition: WorkflowDefinition = {
        $schema_version: 2,
        inputs: [],
        nodes: [
          { id: 'doc', kind: 'agent-single', agentName: 'doc', promptTemplate: '' } as WorkflowNode,
          { id: 'rev_1', kind: 'review' } as unknown as WorkflowNode,
        ],
        edges: [
          // RFC-354 (schema v6): the reviewed source is the review's inbound edge.
          {
            id: 'e_review',
            source: { nodeId: 'doc', portName: 'docpath' },
            target: { nodeId: 'rev_1', portName: '__review_input__' },
          },
        ],
      }
      const workflowId = ulid()
      await workflowFixture(db, {
        id: workflowId,
        name: 'w',
        description: '',
        definition: JSON.stringify(definition),
        version: 1,
      })

      const taskId = ulid()
      await taskFixture(db, {
        name: 'clarify-rerun-task',
        id: taskId,
        workflowId,
        workflowSnapshot: JSON.stringify(definition),
        repoPath: worktree,
        worktreePath: worktree,
        baseBranch: 'main',
        branch: 'agent-workflow/' + taskId,
        status: 'running',
        inputs: '{}',
        startedAt: Date.now(),
      })
      const task = (await readTaskFixtures(db, { id: taskId }))[0]!

      // Stale row: process retry that ran BEFORE the clarify session. retryIndex
      // is higher than the clarify-rerun's, but clarifyIteration is 0. No
      // docpath port was emitted on this attempt.
      const staleRunId = '01A_STALE' // RFC-074 PR-C: causal ids (clarify rerun minted later wins by id)
      await nodeRunFixture(db, {
        id: staleRunId,
        taskId,
        nodeId: 'doc',
        iteration: 0,
        retryIndex: 1,
        status: 'done',
        startedAt: Date.now() - 1000,
        finishedAt: Date.now() - 500,
      })
      // (Intentionally NO node_run_outputs row for staleRunId — that's the
      // bug shape we're locking out.)

      // Fresh row: clarify-driven continuation rerun at retryIndex=0,
      // clarifyIteration=1 (the clarify-answer rerun mint + isFresherNodeRun in
      // packages/backend/src/modules/task-execution/composition/nodeMechanics.ts). Emitted docpath.
      const clarifyRunId = '01B_CLARIFY'
      await nodeRunFixture(db, {
        id: clarifyRunId,
        taskId,
        nodeId: 'doc',
        iteration: 0,
        retryIndex: 0,
        status: 'done',
        startedAt: Date.now(),
        finishedAt: Date.now(),
      })
      await nodeRunOutputFixture(db, {
        nodeRunId: clarifyRunId,
        portName: 'docpath',
        content: '# approved doc body',
      })

      const reviewNode = definition.nodes.find((n) => n.id === 'rev_1')!
      const result = await dispatchReviewNode(
        withO2Closure({
          db,
          taskId: task.id,
          scopeRoot: task.worktreePath,
          appHome,
          definition,
          node: reviewNode,
          iteration: 0,
        }),
      )

      // Must NOT be `review-source-port-missing` — that'd mean it read the
      // stale row (which has no docpath output).
      expect(result.kind).toBe('awaiting_review')
      const dvs = await db.select().from(docVersions)
      expect(dvs.length).toBe(1)
      // Stronger assertion: archived body must match the clarify rerun's port
      // content, not the stale row's (which has none).
      const onDisk = await new DatabaseCommittedReviewArtifactReader(
        db,
        createFileReviewArtifactContent(appHome),
        epoch2RuntimeTestPorts(db).content,
      ).read(rowToDocVersion(dvs[0]!).bodyPath)
      expect(onDisk).toBe('# approved doc body')
    })
  },
)
