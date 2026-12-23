import { wsRef, repoRef } from './helpers/workspaceRefs'
import { createTestIsolationBinding } from './helpers/executionKernel'
import { localRevisionContent } from './helpers/workspaceInsightReads'
import { localWorkspaceGitOperations } from './helpers/workspaceGitOperations'
import { bindIsolationCleanup } from '@/modules/task-execution/infrastructure/executionKernelBinding'
import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
import { epoch2RuntimeTestPorts } from './helpers/epoch2RuntimePorts'
import { o2Ports } from './helpers/o2Closure'
import { withWorkspaceMaintenancePorts } from './helpers/sourceControlTaskPorts'
import {
  createTaskWorktreeLocator,
  neverPruneTerminalWorkspaces,
} from '@/modules/task-execution/composition'
// Standalone defect fix approved 2026-10-21, following 9956ce39d:
// repoCount=1 does not mean the task root is a Git worktree. A lone member
// mounted at svc must use its persisted repository path/key for diff, code
// intelligence, artifacts, rollback, resume and workspace reclamation.
// Remaining sites 1–4: call-child roots, call-chain expansion and file content
// follow the same layout, including the legacy zero-row root fallback.
// The shared real-launch fixture comes from iso-single-nonroot-member-replay.
// Both providers exercise production operations; root and multi-member controls
// also cover root sparse/explicit-directory layouts materialized as groups.

import { createNodeRunQueries } from '@/modules/task-execution/infrastructure/nodeRunQueries'
import { legacyStashSnapshotFixture } from './helpers/legacyStashSnapshot'
import {
  nodeRunFixture,
  nodeRunOutputFixture,
  patchTaskFixture,
  readTaskFixtures,
  readNodeRunFixtures,
  checkpointValues,
  taskFixture,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ulid } from 'ulid'
import { computeSummary, repoKeyWire, type StructuralDiff } from '@agent-workflow/shared'

// RFC-730: workspace-insight reads task execution's insight snapshot (it replaced the code-workspace queries, the worktree
// locator and the call-graph read model); the locator itself stays task execution's (the worktree files route).
import { createTaskInsightSnapshotQuery } from '@/modules/task-execution/infrastructure/taskInsightSnapshotQuery'
import { composeLocalCodeReviewArtifacts } from '@/modules/workspace-insight/composition/codeReviewArtifacts'
import { localCodeReviewReads } from './helpers/workspaceInsightReads'
import { composeWorkspaceMaintenanceForTest } from './helpers/workspaceMaintenance'
import { selectIsolationWorkspaceFactory } from '@/modules/source-control/public/participants'
import { assertWorktreePresentForResume } from '@/modules/task-execution/application/worktreeResumePreflight'
import {
  composePortArtifactOperations,
  createFilePortArtifactContent,
} from '@/modules/task-execution/composition/portArtifacts'
import { inheritedCallSpace } from '@/modules/task-execution/engine/node/shared/child-call/launchChildCall'
import { createTaskExecutionPersistence } from '@/modules/task-execution/composition/taskExecutionPersistence'
// RFC-413: the wrapper iso rebuild moved into engine/kernel/wrapperIsolation.ts; it runs on the isolation
// mechanics ports the composition binds over the execution state.
import { createOrRebuildWrapperIso } from '@/modules/task-execution/engine/kernel/wrapperIsolation'
import { createIsolationMechanicsPorts } from '@/modules/task-execution/composition/isolationMechanicsBinding'
// RFC-694: the resume admission is the application's use case over the production store's lazy dependency factory —
// the throwing getters below prove the admission never reads the runtime session leases or the coordinator factory.
import { prepareResumeTaskProjection } from '@/modules/task-execution/application/taskResume'
import { createTaskResumeDependencies } from '@/modules/task-execution/infrastructure/taskContinuationStore'
import { createTaskExecutionReadModels } from '@/modules/task-execution/infrastructure/taskExecutionReadModels'
import { taskDiffProjection } from '@/modules/task-execution/application/taskRoutes/taskRouteQueries'
import { taskRouteReadsFor } from './helpers/taskRouteReads'
import { DrizzleTerminalMaintenancePersistence } from '@/modules/task-execution/infrastructure/terminalMaintenancePersistence'
import { buildNarrativeInput } from '@/modules/workspace-insight/application/changeNarrative'
import { getCodeIntel } from '@/modules/workspace-insight/application/codeIntel/codeIntel'
import { getTaskFileSymbols } from '@/modules/workspace-insight/application/codeIntel/fileSymbols'
import type { TaskMechanicsState } from '@/modules/task-execution/composition/taskMechanicsState'
import {
  createIsoUnderLock,
  persistIsoBase,
  persistIsoNodeTree,
} from '@/modules/task-execution/engine/kernel/isolation'
import { discardNodeIso } from '@/modules/task-execution/engine/kernel/isolationCleanup'
import { snapshotNodeIsoFinal } from '@/modules/source-control/infrastructure/local/nodeIsolation'
import {
  loadRollbackTarget,
  planNodeRunRollbackTargets,
  rollbackNodeRunWorktrees,
} from '@/modules/task-execution/infrastructure/nodeRollback'
import { getTaskStructuralDiff } from '@/modules/workspace-insight/application/structuralDiff/taskStructuralDiff'
import {
  createCallGraphIndexCache,
  getCallTargets,
} from '@/modules/workspace-insight/application/callGraph/callTargets'
import { getTaskFileContent } from '@/modules/workspace-insight/application/fileContent'
import { createLogger } from '@/platform/logging/logger'
import { Semaphore } from '@/platform/contracts/semaphore'
import { removeTempDirSync } from './fixtures/tempDir'
import { describeEachProvider } from './helpers/eachProvider'
import { startGitHttpRemote } from './helpers/gitHttpRemote'
import {
  disposeSingleMemberTemplateRepo,
  singleMemberWorkspaceFixture,
  workspaceGit,
} from './helpers/singleMemberWorkspaceFixture'
import { useScopedEnv } from './helpers/scopedEnv'
import { taskRecoveryOperations } from './helpers/taskRecoveryOperations'
import { createFileWorkspacePresenceQueries } from '@/modules/source-control/composition/workspacePresence'
import {
  createLocalIsolationWorkspaceFactory,
  createFileRepositoryWorkspaceReadQueries,
} from '@/modules/source-control/composition'
import { createWorkflowExecutionQueries } from '@/modules/resource-catalog/infrastructure/executionResourceQueries'

const TIMEOUT = 60_000
const log = createLogger('single-nonroot-workspace-test')
const shapes = [
  { name: 'single non-root', mounts: ['svc'], scalar: false },
  { name: 'single root', mounts: [''], scalar: true },
  { name: 'multiple members', mounts: ['api', 'svc'], scalar: false },
  { name: 'root sparse', mounts: [''], subdir: 'src', scalar: true },
  { name: 'root with explicit directory', mounts: [''], directories: ['empty'], scalar: true },
] as const

describeEachProvider('single non-root member workspace regression', (harness) => {
  let tmp: string
  let appHome: string
  const cleanup: Array<() => void | Promise<void>> = []
  // RFC-709: the class index cache is an instance now; one per suite, invalidated per written chain as before.
  const callGraphIndex = createCallGraphIndexCache()
  const env = useScopedEnv()
  beforeAll(startGitHttpRemote, TIMEOUT)
  afterAll(disposeSingleMemberTemplateRepo)
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'aw-single-nonroot-workspace-'))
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
  }, TIMEOUT)

  async function fixture(shape: (typeof shapes)[number]) {
    return singleMemberWorkspaceFixture(harness, { ...shape, tmp, appHome, cleanup })
  }
  async function settle(taskId: string, status: 'done' | 'interrupted') {
    const { taskExecutionIntents } = tablesOf(harness.db)
    await harness.db
      .update(taskExecutionIntents)
      .set({ state: 'completed', completedAt: 1 })
      .where(eq(taskExecutionIntents.taskId, taskId))
    await patchTaskFixture(harness.db, { id: taskId }, { status, finishedAt: 1 })
  }
  function change(task: Awaited<ReturnType<typeof fixture>>['task']) {
    for (const repo of task.repos) {
      writeFileSync(join(repo.worktreePath, 'src/a.ts'), 'export function value() { return 2 }\n')
      writeFileSync(join(repo.worktreePath, 'notes.md'), 'workspace result\n')
    }
  }
  function writeCallChain(worktreePath: string) {
    writeFileSync(
      join(worktreePath, 'src/A.java'),
      'class A {\n  private OrderService svc;\n  void run() {\n    svc.charge();\n  }\n}\n',
    )
    writeFileSync(
      join(worktreePath, 'src/OrderService.java'),
      'class OrderService {\n  void charge() {}\n}\n',
    )
    callGraphIndex.invalidate(worktreePath)
  }
  function storedDiff(taskId: string): StructuralDiff {
    return {
      taskId,
      scope: 'task',
      fromRef: 'multi',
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

  test(
    'zero task_repos rows: legacy file content and call chains keep the task root',
    async () => {
      // Single non-root member, sites 3–4: zero rows still mean a legacy root, not a group.
      const { task, definition } = await fixture(shapes[1])
      const legacyId = ulid()
      await taskFixture(harness.db, {
        id: legacyId,
        repos: [],
        workflowId: task.workflowId,
        workflowSnapshot: definition,
        repoPath: task.repoPath,
        worktreePath: task.worktreePath,
        baseBranch: task.baseBranch,
        branch: task.branch,
        baseCommit: task.baseCommit,
        status: 'done',
        inputs: '{}',
        startedAt: 1,
      })
      // Model the retained legacy no-mount shape explicitly; ordinary target creation adds a root mount.
      const { taskRepositoryMounts } = tablesOf(harness.db)
      await harness.db.delete(taskRepositoryMounts).where(eq(taskRepositoryMounts.taskId, legacyId))
      expect((await readTaskFixtures(harness.db, { id: legacyId }))[0]!.repos).toEqual([])
      change(task)
      expect((await createTaskWorktreeLocator(harness.db).find(legacyId))!.repos).toEqual([])
      // RFC-730: the snapshot reads a mount-less task as its one root repository (the locator's empty list did the same).
      const store = createTaskInsightSnapshotQuery(harness.db)
      expect((await store.find(legacyId))!.repos.map((repo) => repo.mountPath)).toEqual([''])
      for (const side of ['base', 'worktree'] as const) {
        for (const repo of [undefined, 'ignored-for-root']) {
          expect(
            await getTaskFileContent(
              store,
              legacyId,
              { path: 'src/a.ts', side, repo },
              { content: localRevisionContent },
            ),
          ).toMatchObject({
            exists: true,
            content: `export function value() { return ${side === 'base' ? 1 : 2} }\n`,
          })
        }
        expect(
          await getTaskFileContent(
            store,
            legacyId,
            { path: 'missing.ts', side },
            { content: localRevisionContent },
          ),
        ).toEqual({
          exists: false,
        })
      }
      writeCallChain(task.worktreePath)
      const readModel = createTaskInsightSnapshotQuery(harness.db)
      const workspace = (await readModel.find(legacyId))!
      expect(workspace.repos.map((repo) => repo.mountPath)).toEqual([''])
      // The port also allows repos: []; retain the same fallback for such callers.
      for (const reads of [readModel, { find: async () => ({ ...workspace, repos: [] }) }]) {
        const targets = await getCallTargets(
          callGraphIndex,
          reads,
          legacyId,
          'src/A.java#A.run',
          localRevisionContent,
        )
        expect(targets).toHaveLength(1)
        expect(targets[0]).toMatchObject({
          label: 'charge()',
          resolution: 'resolved',
          ref: 'src/OrderService.java#OrderService.charge',
        })
      }
      for (const worktreePath of [tmp, join(tmp, 'missing-worktree')]) {
        await expect(
          getCallTargets(
            callGraphIndex,
            { find: async () => ({ ...workspace, worktreePath: wsRef(worktreePath), repos: [] }) },
            legacyId,
            'src/A.java#A.run',
            localRevisionContent,
          ),
        ).rejects.toMatchObject({ code: 'task-worktree-missing', category: 'gone' })
      }
    },
    TIMEOUT,
  )

  test(
    'zero task_repos rows: deferred preparation keeps missing-file and no-base answers',
    async () => {
      // Single non-root member, site 4: deferred preparation must not start requiring repo.
      const { task, definition } = await fixture(shapes[1])
      const deferredId = ulid()
      await taskFixture(harness.db, {
        id: deferredId,
        workflowId: task.workflowId,
        workflowSnapshot: definition,
        repoPath: '',
        worktreePath: '',
        baseBranch: task.baseBranch,
        branch: task.branch,
        baseCommit: null,
        status: 'pending',
        inputs: '{}',
        startedAt: 1,
      })
      expect((await createTaskWorktreeLocator(harness.db).find(deferredId))!.repos).toEqual([])
      const store = createTaskInsightSnapshotQuery(harness.db)
      const path = `not-materialized-${deferredId}.ts`
      expect(
        await getTaskFileContent(
          store,
          deferredId,
          { path, side: 'worktree' },
          { content: localRevisionContent },
        ),
      ).toEqual({
        exists: false,
      })
      await expect(
        getTaskFileContent(
          store,
          deferredId,
          { path, side: 'base' },
          { content: localRevisionContent },
        ),
      ).rejects.toMatchObject({ code: 'task-no-base-commit', category: 'conflict' })
    },
    TIMEOUT,
  )

  for (const shape of shapes) {
    test(
      `${shape.name}: inherited call space, checkpoint layout, and rollback plan/execute preserve member layout`,
      async () => {
        // Single non-root member, sites 1–2: both call launchers must inherit the iso container.
        const { task, definition } = await fixture(shape)
        expect(existsSync(join(task.worktreePath, '.git'))).toBe(shape.scalar)
        for (const repo of task.repos) {
          expect(repo.worktreePath).toBe(join(task.worktreePath, repo.mountPath))
          expect(
            await workspaceGit(repo.worktreePath, ['rev-parse', '--is-inside-work-tree']),
          ).toBe('true')
        }
        if ('subdir' in shape || 'directories' in shape)
          expect(task.worktreePath).toContain(join('worktrees', 'group'))
        const binding = createTestIsolationBinding({
          appHome,
          persistence: createTaskExecutionPersistence(harness.db, {
            workspacePresence: createFileWorkspacePresenceQueries(),
            terminalWorkspacePrune: neverPruneTerminalWorkspaces,
            humanGateOpen: composeHumanGateOpenParticipantFactory(),
            historyRestrictions: epoch2RuntimeTestPorts(harness.db).historyRestrictions,
            collaborationReads: o2Ports(harness.db).collaborationReads,
            activeUsers: o2Ports(harness.db).memberAdmission.activeUsers,
            recoveryEvents: o2Ports(harness.db).recoveryEvents,
          }),
        })
        const runId = ulid()
        await nodeRunFixture(harness.db, {
          id: runId,
          taskId: task.id,
          nodeId: 'A',
          status: 'running',
        })
        const writeSem = new Semaphore(1)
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
        cleanup.push(() => discardNodeIso(bindIsolationCleanup(), handle))
        const childId = ulid()
        const space = inheritedCallSpace({
          parentMounts: task.repos.map((repo) => repo.mountPath),
          parentWorktreePath: wsRef(task.worktreePath),
          branch: task.branch,
          iso: handle,
          childId,
        })
        expect(space.worktreePath).toBe(handle.containerPath)
        expect(space.kind).toBe(shape.scalar ? 'single' : 'multi')
        expect(space.spaceKind).toBe('inherited')
        expect(space.taskId).toBe(childId)
        expect(space.branch).toBe(task.branch)
        expect(space.baseCommit).toBe(handle.repos[0]!.baseSnapshot)
        expect(space.repos.map((repo) => repo.mountPath)).toEqual([...shape.mounts])
        for (const [index, repo] of space.repos.entries()) {
          expect<unknown>(repo.worktreePath).toBe(join(space.worktreePath, repo.mountPath))
          expect(repo.worktreePath).toBe(handle.repos[index]!.isoWorktreePath)
          expect(repo.baseCommit).toBe(handle.repos[index]!.baseSnapshot)
        }
        expect(space.cleanup).toEqual({
          taskId: childId,
          ownedRoot: null,
          worktrees: [],
          state: 'owned',
          report: null,
        })

        await persistIsoBase(binding, runId, handle)
        const trees = await snapshotNodeIsoFinal(handle)
        await persistIsoNodeTree(binding, runId, trees, handle)
        const row = (await readNodeRunFixtures(harness.db, { id: runId }))[0]!
        expect(Object.keys(checkpointValues(row.checkpoints, 'nodeTree')).sort()).toEqual(
          [...shape.mounts].sort(),
        )
        expect(Object.keys(checkpointValues(row.checkpoints, 'isolationBase')).sort()).toEqual(
          [...shape.mounts].sort(),
        )
        expect(checkpointValues(row.checkpoints, 'nodeTree')).toEqual(trees)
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
          log,
          writeSem,
        } as unknown as TaskMechanicsState
        const rebuilt = await createOrRebuildWrapperIso(
          createIsolationMechanicsPorts(state),
          runId,
          row,
        )
        expect(rebuilt.repos.map((r) => r.baseSnapshot)).toEqual(
          handle.repos.map((r) => r.baseSnapshot),
        )

        // Rollback plan & execute against member snapshots on the same materialized workspace.
        const snapshots: Record<string, string> = {}
        for (const repo of task.repos) {
          writeFileSync(
            join(repo.worktreePath, 'src/a.ts'),
            'export function value() { return 10 }\n',
          )
          snapshots[repo.mountPath] = await legacyStashSnapshotFixture(repo.worktreePath)
          expect(snapshots[repo.mountPath]).not.toBe('')
        }
        change(task)
        const rollbackRunId = ulid()
        await nodeRunFixture(harness.db, {
          id: rollbackRunId,
          checkpoints: Object.entries(snapshots).map(([mountPath, preSnapshot]) => ({
            mountPath,
            preSnapshot,
          })),
          taskId: task.id,
          nodeId: 'A',
          status: 'failed',
        })
        const rollbackRun = (await createNodeRunQueries(harness.db).readWithCheckpoints(
          rollbackRunId,
        ))!.rollback
        const target = (await loadRollbackTarget(harness.db, task.id))!
        const plan = planNodeRunRollbackTargets(target, rollbackRun)
        expect(plan.map((r) => [r.worktreePath, r.snapshot])).toEqual(
          task.repos.map((r) => [r.worktreePath, snapshots[r.mountPath]!]),
        )
        const rollbackResult = await rollbackNodeRunWorktrees(
          target,
          rollbackRun,
          {},
          log,
          localWorkspaceGitOperations,
        )
        expect(rollbackResult).toEqual({ attempted: true, failures: [] })
        for (const repo of task.repos) {
          expect(readFileSync(join(repo.worktreePath, 'src/a.ts'), 'utf8')).toContain('return 10')
          expect(existsSync(join(repo.worktreePath, 'notes.md'))).toBe(false)
        }
      },
      TIMEOUT,
    )

    test(
      `${shape.name}: file content, symbols, code intel, and call-chain expansion resolve members`,
      async () => {
        const { task } = await fixture(shape)
        const store = createTaskInsightSnapshotQuery(harness.db)
        const codeReads = localCodeReviewReads(store)

        // Symbols & baseline code intel on untouched base/worktree.
        for (const operation of ['symbols', 'intel'] as const) {
          for (const side of ['base', 'worktree'] as const) {
            for (const mount of shape.mounts) {
              const repo = mount === '' ? '.' : mount
              if (operation === 'symbols') {
                const symbols = await getTaskFileSymbols(codeReads, task.id, {
                  path: 'src/a.ts',
                  side,
                  repo,
                })
                expect(symbols.status).toBe('ok')
                expect(symbols.symbols.map((s) => s.name)).toContain('value')
              } else {
                const answer = await getCodeIntel(codeReads, task.id, {
                  path: 'src/a.ts',
                  side,
                  repo,
                  name: 'value',
                  line: 1,
                  col: 17,
                  mode: 'baseline',
                })
                expect(answer.definitions).toContainEqual(
                  expect.objectContaining({ repoKey: mount, filePath: 'src/a.ts' }),
                )
                expect(answer.degradedReason === 'multi-repo-baseline-limited').toBe(!shape.scalar)
              }
            }
          }
        }

        // File content base/worktree + non-scalar repo-key enforcement.
        change(task)
        for (const side of ['base', 'worktree'] as const) {
          for (const mount of shape.mounts) {
            const answer = await getTaskFileContent(
              store,
              task.id,
              {
                path: 'src/a.ts',
                side,
                repo: repoKeyWire(mount),
              },
              { content: localRevisionContent },
            )
            expect(answer).toMatchObject({
              exists: true,
              content: `export function value() { return ${side === 'base' ? 1 : 2} }\n`,
            })
          }
          if (shape.scalar) {
            expect(
              await getTaskFileContent(
                store,
                task.id,
                { path: 'src/a.ts', side },
                { content: localRevisionContent },
              ),
            ).toMatchObject({ exists: true })
          } else {
            for (const repo of [undefined, '']) {
              await expect(
                getTaskFileContent(
                  store,
                  task.id,
                  { path: 'src/a.ts', side, repo },
                  { content: localRevisionContent },
                ),
              ).rejects.toMatchObject({
                code: 'file-content-repo-required',
                category: 'validation',
              })
            }
            await expect(
              getTaskFileContent(
                store,
                task.id,
                { path: 'src/a.ts', side, repo: 'missing' },
                { content: localRevisionContent },
              ),
            ).rejects.toMatchObject({ code: 'file-content-repo-not-found', category: 'not-found' })
          }
        }

        // Call-chain expansion + non-scalar mount-prefix enforcement.
        for (const repo of task.repos) writeCallChain(repo.worktreePath)
        const readModel = store
        for (const mount of shape.mounts) {
          const prefix = shape.scalar ? '' : `${mount}/`
          const targets = await getCallTargets(
            callGraphIndex,
            readModel,
            task.id,
            `${prefix}src/A.java#A.run`,
            localRevisionContent,
          )
          expect(targets).toHaveLength(1)
          expect(targets[0]).toMatchObject({
            label: 'charge()',
            resolution: 'resolved',
            ref: `${prefix}src/OrderService.java#OrderService.charge`,
            ownerClass: `${prefix}src/OrderService.java::OrderService`,
          })
        }
        if (!shape.scalar) {
          await expect(
            getCallTargets(
              callGraphIndex,
              readModel,
              task.id,
              'src/A.java#A.run',
              localRevisionContent,
            ),
          ).rejects.toMatchObject({ code: 'call-target-repo-unresolved', category: 'not-found' })
        }
      },
      TIMEOUT,
    )

    test(
      `${shape.name}: task diff, structural diff (task/node/wrapper), narrative, and legacy path output`,
      async () => {
        const { task } = await fixture(shape)
        const nodeRunId = ulid()
        await nodeRunFixture(harness.db, {
          id: nodeRunId,
          taskId: task.id,
          nodeId: 'A',
          status: 'running',
          startedAt: 1,
          checkpoints: task.repos.map((repo) => ({
            mountPath: repo.mountPath,
            preSnapshot: repo.baseCommit ?? undefined,
          })),
        })
        const wrapperRunId = ulid()
        await nodeRunFixture(harness.db, {
          id: wrapperRunId,
          taskId: task.id,
          nodeId: 'G',
          status: 'running',
          wrapperProgressJson: JSON.stringify({
            kind: 'git',
            baseline: task.baseCommit,
            phase: 'awaiting',
          }),
        })
        change(task)

        const diff = await taskDiffProjection(
          {
            workspaceReads: createFileRepositoryWorkspaceReadQueries({ appHome }),
            reads: taskRouteReadsFor(harness.db, { createWorkflowExecutionQueries }),
          },
          task.id,
        )
        expect(diff.diff).toContain('+export function value() { return 2 }')
        expect(diff.baseCommit).toBe(shape.scalar ? task.baseCommit : null)
        expect(diff.diff.includes('# === Repo:')).toBe(!shape.scalar)
        if (!shape.scalar)
          for (const mount of shape.mounts) expect(diff.diff).toContain(`# === Repo: ${mount} ===`)

        const store = createTaskInsightSnapshotQuery(harness.db)
        const codeReads = localCodeReviewReads(store)
        for (const scope of ['task', 'node'] as const) {
          const sdiff = await getTaskStructuralDiff(codeReads, task.id, scope, nodeRunId)
          expect(sdiff.status).toBe('ok')
          expect(sdiff.files.map((f) => f.filePath).sort()).toEqual(
            shape.mounts.map((mount) => join(mount, 'src/a.ts')).sort(),
          )
          expect(sdiff.summary.methods.modified).toBe(shape.mounts.length)
        }

        const wrapperRead = getTaskStructuralDiff(codeReads, task.id, 'wrapper', wrapperRunId)
        if (shape.scalar)
          expect((await wrapperRead).files.map((f) => f.filePath)).toEqual(['src/a.ts'])
        else
          await expect(wrapperRead).rejects.toMatchObject({
            code: 'structural-wrapper-scope-multi-repo-unsupported',
          })

        // Legacy path output from first member.
        const outputRunId = ulid()
        writeFileSync(join(task.repos[0]!.worktreePath, 'notes.md'), 'artifact\n')
        await nodeRunFixture(harness.db, {
          id: outputRunId,
          taskId: task.id,
          nodeId: 'A',
          status: 'done',
        })
        await nodeRunOutputFixture(harness.db, {
          nodeRunId: outputRunId,
          portName: 'result',
          content: 'notes.md',
          kind: 'path<md>',
        })
        const found = await createTaskExecutionReadModels(
          harness.db,
          o2Ports(harness.db).collaborationReads.members,
        ).portArtifacts.find({
          taskId: task.id,
          nodeRunId: outputRunId,
          portName: 'result',
          actor: { userId: 'workspace-reader', canReadAllTasks: true },
        })
        expect(found.status).toBe('found')
        if (found.status !== 'found') throw new Error(found.status)
        const { artifact } = found
        const artifactResult = await composePortArtifactOperations(
          createFilePortArtifactContent(appHome),
        ).read({
          ...artifact,
          fallbackWorkspaceRef: artifact.worktreePath,
          only: 0,
        })
        expect(artifactResult.items[0]?.body).toBe('artifact\n')
        expect(artifactResult.items[0]?.path).toBe(join(shape.mounts[0]!, 'notes.md'))

        // Narrative enumeration with stored structural diff artifact.
        await settle(task.id, 'done')
        await composeLocalCodeReviewArtifacts().writeStructuralDiff(
          { taskId: task.id, scope: 'task', generation: '1' },
          storedDiff(task.id),
        )
        const snapshot = await store.find(task.id, { narrative: true })
        if (snapshot === null) throw new Error('missing task snapshot')
        const narrative = await buildNarrativeInput(codeReads, snapshot)
        const files = narrative.groups.flatMap((g) => g.files)
        expect(files.filter((f) => f.filePath === 'notes.md')).toHaveLength(shape.mounts.length)
        expect(
          files
            .filter((f) => f.filePath === 'notes.md')
            .map((f) => f.repoLabel ?? '')
            .sort(),
        ).toEqual([...shape.mounts].sort())
      },
      TIMEOUT,
    )

    test(
      `${shape.name}: resume preflight and child lifecycle resume admission check member presence`,
      async () => {
        const { task } = await fixture(shape)
        const preflight = () =>
          assertWorktreePresentForResume(
            taskRecoveryOperations(harness.db),
            task,
            'resume',
            (path) => existsSync(path ?? ''),
          )
        await preflight()

        await settle(task.id, 'interrupted')
        const dependencies = {
          historyRestrictions: epoch2RuntimeTestPorts(harness.db).historyRestrictions,
          db: harness.db,
          persistence: createTaskExecutionPersistence(harness.db, {
            workspacePresence: createFileWorkspacePresenceQueries(),
            terminalWorkspacePrune: neverPruneTerminalWorkspaces,
            humanGateOpen: composeHumanGateOpenParticipantFactory(),
            historyRestrictions: epoch2RuntimeTestPorts(harness.db).historyRestrictions,
            collaborationReads: o2Ports(harness.db).collaborationReads,
            activeUsers: o2Ports(harness.db).memberAdmission.activeUsers,
            recoveryEvents: o2Ports(harness.db).recoveryEvents,
          }),
          log,
          workspacePresence: { exists: async (path: string | null) => existsSync(path ?? '') },
          workspaceGitOperations: localWorkspaceGitOperations,
          activity: { isActive: () => false, awaitReleasedSettled: async () => {} },
          get runtimeSessionLeases(): never {
            throw new Error('admission must not drive runtime')
          },
          get coordinatorFactory(): never {
            throw new Error('admission must not drive runtime')
          },
        }
        const input = { taskId: task.id, runtime: { runConfig: { appHome } } }
        expect(
          (await prepareResumeTaskProjection(createTaskResumeDependencies(dependencies), input))
            .taskId,
        ).toBe(task.id)
        await settle(task.id, 'interrupted')

        for (const repo of task.repos) rmSync(repo.worktreePath, { recursive: true, force: true })
        await expect(preflight()).rejects.toMatchObject({
          code: 'task-worktree-missing',
          category: 'gone',
        })
        await expect(
          prepareResumeTaskProjection(createTaskResumeDependencies(dependencies), input),
        ).rejects.toMatchObject({
          code: 'task-worktree-missing',
          category: 'gone',
        })
      },
      TIMEOUT,
    )

    for (const onlyMerged of [false, true]) {
      test(
        `${shape.name}: workspace GC removes member worktrees and refs (onlyMerged=${onlyMerged})`,
        async () => {
          const { task } = await fixture(shape)
          await settle(task.id, 'done')
          const ref = `refs/agent-workflow/snapshots/${task.id}/test`
          for (const repo of task.repos)
            await workspaceGit(repo.repoPath, ['update-ref', ref, repo.baseCommit!])
          const command = composeWorkspaceMaintenanceForTest(
            withWorkspaceMaintenancePorts({
              db: harness.db,
              appHome,
              terminalMaintenance: new DrizzleTerminalMaintenancePersistence(harness.db),
              isMaterializingTask: () => false,
              invalidateWorkspacePath: () => {},
            }),
          )
          expect(
            await command.runGcPhase({
              phase: 'worktree',
              activeTaskIds: [],
              worktreeAutoGc: { enabled: true, onlyMerged },
              gitCloneTimeoutMs: 30_000,
            }),
          ).toEqual({ scanned: 1, removed: 1, skipped: 0 })
          expect(existsSync(task.worktreePath)).toBe(false)
          for (const repo of task.repos) {
            expect(
              await workspaceGit(repo.repoPath, ['worktree', 'list', '--porcelain']),
            ).not.toContain(repo.worktreePath)
            expect(
              await workspaceGit(repo.repoPath, ['for-each-ref', '--format=%(refname)', ref]),
            ).toBe('')
          }
          expect(
            (await readTaskFixtures(harness.db, { id: task.id }))[0]!.workspacePrunedAt,
          ).not.toBeNull()
        },
        TIMEOUT,
      )
    }
  }
})
