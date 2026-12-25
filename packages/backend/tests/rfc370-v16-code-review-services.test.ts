// RFC-370 §10 V16 — the task "Changes" services read through the injected
// revision content and persist through the injected artifact store.
//
// Why these tests exist: RFC-370 hosted sweep (2026-10-19). The structural
// diff, file content, call-chain and narrative services ran `git` / `fs` on the
// daemon host, so a hosted task (a `cs-workspace:` volume) answered 410. A
// hosted-shaped fake content (no indexing, every read recorded) locks:
//   - a terminal generation is served from the store first — no content read,
//     so no volume wake — and a computed terminal diff is stored for it;
//   - a live diff reads each side once and in batches;
//   - deep mode degrades to the baseline with `indexing-unavailable`;
//   - file content, call targets and the narrative status use the selections
//     (RFC-731: the status reads the task's row first, and the selected store
//     only for the narrative an earlier version left there).
import { wsRef } from './helpers/workspaceRefs'
import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { mountTaskWorkspaceInsightRoutes } from '@/modules/workspace-insight/inbound/http/taskWorkspaceInsightRoutes'
import {
  computeSummary,
  TASK_STATUS,
  TERMINAL_TASK_STATUSES,
  type ChangeNarrative,
  type StructuralDiff,
  type TaskStatus,
} from '@agent-workflow/shared'
import type {
  TaskInsightSnapshot,
  TaskInsightSnapshotQuery,
} from '@/modules/task-execution/public/types'
import type {
  CodeReviewArtifactStore,
  StructuralDiffArtifactKey,
} from '@/modules/workspace-insight/application/ports/codeReviewArtifacts'
import type {
  RepositoryRevisionContentFactory,
  RevisionFileRead,
  WorktreeFileRead,
} from '@/modules/source-control/public/participants'
import type { RepositoryPresence } from '@/modules/source-control/application/ports/repositoryRevisionContent'
import type { WorkspaceContentSnapshotRef } from '@/modules/source-control/public/types'
import { getTaskStructuralDiff } from '@/modules/workspace-insight/application/structuralDiff/taskStructuralDiff'
import { getTaskFileContent } from '@/modules/workspace-insight/application/fileContent'
import {
  createCallGraphIndexCache,
  getCallTargets,
} from '@/modules/workspace-insight/application/callGraph/callTargets'
import { readChangeNarrativeStatus } from '@/modules/workspace-insight/application/changeNarrative'
import { composeStructuralDeepIndexing } from '@/modules/workspace-insight/composition/structuralDeepIndexing'

const TASK = '01V16CODEREVIEWSERVICES000'
// RFC-453: the deep indexing is a required code-review read; hosted content never reaches it here.
const deep = composeStructuralDeepIndexing()
const REF = wsRef(`cs-workspace:${TASK}/worktrees/${TASK}`)

/** RFC-730: the task insight snapshot of a task in the given lifecycle state (a terminal one carries its generation). */
function workspace(
  task: {
    readonly status?: TaskStatus
    readonly finishedAt?: number | null
    readonly repos?: TaskInsightSnapshot['repos']
  } = {},
): TaskInsightSnapshotQuery {
  const status = task.status ?? 'running'
  const finishedAt = task.finishedAt ?? null
  const row: TaskInsightSnapshot = {
    taskId: TASK,
    status,
    spaceKind: 'repo',
    generation: status !== 'running' && finishedAt !== null ? String(finishedAt) : null,
    worktreePath: REF,
    baseCommit: 'base',
    repos: task.repos ?? [{ mountPath: '', worktreePath: REF, baseCommit: 'base' }],
  }
  return { find: async (id) => (id === TASK ? { ...row, nodeRuns: [] } : null) }
}

function hostedContent(options: {
  readonly presence?: RepositoryPresence
  readonly revision?: Readonly<Record<string, RevisionFileRead>>
  readonly worktree?: Readonly<Record<string, WorktreeFileRead>>
}) {
  const calls: string[] = []
  const factory: RepositoryRevisionContentFactory = {
    bind(workspaceRef) {
      expect<unknown>(workspaceRef).toBe(REF)
      return {
        capabilities: { indexing: false },
        async presence() {
          calls.push('presence')
          return options.presence ?? 'git'
        },
        async changes(request) {
          calls.push(`changes:${request.from}`)
          return { entries: [{ path: 'src/a.ts', status: 'M' }] }
        },
        async readRevision(request) {
          calls.push(`revision:${request.rev}:${request.paths.join(',')}`)
          return new Map(
            request.paths.map((path) => [path, options.revision?.[path] ?? { kind: 'absent' }]),
          )
        },
        async readWorktree(request) {
          calls.push(`worktree:${request.path}`)
          return options.worktree?.[request.path] ?? { kind: 'absent' }
        },
        async grep(patterns) {
          calls.push(`grep:${patterns.join(',')}`)
          return []
        },
        async classIndex() {
          calls.push('class-index')
          return new Map([['Greeter', ['src/a.ts']]])
        },
        async snapshot() {
          calls.push('snapshot')
          return 'digest' as WorkspaceContentSnapshotRef
        },
      }
    },
  }
  return { factory, calls }
}

function artifactStore(stored: StructuralDiff | null = null) {
  const writes: Array<{ key: StructuralDiffArtifactKey; diff: StructuralDiff }> = []
  const reads: StructuralDiffArtifactKey[] = []
  const store: CodeReviewArtifactStore = {
    async readStructuralDiff(key) {
      reads.push(key)
      return key.generation === '1700' ? stored : null
    },
    async writeStructuralDiff(key, diff) {
      writes.push({ key, diff })
    },
    readLegacyNarrative: async () => null,
  }
  return { store, writes, reads }
}

function storedDiff(): StructuralDiff {
  return {
    scope: 'task',
    taskId: TASK,
    fromRef: 'base',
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

const OLD = 'export function alphaValue() {\n  return 1\n}\n'
const NEW =
  'export function alphaValue() {\n  return 2\n}\nexport function betaValue() {\n  return alphaValue()\n}\n'

describe('RFC-370 §10 V16 structural diff through the selected content', () => {
  test('a terminal generation is served from the store without reading the content', async () => {
    const content = hostedContent({})
    const artifacts = artifactStore(storedDiff())
    const diff = await getTaskStructuralDiff(
      {
        tasks: workspace({ status: 'done', finishedAt: 1700 }),
        content: content.factory,
        artifacts: artifacts.store,
        deep,
      },
      TASK,
      'task',
    )
    expect(diff.contentDigest).toBeDefined()
    expect(content.calls).toEqual([])
    expect(artifacts.reads).toEqual([{ taskId: TASK, scope: 'task', generation: '1700' }])
  })

  test('a live diff reads each side once and in one batch, and is not stored while running', async () => {
    const content = hostedContent({
      revision: { 'src/a.ts': { kind: 'text', content: OLD, size: OLD.length } },
      worktree: { 'src/a.ts': { kind: 'text', content: NEW, size: NEW.length } },
    })
    const artifacts = artifactStore()
    const diff = await getTaskStructuralDiff(
      { tasks: workspace(), content: content.factory, artifacts: artifacts.store, deep },
      TASK,
    )
    expect(diff.files.map((file) => file.filePath)).toEqual(['src/a.ts'])
    expect(diff.files[0]!.changes.length).toBeGreaterThan(0)
    expect(content.calls.filter((call) => call.startsWith('revision:'))).toEqual([
      'revision:base:src/a.ts',
    ])
    expect(content.calls.filter((call) => call === 'worktree:src/a.ts')).toHaveLength(1)
    expect(content.calls[0]).toBe('presence')
    expect(artifacts.writes).toEqual([])
  })

  test('a computed terminal diff is stored for its generation', async () => {
    const content = hostedContent({
      revision: { 'src/a.ts': { kind: 'text', content: OLD, size: OLD.length } },
      worktree: { 'src/a.ts': { kind: 'oversized', size: 9_000_000 } },
    })
    const artifacts = artifactStore()
    const diff = await getTaskStructuralDiff(
      {
        tasks: workspace({ status: 'failed', finishedAt: 1800 }),
        content: content.factory,
        artifacts: artifacts.store,
        deep,
      },
      TASK,
    )
    // An oversized side classifies the file exactly as its text would have.
    expect(diff.files[0]?.status).toBe('skipped-oversized')
    await Promise.resolve()
    expect(artifacts.writes.map((write) => write.key)).toEqual([
      { taskId: TASK, scope: 'task', generation: '1800' },
    ])
  })

  // RFC-734: this used to be a unit test of the module's own copy of shared's `isTerminalTaskStatus`. What it is for is
  // which task's diff is stored: a finished task's folder may be reclaimed, a live task's diff is still changing.
  for (const status of TASK_STATUS) {
    const stored = (TERMINAL_TASK_STATUSES as readonly TaskStatus[]).includes(status)
    for (const mounts of ['one repository', 'two repositories'] as const) {
      test(`${status}, ${mounts}: the diff is ${stored ? 'stored' : 'not stored'}`, async () => {
        const content = hostedContent({
          revision: { 'src/a.ts': { kind: 'text', content: OLD, size: OLD.length } },
          worktree: { 'src/a.ts': { kind: 'text', content: NEW, size: NEW.length } },
        })
        const artifacts = artifactStore()
        const diff = await getTaskStructuralDiff(
          {
            tasks: workspace({
              status,
              finishedAt: 1800,
              ...(mounts === 'one repository'
                ? {}
                : {
                    repos: ['left', 'right'].map((mountPath) => ({
                      mountPath,
                      worktreePath: REF,
                      baseCommit: 'base',
                    })),
                  }),
            }),
            content: content.factory,
            artifacts: artifacts.store,
            deep,
          },
          TASK,
        )
        expect(diff.files.map((file) => file.filePath)).toEqual(
          mounts === 'one repository' ? ['src/a.ts'] : ['left/src/a.ts', 'right/src/a.ts'],
        )
        expect(artifacts.writes.map((write) => write.diff)).toEqual(stored ? [diff] : [])
      })
    }
  }

  test('deep mode on content without an indexer degrades to the baseline', async () => {
    const content = hostedContent({
      revision: { 'src/a.ts': { kind: 'text', content: OLD, size: OLD.length } },
      worktree: { 'src/a.ts': { kind: 'text', content: NEW, size: NEW.length } },
    })
    const reads = {
      tasks: workspace(),
      content: content.factory,
      artifacts: artifactStore().store,
      deep,
    }
    const live = await getTaskStructuralDiff(reads, TASK, 'task', undefined, { mode: 'deep' })
    expect(live).toMatchObject({ engine: 'baseline', degradedReason: 'indexing-unavailable' })
    const stored = await getTaskStructuralDiff(
      {
        tasks: workspace({ status: 'done', finishedAt: 1700 }),
        content: hostedContent({}).factory,
        artifacts: artifactStore(storedDiff()).store,
        deep,
      },
      TASK,
      'task',
      undefined,
      { mode: 'deep' },
    )
    expect(stored).toMatchObject({ engine: 'baseline', degradedReason: 'indexing-unavailable' })
  })

  test('a workspace that is not a Git work tree, with nothing stored, is a 410', async () => {
    const content = hostedContent({ presence: 'directory' })
    await expect(
      getTaskStructuralDiff(
        {
          tasks: workspace(),
          content: content.factory,
          artifacts: artifactStore().store,
          deep,
        },
        TASK,
      ),
    ).rejects.toMatchObject({ code: 'task-worktree-missing', category: 'gone' })
  })
})

describe('RFC-370 §10 V16 file content, call targets and narrative through the selections', () => {
  const store = {
    find: async (id: string) =>
      id === TASK ? { taskId: id, worktreePath: REF, baseCommit: 'base', repos: [] } : null,
  } as unknown as Parameters<typeof getTaskFileContent>[0]

  test('both file-content sides map the tagged reads onto the view answers', async () => {
    const content = hostedContent({
      revision: {
        'doc.md': { kind: 'text', content: 'before\n', size: 7 },
        'big.md': { kind: 'oversized', size: 9_000_000 },
      },
      worktree: {
        'doc.md': { kind: 'text', content: 'after\n', size: 6 },
        'bin.md': { kind: 'binary' },
        'link.md': { kind: 'outside' },
      },
    })
    const read = (path: string, side: 'base' | 'worktree') =>
      getTaskFileContent(store, TASK, { path, side }, { content: content.factory })
    expect(await read('doc.md', 'base')).toEqual({ exists: true, content: 'before\n', size: 7 })
    expect(await read('doc.md', 'worktree')).toEqual({ exists: true, content: 'after\n', size: 6 })
    expect(await read('gone.md', 'worktree')).toEqual({ exists: false })
    await expect(read('big.md', 'base')).rejects.toMatchObject({ category: 'payload-too-large' })
    await expect(read('bin.md', 'worktree')).rejects.toMatchObject({
      category: 'unsupported-media-type',
    })
    await expect(read('link.md', 'worktree')).rejects.toMatchObject({
      code: 'file-content-path-escapes',
    })
  })

  test('call targets need a Git work tree and build the class index once', async () => {
    // RFC-730: the call targets read the task insight snapshot (a mount-less read is the one root repository).
    const readModel = workspace()
    const callGraphIndex = createCallGraphIndexCache()
    const absent = hostedContent({ presence: 'absent' })
    await expect(
      getCallTargets(callGraphIndex, readModel, TASK, 'src/a.ts#alphaValue', absent.factory),
    ).rejects.toMatchObject({ code: 'task-worktree-missing', category: 'gone' })
    const content = hostedContent({
      worktree: { 'src/a.ts': { kind: 'text', content: NEW, size: NEW.length } },
    })
    await getCallTargets(callGraphIndex, readModel, TASK, 'src/a.ts#betaValue', content.factory)
    await getCallTargets(callGraphIndex, readModel, TASK, 'src/a.ts#betaValue', content.factory)
    expect(content.calls.filter((call) => call === 'class-index')).toHaveLength(1)
    // RFC-730: a running task's expansion reads the content's snapshot identity first; one read serves the burst.
    expect(content.calls.filter((call) => call === 'snapshot')).toHaveLength(1)
    expect(content.calls).toContain('worktree:src/a.ts')
  })

  test("without a row the narrative status reads the selected store's earlier narrative", async () => {
    const narrative: ChangeNarrative = {
      version: 1,
      overview: 'hosted narrative',
      groups: [],
      readingOrder: [],
      generatedAt: 1,
      inputDigest: 'digest',
    }
    const asked: string[] = []
    const records = {
      read: async (taskId: string) => {
        asked.push(`row:${taskId}`)
        return null
      },
    }
    const stored = {
      ...artifactStore().store,
      readLegacyNarrative: async (taskId: string) => {
        asked.push(`store:${taskId}`)
        return taskId === TASK ? narrative : null
      },
    }
    expect(await readChangeNarrativeStatus(records, stored, TASK)).toEqual({
      status: 'ready',
      narrative,
    })
    expect(await readChangeNarrativeStatus(records, stored, 'another-task')).toBeNull()
    expect(asked).toEqual([
      `row:${TASK}`,
      `store:${TASK}`,
      'row:another-task',
      'store:another-task',
    ])
  })
})

describe('RFC-370 §10 V16 task routes require the selected code-review reads', () => {
  // RFC-453: the code-review reads are composed into the workspace-insight contract (`workspaceInsight`), and the
  // narrative trigger's member gate is its own dependency (`changeNarrativeAccess`); each missing one is named.
  // RFC-588: both checks moved with the endpoints to workspace-insight's task binding.
  for (const [missing, code] of [
    ['workspaceInsight', 'task-workspace-insight-not-composed'],
    ['changeNarrativeAccess', 'task-change-narrative-not-composed'],
  ] as const) {
    test(`mounting without ${missing} fails at composition, naming the missing dependency`, () => {
      // Every other dependency is present (an empty stand-in); only `missing`
      // is absent, so the route refuses to mount instead of falling back to the
      // daemon's own filesystem.
      const deps = new Proxy(
        {},
        { get: (_target, key) => (key === missing ? undefined : {}) },
      ) as Parameters<typeof mountTaskWorkspaceInsightRoutes>[1]
      expect(() => mountTaskWorkspaceInsightRoutes(new Hono(), deps)).toThrow(code)
    })
  }
})
