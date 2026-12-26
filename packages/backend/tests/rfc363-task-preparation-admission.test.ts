import { withLocalRepositoryPreparation } from './helpers/sourceControlTaskPorts'
// RFC-395 II-pre：生产启动 / 延续依赖及工作区租约改接线，保留既有断言。
// RFC-363: exercise the production Task kernel, real provider transactions and Git adapter.
// These cases protect the gap between source freezing, a durable SC receipt and Task acceptance.
import { patchTaskFixture, readTaskFixtures, workflowFixture } from './helpers/model'
import { insertOne } from '@/platform/persistence/singleInsert'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { applyTaskWorkspaceUploads } from '@/modules/task-execution/infrastructure/taskWorkspaceUploads'
import { composeTaskExecutionResourceBinding } from '@/modules/resource-catalog/composition/taskExecution'
import { createTaskExecutionResourceBinding } from '@/modules/task-execution/infrastructure/taskExecutionResourceSnapshots'
import { taskExecutionResourceDependencies } from '@/bootstrap/taskExecutionResourceDependencies'
import { composeWorkspacePreparationMaintenance } from '@/modules/task-execution/composition/workspacePreparationMaintenance'
import {
  createMaterializingSpaces,
  type MaterializingSpaces,
} from '@/platform/workspace/materializingSpaces'
import { snapshotMaintenanceTaskIds } from '@/bootstrap/daemonSession'
import { compensatePreMaterializedRepository } from '@/modules/task-execution/infrastructure/preMaterializedRepositoryWorkspace'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { DatabaseSession } from '@/platform/persistence/databaseTransaction'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { StartTaskSchema, WorkflowDefinitionSchema } from '@agent-workflow/shared'
import {
  admitDaemonIdentity,
  actorOfDirectAuthority,
} from '@/modules/identity-access/infrastructure/local/localCredentialAdmission'
import type { createIdentityAccessRuntime } from '@/modules/identity-access/composition'
import { composeRepositoryPreparation } from '@/modules/source-control/composition/repositoryPreparation'
import { createRepositoryPreparationJournal } from '@/modules/source-control/infrastructure/repositoryPreparationJournal'
import { createRootTaskLaunchKernelPorts } from '@/modules/task-execution/composition/taskRouteLaunch'
import { createTaskRouteWorkspaceParticipant } from '@/modules/task-execution/infrastructure/taskRouteWorkspaceParticipant'
import { createRootTaskLaunchKernel } from '@/modules/task-execution/application/launch/rootTaskLaunch'
import { createWorkspacePreparationJournal } from '@/modules/task-execution/infrastructure/workspacePreparationJournal'
import {
  acceptDurableRepositoryWorkspace,
  prepareDurableRepositoryWorkspace,
  cleanupDurableRepositoryWorkspace,
} from '@/modules/task-execution/infrastructure/durableRepositoryPreparation'
import { describeEachProvider, resolveTestProviders } from './helpers/eachProvider'
import { remoteUrlFor, startGitHttpRemote, stopGitHttpRemote } from './helpers/gitHttpRemote'
import { createFileWorkspaceUploadContentFactory } from '@/modules/source-control/composition'
import { rejectionOf } from './helpers/rejectionOf'
import { createTestDb } from './helpers/testDatabase'
import { TEST_MEMBER_ADMISSION } from './helpers/memberAdmission'
import { composeTestIdentityAccess } from './helpers/identityAccessRuntime'

let sharedRepoRoot = ''
let sharedBareRepo = ''

beforeAll(async () => {
  await startGitHttpRemote()
  sharedRepoRoot = realpathSync(mkdtempSync(join(tmpdir(), 'rfc363-task-admission-shared-repo-')))
  const working = join(sharedRepoRoot, 'source')
  sharedBareRepo = join(sharedRepoRoot, 'remote.git')
  mkdirSync(working)
  git('init', '-b', 'main', working)
  git('-C', working, 'config', 'user.name', 'Fixture')
  git('-C', working, 'config', 'user.email', 'fixture@example.test')
  writeFileSync(join(working, 'README.md'), 'frozen source\n')
  git('-C', working, 'add', 'README.md')
  git('-C', working, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'initial')
  git('clone', '--bare', working, sharedBareRepo)
})
afterAll(async () => {
  await stopGitHttpRemote()
  if (sharedRepoRoot) rmSync(sharedRepoRoot, { recursive: true, force: true })
})
function git(...args: string[]) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

interface AdmissionEnv {
  readonly db: PersistenceDb
  readonly session: DatabaseSession
}

/**
 * The budget of a case that names none. On SQLite the cases run concurrently behind a slot
 * limiter, and the wait for a slot counts against the case's own timeout: under load the cases
 * left at bun's 5 s default timed out while queued (CI 46222961425, shard 8/10, 2026-11-29:
 * "Task admission atomically creates the frozen source and unmaterialized plan", 5004 ms).
 */
const ADMISSION_CASE_TIMEOUT_MS = 60_000

function registerAdmissionSuite(
  runCase: (name: string, fn: (env: AdmissionEnv) => Promise<void>, timeoutMs?: number) => void,
) {
  runCase(
    'uploads cannot write a filesystem artifact without a prepared Task journal',
    async (env) => {
      const root = mkdtempSync(join(tmpdir(), 'rfc363-missing-upload-journal-'))
      try {
        const target = join(root, 'unprepared')
        expect(
          await rejectionOf(
            applyTaskWorkspaceUploads({
              workspaceUploads: createFileWorkspaceUploadContentFactory(),
              inputFiles: null,
              db: env.db,
              taskId: ulid(),
              plan: {
                worktreePath: target,
                defs: new Map(),
                files: [],
                limits: { perFile: 1024, perRequest: 2048, perCount: 2 },
              },
            }),
          ),
        ).toMatchObject({ code: 'workspace-preparation-owner-changed' })
        expect(existsSync(target)).toBe(false)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )

  async function withFixture<T>(
    env: AdmissionEnv,
    fn: (f: {
      appHome: string
      kernel: (
        rollback?: boolean,
        inspect?: (path: string, taskId: string) => Promise<void>,
      ) => ReturnType<typeof createRootTaskLaunchKernel>
      request: {
        actor: ReturnType<typeof actorOfDirectAuthority>
        resourceAuthority: {
          actor: ReturnType<typeof actorOfDirectAuthority>
          authority: NonNullable<Awaited<ReturnType<typeof admitDaemonIdentity>>>['authority']
          resources: ReturnType<typeof createTaskExecutionResourceBinding>
        }
        invoker: { type: 'user'; launchKind: 'direct-json' }
        task: ReturnType<typeof StartTaskSchema.parse>
        subject: {
          subject: { kind: 'workflow'; sourceId: string }
          workflowName: string
          workflowVersion: number
          workflowSnapshot: ReturnType<typeof WorkflowDefinitionSchema.parse>
          builtin: boolean
        }
        deferRepoPreparation: boolean
      }
      submitted: string[]
      effect: (
        taskId: string,
        signal?: AbortSignal,
      ) => {
        db: PersistenceDb
        binding: ReturnType<typeof composeRepositoryPreparation>
        taskId: string
        gitCommitIdentity: null
        signal: AbortSignal
      }
      workspace: ReturnType<typeof createTaskRouteWorkspaceParticipant>
      binding: ReturnType<typeof composeRepositoryPreparation>
      identityAccess: ReturnType<typeof createIdentityAccessRuntime>
      /** RFC-710: the fixture's lease table (one host's): its workspace and every binding share it. */
      materializingSpaces: MaterializingSpaces
    }) => Promise<T>,
  ): Promise<T> {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'rfc363-task-admission-')))
    try {
      const appHome = join(home, 'app')
      const identityAccess = composeTestIdentityAccess(env.db)
      const identity = await admitDaemonIdentity(identityAccess)
      if (identity === null) throw new Error('daemon identity missing')
      const actor = actorOfDirectAuthority(identity)
      const workflowId = ulid()
      const definition = WorkflowDefinitionSchema.parse({
        $schema_version: 1,
        inputs: [],
        nodes: [],
        edges: [],
      })
      await workflowFixture(env.db, {
        id: workflowId,
        name: workflowId,
        definition: JSON.stringify(definition),
      })
      const materializingSpaces = createMaterializingSpaces()
      const binding = composeRepositoryPreparation(
        withLocalRepositoryPreparation({ db: env.db, appHome, materializingSpaces }),
      )
      const workspace = createTaskRouteWorkspaceParticipant({
        sourceContexts: identityAccess.taskPreparationContext,
        db: env.db,
        appHome,
        materializingSpaces,
        repositoryPreparation: binding,
      })
      const submitted: string[] = []
      function kernel(rollback = false, inspect?: (path: string, taskId: string) => Promise<void>) {
        return createRootTaskLaunchKernel({
          ...createRootTaskLaunchKernelPorts({
            memberAdmission: TEST_MEMBER_ADMISSION,
            workspaceUploads: createFileWorkspaceUploadContentFactory(),
            inputFiles: null,
            db: env.db,
          }),
          gitCommitIdentity: identityAccess.getUserGitCommitIdentity,
          workspace:
            rollback || inspect !== undefined
              ? {
                  async prepare(request) {
                    const prepared = await workspace.prepare(request)
                    return {
                      ...prepared,
                      async admit(tx: PersistenceDb) {
                        await inspect?.(prepared.worktreePath, prepared.taskId)
                        const lane = await prepared.admit(tx)
                        if (rollback) throw new Error('reject-after-source-freeze')
                        return lane
                      },
                    }
                  },
                }
              : workspace,
          coordinator: {
            async submit(request) {
              submitted.push(request.taskId)
              return { kind: 'accepted', taskId: request.taskId }
            },
          },
        })
      }
      const request = {
        actor,
        resourceAuthority: {
          actor,
          authority: identity.authority,
          resources: createTaskExecutionResourceBinding(
            env.db,
            composeTaskExecutionResourceBinding(taskExecutionResourceDependencies),
          ),
        },
        invoker: { type: 'user' as const, launchKind: 'direct-json' as const },
        task: StartTaskSchema.parse({
          workflowId,
          name: 'durable task',
          repoUrl: remoteUrlFor(sharedBareRepo),
          inputs: {},
        }),
        subject: {
          subject: { kind: 'workflow' as const, sourceId: workflowId },
          workflowName: workflowId,
          workflowVersion: 1,
          workflowSnapshot: definition,
          builtin: false,
        },
        deferRepoPreparation: true,
      }
      function effect(taskId: string, signal = new AbortController().signal) {
        return {
          db: env.db,
          binding: composeRepositoryPreparation(
            withLocalRepositoryPreparation({ db: env.db, appHome, materializingSpaces }),
          ),
          taskId,
          gitCommitIdentity: null as null,
          signal,
        }
      }
      return await fn({
        appHome,
        kernel,
        request,
        submitted,
        effect,
        workspace,
        binding,
        identityAccess,
        materializingSpaces,
      })
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }

  runCase(
    'Task admission atomically creates the frozen source and unmaterialized plan',
    async (env) => {
      await withFixture(env, async (f) => {
        const task = await f.kernel().launch(f.request)
        const journal = createWorkspacePreparationJournal(env.db)
        const plan = await journal.forTask(task.id)
        expect(task.worktreePath).toBe('')
        expect(task.status).toBe('pending')
        expect(plan).toMatchObject({
          id: task.id,
          admittedTaskId: task.id,
          state: 'preparing',
          lane: 'repository-preparation',
          ownerFence: 0,
        })
        const operation = await createRepositoryPreparationJournal(env.db).operation(
          plan!.operationRef!,
        )
        expect(operation?.state).toBe('planned')
        expect(
          (await createRepositoryPreparationJournal(env.db).snapshot(operation!.snapshotRef))
            ?.factsJson,
        ).toContain('repository')
        expect(existsSync(join(f.appHome, 'worktrees'))).toBe(false)
        expect(f.submitted).toEqual([task.id])
      })
    },
  )
  runCase(
    'a group edited after Task admission does not replace the frozen preparation layout',
    async (env) => {
      await withFixture(env, async (f) => {
        const single = await f.kernel().launch(f.request)
        const { repoGroups, repoGroupNodes } = tablesOf(env.db)
        const row = (await readTaskFixtures(env.db, { id: single.id }))[0]!
        const groupId = ulid()
        await insertOne(env.db, repoGroups, {
          id: groupId,
          name: 'frozen-group',
          version: 1,
          createdAt: 1,
          updatedAt: 1,
        })
        await env.db.insert(repoGroupNodes).values([
          { groupId, path: '', attachmentKind: null },
          {
            groupId,
            path: 'code',
            attachmentKind: 'repo',
            cachedRepoId: row.cachedRepoId!,
            ref: 'main',
          },
          { groupId, path: 'docs', attachmentKind: null },
        ])
        const task = await f.kernel().launch({
          ...f.request,
          task: StartTaskSchema.parse({
            workflowId: f.request.task.workflowId,
            name: 'frozen group',
            repoGroupId: groupId,
            inputs: {},
          }),
        })
        await env.db.delete(repoGroupNodes).where(eq(repoGroupNodes.groupId, groupId))
        await env.db.update(repoGroups).set({ version: 2 }).where(eq(repoGroups.id, groupId))
        const space = await prepareDurableRepositoryWorkspace(f.effect(task.id))
        expect(space?.earlyError).toBeNull()
        expect(space?.kind).toBe('group')
        expect(space?.nodePaths).toEqual(['', 'code', 'docs'])
        expect(readFileSync(join(space!.worktreePath, 'code', 'README.md'), 'utf8')).toBe(
          'frozen source\n',
        )
      })
    },
    60_000,
  )
  runCase(
    'an active Task owner fences an ownerless physical attempt before Git runs',
    async (env) => {
      await withFixture(env, async (f) => {
        const task = await f.kernel().launch(f.request)
        const now = Date.now()
        const { taskExecutionOwners } = tablesOf(env.db)
        await insertOne(env.db, taskExecutionOwners, {
          taskId: task.id,
          ownerId: 'existing-owner',
          daemonGeneration: 'daemon-1',
          epoch: 1,
          state: 'claimed',
          leaseUntil: now + 60_000,
          revision: 1,
          lastHeartbeatAt: now,
          updatedAt: now,
        })
        expect(
          await rejectionOf(prepareDurableRepositoryWorkspace(f.effect(task.id))),
        ).toMatchObject({
          code: 'task-execution-stale-owner',
        })
        expect(existsSync(join(f.appHome, 'worktrees'))).toBe(false)
        const plan = await createWorkspacePreparationJournal(env.db).forTask(task.id)
        expect(
          (await createRepositoryPreparationJournal(env.db).operation(plan!.operationRef!))?.state,
        ).toBe('planned')
      })
    },
  )
  runCase(
    'a failure after source freezing rolls back Task, plan, operation and snapshot together',
    async (env) => {
      await withFixture(env, async (f) => {
        expect(await rejectionOf(f.kernel(true).launch(f.request))).toMatchObject({
          message: 'reject-after-source-freeze',
        })
        const { scRepositorySnapshots, scPreparationOperations } = tablesOf(env.db)
        expect(await readTaskFixtures(env.db)).toEqual([])
        expect(await env.db.select().from(scRepositorySnapshots)).toEqual([])
        expect(await env.db.select().from(scPreparationOperations)).toEqual([])
        expect(f.submitted).toEqual([])
      })
    },
  )
  runCase(
    'a recreated driver reuses the physical receipt and Task acceptance shares the projection transaction',
    async (env) => {
      await withFixture(env, async (f) => {
        const task = await f.kernel().launch(f.request)
        const space = await prepareDurableRepositoryWorkspace(f.effect(task.id))
        expect(space?.earlyError).toBeNull()
        writeFileSync(join(space!.worktreePath, 'retain.txt'), 'receipt reuse')
        const replay = await prepareDurableRepositoryWorkspace(f.effect(task.id))
        expect(replay?.worktreePath).toBe(space!.worktreePath)
        expect(readFileSync(join(replay!.worktreePath, 'retain.txt'), 'utf8')).toBe('receipt reuse')
        expect(
          await rejectionOf(
            env.session.transaction(async (tx) => {
              await acceptDurableRepositoryWorkspace(tx, task.id)
              await patchTaskFixture(tx, { id: task.id }, { worktreePath: space!.worktreePath })
              throw new Error('projection-rollback')
            }),
          ),
        ).toMatchObject({ message: 'projection-rollback' })
        expect((await createWorkspacePreparationJournal(env.db).forTask(task.id))?.state).toBe(
          'prepared',
        )
        expect((await readTaskFixtures(env.db, { id: task.id }))[0]?.worktreePath).toBe('')
        await env.session.transaction(async (tx) => {
          await acceptDurableRepositoryWorkspace(tx, task.id)
          await patchTaskFixture(tx, { id: task.id }, { worktreePath: space!.worktreePath })
        })
        expect((await createWorkspacePreparationJournal(env.db).forTask(task.id))?.state).toBe(
          'admitted',
        )
        expect(
          await rejectionOf(cleanupDurableRepositoryWorkspace(f.effect(task.id))),
        ).toMatchObject({
          code: 'workspace-preparation-owner-changed',
        })
        expect(existsSync(space!.worktreePath)).toBe(true)
      })
    },
    60_000,
  )
  runCase(
    'cancellation cleanup is durable and an explicit subsequent attempt keeps the frozen source',
    async (env) => {
      await withFixture(env, async (f) => {
        const task = await f.kernel().launch(f.request)
        const space = await prepareDurableRepositoryWorkspace(f.effect(task.id))
        const before = await createWorkspacePreparationJournal(env.db).forTask(task.id)
        const original = await createRepositoryPreparationJournal(env.db).operation(
          before!.operationRef!,
        )
        const controller = new AbortController()
        controller.abort('canceled')
        const cleanup = await cleanupDurableRepositoryWorkspace(
          f.effect(task.id, controller.signal),
        )
        expect(cleanup?.complete).toBe(true)
        expect(existsSync(space!.worktreePath)).toBe(false)
        expect(
          await cleanupDurableRepositoryWorkspace(f.effect(task.id, controller.signal)),
        ).toEqual(cleanup)
        const retried = await prepareDurableRepositoryWorkspace(f.effect(task.id))
        expect(retried?.earlyError).toBeNull()
        const after = await createWorkspacePreparationJournal(env.db).forTask(task.id)
        expect(after!.operationRef).not.toBe(before!.operationRef)
        expect(
          (await createRepositoryPreparationJournal(env.db).operation(after!.operationRef!))
            ?.snapshotRef,
        ).toBe(original!.snapshotRef)
      })
    },
    60_000,
  )
  runCase(
    'synchronous preparation is accepted in the Task INSERT transaction',
    async (env) => {
      await withFixture(env, async (f) => {
        const task = await f.kernel().launch({ ...f.request, deferRepoPreparation: false })
        expect(task.status).toBe('pending')
        expect(readFileSync(join(task.worktreePath, 'README.md'), 'utf8')).toBe('frozen source\n')
        expect(await createWorkspacePreparationJournal(env.db).forTask(task.id)).toMatchObject({
          lane: 'pre-materialized',
          state: 'admitted',
          admittedTaskId: task.id,
        })
        expect(f.materializingSpaces.has(task.id)).toBe(false)
        expect(
          await rejectionOf(
            compensatePreMaterializedRepository({
              db: env.db,
              binding: f.binding,
              taskId: task.id,
            }),
          ),
        ).toMatchObject({ code: 'workspace-preparation-owner-changed' })
        expect(existsSync(task.worktreePath)).toBe(true)
      })
    },
    60_000,
  )
  runCase(
    'synchronous admission rollback preserves the failed Task transaction and durably compensates Git',
    async (env) => {
      await withFixture(env, async (f) => {
        // RFC-370 hosted acceptance (2026-10-19): the compensation also releases the
        // platform workspace a never-admitted Task's preparation requested.
        const released: string[] = []
        const release = f.binding.releaseUnadmitted
        f.binding.releaseUnadmitted = async (taskId) => {
          released.push(taskId)
          await release.call(f.binding, taskId)
        }
        expect(
          await rejectionOf(f.kernel(true).launch({ ...f.request, deferRepoPreparation: false })),
        ).toMatchObject({ message: 'reject-after-source-freeze' })
        const { scPreparationOperations } = tablesOf(env.db)
        expect(await readTaskFixtures(env.db)).toEqual([])
        const operations = await env.db.select().from(scPreparationOperations)
        expect(operations).toHaveLength(1)
        expect(operations[0]?.state).toBe('cleaned')
        expect(released).toHaveLength(1)
        expect(f.submitted).toEqual([])
      })
    },
    60_000,
  )
  runCase(
    'before Task admission, a fresh adapter reuses the receipt and uploaded files; old orphan GC compensates once',
    async (env) => {
      await withFixture(env, async (f) => {
        const taskId = ulid()
        const input = {
          actor: f.request.actor,
          authority: f.request.resourceAuthority.authority,
          taskId,
          task: f.request.task,
          gitCommitIdentity: null,
        }
        const first = await f.workspace.prepare(input)
        const { scRepositorySources, scPreparationOperations, scRepositorySnapshots } = tablesOf(
          env.db,
        )
        expect(await readTaskFixtures(env.db)).toEqual([])
        expect(await createWorkspacePreparationJournal(env.db).read(taskId)).toMatchObject({
          state: 'prepared',
          lane: 'pre-materialized',
          admittedTaskId: null,
        })
        expect(snapshotMaintenanceTaskIds(() => [], f.materializingSpaces)).toContain(taskId)
        writeFileSync(join(first.worktreePath, 'uploaded.txt'), 'before admission')
        const rebound = createTaskRouteWorkspaceParticipant({
          sourceContexts: f.identityAccess.taskPreparationContext,
          db: env.db,
          appHome: f.appHome,
          materializingSpaces: f.materializingSpaces,
          repositoryPreparation: composeRepositoryPreparation(
            withLocalRepositoryPreparation({
              db: env.db,
              appHome: f.appHome,
              materializingSpaces: f.materializingSpaces,
            }),
          ),
        })
        const replay = await rebound.prepare(input)
        expect(replay.worktreePath).toBe(first.worktreePath)
        expect(readFileSync(join(replay.worktreePath, 'uploaded.txt'), 'utf8')).toBe(
          'before admission',
        )
        const sources = await env.db.select().from(scRepositorySources)
        expect(sources).toHaveLength(1)
        expect(sources[0]?.kind).toBe('public-url')
        const operations = await env.db.select().from(scPreparationOperations)
        expect(operations).toHaveLength(1)
        const snapshots = await env.db.select().from(scRepositorySnapshots)
        expect(snapshots).toHaveLength(1)
        expect(snapshots[0]?.sourceRef).toBe(sources[0]!.id)
        expect(JSON.parse(snapshots[0]!.factsJson).layout.repos[0].ref).toBe('')

        const gcInputs: string[][] = []
        const maintenance = composeWorkspacePreparationMaintenance({
          db: env.db,
          appHome: f.appHome,
          repositoryPreparation: composeRepositoryPreparation(
            withLocalRepositoryPreparation({
              db: env.db,
              appHome: f.appHome,
              materializingSpaces: f.materializingSpaces,
            }),
          ),
          maintenance: {
            async runGcPhase(request) {
              gcInputs.push([...request.activeTaskIds])
              return { scanned: 0, removed: 0, skipped: 0 }
            },
          },
        })
        const gc = {
          phase: 'orphan' as const,
          worktreeAutoGc: { enabled: false },
          activeTaskIds: [taskId],
          now: Date.now() + 25 * 60 * 60 * 1000,
          gitCloneTimeoutMs: 60_000,
        }
        expect((await maintenance.runGcPhase(gc)).removed).toBe(0)
        expect(existsSync(first.worktreePath)).toBe(true)
        f.materializingSpaces.delete(taskId) // The original process no longer owns a preparation lease.
        expect((await maintenance.runGcPhase({ ...gc, activeTaskIds: [] })).removed).toBe(1)
        expect(existsSync(first.worktreePath)).toBe(false)
        expect((await createWorkspacePreparationJournal(env.db).read(taskId))?.state).toBe(
          'cleaned',
        )
        expect(gcInputs[1]).toContain(taskId)
        expect((await maintenance.runGcPhase({ ...gc, activeTaskIds: [] })).removed).toBe(0)
        expect(await readTaskFixtures(env.db)).toEqual([])
      })
    },
    60_000,
  )
  runCase(
    'multipart uploads land before Task admission and consume the same prepared receipt',
    async (env) => {
      await withFixture(env, async (f) => {
        let observed = false
        const task = await f
          .kernel(false, async (path, taskId) => {
            expect(await readTaskFixtures(env.db, { id: taskId })).toEqual([])
            expect(readFileSync(join(path, 'inputs', 'attachment.txt'), 'utf8')).toBe(
              'uploaded before Task',
            )
            expect((await createWorkspacePreparationJournal(env.db).read(taskId))?.state).toBe(
              'prepared',
            )
            observed = true
          })
          .launch({
            ...f.request,
            uploads: {
              parts: [
                {
                  inputKey: 'refs',
                  filename: 'attachment.txt',
                  declaredMime: 'text/plain',
                  blob: new Blob(['uploaded before Task']),
                },
              ],
              definitions: new Map([['refs', { key: 'refs', targetDir: 'inputs' }]]),
              limits: { perFile: 1024, perRequest: 1024, perCount: 1 },
            },
          })
        expect(observed).toBe(true)
        expect(task.inputs.refs).toBe('inputs/attachment.txt')
        expect((await createWorkspacePreparationJournal(env.db).forTask(task.id))?.state).toBe(
          'admitted',
        )
        expect(f.materializingSpaces.has(task.id)).toBe(false)
      })
    },
    60_000,
  )
  runCase(
    'sourceTaskId freezes the Task layout even after its live group is emptied',
    async (env) => {
      await withFixture(env, async (f) => {
        const identityTask = await f.kernel().launch(f.request)
        const { repoGroups, repoGroupNodes } = tablesOf(env.db)
        const cachedRepoId = (await readTaskFixtures(env.db, { id: identityTask.id }))[0]!
          .cachedRepoId!
        const groupId = ulid()
        await insertOne(env.db, repoGroups, {
          id: groupId,
          name: 'replay-source-group',
          version: 1,
          createdAt: 1,
          updatedAt: 1,
        })
        await env.db.insert(repoGroupNodes).values([
          { groupId, path: '', attachmentKind: null },
          { groupId, path: 'code', attachmentKind: 'repo', cachedRepoId, ref: 'main' },
          { groupId, path: 'docs', attachmentKind: null },
        ])
        const source = await f.kernel().launch({
          ...f.request,
          deferRepoPreparation: false,
          task: StartTaskSchema.parse({
            workflowId: f.request.task.workflowId,
            name: 'source',
            repoGroupId: groupId,
            inputs: {},
          }),
        })
        await env.db.delete(repoGroupNodes).where(eq(repoGroupNodes.groupId, groupId))
        await env.db
          .update(repoGroups)
          .set({ version: 2, name: 'edited-empty-group' })
          .where(eq(repoGroups.id, groupId))
        const replay = await f.kernel().launch({
          ...f.request,
          task: StartTaskSchema.parse({
            workflowId: f.request.task.workflowId,
            name: 'replay',
            sourceTaskId: source.id,
            inputs: {},
          }),
        })
        expect(replay.status).toBe('pending')
        expect(readFileSync(join(replay.worktreePath, 'code', 'README.md'), 'utf8')).toBe(
          'frozen source\n',
        )
        expect(existsSync(join(replay.worktreePath, 'docs'))).toBe(true)
        const plan = await createWorkspacePreparationJournal(env.db).forTask(replay.id)
        expect(plan).toMatchObject({ state: 'admitted', lane: 'pre-materialized' })
        const operation = await createRepositoryPreparationJournal(env.db).operation(
          plan!.operationRef!,
        )
        const frozen = await createRepositoryPreparationJournal(env.db).snapshot(
          operation!.snapshotRef,
        )
        expect(
          JSON.parse(frozen!.factsJson).layout.nodes.map((node: { path: string }) => node.path),
        ).toEqual(['', 'code', 'docs'])
        expect(existsSync(source.worktreePath)).toBe(true)
      })
    },
    60_000,
  )
  runCase(
    'scratch preparation journals before Git, reuses its one root commit and protects an admitted workspace',
    async (env) => {
      await withFixture(env, async (f) => {
        const taskId = ulid()
        const input = {
          actor: f.request.actor,
          authority: f.request.resourceAuthority.authority,
          taskId,
          task: StartTaskSchema.parse({
            workflowId: f.request.task.workflowId,
            name: 'scratch',
            scratch: true,
            inputs: {},
          }),
          gitCommitIdentity: null,
        }
        const first = await f.workspace.prepare(input)
        writeFileSync(join(first.worktreePath, 'upload.txt'), 'scratch upload')
        const replay = await f.workspace.prepare(input)
        expect(replay.baseCommit).toBe(first.baseCommit)
        expect(git('-C', replay.worktreePath, 'rev-list', '--count', 'HEAD')).toBe('1')
        expect(readFileSync(join(replay.worktreePath, 'upload.txt'), 'utf8')).toBe('scratch upload')
        const { scRepositorySources, scPreparationOperations } = tablesOf(env.db)
        expect(await env.db.select().from(scRepositorySources)).toEqual([])
        expect(await env.db.select().from(scPreparationOperations)).toEqual([])
        expect(await createWorkspacePreparationJournal(env.db).read(taskId)).toMatchObject({
          lane: 'pre-materialized',
          state: 'prepared',
          operationRef: null,
        })
        expect((await replay.rollback()).complete).toBe(true)
        expect((await first.rollback()).complete).toBe(true)
        expect(existsSync(first.worktreePath)).toBe(false)
        const task = await f
          .kernel()
          .launch({ ...f.request, task: input.task, deferRepoPreparation: true })
        expect(task.spaceKind).toBe('scratch')
        expect(await createWorkspacePreparationJournal(env.db).forTask(task.id)).toMatchObject({
          state: 'admitted',
          lane: 'pre-materialized',
        })
      })
    },
    60_000,
  )
  runCase(
    'scratch orphan maintenance resumes compensation after the preparing process disappears',
    async (env) => {
      await withFixture(env, async (f) => {
        const taskId = ulid()
        const prepared = await f.workspace.prepare({
          actor: f.request.actor,
          authority: f.request.resourceAuthority.authority,
          taskId,
          task: StartTaskSchema.parse({
            workflowId: f.request.task.workflowId,
            name: 'scratch',
            scratch: true,
            inputs: {},
          }),
          gitCommitIdentity: null,
        })
        const maintenance = composeWorkspacePreparationMaintenance({
          db: env.db,
          appHome: f.appHome,
          repositoryPreparation: f.binding,
          maintenance: {
            async runGcPhase() {
              return { scanned: 0, removed: 0, skipped: 0 }
            },
          },
        })
        const request = {
          phase: 'scratch' as const,
          activeTaskIds: [taskId],
          worktreeAutoGc: { enabled: false },
          gitCloneTimeoutMs: 60_000,
          now: Date.now() + 25 * 60 * 60 * 1000,
        }
        expect((await maintenance.runGcPhase(request)).removed).toBe(0)
        expect(existsSync(prepared.worktreePath)).toBe(true)
        f.materializingSpaces.delete(taskId)
        expect((await maintenance.runGcPhase({ ...request, activeTaskIds: [] })).removed).toBe(1)
        expect(existsSync(prepared.worktreePath)).toBe(false)
        expect((await maintenance.runGcPhase({ ...request, activeTaskIds: [] })).removed).toBe(0)
      })
    },
    60_000,
  )
  runCase(
    'scratch interrupted after its Git root but before the Task artifact retains files on reconstruction',
    async (env) => {
      await withFixture(env, async (f) => {
        const taskId = ulid()
        const first = await f.binding.prepareScratch({
          taskId,
          gitCommitIdentity: null,
          signal: new AbortController().signal,
          assertCurrent: async () => {},
        })
        writeFileSync(join(first.worktreePath, 'upload.txt'), 'retained')
        const rebound = composeRepositoryPreparation(
          withLocalRepositoryPreparation({
            db: env.db,
            appHome: f.appHome,
            materializingSpaces: f.materializingSpaces,
          }),
        )
        const second = await rebound.prepareScratch({
          taskId,
          gitCommitIdentity: null,
          signal: new AbortController().signal,
          assertCurrent: async () => {},
        })
        expect(second.baseCommit).toBe(first.baseCommit)
        expect(git('-C', second.worktreePath, 'rev-list', '--count', 'HEAD')).toBe('1')
        expect(readFileSync(join(second.worktreePath, 'upload.txt'), 'utf8')).toBe('retained')
        await rebound.cleanupScratch({ taskId, assertCurrent: async () => {} })
        f.materializingSpaces.delete(taskId)
      })
    },
    60_000,
  )
}

const activeProviders = resolveTestProviders(process.env)

if (activeProviders.includes('sqlite')) {
  describe('RFC-363 Task preparation admission [sqlite]', () => {
    const MAX_SQLITE_CONCURRENCY = 3
    let active = 0
    const queue: Array<() => void> = []
    async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
      while (active >= MAX_SQLITE_CONCURRENCY) {
        await new Promise<void>((resolveWait) => queue.push(resolveWait))
      }
      active++
      try {
        return await fn()
      } finally {
        active--
        queue.shift()?.()
      }
    }
    registerAdmissionSuite((name, fn, timeoutMs) => {
      test.concurrent(
        name,
        async () => {
          await withSlot(async () => {
            const fixtureDb = await createTestDb({ provider: 'sqlite' })
            try {
              await fn({ db: fixtureDb.db, session: fixtureDb.session })
            } finally {
              await fixtureDb.close()
            }
          })
        },
        timeoutMs ?? ADMISSION_CASE_TIMEOUT_MS,
      )
    })
  })
}

const pgProviders = activeProviders.filter((provider) => provider !== 'sqlite')
if (pgProviders.length > 0) {
  describeEachProvider(
    'RFC-363 Task preparation admission',
    (harness) => {
      registerAdmissionSuite((name, fn, timeoutMs) => {
        test(
          name,
          () => fn({ db: harness.db, session: harness.session }),
          timeoutMs ?? ADMISSION_CASE_TIMEOUT_MS,
        )
      })
    },
    { providers: pgProviders },
  )
}
