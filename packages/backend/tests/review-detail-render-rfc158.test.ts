import { taskExecutionParticipants } from './helpers/taskExecutionParticipantBindings'
import { seedNodeRunDisplayEvidence } from './helpers/rfc395Q1Evidence'
import { eq } from 'drizzle-orm'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { legacyContentRef } from '@/platform/content/contentRef'
import { tablesOf, type PersistenceTables } from '@/platform/persistence/sessionTables'
// RFC-158 — getReviewDetail robustness the canvas nav oracle depends on:
//   R2b: the summary is built DIRECTLY by nodeRunId, not by scanning
//        listReviewSummaries(limit: 500) — so a review whose doc_versions aged
//        out of the global newest-500 window still renders (was a silent 404).
//   R6:  a single-doc review whose body FILE is missing renders with body=''
//        (the multi-doc path already tolerated it) — so "has doc_version ⟹
//        getReviewDetail renders" holds, which is what reviewNavKind !== null
//        promises the canvas.
// RFC-359: seed the 600 unrelated reviews in bounded batches. The PostgreSQL
// CI timeout happened during their 1,200 individual writes, before the query.

import {
  type NodeRunFixtureSpec,
  nodeRunFixture,
  taskFixture,
  workflowFixture,
} from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'

import { queryWrite } from '@/platform/persistence/queryHelpers'
import { setDefaultTimeout, afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { insertInBatches } from '../src/platform/persistence/batchInsert'
import { getReviewDetail, listReviewSummaries } from '@/modules/collaboration/infrastructure/review'
import { resetBroadcastersForTests } from '../src/platform/websocket/broadcaster'
import { describeEachProvider } from './helpers/eachProvider'

// Seeding all 600 unrelated reviews with required run identities take about 6 s per CI-scaled case; allow 20 s.
setDefaultTimeout(20000)

async function seedTaskAndWorkflow(db: PersistenceDb): Promise<{ taskId: string }> {
  const wfId = ulid()
  await workflowFixture(db, {
    id: wfId,
    name: 'wf',
    definition: '{}',
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  const taskId = ulid()
  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId: wfId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/wt',
    worktreePath: '/tmp/wt',
    baseBranch: 'main',
    branch: 'agent-workflow/' + taskId,
    baseCommit: null,
    status: 'awaiting_review',
    inputs: '{}',
    startedAt: Date.now(),
  })
  return { taskId }
}

function reviewRunValues(taskId: string): NodeRunFixtureSpec {
  return {
    id: ulid(),
    taskId,
    nodeId: 'rev',
    iteration: 0,
    retryIndex: 0,
    reviewIteration: 0,
    status: 'awaiting_review',
    startedAt: 100,
    finishedAt: null,
  }
}

async function seedReviewRun(db: PersistenceDb, taskId: string): Promise<string> {
  const row = reviewRunValues(taskId)
  await nodeRunFixture(db, row)
  return row.id
}

function docVersionValues(
  taskId: string,
  reviewNodeRunId: string,
  opts: { versionIndex: number; createdAt: number; decision?: 'pending' | 'approved' },
): PersistenceTables['docVersions']['$inferInsert'] {
  const bodyPath = `reviews/rev/docpath/${reviewNodeRunId}-v${opts.versionIndex}.md`
  return {
    id: ulid(),
    taskId,
    reviewNodeId: 'rev',
    reviewNodeRunId,
    sourceNodeId: 'agent',
    sourcePortName: 'docpath',
    versionIndex: opts.versionIndex,
    reviewIteration: 0,
    ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', bodyPath)),
    decision: opts.decision ?? 'pending',
    createdAt: opts.createdAt,
    decidedAt: null,
  }
}

async function seedDocVersion(
  db: PersistenceDb,
  taskId: string,
  reviewNodeRunId: string,
  opts: { versionIndex: number; createdAt: number; decision?: 'pending' | 'approved' },
): Promise<{ bodyPath: string }> {
  const row = docVersionValues(taskId, reviewNodeRunId, opts)
  const { docVersions } = tablesOf(db)
  await insertOne(db, docVersions, row)
  return { bodyPath: `reviews/rev/docpath/${reviewNodeRunId}-v${opts.versionIndex}.md` }
}

function writeBody(appHome: string, bodyPath: string, text: string): void {
  const abs = join(appHome, bodyPath)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, text)
}

describeEachProvider(
  'RFC-158 — getReviewDetail renders whenever a doc_version exists',
  (harness) => {
    let db: PersistenceDb
    let appHome: string
    beforeEach(() => {
      resetBroadcastersForTests()
      db = harness.db
      appHome = mkdtempSync(join(tmpdir(), 'aw-rfc158-detail-'))
    }, 5_000)
    afterEach(() => {
      resetBroadcastersForTests()
      rmSync(appHome, { recursive: true, force: true })
    }, 5_000)

    test('R2b: a review whose versions fall outside the global newest-500 window still renders', async () => {
      const { taskId } = await seedTaskAndWorkflow(db)
      // The target review — its single OLD doc_version (createdAt far in the past).
      const targetRun = await seedReviewRun(db, taskId)
      const { bodyPath } = await seedDocVersion(db, taskId, targetRun, {
        versionIndex: 1,
        createdAt: 1_000,
        decision: 'pending',
      })
      writeBody(appHome, bodyPath, '# target body')

      // 600 NEWER doc_versions on other runs — pushing the target out of the
      // global `ORDER BY created_at DESC LIMIT 500` window listReviewSummaries used.
      const otherRuns: NodeRunFixtureSpec[] = []
      const otherVersions: PersistenceTables['docVersions']['$inferInsert'][] = []
      for (let i = 0; i < 600; i++) {
        const otherRun = reviewRunValues(taskId)
        otherRuns.push(otherRun)
        otherVersions.push(
          docVersionValues(taskId, otherRun.id, {
            versionIndex: 1,
            createdAt: 2_000_000 + i, // all newer than the target's 1_000
          }),
        )
      }
      // These rows only feed the read below. Keep every referenced run present
      // before inserting its version, then finish the transaction before reading.
      await harness.session.transaction(async (tx) => {
        const { nodeRuns, docVersions } = tablesOf(tx)
        await insertInBatches(tx, nodeRuns, otherRuns, (batch) => {
          return queryWrite(nodeRunFixture(tx, [...batch]))
        })
        await insertInBatches(tx, docVersions, otherVersions, (batch) => {
          return queryWrite(tx.insert(docVersions).values([...batch]))
        })
      })

      const detail = await getReviewDetail(db, taskExecutionParticipants, appHome, targetRun)
      expect(detail.summary.nodeRunId).toBe(targetRun)
      expect(detail.currentVersion.versionIndex).toBe(1)
      expect(detail.currentBody).toBe('# target body')
    })

    test('RFC-395 history-only review remains listed and its decided body opens', async () => {
      const { taskId } = await seedTaskAndWorkflow(db)
      const run = await seedReviewRun(db, taskId)
      const { bodyPath } = await seedDocVersion(db, taskId, run, {
        versionIndex: 1,
        createdAt: 1,
        decision: 'approved',
      })
      writeBody(appHome, bodyPath, '# historical decision')
      const { nodeRuns } = tablesOf(db)
      await db
        .update(nodeRuns)
        .set({
          recordMode: 'history-only',
          attemptIndex: null,
          scopePath: null,
          envelopeNonce: null,
        })
        .where(eq(nodeRuns.id, run))
      await seedNodeRunDisplayEvidence(db, taskId, run, { retry_index: 0, scope_path: '' })
      expect(
        (
          await listReviewSummaries(db, taskExecutionParticipants, { taskId, status: 'approved' })
        ).map((row) => row.nodeRunId),
      ).toContain(run)
      const detail = await getReviewDetail(db, taskExecutionParticipants, appHome, run)
      expect(detail.summary.nodeRunId).toBe(run)
      expect(detail.currentBody).toBe('# historical decision')
    })

    test('R6: single-doc review with a MISSING body file renders body="" (no doc-version-body-missing throw)', async () => {
      const { taskId } = await seedTaskAndWorkflow(db)
      const run = await seedReviewRun(db, taskId)
      // Row exists but we deliberately DO NOT write the body file to appHome.
      await seedDocVersion(db, taskId, run, {
        versionIndex: 1,
        createdAt: 5_000,
        decision: 'pending',
      })

      const detail = await getReviewDetail(db, taskExecutionParticipants, appHome, run)
      expect(detail.summary.nodeRunId).toBe(run)
      expect(detail.currentBody).toBe('')
    })
  },
)
