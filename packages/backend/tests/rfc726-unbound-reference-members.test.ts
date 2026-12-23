// RFC-726 (RFC-294 W5 step two, lower half, one) — the members whose public signature takes `null` for an unbound
// workspace answer it exactly as each deployment answered the stored empty reference (`''`) before.
//
// Why this file exists: callers now pass `null` where they passed `''`, and TypeScript checks method parameters
// bivariantly, so an implementation that cannot take `null` still type-checks against `exists(workspaceRef: WorkspaceRef |
// null)`. Each implementation therefore normalises `null` to its old empty-reference behaviour — the local answers
// (absent / false, the fusion collection run where `''` ran it), the hosted refusals a caller cannot pre-filter
// (`hosted-workspace-reference-required` before any helper command) and the texts (`worktree ''`): the use cases that
// decode the task projection's `''` for the reads (the diff projection, the resume preflight) still print the stored
// spelling. The design gate's mutants that turned `null` into the daemon's working directory, a `false` instead of the
// hosted refusal, a `null` in a text or a crash in the hosted presence all survived the existing suites, and so did the
// implementation gate's `'null'` in the two use-case texts and in the local fusion collection; these cases pin them.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { wsRef } from './helpers/workspaceRefs'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/infrastructure/local/fileWorkspacePresence'
import { createFileRepositoryWorkspaceReadQueries } from '@/modules/source-control/infrastructure/local/fileRepositoryWorkspaceReadQueries'
import { createLocalRepositoryRevisionContentFactory } from '@/modules/source-control/infrastructure/local/repositoryRevisionContent'
import {
  createFileFusionWorkspaceEffects,
  fusionWorkDirectory,
} from '@/modules/source-control/infrastructure/local/fileFusionWorkspaceEffects'
import { createHostedWorkspaceEffects } from '@/modules/source-control/infrastructure/crewstation/workspaceEffects'
import {
  createHostedWorkspaceMaintenance,
  hostedWorkspacePresence,
} from '@/modules/source-control/infrastructure/crewstation/workspaceMaintenance'
import { createHostedRepositoryRevisionContent } from '@/modules/source-control/infrastructure/crewstation/repositoryRevisionContent'
import { createHostedFusionWorkspaces } from '@/modules/source-control/infrastructure/crewstation/fusionWorkspace'
import { createHostedWorkspaceLocations } from '@/modules/source-control/infrastructure/crewstation/workspaceLocations'
import { taskDiffProjection } from '@/modules/task-execution/application/taskRoutes/taskRouteQueries'
import { assertWorktreePresentForResume } from '@/modules/task-execution/application/worktreeResumePreflight'
import { getCallTargets } from '@/modules/workspace-insight/application/callGraph/callTargets'
import { createCallGraphIndexCache } from '@/modules/workspace-insight/composition'

const EMPTY = wsRef('')

/** What an act answers: its value, or the error it throws (synchronously or not). */
async function outcome(act: () => unknown): Promise<unknown> {
  try {
    return { value: await act() }
  } catch (error) {
    const failure = error as { name?: string; code?: unknown; message?: string }
    return { error: { name: failure.name, code: failure.code ?? null, message: failure.message } }
  }
}

function recordingHelper() {
  const calls: unknown[] = []
  return {
    calls,
    helper: {
      async call<T>(taskId: string, operation: string, input: unknown): Promise<T> {
        calls.push({ taskId, operation, input })
        return false as T
      },
    },
  }
}

/** The hosted refusal of an unbound workspace, thrown before any helper command. */
const REFUSED = {
  error: { name: 'Error', code: null, message: 'hosted-workspace-reference-required' },
}

/** The hosted presence: it answers an unbound workspace absent without a helper command. */
function hostedPresence(helper: ReturnType<typeof recordingHelper>['helper']) {
  return hostedWorkspacePresence(
    createHostedWorkspaceMaintenance({
      helper,
      workspaces: {
        find: async () => null,
        probe: async () => 'running',
        listRunning: async () => [],
      },
      isMaterializingTask: () => false,
    }),
  )
}

describe('RFC-726 standalone members: null answers as the empty reference did', () => {
  test('presence and the read queries: absent / not a work tree, never the working directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rfc726-unbound-'))
    try {
      const presence = createFileWorkspacePresenceQueries()
      const reads = createFileRepositoryWorkspaceReadQueries({ appHome: root })
      // The process's working directory is a git work tree here: a `null` read as `.` would answer `true`.
      expect(existsSync('.')).toBe(true)
      for (const ref of [null, EMPTY]) {
        expect(presence.exists(ref)).toBe(false)
        expect(await reads.exists(ref)).toBe(false)
        expect(await reads.isGitWorkTree(ref)).toBe(false)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('revision content binds an unbound workspace as the empty reference (absent, empty index root)', async () => {
    const factory = createLocalRepositoryRevisionContentFactory()
    for (const ref of [null, EMPTY]) {
      const content = factory.bind(ref)
      // RFC-730: the indexer target is opaque; an unbound one is the empty reference (never the working directory).
      expect<unknown>(content.capabilities).toEqual({ indexing: true, indexTarget: '' })
      expect(await content.presence()).toBe('absent')
    }
  })

  test('a call chain over an unbound workspace is refused with the empty reference, not expanded in the working directory', async () => {
    const refused = await outcome(() =>
      getCallTargets(
        createCallGraphIndexCache(),
        {
          find: async () => ({
            taskId: 't',
            status: 'running',
            spaceKind: 'repo',
            generation: null,
            worktreePath: '',
            baseCommit: null,
            repos: [],
          }),
        },
        't',
        'src/A.ts#A.run',
        createLocalRepositoryRevisionContentFactory(),
      ),
    )
    expect(refused).toEqual({
      error: {
        name: 'DomainError',
        code: 'task-worktree-missing',
        message:
          "worktree '' is unavailable (missing or no longer a git repository); cannot expand call chain",
      },
    })
  })

  test('fusion collection of an unbound workspace runs exactly as the empty reference did', async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'rfc726-fusion-'))
    try {
      const effects = createFileFusionWorkspaceEffects({ appHome })
      // The empty reference ran the diff in the daemon's working directory; the null object id never resolves there, so
      // the diff fails before anything is read or written — and a `null` read as another path fails differently.
      const collect = (worktreePath: typeof EMPTY | null) =>
        outcome(() => effects.collect({ taskId: 't', worktreePath, baseCommit: '0'.repeat(40) }))
      const empty = await collect(EMPTY)
      expect(empty).toMatchObject({
        error: { name: 'DomainError', code: 'worktree-diff-failed' },
      })
      expect(await collect(null)).toEqual(empty)
    } finally {
      rmSync(appHome, { recursive: true, force: true })
    }
  })

  test("fusion release of an unbound workspace leaves the app home's fusions tree untouched", async () => {
    const appHome = mkdtempSync(join(tmpdir(), 'rfc726-fusion-'))
    try {
      // A fusion working copy where the standalone layout keeps it (the released task's own).
      const fusionId = '01JR726'.padEnd(26, '0')
      const work = fusionWorkDirectory(appHome, fusionId, 1)
      mkdirSync(work, { recursive: true })
      writeFileSync(join(work, 'SKILL.md'), 'kept')
      const fusions = () =>
        readdirSync(join(appHome, 'fusions'), { recursive: true }).map(String).sort()
      const before = fusions()
      expect(before).toContain(join(fusionId, 'iter1', 'work', 'SKILL.md'))
      const effects = createFileFusionWorkspaceEffects({ appHome })
      await effects.release({ taskId: fusionId, worktreePath: null, mode: 'abandon' })
      await effects.release({ taskId: fusionId, worktreePath: null, mode: 'finished' })
      expect(fusions()).toEqual(before)
      // The tree is a live surface: abandoning the bound working copy removes it.
      await effects.release({ taskId: fusionId, worktreePath: wsRef(work), mode: 'abandon' })
      expect(existsSync(work)).toBe(false)
    } finally {
      rmSync(appHome, { recursive: true, force: true })
    }
  })
})

describe('RFC-726 hosted members: null answers as the empty reference did', () => {
  test('the read queries refuse an unbound workspace before any helper command', async () => {
    const { calls, helper } = recordingHelper()
    const reads = createHostedWorkspaceEffects({
      helper,
      workspaces: { open: async () => null },
      api: {} as never,
    }).workspaceReads
    for (const ref of [null, EMPTY]) {
      expect(await outcome(() => reads.exists(ref))).toEqual(REFUSED)
      expect(await outcome(() => reads.isGitWorkTree(ref))).toEqual(REFUSED)
    }
    expect(calls).toEqual([])
  })

  test('the presence query answers an unbound workspace absent without a helper command', async () => {
    const { calls, helper } = recordingHelper()
    const presence = hostedPresence(helper)
    expect(await outcome(() => presence.exists(null))).toEqual({ value: false })
    expect(await outcome(() => presence.exists(EMPTY))).toEqual({ value: false })
    expect(calls).toEqual([])
  })

  test('revision content reports an unbound workspace with the empty reference in its text', async () => {
    const { calls, helper } = recordingHelper()
    const factory = createHostedRepositoryRevisionContent({
      helper,
      workspaces: { find: async () => null, open: async () => null },
      api: { readFile: async () => null } as never,
    })
    for (const ref of [null, EMPTY]) {
      const content = factory.bind(ref)
      expect(content.capabilities).toEqual({ indexing: false })
      expect(await content.presence()).toBe('absent')
      expect(await outcome(() => content.changes({ from: 'base' }))).toEqual({
        error: {
          name: 'DomainError',
          code: 'task-worktree-missing',
          message: "worktree '' is unavailable; cannot read its changes",
        },
      })
    }
    expect(calls).toEqual([])
  })

  test('the locations resolve an unbound workspace to an empty host path', () => {
    const locations = createHostedWorkspaceLocations()
    expect(locations.resolve(null)).toEqual({ kind: 'host', path: '' })
    expect(locations.resolve(EMPTY)).toEqual({ kind: 'host', path: '' })
  })

  test('fusion collection refuses an unbound workspace before any helper command', async () => {
    const { calls, helper } = recordingHelper()
    const effects = createHostedFusionWorkspaces({
      helper,
      workspaces: {} as never,
      api: {} as never,
    })
    for (const ref of [null, EMPTY])
      expect(
        await outcome(() => effects.collect({ taskId: 't', worktreePath: ref, baseCommit: 'b' })),
      ).toEqual(REFUSED)
    expect(calls).toEqual([])
  })
})

describe("RFC-726 use cases: an unbound task's texts print its stored reference, never `'null'`", () => {
  /** A task detail DTO whose workspace was never bound: the projection spells it `''`. */
  const unboundTask = (mountPaths: readonly string[], workspaceState = 'available') => ({
    id: 't',
    worktreePath: '',
    baseCommit: 'base',
    workspaceState,
    repos: mountPaths.map((mountPath, repoIndex) => ({
      repoIndex,
      mountPath,
      worktreePath: '',
      baseCommit: 'base',
    })),
  })
  const missing = (message: string) => ({
    error: { name: 'DomainError', code: 'task-worktree-missing', message },
  })

  test('the diff projection: the local reads report the stored reference, the hosted reads refuse it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'rfc726-diff-'))
    const { calls, helper } = recordingHelper()
    try {
      const deployments = [
        {
          reads: createFileRepositoryWorkspaceReadQueries({ appHome: root }),
          answer: missing("worktree '' does not exist; cannot compute diff"),
        },
        {
          reads: createHostedWorkspaceEffects({
            helper,
            workspaces: { open: async () => null },
            api: {} as never,
          }).workspaceReads,
          answer: REFUSED,
        },
      ]
      for (const { reads, answer } of deployments)
        // the single-root task (its existence and Git probes) and the multi-repository one (its container probe)
        for (const mountPaths of [[''], ['a', 'b']])
          expect(
            await outcome(() =>
              taskDiffProjection(
                {
                  reads: { loadTask: async () => unboundTask(mountPaths) as never },
                  workspaceReads: reads,
                },
                't',
              ),
            ),
          ).toEqual(answer)
      expect(calls).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('the resume preflight reports the stored reference with the local and the hosted presence', async () => {
    const { calls, helper } = recordingHelper()
    const noPreparation = { taskIdsWithRepoPrepRow: async () => new Set<string>() } as never
    for (const presence of [createFileWorkspacePresenceQueries(), hostedPresence(helper)])
      // a legacy materialization failure (no preparation row) and a reclaimed workspace both reach the presence probe
      for (const workspaceState of ['available', 'pruned'])
        expect(
          await outcome(() =>
            assertWorktreePresentForResume(
              noPreparation,
              unboundTask([''], workspaceState) as never,
              'resume',
              (reference) => presence.exists(reference),
            ),
          ),
        ).toEqual(
          missing(
            "worktree '' does not exist; cannot resume — the worktree was likely reclaimed by worktree GC",
          ),
        )
    expect(calls).toEqual([])
  })
})
