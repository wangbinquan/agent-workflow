// RFC-746 C2 — one script may run for 24.8 days, and an environment may be set to go after one. So before it deletes any,
// the cleanup asks the database which environments the unfinished runs were started with: a run writes that down when its
// process starts (`script.depsHash`), and nothing had ever read it. Asked on both engines; the environments are real
// directories, and what the runs have recorded is what the script family itself writes.
import { expect, test } from 'bun:test'
import { NODE_RUN_STATUS, type NodeRunStatus } from '@agent-workflow/shared'
import { ulid } from 'ulid'
import { composeScriptEnvironmentGcCommand } from '@/modules/task-execution/composition/scriptEnvironmentGc'
import { scriptRunParametersJson } from '@/modules/task-execution/domain/scriptRunParameters'
import { createFileScriptEnvironments } from '@/modules/task-execution/infrastructure/local/fileScriptEnvironments'
import { createScriptDepsBuilds } from '@/modules/task-execution/infrastructure/local/scriptDepsEnv'
import { createLocalTaskScriptRunFamily } from '@/modules/task-execution/infrastructure/local/taskScriptRunFamily'
import { createScriptEnvironmentUse } from '@/modules/task-execution/infrastructure/scriptEnvironmentUse'
import { engineOf } from '@/platform/persistence/databaseTransaction'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  nodeRunFixture,
  patchNodeRunFixture,
  taskFixture,
  workflowFixture,
  type NodeRunFixtureSpec,
} from './helpers/model'
import { scriptEnvironmentHome, type ScriptEnvironmentHome } from './helpers/scriptEnvironments'

const UNFINISHED: readonly NodeRunStatus[] = [
  'pending',
  'running',
  'awaiting_review',
  'awaiting_human',
]
const FINISHED: readonly NodeRunStatus[] = [
  'done',
  'failed',
  'canceled',
  'interrupted',
  'skipped',
  'exhausted',
]

async function seedTask(db: PersistenceDb): Promise<string> {
  const workflowId = ulid()
  await workflowFixture(db, { id: workflowId, name: 'rfc746', definition: '{}' })
  const taskId = ulid()
  await taskFixture(db, {
    id: taskId,
    workflowId,
    workflowSnapshot: '{}',
    repoPath: '/repo',
    worktreePath: '/worktree',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: 1,
  })
  return taskId
}

async function seedRun(
  db: PersistenceDb,
  taskId: string,
  status: NodeRunStatus,
  runtimeParamsJson: NodeRunFixtureSpec['runtimeParamsJson'],
): Promise<string> {
  const id = ulid()
  await nodeRunFixture(db, { id, taskId, nodeId: `node-${id}`, status, runtimeParamsJson })
  return id
}

/** A script node's start: its environment is made ready, and this is what the run records of it. */
async function startScript(home: ScriptEnvironmentHome, packages: readonly string[]) {
  const family = createLocalTaskScriptRunFamily(createScriptDepsBuilds(), home.appHome)
  const interpreter = await family.resolveInterpreter('python', { python: home.interpreter })
  if (interpreter === null) throw new Error('the stand-in for the interpreter did not answer')
  const dependencies = await family.ensureDependencies({
    contentHomeRef: home.appHome,
    language: 'python',
    interpreter: family.dependencyInterpreter(interpreter),
    specs: packages,
    timeoutMs: 30_000,
  })
  if (dependencies === null) throw new Error('a script without packages has no environment')
  return {
    hash: dependencies.hash,
    recorded: family.runtimeParameters({ interpreter, dependencies }),
  }
}

async function withHome(body: (home: ScriptEnvironmentHome) => Promise<void>): Promise<void> {
  const home = scriptEnvironmentHome()
  try {
    await body(home)
  } finally {
    home.dispose()
  }
}

describeEachProvider('RFC-746: script environments and unfinished runs', (harness) => {
  const cleanup = async (home: ScriptEnvironmentHome) =>
    await composeScriptEnvironmentGcCommand(
      harness.db,
      createFileScriptEnvironments(home.appHome),
    ).runSlice({ ttlDays: 1, installTimeoutMs: 600_000, now: Date.now() })

  test('an environment last used long ago stays as long as the run that uses it has not ended', async () => {
    expect([...UNFINISHED, ...FINISHED].sort()).toEqual([...NODE_RUN_STATUS].sort())
    await withHome(async (home) => {
      const taskId = await seedTask(harness.db)
      const started = new Map<NodeRunStatus, { readonly hash: string; readonly run: string }>()
      for (const status of [...UNFINISHED, ...FINISHED]) {
        const { hash, recorded } = await startScript(home, [`${status}==1.0`])
        home.setLastUsed(hash, Date.now() - 20 * 24 * 60 * 60_000)
        started.set(status, { hash, run: await seedRun(harness.db, taskId, status, recorded) })
      }
      const hashes = (statuses: readonly NodeRunStatus[]) =>
        statuses.map((status) => started.get(status)!.hash).sort()

      expect(await cleanup(home)).toEqual({ removed: FINISHED.length })
      expect(home.entries()).toEqual(hashes(UNFINISHED))

      // It goes with the first cleanup after the end of the run.
      await patchNodeRunFixture(
        harness.db,
        { id: started.get('running')!.run },
        { status: 'done', finishedAt: Date.now() },
      )
      expect(await cleanup(home)).toEqual({ removed: 1 })
      expect(home.entries()).toEqual(hashes(UNFINISHED.filter((status) => status !== 'running')))
    })
  }, 60_000)

  test('what other runs have recorded names no environment and is no obstacle', async () => {
    await withHome(async (home) => {
      const taskId = await seedTask(harness.db)
      const { hash, recorded } = await startScript(home, ['pkg==1.0'])
      for (const other of [
        null,
        '{}',
        JSON.stringify({ model: 'opus', variant: 'high' }),
        JSON.stringify({ script: null }),
        scriptRunParametersJson({ interpreter: 'bash', interpreterVersion: '5', depsHash: null }),
      ])
        await seedRun(harness.db, taskId, 'running', other)
      const use = createScriptEnvironmentUse(harness.db)
      expect(await use.hashesInUse()).toEqual(new Set())
      await seedRun(harness.db, taskId, 'running', recorded)
      await seedRun(harness.db, taskId, 'pending', recorded)
      expect(await use.hashesInUse()).toEqual(new Set([hash]))
    })
  })

  test('the question reads the unfinished runs only, not every run there ever was', async () => {
    const recording = harness.recordStatements()
    try {
      await createScriptEnvironmentUse(harness.db).hashesInUse()
    } finally {
      recording.stop()
    }
    const selects = recording.selects()
    expect(selects).toHaveLength(1)
    const plan = await harness.explain(selects[0]!)
    expect(plan).not.toBe('')
    // As with the maintenance fence: SQLite has to be told, or it reads all runs once most of them have ended; the
    // statement has to stay valid for PostgreSQL, which chooses for itself.
    if (engineOf(harness.db).isolation === 'exclusive') {
      expect(selects[0]!.sql).toContain('INDEXED BY')
      expect(plan).toContain('idx_node_runs_status_active')
    } else expect(selects[0]!.sql).not.toContain('INDEXED BY')
  })
})
