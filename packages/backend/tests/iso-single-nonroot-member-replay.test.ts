import { createTestIsolationBinding } from './helpers/executionKernel'
import { bindIsolationCleanup } from '@/modules/task-execution/infrastructure/executionKernelBinding'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
// RFC-395 II-a A2: replay after the NULL scalar node-tree case now crosses list ports.
// Standalone defect fix approved 2026-10-21: a single non-root group member
// has repoCount=1 but checkpoints are keyed by its mount (e.g. svc), not ''.
// Locks ii0-draft.md §12.1–§12.3, especially the four reproductions in §12.2:
// /private/tmp/claude-501/-Users-wangbinquan-dev-proj-agent-workflow/
// ce31531f-54f7-41d0-a56c-f5201a8706b7/scratchpad/rfc395/ii0-draft.md
// The old count-only writer dropped the node tree, so pending-merge replay
// failed and wrapper/call adoption lost the base and submodule topology.
// Real group fixtures follow rfc248-materialize-group; the crash window and
// discarded iso follow rfc130-crash-replay. Both DB providers run these cases.

import {
  nodeRunFixture,
  nodeRunOutputFixture,
  patchNodeRunFixture,
  readTaskFixtures,
  readNodeRunFixtures,
  checkpointValues,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { selectIsolationWorkspaceFactory } from '@/modules/source-control/public/participants'
// RFC-413: the wrapper iso rebuild moved into engine/kernel/wrapperIsolation.ts; it runs on the isolation
// mechanics ports the composition binds over the execution state.
import { createOrRebuildWrapperIso } from '@/modules/task-execution/engine/kernel/wrapperIsolation'
import { createIsolationMechanicsPorts } from '@/modules/task-execution/composition/isolationMechanicsBinding'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
import type { TaskMechanicsState } from '@/modules/task-execution/composition/taskMechanicsState'
import {
  createIsoUnderLock,
  persistIsoBase,
  persistIsoNodeTree,
} from '@/modules/task-execution/engine/kernel/isolation'
import { mergeBackAndSettle } from '@/modules/task-execution/engine/kernel/merge'
import { type IsolatedAgentRunBinding } from '@/modules/task-execution/application/ports/executionKernel'
import { discardNodeIso } from '@/modules/task-execution/engine/kernel/isolationCleanup'
import { snapshotNodeIsoFinal } from '@/modules/source-control/infrastructure/local/nodeIsolation'
import type { IsoHandle } from '@/modules/task-execution/application/ports/isolationHandle'
import { runGit } from '@/platform/execution/local/gitProcess'
import { createLogger } from '@/platform/logging/logger'
import { Semaphore } from '@/platform/contracts/semaphore'
import { removeTempDirSync } from './fixtures/tempDir'
import { describeEachProvider } from './helpers/eachProvider'
import { startGitHttpRemote } from './helpers/gitHttpRemote'
import {
  disposeSingleMemberTemplateRepo,
  singleMemberWorkspaceFixture,
} from './helpers/singleMemberWorkspaceFixture'
import { useScopedEnv } from './helpers/scopedEnv'
import { createProviderTaskExecutionTestTopology } from './helpers/providerTaskExecutionTestTopology'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import { createLocalIsolationWorkspaceFactory } from '@/modules/source-control/composition'
import { neverPruneTerminalWorkspaces } from '@/modules/task-execution/composition'
import { wsRef, repoRef } from './helpers/workspaceRefs'

const TIMEOUT = 60_000
const shapes = [
  { name: 'single non-root member', mounts: ['svc'], scalar: false },
  { name: 'single root member', mounts: [''], scalar: true },
  { name: 'multiple members including root', mounts: ['', 'svc'], scalar: false },
] as const

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await runGit(cwd, args)
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.trim()
}

describeEachProvider('single non-root member isolation checkpoint regression', (harness) => {
  let tmp: string
  let appHome: string
  const cleanup: Array<() => void | Promise<void>> = []
  const env = useScopedEnv()

  beforeAll(async () => {
    await startGitHttpRemote()
  })
  afterAll(disposeSingleMemberTemplateRepo)
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'aw-iso-single-nonroot-'))
    appHome = join(tmp, 'home')
    env.set('AGENT_WORKFLOW_HOME', appHome)
  })
  afterEach(async () => {
    try {
      for (const dispose of cleanup.splice(0).reverse()) await dispose()
    } finally {
      env.restore()
      removeTempDirSync(tmp)
    }
  })

  async function fixture(mounts: readonly string[]) {
    const db = harness.db
    const { task, definition } = await singleMemberWorkspaceFixture(harness, {
      tmp,
      appHome,
      mounts,
      cleanup,
    })
    const binding = createTestIsolationBinding({
      appHome,
      persistence: createTaskExecutionPersistence(db, {
        workspacePresence: createFileWorkspacePresenceQueries(),
        terminalWorkspacePrune: neverPruneTerminalWorkspaces,
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        historyRestrictions: epoch2RuntimeTestPorts(db).historyRestrictions,
        collaborationReads: o2Ports(db).collaborationReads,
        activeUsers: o2Ports(db).memberAdmission.activeUsers,
        recoveryEvents: o2Ports(db).recoveryEvents,
      }),
    })
    const writeSem = new Semaphore(1)
    const state = {
      taskId: task.id,
      task,
      definition,
      repos: task.repos,
      scopeRoot: task.worktreePath,
      opts: {
        appHome,
        persistence: binding.persistence,
        isolationWorkspaces: selectIsolationWorkspaceFactory(
          createLocalIsolationWorkspaceFactory({ appHome }),
        ),
      },
      log: createLogger('iso-single-nonroot-test'),
      writeSem,
    } as unknown as TaskMechanicsState
    async function isolate() {
      const runId = ulid()
      await nodeRunFixture(db, { id: runId, taskId: task.id, nodeId: 'A', status: 'running' })
      const handle = await createIsoUnderLock({
        binding,
        writeSem,
        taskId: task.id,
        isoKeyRunId: runId,
        canonRepos: task.repos.map((repo) => ({
          ...repo,
          repoPath: repoRef(repo.repoPath),
          worktreePath: wsRef(repo.worktreePath),
        })),
      })
      expect(handle.passthrough).toBe(false)
      return { runId, handle }
    }
    async function row(runId: string) {
      return (await readNodeRunFixtures(db, { id: runId }))[0]!
    }
    return { task, binding, writeSem, state, isolate, row }
  }

  test(
    'production launch keeps the one svc member under a non-git group root',
    async () => {
      const { task } = await fixture(['svc'])
      expect(task.repoGroupId).not.toBeNull()
      expect(task.worktreePath).toContain(join('worktrees', 'group'))
      expect(task.repos[0]!.worktreePath).toBe(join(task.worktreePath, 'svc'))
      expect(existsSync(join(task.worktreePath, '.git'))).toBe(false)
      expect((await runGit(task.worktreePath, ['rev-parse', '--show-toplevel'])).exitCode).not.toBe(
        0,
      )
      expect(await git(task.repos[0]!.worktreePath, ['rev-parse', '--is-inside-work-tree'])).toBe(
        'true',
      )
    },
    TIMEOUT,
  )

  for (const shape of shapes) {
    for (const withHandle of [true, false]) {
      test(
        `${shape.name}: base and node tree round-trip (handle=${withHandle})`,
        async () => {
          const f = await fixture(shape.mounts)
          const { runId, handle } = await f.isolate()
          const trees = await snapshotNodeIsoFinal(handle)
          for (const repo of handle.repos) {
            repo.subBases = { vendor: `base-${repo.mountPath}` }
            repo.poolDirs = { vendor: join(tmp, 'pool', repo.mountPath) }
          }
          await persistIsoBase(f.binding, runId, handle)
          await persistIsoNodeTree(f.binding, runId, trees, withHandle ? handle : undefined)
          const row = await f.row(runId)
          expect(checkpointValues(row.checkpoints, 'nodeTree')).toEqual(trees)
          expect(checkpointValues(row.checkpoints, 'isolationBase')).toEqual(
            Object.fromEntries(handle.repos.map((repo) => [repo.mountPath, repo.baseSnapshot])),
          )
          const topology = Object.fromEntries(
            handle.repos.map((repo) => [
              repo.mountPath,
              {
                subBases: repo.subBases,
                poolDirs: repo.poolDirs,
              },
            ]),
          )
          expect(row.checkpoints.map((checkpoint) => checkpoint.mountPath).sort()).toEqual(
            [...shape.mounts].sort(),
          )
          expect(checkpointValues(row.checkpoints, 'submodules')).toEqual(topology)
          if (shape.scalar) {
            expect(checkpointValues(row.checkpoints, 'nodeTree')['']).toBe(trees['']!)
            expect(checkpointValues(row.checkpoints, 'submodules')['']).toEqual(topology[''])
            expect(row.checkpoints).toHaveLength(1)
          } else {
            expect(Object.keys(checkpointValues(row.checkpoints, 'nodeTree')).sort()).toEqual(
              [...shape.mounts].sort(),
            )
            expect(Object.keys(checkpointValues(row.checkpoints, 'isolationBase')).sort()).toEqual(
              [...shape.mounts].sort(),
            )
            expect(Object.keys(checkpointValues(row.checkpoints, 'submodules')).sort()).toEqual(
              [...shape.mounts].sort(),
            )
          }
          expect(row.mergeState).toBe('pending-merge')
        },
        TIMEOUT,
      )
    }

    test(
      `${shape.name}: wrapper rebuild retains persisted base and submodule topology`,
      async () => {
        const f = await fixture(shape.mounts)
        const { runId, handle } = await f.isolate()
        for (const repo of handle.repos) {
          repo.subBases = { vendor: `base-${repo.mountPath}` }
          repo.poolDirs = { vendor: join(tmp, 'pool', repo.mountPath) }
        }
        await persistIsoBase(f.binding, runId, handle)
        const rebuilt = await createOrRebuildWrapperIso(
          createIsolationMechanicsPorts(f.state),
          runId,
          await f.binding.persistence.nodeExecution.read(runId),
        )
        for (const [index, repo] of handle.repos.entries()) {
          expect(rebuilt.repos[index]!.baseSnapshot).toBe(repo.baseSnapshot)
          expect(rebuilt.repos[index]!.isoWorktreePath).toBe(repo.isoWorktreePath)
          expect(rebuilt.repos[index]!.subBases).toEqual(repo.subBases)
          expect(rebuilt.repos[index]!.poolDirs).toEqual(repo.poolDirs)
        }
      },
      TIMEOUT,
    )

    test(
      `${shape.name}: crash after mark-pending-merge replays once and finishes the node`,
      async () => {
        const f = await fixture(shape.mounts)
        const { runId, handle } = await f.isolate()
        await persistIsoBase(f.binding, runId, handle)
        let runtimeCalls = 0
        // Fake runtime: only execution is replaced; isolation, snapshots, column
        // writes, recovery, frontier and task completion use production mechanics.
        const runtime = async (iso: IsoHandle) => {
          runtimeCalls++
          for (const mount of shape.mounts)
            writeFileSync(join(iso.containerPath, mount, 'a.txt'), 'from fake runtime\n')
          await patchNodeRunFixture(
            harness.db,
            { id: runId },
            { status: 'done', finishedAt: Date.now() },
          )
          await nodeRunOutputFixture(harness.db, {
            nodeRunId: runId,
            portName: 'summary',
            content: 'ok',
          })
        }
        await runtime(handle)
        const crash = new Error('injected crash after mark-pending-merge, before merge-back')
        const crashBinding: IsolatedAgentRunBinding = createTestIsolationBinding({
          appHome,
          persistence: {
            ...f.binding.persistence,
            mergeStates: {
              ...f.binding.persistence.mergeStates,
              async transition(input) {
                const result = await f.binding.persistence.mergeStates.transition(input)
                if (input.event.kind === 'mark-pending-merge') throw crash
                return result
              },
            },
          },
        })
        await expect(
          mergeBackAndSettle({
            binding: crashBinding,
            writeSem: f.writeSem,
            handle,
            nodeRunId: runId,
            via: 'live',
            conflictResolver: async () => {
              throw new Error('unexpected conflict')
            },
          }),
        ).rejects.toBe(crash)
        expect((await f.row(runId)).mergeState).toBe('pending-merge')
        const pinned = (await f.binding.persistence.nodeExecution.read(runId))!
        expect(pinned.checkpoints.map((checkpoint) => checkpoint.mountPath)).toEqual([
          ...shape.mounts,
        ])
        expect(pinned.checkpoints.every((checkpoint) => checkpoint.nodeTree !== undefined)).toBe(
          true,
        )
        for (const repo of f.task.repos)
          expect(existsSync(join(repo.worktreePath, 'a.txt'))).toBe(false)
        await discardNodeIso(bindIsolationCleanup(), handle)
        // No in-memory tree/handle is supplied to the fresh execution topology.
        const recovery = await createProviderTaskExecutionTestTopology(harness, appHome)
        cleanup.push(() => recovery.dispose())
        await recovery.runTask({
          taskId: f.task.id,
          db: harness.db,
          appHome,
          defaultNodeRetries: 0,
        })
        const { nodeRuns } = tablesOf(harness.db)
        const task = (await readTaskFixtures(harness.db, { id: f.task.id }))[0]!
        expect(task.errorMessage).toBeNull()
        expect(task.status).toBe('done')
        expect((await f.row(runId)).status).toBe('done')
        expect((await f.row(runId)).mergeState).toBe('merged')
        expect(
          await harness.db.select().from(nodeRuns).where(eq(nodeRuns.taskId, f.task.id)),
        ).toHaveLength(1)
        for (const repo of f.task.repos)
          expect(readFileSync(join(repo.worktreePath, 'a.txt'), 'utf8')).toBe('from fake runtime\n')
        expect(runtimeCalls).toBe(1)
      },
      TIMEOUT,
    )

    test(
      `${shape.name}: conflict parking stores pending submodule resolutions under the mount`,
      async () => {
        const f = await fixture(shape.mounts)
        const { runId, handle } = await f.isolate()
        await persistIsoBase(f.binding, runId, handle)
        const repo = handle.repos[0]!
        writeFileSync(join(repo.isoWorktreePath, 'base.txt'), 'node version\n')
        writeFileSync(join(repo.canonWorktreePath, 'base.txt'), 'canonical version\n')
        const result = await mergeBackAndSettle({
          binding: f.binding,
          writeSem: f.writeSem,
          handle,
          nodeRunId: runId,
          via: 'live',
          async conflictResolver() {
            // The resolver reports a remaining submodule conflict. This isolates
            // the persistence contract from Git's submodule merge implementation.
            repo.subBases = { vendor: 'sub-base' }
            repo.poolDirs = { vendor: join(tmp, 'pool') }
            repo.pendingSubResolves = ['vendor']
            return { allResolved: false, detail: 'vendor unresolved' }
          },
        })
        expect(result.kind).toBe('conflict-human')
        const row = await f.row(runId)
        const topology = checkpointValues(row.checkpoints, 'submodules')
        expect(topology?.[repo.mountPath]).toEqual({
          subBases: { vendor: 'sub-base' },
          poolDirs: { vendor: join(tmp, 'pool') },
          pendingSubResolves: ['vendor'],
        })
        expect(row.mergeState).toBe('conflict-human')
      },
      TIMEOUT,
    )
  }
})
