// RFC-747 (design §3.6): a maintenance job does one thing after the other. One that it could not do was counted as skipped,
// was a line in the log or was not mentioned at all, and the run was recorded as one that had done everything. It is a failed
// run now and says what is left; the rest is done all the same.
//
// The real Worker runs the real jobs here, in a home of their own, against directories that really cannot be deleted: what
// deletes them answers that they are still there and does not throw, so a stand-in that throws would prove nothing.
// The other three of the eight: taskArchive in rfc359-w8-task-archive-conformance, hostedObjectRecovery in
// rfc370-object-publications, intentRecovery in rfc395-a6-maintenance-runner.
//
// And a run that a statement made fail: its record began with that statement and was cut off before it came to the reason.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { getTableName } from 'drizzle-orm'
import { ulid } from 'ulid'
import { MAINTENANCE_WORKER_ENTRY } from '@/bootstrap/maintenanceWorkerEntries'
import { createMaintenanceRunStore } from '@/modules/system-operations/infrastructure/maintenanceRunStore'
import { DrizzleTerminalMaintenancePersistence } from '@/modules/task-execution/infrastructure/terminalMaintenancePersistence'
import { maintenanceJobSpec } from '@/platform/background/maintenanceCatalog'
import {
  startMaintenanceWorkerSupervisor,
  type MaintenanceWorkerSupervisor,
} from '@/platform/background/maintenanceWorkerSupervisor'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { removeTempDirSync } from './fixtures/tempDir'
import { syntheticArchive } from './helpers/backups'
import { describeEachProvider } from './helpers/eachProvider'
import { eventually } from './helpers/eventually'
import { readMaintenanceRun } from './helpers/maintenanceRuns'
import { taskFixture, workflowFixture } from './helpers/model'
import {
  openProviderMaintenanceWorkerDatabase,
  type ProviderMaintenanceWorkerDatabase,
} from './helpers/providerMaintenanceWorker'
import { DEFAULT_LIMITS } from './helpers/scriptEnvironments'

const LONG_AGO = new Date(Date.now() - 40 * 86_400_000)
/** The permissions of a directory keep neither a privileged user nor anybody on Windows from deleting what is in it. */
const NOTHING_CAN_BE_HELD = process.platform === 'win32' || process.getuid?.() === 0

type TestedJob =
  | 'worktreeGc'
  | 'workspaceRecovery'
  | 'intentScratchGc'
  | 'pluginGenerationGc'
  | 'backupPrune'

interface Home {
  readonly path: string
  readonly db: PersistenceDb
  /** A directory with content, which nobody has touched for a long time. */
  directory(...path: string[]): string
  /** A task that ended long ago, with the workspace it had. */
  endedTask(
    state?: Readonly<{ workspacePruningAt: number }>,
  ): Promise<{ readonly id: string; readonly workspace: string }>
}

interface Leftovers {
  /** The directory that cannot be deleted, and what the job calls the piece it belongs to. */
  readonly stuck: string
  readonly piece: string
  /** What the same run can delete. */
  readonly others: readonly string[]
}

/** The packages of a script that no run has used for a long time. */
const unusedEnvironment = (home: Home): string =>
  home.directory('script-envs', 'python', '0123456789abcdef'.repeat(4))

const CASES: Record<
  TestedJob,
  {
    readonly payload: Record<string, unknown>
    leave(home: Home): Leftovers | Promise<Leftovers>
    /** The job that finishes the piece once that is possible, where it is not the same one. */
    readonly finishedBy?: TestedJob
  }
> = {
  // It runs in six parts, the first of which does the tasks that have ended. The run was what its last part said.
  worktreeGc: {
    payload: {
      worktreeAutoGc: { enabled: true },
      activeTaskIds: [],
      scriptEnvironments: DEFAULT_LIMITS,
    },
    // The workspace stays claimed, and what is claimed belongs to the recovery.
    finishedBy: 'workspaceRecovery',
    async leave(home) {
      const stuck = await home.endedTask()
      const other = await home.endedTask()
      return {
        stuck: stuck.workspace,
        piece: stuck.id,
        others: [
          other.workspace,
          home.directory('iso', 'of-no-task'),
          home.directory('scratch', 'of-no-task'),
          home.directory('worktrees', 'repository', 'of-no-task'),
          home.directory('repos', 'repository~partial~01ARZ3NDEKTSV4RRFFQ69G5FAV'),
          unusedEnvironment(home),
        ],
      }
    },
  },

  workspaceRecovery: {
    payload: { activeTaskIds: [] },
    async leave(home) {
      const claims = new DrizzleTerminalMaintenancePersistence(home.db)
      // The daemon ended after it had claimed the workspace and before the workspace was gone.
      const interrupted = async () => {
        const task = await home.endedTask({ workspacePruningAt: 100 })
        await claims.claim({
          rootTaskId: task.id,
          operation: 'workspace-gc',
          members: await claims.snapshotMembers([task.id]),
          cleanupPlanJson: JSON.stringify({ v: 1, kind: 'workspace-prune', taskId: task.id }),
          now: 100,
        })
        return task
      }
      const stuck = await interrupted()
      const other = await interrupted()
      return { stuck: stuck.workspace, piece: stuck.id, others: [other.workspace] }
    },
  },

  intentScratchGc: {
    payload: { retentionHours: 24 },
    leave: (home) => ({
      stuck: home.directory('intent-scratch', 'turn-b'),
      piece: 'turn-b',
      others: [
        home.directory('intent-scratch', 'turn-a'),
        home.directory('intent-scratch', 'turn-c'),
      ],
    }),
  },

  pluginGenerationGc: {
    payload: {},
    leave(home) {
      const generation = (name: string) =>
        home.directory('plugins', 'a-plugin', 'generations', name)
      const stuck = generation('b')
      return { stuck, piece: stuck, others: [generation('a'), generation('c')] }
    },
  },

  backupPrune: {
    payload: { retentionCount: 1, retentionDays: 1, maxTotalBytes: 0, protectedKeepCount: 0 },
    leave(home) {
      // Left by processes that have ended. The one that cannot be removed comes first.
      const leftover = (id: string) => home.directory('backups', `.verify-2147483647-${id}`)
      const stuck = leftover('0123456789abcdef')
      const other = leftover('fedcba9876543210')
      const archive = (name: string, writtenAt: Date) => {
        const path = join(home.path, 'backups', name)
        writeFileSync(path, syntheticArchive(name))
        utimesSync(path, writtenAt, writtenAt)
        return path
      }
      archive('scheduled-new.tar.gz', new Date())
      return {
        stuck,
        piece: join('backups', '.verify-2147483647-0123456789abcdef'),
        others: [other, archive('scheduled-old.tar.gz', LONG_AGO)],
      }
    },
  },
}

describeEachProvider('RFC-747: what the record of a maintenance run says', (harness) => {
  let appHome: string
  let database: ProviderMaintenanceWorkerDatabase
  let worker: MaintenanceWorkerSupervisor

  beforeEach(() => {
    appHome = mkdtempSync(join(tmpdir(), 'aw-rfc747-maintenance-'))
    database = openProviderMaintenanceWorkerDatabase(harness, appHome)
    worker = startMaintenanceWorkerSupervisor({
      workerEntry: MAINTENANCE_WORKER_ENTRY,
      appHome,
      databaseInit: database.databaseInit,
      workerFactory: database.workerFactory,
    })
  })

  afterEach(async () => {
    await worker.stop(15_000)
    await database.dispose()
    removeTempDirSync(appHome)
  }, 30_000)

  async function home(): Promise<Home> {
    const workflowId = ulid()
    await workflowFixture(database.db, {
      id: workflowId,
      name: 'workflow of the tasks that have ended',
      definition: '{}',
      createdAt: 1,
      updatedAt: 1,
    })
    const directory: Home['directory'] = (...path) => {
      const made = join(appHome, ...path)
      mkdirSync(join(made, 'content'), { recursive: true })
      writeFileSync(join(made, 'content', 'file'), 'content')
      utimesSync(made, LONG_AGO, LONG_AGO)
      return made
    }
    return {
      path: appHome,
      db: database.db,
      directory,
      async endedTask(state) {
        const id = ulid()
        const workspace = directory('scratch', id)
        await taskFixture(database.db, {
          id,
          name: id,
          workflowId,
          workflowSnapshot: '{}',
          repoPath: workspace,
          worktreePath: workspace,
          baseBranch: 'main',
          branch: `agent-workflow/${id}`,
          status: 'done',
          inputs: '{}',
          spaceKind: 'scratch',
          startedAt: 1,
          finishedAt: 2,
          ...state,
        })
        return { id, workspace }
      },
    }
  }

  /** Has the Worker run a job, and answers with the record of that run. */
  async function run(job: TestedJob) {
    const id = ulid()
    await createMaintenanceRunStore(database.db).enqueue({
      id,
      jobKey: job,
      jobClass: maintenanceJobSpec(job).class,
      slotKey: id,
      payload: CASES[job].payload,
      scheduledAt: 0,
      now: 0,
    })
    worker.wake()
    const record = await eventually(
      () => readMaintenanceRun(database.db, id),
      (row) => row?.state === 'succeeded' || row?.state === 'failed',
      { timeoutMs: 40_000, what: `the end of the ${job} run` },
    )
    return record!
  }

  for (const job of Object.keys(CASES) as TestedJob[])
    test.skipIf(NOTHING_CAN_BE_HELD)(
      `${job} does the others, has failed and names it, until it can be done`,
      async () => {
        const { stuck, piece, others } = await CASES[job].leave(await home())
        const held = join(stuck, 'content')
        chmodSync(held, 0o500)
        try {
          const failed = await run(job)
          expect(failed.state).toBe('failed')
          expect(failed.errorCode).toBeString()
          expect(failed.errorMessage).toStartWith(`${piece}: `)
          expect([stuck, ...others].filter((path) => existsSync(path))).toEqual([stuck])

          chmodSync(held, 0o700)
          const finished = await run(CASES[job].finishedBy ?? job)
          expect([finished.state, finished.errorMessage]).toEqual(['succeeded', null])
          expect(existsSync(stuck)).toBe(false)
        } finally {
          if (existsSync(held)) chmodSync(held, 0o700)
        }
      },
      90_000,
    )

  // What no task owns is looked for in one folder per repository. A folder that could not be read ended the run there: what lay
  // in the folders after it was never found, and the parts after it, the environments of scripts last, never had their turn.
  test.skipIf(NOTHING_CAN_BE_HELD)(
    'worktreeGc names a folder it cannot read and clears the ones after it',
    async () => {
      const here = await home()
      const behind = here.directory('worktrees', 'a-repository', 'of-no-task')
      const others = [
        here.directory('worktrees', 'b-repository', 'of-no-task'),
        unusedEnvironment(here),
      ]
      const unreadable = dirname(behind)
      chmodSync(unreadable, 0o000)
      try {
        const failed = await run('worktreeGc')
        expect([failed.state, failed.errorCode]).toEqual(['failed', 'EACCES'])
        expect(failed.errorMessage).toStartWith(`${unreadable}: `)
        expect(others.filter((path) => existsSync(path))).toEqual([])
      } finally {
        chmodSync(unreadable, 0o700)
      }
      expect(existsSync(behind)).toBe(true)
      const finished = await run('worktreeGc')
      expect([finished.state, finished.errorMessage]).toEqual(['succeeded', null])
      expect(existsSync(behind)).toBe(false)
    },
    90_000,
  )

  test('a run whose statement failed is recorded with the words of the database, not with the statement', async () => {
    const { directory } = await home()
    // It asks for all of them at once, a parameter each.
    for (let turn = 0; turn < 100; turn += 1) directory('intent-scratch', ulid())
    const table = getTableName(tablesOf(database.db).intentTurns)
    await database.executeFixtureDdl(`ALTER TABLE ${table} RENAME TO ${table}_away`)
    try {
      const failed = await run('intentScratchGc')
      expect(failed.state).toBe('failed')
      expect(failed.errorMessage).toContain(table)
      expect(failed.errorMessage).not.toContain('Failed query')
      expect(failed.errorMessage!.length).toBeLessThan(200)
    } finally {
      await database.executeFixtureDdl(`ALTER TABLE ${table}_away RENAME TO ${table}`)
    }
  }, 60_000)
})
