import { wsRef } from './helpers/workspaceRefs'
import { openApplicationWork } from './helpers/applicationWorkFixture'
import { describe, expect, test } from 'bun:test'
import {
  composeTaskWorkspaceInsight,
  createCallGraphIndexCache,
} from '@/modules/workspace-insight/composition'
import { FILE_CONTENT_MAX_BYTES } from '@/modules/workspace-insight/application/fileContent'
import type {
  RepositoryRevisionContent,
  RevisionFileRead,
} from '@/modules/source-control/public/participants'
import type { TaskInsightSnapshot } from '@/modules/task-execution/public/types'

type RevisionReadRequest = Parameters<RepositoryRevisionContent['readRevision']>[0]
type WorktreeReadRequest = Parameters<RepositoryRevisionContent['readWorktree']>[0]

/** RFC-730: the task insight snapshot the file content reads (it replaced the worktree locator's location). */
function snapshotOf(
  worktreePath: string,
  baseCommit: string,
  repos: readonly { mountPath: string; worktreePath: string; baseCommit: string }[],
): TaskInsightSnapshot {
  return {
    taskId: 'task',
    status: 'running',
    spaceKind: 'repo-group',
    generation: null,
    worktreePath: wsRef(worktreePath),
    baseCommit,
    repos: repos.map((repo) => ({ ...repo, worktreePath: wsRef(repo.worktreePath) })),
  }
}

function setup() {
  let location: TaskInsightSnapshot | null = snapshotOf('task-workspace', 'outer-base', [
    { mountPath: '', worktreePath: 'root-workspace', baseCommit: 'root-base' },
    { mountPath: 'app', worktreePath: 'app-workspace', baseCommit: 'app-base' },
  ])
  let file: RevisionFileRead | undefined = { kind: 'text', content: 'hello', size: 5 }
  const requests: {
    workspace: string | null
    revision?: RevisionReadRequest
    worktree?: WorktreeReadRequest
  }[] = []
  const bound: (string | null)[] = []
  let lookups = 0
  const unused = (): never => {
    throw new Error('file content must not invoke another insight capability')
  }
  const insight = composeTaskWorkspaceInsight({
    tasks: {
      async find() {
        lookups++
        return location
      },
    },
    artifacts: {
      readStructuralDiff: unused,
      writeStructuralDiff: unused,
      readLegacyNarrative: unused,
    },
    callGraphIndex: createCallGraphIndexCache(),
    narrativeRecords: {
      read: unused,
      claim: unused,
      finish: unused,
      cancel: unused,
      interruptRunning: unused,
    },
    narrative: {
      work: openApplicationWork(),
      runtimes: { freeze: unused },
      runner: { run: unused },
    },
    content: {
      bind(workspace): RepositoryRevisionContent {
        bound.push(workspace)
        return {
          capabilities: { indexing: false },
          presence: unused,
          changes: unused,
          grep: unused,
          classIndex: unused,
          snapshot: unused,
          async readRevision(revision) {
            requests.push({ workspace, revision })
            return new Map(file === undefined ? [] : [[revision.paths[0]!, file]])
          },
          async readWorktree(worktree) {
            requests.push({ workspace, worktree })
            return file ?? { kind: 'absent' }
          },
        }
      },
    },
  })
  return {
    insight,
    requests,
    bound,
    lookups: () => lookups,
    setLocation(next: TaskInsightSnapshot | null) {
      location = next
    },
    setFile(next: RevisionFileRead | undefined) {
      file = next
    },
  }
}

describe('workspace-insight composed file query contract', () => {
  test('each read resolves the current mount and requests one bounded document with its own base revision', async () => {
    const h = setup()
    expect(
      await h.insight.fileContent('task', {
        path: 'new.md',
        basePath: 'old.md',
        side: 'base',
        repo: 'app',
      }),
    ).toEqual({ exists: true, content: 'hello', size: 5 })
    expect(h.requests).toEqual([
      {
        workspace: 'app-workspace',
        revision: { rev: 'app-base', paths: ['old.md'], maxBytes: FILE_CONTENT_MAX_BYTES },
      },
    ])
    h.setLocation(
      snapshotOf('moved-task', 'new-base', [
        { mountPath: '', worktreePath: 'moved-root', baseCommit: 'root-v2' },
        { mountPath: 'app', worktreePath: 'moved-app', baseCommit: 'app-v2' },
      ]),
    )
    await h.insight.fileContent('task', { path: 'root.md', side: 'worktree', repo: '.' })
    expect(h.requests[1]).toEqual({
      workspace: 'moved-root',
      worktree: { path: 'root.md', maxBytes: FILE_CONTENT_MAX_BYTES },
    })
    expect(h.lookups()).toBe(2)
    expect(h.bound).toEqual(['app-workspace', 'moved-root'])
    expect(h.requests).toHaveLength(2)
  })

  test('partial content responses represent missing files and preserve typed binary/oversize errors without extra reads', async () => {
    const h = setup()
    h.setFile(undefined)
    expect(
      await h.insight.fileContent('task', { path: 'missing.md', side: 'base', repo: 'app' }),
    ).toEqual({ exists: false })
    // RFC-662: errors carry a transport-neutral category (415 / 413 on the wire).
    for (const [file, code, category] of [
      [{ kind: 'binary' }, 'file-content-binary', 'unsupported-media-type'],
      [
        { kind: 'oversized', size: FILE_CONTENT_MAX_BYTES + 1 },
        'file-content-oversized',
        'payload-too-large',
      ],
    ] as const) {
      h.setFile(file)
      for (const side of ['base', 'worktree'] as const) {
        const before = h.requests.length
        await expect(
          h.insight.fileContent('task', { path: 'file.md', side, repo: 'app' }),
        ).rejects.toMatchObject({ code, category })
        expect(h.requests.length - before).toBe(1)
      }
    }
  })

  test('unresolved task or repository and missing query path fail before any content read', async () => {
    const h = setup()
    await expect(
      h.insight.fileContent('task', { path: '', side: 'base', repo: 'app' }),
    ).rejects.toMatchObject({ code: 'file-content-missing-path' })
    expect(h.lookups()).toBe(0)
    await expect(
      h.insight.fileContent('task', { path: 'file.md', side: 'base' }),
    ).rejects.toMatchObject({ code: 'file-content-repo-required' })
    await expect(
      h.insight.fileContent('task', { path: 'file.md', side: 'base', repo: 'missing' }),
    ).rejects.toMatchObject({ code: 'file-content-repo-not-found' })
    h.setLocation(null)
    await expect(
      h.insight.fileContent('task', { path: 'file.md', side: 'base', repo: 'app' }),
    ).rejects.toMatchObject({ code: 'task-not-found' })
    expect(h.bound).toEqual([])
    expect(h.requests).toEqual([])
  })
})
