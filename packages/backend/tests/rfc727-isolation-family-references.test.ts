// RFC-727 (RFC-294 W5 step two, lower half, two) — the isolation family, the materialized space and the engine's
// handles and mounts carry Source Control's workspace / repository reference brand.
//
// Why this file exists: the brand is type-only, so every behaviour test stays green whether or not a value is a real
// reference. These tests pin what the type change relies on and must not move:
//   - the node run's isolation root is written only as the kernel's container path (never `''`; a passthrough run writes
//     none), which is what lets the adapters decode the stored root with `workspaceRefFromStored` (NULL / `''` → `null`);
//   - the adapters that implement the node-run ports decode the stored root (NULL and `''` → `null`, a path → itself);
//   - the engine's mounts — minted where the drive loads them and where a mount-less task's one mount is synthesized —
//     carry exactly the values the platform projection produced, each mount its own stored repository reference (an empty
//     one stays empty) and worktree (implementation gate S1);
//   - a rollback plan's entries — minted bound in the plan codec — come only from mounts with a recorded nonempty
//     pre-snapshot and carry that mount's reference;
//   - the two copies of the materialized space (source-control's records and task-execution's structural copy) stay
//     mutually assignable (method parameters are bivariant, so a one-sided edit would not fail the build), and the commit
//     request's repository identity is required.
import { describe, expect, test } from 'bun:test'
import type {
  MaterializedSpace as SourceControlSpace,
  WorkspaceCleanupReport as SourceControlCleanupReport,
} from '@/modules/source-control/application/workspaceMaterialization'
import type {
  MaterializedSpace as TaskSpace,
  WorkspaceCleanupReport as TaskCleanupReport,
} from '@/modules/task-execution/application/ports/preparedWorkspace'
import type { AutoCommitPushRequest } from '@/modules/task-execution/application/ports/commitPush'
import type { IsoHandle } from '@/modules/task-execution/application/ports/isolationHandle'
import { persistIsoBase } from '@/modules/task-execution/engine/kernel/isolation'
import {
  projectStoredTaskRepositoryMounts,
  projectTaskEngineMounts,
} from '@/modules/task-execution/infrastructure/taskRepositorySurface'
import { createNodeRunQueries } from '@/modules/task-execution/infrastructure/nodeRunQueries'
import { DrizzleNodeExecutionPersistence } from '@/modules/task-execution/infrastructure/nodeExecutionPersistence'
import { DrizzleTaskEngineApplicationPersistence } from '@/modules/task-execution/infrastructure/taskEngineApplicationPersistence'
import { taskRollbackPlan } from '@/modules/task-execution/infrastructure/taskRollbackCodec'
import { createHostedWorkspaceEffects } from '@/modules/source-control/infrastructure/crewstation/workspaceEffects'
import { hostedWorkspaceReference } from '@/modules/source-control/infrastructure/crewstation/workspaceReference'
import { decodeMaterializedSpace } from '@/modules/source-control/infrastructure/workspaceMaterializer'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { describeEachProvider } from './helpers/eachProvider'
import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { repoRef, wsRef } from './helpers/workspaceRefs'

type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
// Compile-time: `tsgo` in the gate fails if either copy brands a field the other does not.
const SPACES_MUTUAL: Mutual<SourceControlSpace, TaskSpace> = true
const REPORTS_MUTUAL: Mutual<SourceControlCleanupReport, TaskCleanupReport> = true
type IdentityRequired = undefined extends AutoCommitPushRequest['repositoryIdentity'] ? false : true
const IDENTITY_REQUIRED: IdentityRequired = true

describe('RFC-727 type-level contracts', () => {
  test('the two materialized-space copies are mutually assignable; the commit identity is required', () => {
    expect([SPACES_MUTUAL, REPORTS_MUTUAL, IDENTITY_REQUIRED]).toEqual([true, true, true])
  })
})

/** A multi-repository layout (mount `app`): the container path differs from every repository's worktree. */
function handle(passthrough: boolean): IsoHandle {
  return {
    taskId: 'task-727',
    nodeRunId: 'run-727-2',
    dbNodeRunId: 'run-727',
    containerPath: wsRef('/app/iso/task-727/run-727-2'),
    passthrough,
    repos: [
      {
        repoPath: repoRef('/src/repo'),
        canonWorktreePath: wsRef('/app/worktrees/group/task-727/app'),
        isoWorktreePath: passthrough
          ? wsRef('/app/worktrees/group/task-727/app')
          : wsRef('/app/iso/task-727/run-727-2/app'),
        mountPath: 'app',
        baseBranch: 'main',
        baseSnapshot: passthrough ? '' : 'base-sha',
        taskBaseHead: passthrough ? '' : 'head-sha',
        forcedRepoRelPaths: [],
        subBases: {},
        poolDirs: {},
        pendingSubResolves: [],
      },
    ],
  }
}

describe('RFC-727 the isolation root is written only as the container path', () => {
  const recordingBinding = (transitions: unknown[]) =>
    ({
      mergeStates: {
        transition: async (input: unknown) => {
          transitions.push(input)
        },
        tryTransition: async () => true,
      },
    }) as unknown as Parameters<typeof persistIsoBase>[0]

  test('an isolated run records its container path (never empty) at begin-isolation', async () => {
    const transitions: unknown[] = []
    const isolated = handle(false)
    await persistIsoBase(recordingBinding(transitions), 'run-727', isolated)
    expect(transitions).toEqual([
      {
        nodeRunId: 'run-727',
        event: { kind: 'begin-isolation' },
        extra: {
          runtime: { isoWorktreePath: '/app/iso/task-727/run-727-2' },
          checkpoint: {
            checkpoints: [{ mountPath: 'app', isolationBase: 'base-sha', submodules: undefined }],
          },
        },
      },
    ])
    const written = (transitions[0] as { extra: { runtime: { isoWorktreePath: string } } }).extra
      .runtime.isoWorktreePath
    expect(written).toBe(isolated.containerPath)
    expect(written.length).toBeGreaterThan(0)
  })

  test('a passthrough run writes no isolation root at all', async () => {
    const transitions: unknown[] = []
    await persistIsoBase(recordingBinding(transitions), 'run-727', handle(true))
    expect(transitions).toEqual([])
  })
})

describe('RFC-727 the engine mounts of a mount-less task', () => {
  const task = {
    id: 'task-727',
    repoPath: '/src/repo',
    worktreePath: '/app/worktrees/repo/task-727',
    baseBranch: 'main',
    branch: 'agent-workflow/task-727',
    workingBranch: null,
    baseCommit: null,
    repoUrl: null,
    cachedRepoId: null,
    repoCount: 1,
  }

  test('the synthesized mount carries exactly the platform projection values', () => {
    const engine = projectTaskEngineMounts(task, [])
    expect<unknown>(engine).toEqual(projectStoredTaskRepositoryMounts(task, []))
    expect(engine).toHaveLength(1)
    expect<unknown>(engine[0]!.worktreePath).toBe('/app/worktrees/repo/task-727')
    expect<unknown>(engine[0]!.repoPath).toBe('/src/repo')
  })

  test('stored mounts pass through as a copy', () => {
    const stored = projectTaskEngineMounts(task, [])
    const passed = projectTaskEngineMounts(task, stored)
    expect(passed).not.toBe(stored)
    expect(passed).toEqual(stored)
    expect(passed[0]).toBe(stored[0])
  })
})

describe('RFC-727 the hosted isolation root read', () => {
  test('answers the persisted root as given and derives the reference for none, without a helper call', async () => {
    const calls: unknown[] = []
    const reads = createHostedWorkspaceEffects({
      helper: {
        async call<T>(...args: unknown[]): Promise<T> {
          calls.push(args)
          return null as T
        },
      },
      workspaces: { open: async () => null },
      api: {} as never,
    }).workspaceReads
    const persisted = hostedWorkspaceReference('task727', '/work/iso/task727/run-727-2')
    expect<unknown>(
      await reads.isolationRoot({
        taskId: 'task727',
        nodeRunId: 'run-727',
        persistedWorkspaceRef: persisted,
      }),
    ).toBe(persisted)
    expect<unknown>(
      await reads.isolationRoot({
        taskId: 'task727',
        nodeRunId: 'run-727',
        persistedWorkspaceRef: null,
      }),
    ).toBe(hostedWorkspaceReference('task727', '/work/iso/task727/run-727'))
    expect(calls).toEqual([])
  })
})

describe('RFC-727 the materialized-space receipt parses as before', () => {
  const failed = {
    kind: 'scratch',
    spaceKind: 'scratch',
    taskId: 'task-727',
    worktreePath: '',
    branch: '',
    baseCommit: null,
    earlyError: 'init failed',
    resolvedSources: [],
    repos: [],
    nodePaths: [],
    cleanup: { taskId: 'task-727', ownedRoot: null, worktrees: [], state: 'owned', report: null },
  }

  test('a failure arm with the stored empty root decodes unchanged', () => {
    expect<unknown>(decodeMaterializedSpace(failed)).toEqual(failed)
  })

  test('a malformed root fails with the plain string schema issue', () => {
    let issue: unknown
    try {
      decodeMaterializedSpace({ ...failed, worktreePath: 42 })
    } catch (error) {
      issue = (error as { issues?: unknown[] }).issues?.[0]
    }
    expect(issue).toMatchObject({
      code: 'invalid_type',
      expected: 'string',
      path: ['worktreePath'],
    })
  })
})

describeEachProvider('RFC-727 the stored isolation root and the drive mounts', (harness) => {
  const seedTask = async () => {
    await workflowFixture(harness.db, { id: 'wf-727', name: 'rfc727', definition: '{}' })
    await taskFixture(harness.db, {
      id: 'task-727',
      name: 'rfc727',
      workflowId: 'wf-727',
      workflowSnapshot: '{}',
      repoPath: '/src/repo',
      worktreePath: '/app/worktrees/repo/task-727',
      baseBranch: 'main',
      branch: 'agent-workflow/task-727',
      status: 'running',
      inputs: '{}',
      startedAt: 1,
      schemaVersion: 1,
      executionLineageId: 'task-727',
      lineageSlotPathJson: JSON.stringify([
        { stableNodeKey: 'task-root', frozenOccurrenceKey: 'task-727', workflowRevision: null },
      ]),
    })
  }

  test('NULL and the (never written) empty root read as null; a container path reads as itself', async () => {
    await seedTask()
    const cases = [
      { id: 'run-null', stored: undefined, expected: null },
      { id: 'run-empty', stored: '', expected: null },
      {
        id: 'run-path',
        stored: '/app/iso/task-727/run-path',
        expected: '/app/iso/task-727/run-path',
      },
    ] as const
    for (const [index, entry] of cases.entries()) {
      await nodeRunFixture(harness.db, {
        id: entry.id,
        taskId: 'task-727',
        nodeId: `node-${index}`,
        status: 'done',
        retryIndex: 0,
        iteration: 0,
        startedAt: 1,
        ...(entry.stored === undefined ? {} : { isoWorktreePath: entry.stored }),
      })
    }
    const queries = createNodeRunQueries(harness.db)
    const persistence = new DrizzleNodeExecutionPersistence(harness.db)
    for (const entry of cases) {
      const [fields] = await queries.listFields({ runIds: [entry.id] }, ['id', 'isoWorktreePath'])
      expect<unknown>(fields?.isoWorktreePath).toBe(entry.expected)
      expect<unknown>((await persistence.read(entry.id))?.isoWorktreePath).toBe(entry.expected)
    }
  })

  test('the drive loads its task root and each mount with its own stored repository and worktree', async () => {
    await seedTask()
    const { taskRepositoryMounts } = tablesOf(harness.db)
    // Implementation gate S1: more than one mount, one of them a legacy mount whose stored source has no path.
    await harness.db.insert(taskRepositoryMounts).values([
      {
        taskId: 'task-727',
        repoKey: 'rfc727-app',
        ordinal: 1,
        mountPath: 'app',
        repoPath: '/src/app-clone',
        baseBranch: null,
        branch: null,
        baseCommit: null,
        branchState: 'none',
      },
      {
        taskId: 'task-727',
        repoKey: 'rfc727-legacy',
        ordinal: 2,
        mountPath: 'legacy',
        repoPath: '',
        baseBranch: null,
        branch: null,
        baseCommit: null,
        branchState: 'none',
      },
    ])
    const drive = (await new DrizzleTaskEngineApplicationPersistence(harness.db, {
      taskMembers: async () => [],
    }).load('task-727'))!
    expect<unknown>(drive.task.worktreePath).toBe('/app/worktrees/repo/task-727')
    const rows = await harness.db.select().from(taskRepositoryMounts)
    expect(rows).toHaveLength(3)
    expect(drive.repositories.map((mount) => mount.ordinal)).toEqual([0, 1, 2])
    for (const mount of drive.repositories) {
      const row = rows.find((candidate) => candidate.ordinal === mount.ordinal)!
      expect(mount.mountPath).toBe(row.mountPath)
      expect<unknown>(mount.repoPath).toBe(row.repoPath)
      expect<unknown>(mount.worktreePath).toBe(
        row.mountPath === ''
          ? '/app/worktrees/repo/task-727'
          : `/app/worktrees/repo/task-727/${row.mountPath}`,
      )
    }
    expect<unknown>(drive.repositories.map((mount) => mount.repoPath).slice(1)).toEqual([
      '/src/app-clone',
      '',
    ])
  })
})

describe('RFC-727 rollback plan entries', () => {
  test('entries come only from mounts with a recorded nonempty pre-snapshot and carry that mount reference', () => {
    const plan = taskRollbackPlan(
      {
        worktreePath: '/app/worktrees/repo/task-727',
        repos: [
          { mountPath: 'app', worktreePath: '/app/worktrees/repo/task-727/app' },
          { mountPath: 'lib', worktreePath: '/app/worktrees/repo/task-727/lib' },
          { mountPath: 'docs', worktreePath: '/app/worktrees/repo/task-727/docs' },
        ],
      },
      {
        id: 'run-727',
        checkpoints: [
          { mountPath: 'app', preSnapshot: 'snapshot-app' },
          { mountPath: 'lib', preSnapshot: '' },
        ],
      },
    )
    expect<unknown>(plan.targets).toEqual([
      {
        mountPath: 'app',
        worktreePath: '/app/worktrees/repo/task-727/app',
        snapshot: 'snapshot-app',
      },
    ])
  })
})
