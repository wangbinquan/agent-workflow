import { legacyContentRef } from '@/platform/content/contentRef'
import { contentRowColumns } from '@/platform/content/infrastructure/contentStore'
import { inlineContentColumns } from './helpers/inlineContentColumns'
// Locks in RFC-013-T2: GET /api/reviews/:nodeRunId/versions/:versionId now
// returns the doc_version's body plus the review_comments captured against
// that specific version (not the currentVersion's comments, not the union
// across all versions). The historical-version read-only view in /reviews
// depends on this slicing being correct.
//
// Coverage:
//   - Service `getDocVersionDetail` returns body + only the comments
//     belonging to the requested vid, ordered by anchor position.
//   - Returns null when versionId does not exist.
//   - Returns null when versionId exists but belongs to a different
//     reviewNodeRunId (cross-review probe guard — without this scoping the
//     endpoint would let a caller iterate doc_versions across unrelated
//     reviews by brute-forcing ULIDs).
//   - HTTP route returns the same shape and 404s consistently.

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  type ProviderHttpApplicationInput,
  createProviderHttpApplication,
  type ProviderHttpApplication,
} from './helpers/providerHttpApplication'
import type { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createSecretBoxFromKey } from '@/platform/crypto/secretBox'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { getDocVersionDetail } from './helpers/reviewUseCases'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

interface Seed<Database extends PersistenceDb = DbClient> {
  db: Database
  appHome: string
  taskId: string
  nodeRunId: string
  versions: { id: string; index: number; decision: 'pending' | 'rejected' | 'iterated' }[]
  /** comment ids per version index (1-based) */
  commentsByVersion: Record<number, string[]>
  cleanup: () => void
}

// RFC-359 AC-6：无参重载（自建 SQLite 内存库）的调用方已经全部改走 `seedForProvider`，
// 这里只剩「把 harness 的库传进来」这一条路。
async function seed(db: PersistenceDb): Promise<Seed<PersistenceDb>> {
  const tmp = mkdtempSync(join(tmpdir(), 'aw-rfc013-'))
  const appHome = join(tmp, 'home')
  mkdirSync(appHome, { recursive: true })

  const workflowId = 'wf'
  const taskId = 'task'
  const nodeRunId = 'run_rev'

  const { docVersions, reviewComments } = tablesOf(db)
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    description: '',
    version: 1,
    schemaVersion: 2,
    definition: JSON.stringify({ $schema_version: 2, nodes: [], edges: [], inputs: [] }),
    createdAt: 1,
    updatedAt: 1,
  })
  await taskFixture(db, {
    name: 'fixture-task',

    id: taskId,
    workflowId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/x',
    worktreePath: '/tmp/x',
    baseBranch: 'main',
    branch: 'agent-workflow/x',
    status: 'awaiting_review',
    inputs: '{}',
    startedAt: 1,
    // 库总是由 harness 传进来，血缘列因此总是补齐（合一前只有 provider 那条路补）。
    ...providerTaskLineage(taskId),
  })
  await nodeRunFixture(db, {
    id: nodeRunId,
    taskId,
    nodeId: 'rev_1',
    iteration: 0,
    retryIndex: 0,
    reviewIteration: 2,
    status: 'awaiting_review',
  })

  // v1 rejected, v2 iterated, v3 pending. Two comments per version anchored at
  // distinct paragraphs so the asc-by-paragraphIdx order is deterministic.
  //
  // For DECIDED versions, comments come from `commentsJson` (the archived
  // snapshot — submitReviewDecision writes it and deletes the live rows).
  // For PENDING versions, comments are live `review_comments` rows. This
  // seed mirrors that production layout so the test matches reality.
  const versions: Seed['versions'] = [
    { id: 'dv_v1', index: 1, decision: 'rejected' },
    { id: 'dv_v2', index: 2, decision: 'iterated' },
    { id: 'dv_v3', index: 3, decision: 'pending' },
  ]
  const commentsByVersion: Record<number, string[]> = {}
  for (const v of versions) {
    const bodyRel = `runs/${taskId}/review/rev_1/design/v${v.index}.md`
    const bodyAbs = join(appHome, bodyRel)
    mkdirSync(dirname(bodyAbs), { recursive: true })
    writeFileSync(bodyAbs, `# v${v.index}\n\nbody`)

    // Build the comments payload first (so we know the JSON shape), then
    // insert the docVersions row, then any live review_comments rows.
    // Doing live-comment inserts before the docVersions row violates the
    // FK and crashes the seed.
    const cIds: string[] = []
    const archivedComments: Array<Record<string, unknown>> = []
    const liveComments: Array<{ id: string; k: number }> = []
    for (let k = 0; k < 2; k++) {
      const cid = `c_v${v.index}_${k}`
      cIds.push(cid)
      const anchor = {
        sectionPath: `## v${v.index} section`,
        paragraphIdx: k,
        offsetStart: 0,
        offsetEnd: 4,
        selectedText: 'body',
        contextBefore: '',
        contextAfter: '',
        occurrenceIndex: 1,
      }
      if (v.decision === 'pending') {
        liveComments.push({ id: cid, k })
      } else {
        archivedComments.push({
          id: cid,
          docVersionId: v.id,
          anchor,
          commentText: `c v${v.index} #${k}`,
          author: 'local',
          createdAt: 1000 + k,
        })
      }
    }
    commentsByVersion[v.index] = cIds

    await insertOne(db, docVersions, {
      id: v.id,
      taskId,
      reviewNodeId: 'rev_1',
      reviewNodeRunId: nodeRunId,
      sourceNodeId: 'designer',
      sourcePortName: 'design',
      versionIndex: v.index,
      reviewIteration: v.index - 1,
      ...contentRowColumns(legacyContentRef('review-body-path', 'local-file', bodyRel)),
      commentsJson: JSON.stringify(archivedComments),
      decision: v.decision,
      createdAt: v.index, // ascending so order by createdAt matches versionIndex
    })

    for (const lc of liveComments) {
      await insertOne(db, reviewComments, {
        id: lc.id,
        docVersionId: v.id,
        anchorSectionPath: `## v${v.index} section`,
        anchorParagraphIdx: lc.k,
        anchorOffsetStart: 0,
        anchorOffsetEnd: 4,
        selectedText: 'body',
        contextBefore: '',
        contextAfter: '',
        occurrenceIndex: 1,
        ...inlineContentColumns(Buffer.from(`c v${v.index} #${lc.k}`)),
        author: 'local',
        createdAt: 1000 + lc.k,
      })
    }
  }

  return {
    db,
    appHome,
    taskId,
    nodeRunId,
    versions,
    commentsByVersion,
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  }
}

describeEachProvider('RFC-013-T2 getDocVersionDetail service', (harness) => {
  describe('fixture lifetime', () => {
    let s: Seed<PersistenceDb>
    beforeEach(async () => {
      s = await seedForProvider(harness.db)
    })
    afterEach(() => s?.cleanup())

    test('returns body + only the comments for the requested vid', async () => {
      const dv = await getDocVersionDetail(s.db, s.appHome, s.nodeRunId, 'dv_v2')
      expect(dv).not.toBeNull()
      expect(dv!.id).toBe('dv_v2')
      expect(dv!.versionIndex).toBe(2)
      expect(dv!.decision).toBe('iterated')
      expect(dv!.body).toBe('# v2\n\nbody')
      // Only v2 comments, NOT v1 or v3 (= 6 total in the seed).
      expect(dv!.comments.length).toBe(2)
      expect(dv!.comments.map((c) => c.id).sort()).toEqual(s.commentsByVersion[2]!.sort())
    })

    test('comments come back ordered by anchor (paragraphIdx asc, then offsetStart)', async () => {
      const dv = await getDocVersionDetail(s.db, s.appHome, s.nodeRunId, 'dv_v1')
      expect(dv).not.toBeNull()
      const paraIdx = dv!.comments.map((c) => c.anchor.paragraphIdx)
      expect(paraIdx).toEqual([...paraIdx].sort((a, b) => a - b))
    })

    test('returns null when versionId does not exist', async () => {
      const dv = await getDocVersionDetail(s.db, s.appHome, s.nodeRunId, 'dv_does_not_exist')
      expect(dv).toBeNull()
    })
  })
})

describeEachProvider('RFC-013-T2 getDocVersionDetail service', (harness) => {
  describe('fixture lifetime', () => {
    let s: Seed<PersistenceDb>
    beforeEach(async () => {
      s = await seedForProvider(harness.db)
    })
    afterEach(() => s?.cleanup())

    // RFC-359 AC-6：这条此前只跑 SQLite（自建 `seed()`），判据在双引擎那半里并不存在。
    test('returns null when versionId exists but belongs to a different nodeRunId', async () => {
      // dv_v1 belongs to s.nodeRunId; asking for it under a different runId
      // must NOT leak the row — otherwise a caller could iterate doc_versions
      // by brute-forcing the vid.
      const dv = await getDocVersionDetail(s.db, s.appHome, 'run_someone_else', 'dv_v1')
      expect(dv).toBeNull()
    })

    test('decided versions source comments from commentsJson archive, not the live table', async () => {
      // Production invariant: submitReviewDecision archives comments into
      // commentsJson and deletes the live rows. The seed mirrors that —
      // dv_v1 / dv_v2 have empty review_comments tables but populated
      // commentsJson. The endpoint must surface those archived comments
      // anyway, otherwise the historical view always shows zero comments
      // for any decided version.
      const dv1 = await getDocVersionDetail(s.db, s.appHome, s.nodeRunId, 'dv_v1')
      expect(dv1).not.toBeNull()
      expect(dv1!.comments.length).toBe(2)
      expect(dv1!.comments[0]!.commentText).toBe('c v1 #0')

      // Sanity: cross-check that nothing leaks from a different version.
      expect(dv1!.comments.every((c) => c.docVersionId === 'dv_v1')).toBe(true)
    })

    test('archived commentsJson sorts by anchor.paragraphIdx asc, then offsetStart', async () => {
      const { docVersions } = tablesOf(s.db)
      // We seed in (paragraphIdx 0, then 1) order, but the JSON is opaque
      // to the storage layer; the read path must enforce the sort. Verify
      // by injecting an out-of-order JSON for an extra version.
      await insertOne(s.db, docVersions, {
        id: 'dv_v_unsorted',
        taskId: s.taskId,
        reviewNodeId: 'rev_1',
        reviewNodeRunId: s.nodeRunId,
        sourceNodeId: 'designer',
        sourcePortName: 'design',
        versionIndex: 99,
        reviewIteration: 0,
        ...contentRowColumns(
          legacyContentRef(
            'review-body-path',
            'local-file',
            `runs/${s.taskId}/review/rev_1/design/v1.md`,
          ),
        ),
        commentsJson: JSON.stringify([
          {
            id: 'c-b',
            docVersionId: 'dv_v_unsorted',
            anchor: {
              sectionPath: 'x',
              paragraphIdx: 5,
              offsetStart: 0,
              offsetEnd: 1,
              selectedText: 'x',
              contextBefore: '',
              contextAfter: '',
              occurrenceIndex: 1,
            },
            commentText: 'late',
            author: 'local',
            createdAt: 1,
          },
          {
            id: 'c-a',
            docVersionId: 'dv_v_unsorted',
            anchor: {
              sectionPath: 'x',
              paragraphIdx: 1,
              offsetStart: 0,
              offsetEnd: 1,
              selectedText: 'x',
              contextBefore: '',
              contextAfter: '',
              occurrenceIndex: 1,
            },
            commentText: 'early',
            author: 'local',
            createdAt: 2,
          },
        ]),
        decision: 'rejected',
        createdAt: 99,
      })
      const dv = await getDocVersionDetail(s.db, s.appHome, s.nodeRunId, 'dv_v_unsorted')
      expect(dv!.comments.map((c) => c.id)).toEqual(['c-a', 'c-b'])
    })

    test('corrupt commentsJson degrades to empty array (does not throw)', async () => {
      const { docVersions } = tablesOf(s.db)
      await insertOne(s.db, docVersions, {
        id: 'dv_v_corrupt',
        taskId: s.taskId,
        reviewNodeId: 'rev_1',
        reviewNodeRunId: s.nodeRunId,
        sourceNodeId: 'designer',
        sourcePortName: 'design',
        versionIndex: 100,
        reviewIteration: 0,
        ...contentRowColumns(
          legacyContentRef(
            'review-body-path',
            'local-file',
            `runs/${s.taskId}/review/rev_1/design/v1.md`,
          ),
        ),
        commentsJson: '{not json',
        decision: 'rejected',
        createdAt: 100,
      })
      const dv = await getDocVersionDetail(s.db, s.appHome, s.nodeRunId, 'dv_v_corrupt')
      expect(dv).not.toBeNull()
      expect(dv!.comments).toEqual([])
    })
  })
})

describeEachProvider(
  'RFC-013-T2 GET /api/reviews/:nodeRunId/versions/:versionId route',
  (harness) => {
    describe('fixture lifetime', () => {
      let application: ProviderHttpApplication | undefined
      async function composeProviderApp(
        input: ProviderHttpApplicationInput & { db: PersistenceDb },
      ) {
        application = await createProviderHttpApplication(harness, {
          token: input.token,
          configPath: join(s.appHome, 'config.json'),
          opencodeVersion: input.opencodeVersion,
          dbVersion: input.dbVersion,
          appHome: s.appHome,
        })
        return application.app
      }

      let s: Seed<PersistenceDb>
      let prevHome: string | undefined
      beforeEach(async () => {
        s = await seedForProvider(harness.db)
        // Route's appHomeFor() resolves to Paths.root which honors this env var.
        prevHome = process.env.AGENT_WORKFLOW_HOME
        scopedEnv.set('AGENT_WORKFLOW_HOME', s.appHome)
      })

      async function app(): Promise<Hono> {
        return composeProviderApp({
          secretBox: createSecretBoxFromKey(Buffer.alloc(32, 7)),
          token: 'tok',
          configPath: '',
          opencodeVersion: '1.14.99',
          dbVersion: 1,
          db: s.db,
        })
      }
      afterEach(async () => {
        try {
          await application?.dispose()
        } finally {
          application = undefined
          if (prevHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
          else scopedEnv.set('AGENT_WORKFLOW_HOME', prevHome)
          if (s !== undefined) s?.cleanup()
        }
      })

      test('200 — returns body + comments scoped to vid', async () => {
        const res = await (
          await app()
        ).fetch(
          new Request(`http://localhost/api/reviews/${s.nodeRunId}/versions/dv_v2`, {
            headers: { Authorization: 'Bearer tok' },
          }),
        )
        expect(res.status).toBe(200)
        const json = (await res.json()) as { body: string; comments: { id: string }[] }
        expect(json.body).toBe('# v2\n\nbody')
        expect(json.comments.length).toBe(2)
        expect(json.comments.map((c) => c.id).sort()).toEqual(s.commentsByVersion[2]!.sort())
      })
    })
  },
)

describeEachProvider(
  'RFC-013-T2 GET /api/reviews/:nodeRunId/versions/:versionId route',
  (harness) => {
    describe('fixture lifetime', () => {
      let application: ProviderHttpApplication | undefined
      async function composeProviderApp(
        input: ProviderHttpApplicationInput & { db: PersistenceDb },
      ) {
        application = await createProviderHttpApplication(harness, {
          token: input.token,
          configPath: join(s.appHome, 'config.json'),
          opencodeVersion: input.opencodeVersion,
          dbVersion: input.dbVersion,
          appHome: s.appHome,
        })
        return application.app
      }

      let s: Seed<PersistenceDb>
      let prevHome: string | undefined
      beforeEach(async () => {
        s = await seedForProvider(harness.db)
        // Route's appHomeFor() resolves to Paths.root which honors this env var.
        prevHome = process.env.AGENT_WORKFLOW_HOME
        scopedEnv.set('AGENT_WORKFLOW_HOME', s.appHome)
      })

      async function app(): Promise<Hono> {
        return composeProviderApp({
          secretBox: createSecretBoxFromKey(Buffer.alloc(32, 7)),
          token: 'tok',
          configPath: '',
          opencodeVersion: '1.14.99',
          dbVersion: 1,
          db: s.db,
        })
      }
      afterEach(async () => {
        try {
          await application?.dispose()
        } finally {
          application = undefined
          if (prevHome === undefined) scopedEnv.unset('AGENT_WORKFLOW_HOME')
          else scopedEnv.set('AGENT_WORKFLOW_HOME', prevHome)
          if (s !== undefined) s?.cleanup()
        }
      })

      // RFC-359 AC-6：这条此前只跑 SQLite（自建 `seed()` + `createApp`），判据在双引擎那半里
      // 并不存在。折进来时把同步的 `app()` 换成这边的 async 形态。
      test('404 — versionId from a different nodeRunId', async () => {
        const { docVersions } = tablesOf(s.db)
        // Keep the parent run valid and visible so this exercises the version/run
        // ownership fence rather than short-circuiting on an unknown run.
        await nodeRunFixture(s.db, {
          id: 'run_other',
          taskId: s.taskId,
          nodeId: 'rev_other',
          iteration: 0,
          retryIndex: 0,
          reviewIteration: 0,
          status: 'awaiting_review',
        })
        await insertOne(s.db, docVersions, {
          id: 'dv_other',
          taskId: s.taskId,
          reviewNodeId: 'rev_other',
          reviewNodeRunId: 'run_other',
          sourceNodeId: 'designer',
          sourcePortName: 'design',
          versionIndex: 1,
          reviewIteration: 0,
          ...contentRowColumns(
            legacyContentRef(
              'review-body-path',
              'local-file',
              `runs/${s.taskId}/review/rev_1/design/v1.md`,
            ),
          ),
          decision: 'pending',
          createdAt: 1,
        })
        const res = await (
          await app()
        ).fetch(
          new Request(`http://localhost/api/reviews/run_other/versions/dv_v1`, {
            headers: { Authorization: 'Bearer tok' },
          }),
        )
        expect(res.status).toBe(404)
        expect(((await res.json()) as { code: string }).code).toBe('review-version-not-found')
      })

      test('404 — unknown versionId', async () => {
        const res = await (
          await app()
        ).fetch(
          new Request(`http://localhost/api/reviews/${s.nodeRunId}/versions/dv_nope`, {
            headers: { Authorization: 'Bearer tok' },
          }),
        )
        expect(res.status).toBe(404)
        expect(((await res.json()) as { code: string }).code).toBe('review-version-not-found')
      })
    })
  },
)

// RFC-359 W49: preserve the native seed and supply the selected provider to the same seed core.
function seedForProvider(db: PersistenceDb) {
  return seed(db)
}
function providerTaskLineage(id: string) {
  return {
    executionLineageId: id,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: id, workflowRevision: null },
    ]),
  }
}
