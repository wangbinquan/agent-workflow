import { existingTaskIds } from '@/modules/task-execution/composition'
// RFC-370 §10 V16 — the code-review artifact store (structural diffs of a
// terminal generation, the change narratives earlier versions left) on both
// deployments.
//
// Why these tests exist: RFC-370 hosted sweep (2026-10-19). The Changes tab of
// a finished hosted task had to wake its volume to recompute; the stored
// artifacts lived only in standalone appHome files, and those files were never
// removed with their task (the deletion chain skipped `structural-diffs/`).
// These cases lock:
//   - the standalone store keeps today's file layout and adds the terminal
//     generation, so a resumed-then-finished task is never served stale;
//   - the hosted store keys immutable publications by generation;
//   - RFC-731 (design §1): narratives moved to the database, and what earlier versions
//     stored here — a file, or a numbered chain of publications — is only read:
//     the last one is served, an unreadable one is none, reading writes nothing.
//     Production has no way to write them any more, so the cases seed them;
//   - the hosted owner sweep releases the artifacts of deleted tasks only,
//     against real task rows on both database providers.
import { taskFixture, workflowFixture } from './helpers/model'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeSummary, type ChangeNarrative, type StructuralDiff } from '@agent-workflow/shared'
import { composeLocalCodeReviewArtifacts } from '@/modules/workspace-insight/composition/codeReviewArtifacts'
import {
  composeCrewStationCodeReviewArtifacts,
  composeCrewStationCodeReviewObjectSweep,
} from '@/modules/workspace-insight/composition/crewstationCodeReviewArtifacts'
import { HOSTED_CODE_REVIEW_OWNER } from '@/modules/workspace-insight/infrastructure/crewstation/objectCodeReviewArtifacts'
import type { HostedCodeReviewPublications } from '@/modules/workspace-insight/infrastructure/crewstation/objectCodeReviewArtifacts'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { useScopedEnv } from './helpers/scopedEnv'
const scopedEnv = useScopedEnv()

let home: string
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'aw-v16-artifacts-'))
})
beforeEach(() => {
  scopedEnv.set('AGENT_WORKFLOW_HOME', home)
})
afterEach(() => {
  scopedEnv.set('AGENT_WORKFLOW_HOME', home)
})
afterAll(() => {
  rmSync(home, { recursive: true, force: true })
})

function diff(taskId: string, fromRef = 'base'): StructuralDiff {
  return {
    scope: 'task',
    taskId,
    fromRef,
    toRef: 'WORKTREE',
    engine: 'baseline',
    status: 'ok',
    files: [],
    dependencyChanges: [],
    impact: [],
    classEdges: [],
    summary: computeSummary([], []),
  }
}

function narrative(overview: string): ChangeNarrative {
  return {
    version: 1,
    overview,
    groups: [],
    readingOrder: [],
    generatedAt: 1,
    inputDigest: 'digest',
  }
}

/** In-memory publication journal with the real key immutability. */
function publications() {
  const rows = new Map<string, { scope: string | null; bytes: Uint8Array; live: boolean }>()
  const store: HostedCodeReviewPublications & { readonly rows: typeof rows } = {
    rows,
    async publish(requests) {
      return requests.map((request) => {
        const key = `${request.owner}\0${request.key}`
        const row = rows.get(key)
        if (row !== undefined) {
          if (!row.live) throw new Error('hosted-object-publication-releasing')
          if (Buffer.compare(Buffer.from(row.bytes), Buffer.from(request.bytes)) !== 0)
            throw new Error('hosted-object-publication-content-changed')
        } else rows.set(key, { scope: request.scope ?? null, bytes: request.bytes, live: true })
        return { id: key, sha256: 'x'.repeat(64), size: request.bytes.byteLength }
      })
    },
    async find(owner, key) {
      const row = rows.get(`${owner}\0${key}`)
      return row?.live === true ? { id: `${owner}\0${key}`, sha256: 'x', size: 1 } : null
    },
    async release(selection) {
      let released = 0
      for (const [key, row] of rows)
        if (key.startsWith(`${selection.owner}\0`) && row.live && row.scope === selection.scope) {
          row.live = false
          released += 1
        }
      return released
    },
    async scopes(owner) {
      return [
        ...new Set(
          [...rows]
            .filter(([key, row]) => key.startsWith(`${owner}\0`) && row.live && row.scope !== null)
            .map(([, row]) => row.scope!),
        ),
      ].sort()
    },
  }
  return store
}

function hostedStore() {
  const journal = publications()
  const store = composeCrewStationCodeReviewArtifacts({
    publications: journal,
    objects: { read: async (id) => journal.rows.get(id)!.bytes },
  })
  return { journal, store }
}

/** RFC-731: publication `index` of a task's narrative chain, under the key and scope versions before it used. */
async function publishLegacyNarrative(
  journal: HostedCodeReviewPublications,
  taskId: string,
  index: number,
  content: string,
): Promise<void> {
  await journal.publish([
    {
      owner: HOSTED_CODE_REVIEW_OWNER,
      key: `${taskId}/narrative/${index}`,
      scope: taskId,
      bytes: Buffer.from(content, 'utf8'),
    },
  ])
}

/** Stored narratives that are none: not JSON, and JSON without a required field. */
const UNREADABLE_NARRATIVES = ['{"version":1,"overview":', '{"version":1,"groups":[]}'] as const

describe('RFC-370 §10 V16 standalone code-review artifacts', () => {
  test('a diff is served for its own generation; null asks for whatever is stored', async () => {
    const store = composeLocalCodeReviewArtifacts()
    const key = { taskId: 'task_v16_local', scope: 'task' as const, generation: '100' }
    await store.writeStructuralDiff(key, diff(key.taskId))
    const path = join(home, 'structural-diffs', key.taskId, 'task.json')
    expect(JSON.parse(readFileSync(path, 'utf8')).artifactGeneration).toBe('100')
    expect(await store.readStructuralDiff(key)).toEqual(diff(key.taskId))
    expect(await store.readStructuralDiff({ ...key, generation: '200' })).toBeNull()
    expect(await store.readStructuralDiff({ ...key, generation: null })).toEqual(diff(key.taskId))
  })

  test('an artifact written before generations is still a fallback, never a generation hit', async () => {
    const store = composeLocalCodeReviewArtifacts()
    const taskId = 'task_v16_legacy'
    mkdirSync(join(home, 'structural-diffs', taskId), { recursive: true })
    writeFileSync(
      join(home, 'structural-diffs', taskId, 'node-run1.json'),
      JSON.stringify(diff(taskId)),
    )
    const key = { taskId, scope: 'node' as const, nodeRunId: 'run1' }
    expect(await store.readStructuralDiff({ ...key, generation: '5' })).toBeNull()
    expect(await store.readStructuralDiff({ ...key, generation: null })).toEqual(diff(taskId))
  })

  test('RFC-731: the narrative file an earlier version left is read, not changed; an unreadable one is none', async () => {
    const store = composeLocalCodeReviewArtifacts()
    const taskId = 'task_v16_narrative'
    expect(await store.readLegacyNarrative(taskId)).toBeNull()
    const directory = join(home, 'structural-diffs', taskId)
    const path = join(directory, 'narrative-task.json')
    mkdirSync(directory, { recursive: true })
    const legacy = narrative('left by an earlier version')
    for (const [content, expected] of [
      [JSON.stringify(legacy), legacy],
      ...UNREADABLE_NARRATIVES.map((text) => [text, null] as const),
    ] as const) {
      writeFileSync(path, content)
      expect(await store.readLegacyNarrative(taskId)).toEqual(expected)
      expect(readFileSync(path, 'utf8')).toBe(content)
    }
    expect(await store.readLegacyNarrative('task_v16_another')).toBeNull()
  })
})

describe('RFC-370 §10 V16 hosted code-review artifacts', () => {
  test('diffs are immutable publications keyed by their terminal generation', async () => {
    const { journal, store } = hostedStore()
    const key = { taskId: 'task_v16_hosted', scope: 'task' as const, generation: '100' }
    await store.writeStructuralDiff({ ...key, generation: null }, diff(key.taskId))
    expect(journal.rows.size).toBe(0)
    await store.writeStructuralDiff(key, diff(key.taskId))
    // A second computation of the same generation is not an error.
    await store.writeStructuralDiff(key, diff(key.taskId, 'other'))
    expect([...journal.rows.keys()]).toEqual([
      `${HOSTED_CODE_REVIEW_OWNER}\0task_v16_hosted/structural/task/100`,
    ])
    expect(await store.readStructuralDiff(key)).toEqual(diff(key.taskId))
    expect(await store.readStructuralDiff({ ...key, generation: '101' })).toBeNull()
    expect(await store.readStructuralDiff({ ...key, generation: null })).toBeNull()
  })

  test("RFC-731: the last narrative of an earlier version's chain is read, without publishing; released with the task", async () => {
    const { journal, store } = hostedStore()
    const taskId = 'task_v16_chain'
    expect(await store.readLegacyNarrative(taskId)).toBeNull()
    await publishLegacyNarrative(journal, taskId, 1, JSON.stringify(narrative('first')))
    expect(await store.readLegacyNarrative(taskId)).toEqual(narrative('first'))
    await publishLegacyNarrative(journal, taskId, 2, JSON.stringify(narrative('second')))
    const published = [...journal.rows.keys()]
    expect(await store.readLegacyNarrative(taskId)).toEqual(narrative('second'))
    expect(await store.readLegacyNarrative('task_v16_another')).toBeNull()
    expect([...journal.rows.keys()]).toEqual(published)
    expect(await journal.release({ owner: HOSTED_CODE_REVIEW_OWNER, scope: taskId })).toBe(2)
    expect(await store.readLegacyNarrative(taskId)).toBeNull()
  })

  test('RFC-731: an unreadable last narrative is none, not the one before it', async () => {
    for (const [index, content] of UNREADABLE_NARRATIVES.entries()) {
      const { journal, store } = hostedStore()
      const taskId = `task_v16_unreadable_${index}`
      await publishLegacyNarrative(journal, taskId, 1, JSON.stringify(narrative('first')))
      await publishLegacyNarrative(journal, taskId, 2, content)
      expect(await store.readLegacyNarrative(taskId)).toBeNull()
    }
    // The publication is there and its object is not.
    const { journal } = hostedStore()
    await publishLegacyNarrative(journal, 'task_v16_lost', 1, JSON.stringify(narrative('lost')))
    const store = composeCrewStationCodeReviewArtifacts({
      publications: journal,
      objects: {
        read: async () => {
          throw new Error('hosted-object-missing')
        },
      },
    })
    expect(await store.readLegacyNarrative('task_v16_lost')).toBeNull()
  })
})

async function seedTask(db: PersistenceDb, taskId: string): Promise<void> {
  await workflowFixture(db, {
    id: `wf-${taskId}`,
    name: 'w',
    definition: JSON.stringify({ nodes: [], edges: [] }),
    version: 1,
  })
  await taskFixture(db, {
    id: taskId,
    name: 't',
    workflowId: `wf-${taskId}`,
    workflowSnapshot: JSON.stringify({ nodes: [], edges: [] }),
    repoPath: '/repo',
    worktreePath: `cs-workspace:${taskId}/worktrees/${taskId}`,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'done',
    inputs: '{}',
    startedAt: 1,
    baseCommit: 'base',
    // PostgreSQL 的迁移不带 SQLite 的 lineage 触发器，两侧都显式写 lineage。
    executionLineageId: taskId,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: taskId, workflowRevision: null },
    ]),
  })
}

describeEachProvider('RFC-370 §10 V16 hosted code-review object sweep', (harness) => {
  test('releases the publications of deleted tasks and keeps those of live ones', async () => {
    const live = `01V16LIVE${Math.random().toString(36).slice(2, 10).toUpperCase()}`
    const deleted = `01V16GONE${Math.random().toString(36).slice(2, 10).toUpperCase()}`
    await seedTask(harness.db, live)
    const { journal, store } = hostedStore()
    for (const taskId of [live, deleted]) {
      await store.writeStructuralDiff({ taskId, scope: 'task', generation: '1' }, diff(taskId))
      await publishLegacyNarrative(journal, taskId, 1, JSON.stringify(narrative(taskId)))
    }
    const sweep = composeCrewStationCodeReviewObjectSweep({
      tasks: { existingTaskIds: (ids) => existingTaskIds(harness.db, ids) },
      publications: journal,
      graceMs: 0,
    })
    expect(sweep.name).toBe('code-review')
    expect(await sweep.sweep({ now: Date.now() })).toBe(2)
    expect(await store.readLegacyNarrative(deleted)).toBeNull()
    expect(
      await store.readStructuralDiff({ taskId: deleted, scope: 'task', generation: '1' }),
    ).toBeNull()
    expect((await store.readLegacyNarrative(live))?.overview).toBe(live)
    expect(await sweep.sweep({ now: Date.now() })).toBe(0)
  })
})
