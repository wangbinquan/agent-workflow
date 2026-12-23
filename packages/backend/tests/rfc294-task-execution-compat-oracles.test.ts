import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// RFC-294 W1/W2/P0-D refactor compatibility oracles.
//
// These tests intentionally enter through today's public backend seams rather
// than freezing RFC-294's proposed classes. They protect the observable
// ownership/lifecycle contracts that TaskEngine -> WrapperRuntime ->
// NodeExecutor -> ExecutionKernel must preserve while those layers move:
//   1. the retained ownerless scheduler test seam still dispatches exactly once;
//   2. unlike-operation resume/retry races still have one owner and no loser
//      placeholder/process pollution;
//   3. daemon shutdown settles task + node as interrupted, then resume makes a
//      fresh generation and reaches one terminal result;
//   4. a route/call/workgroup pre-materialized handoff takes precedence over
//      JSON deferred repository preparation, including its failure arm.

import {
  agentFixture,
  nodeRunFixture,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import {
  DAEMON_RESTART_ERROR_SUMMARY,
  DAEMON_SHUTDOWN_ABORT_REASON,
  type WorkflowDefinition,
} from '@agent-workflow/shared'
import { afterEach, describe, expect, test } from 'bun:test'

import { createRetryEngine } from './helpers/retryEngine'
import { createResumeEngine } from './helpers/resumeEngine'
import { eq } from 'drizzle-orm'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ulid } from 'ulid'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { abortAllActiveTasks, isTaskActive } from './helpers/taskDriverRegistry'
import { launchTestTask, launchTestTaskWithLocalRepo } from './helpers/productionTaskLaunch'
import type { MaterializedSpace } from '@/modules/source-control/infrastructure/workspaceMaterializer'

import { cancelViaEngine } from './helpers/cancelEngine'
import { runGit } from '../src/platform/execution/local/gitProcess'
import {
  createTaskExecutionTestTopology,
  runTaskWithRealTestTopology as runTask,
} from './helpers/taskExecutionTestTopology'
import { taskRecoveryOperations } from './helpers/taskRecoveryOperations'

interface Harness {
  db: DbClient
  root: string
  appHome: string
  sourceRepo: string
  ctrlDir: string
  workflowId: string
  definition: WorkflowDefinition
  doneMock: string
  slowMock: string
  taskIds: Set<string>
}

let h: Harness | undefined

function doneMockSource(ctrlDir: string): string {
  return `import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(join(ctrlDir, 'spawn-log'))}, 'F')
const argv = process.argv.slice(2)
const prompt = argv.includes('--') ? argv.slice(argv.indexOf('--') + 1).join(' ') : (argv[1] ?? '')
const nonce = /\\bnonce="([^"]+)"/.exec(prompt)?.[1]
const open = nonce === undefined ? '<workflow-output>' : '<workflow-output nonce="' + nonce + '">'
const text = open + '\\n  <port name="out">OK</port>\\n</workflow-output>'
process.stdout.write(JSON.stringify({ type: 'text', timestamp: Date.now(), part: { type: 'text', text } }) + '\\n')
`
}

function slowMockSource(ctrlDir: string): string {
  return `import { appendFileSync, writeFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(join(ctrlDir, 'spawn-log'))}, 'S')
writeFileSync(${JSON.stringify(join(ctrlDir, 'slow-started'))}, '1')
await Bun.sleep(120000)
`
}

async function buildHarness(): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), 'aw-rfc294-execution-'))
  const appHome = join(root, 'home')
  const sourceRepo = join(root, 'source')
  const ctrlDir = join(root, 'ctrl')
  mkdirSync(appHome, { recursive: true })
  mkdirSync(sourceRepo, { recursive: true })
  mkdirSync(ctrlDir, { recursive: true })

  await runGit(sourceRepo, ['init', '-q', '-b', 'main'])
  await runGit(sourceRepo, ['config', 'user.email', 'rfc294@test.invalid'])
  await runGit(sourceRepo, ['config', 'user.name', 'RFC 294'])
  writeFileSync(join(sourceRepo, 'README.md'), '# RFC 294 execution oracle\n')
  await runGit(sourceRepo, ['add', '.'])
  await runGit(sourceRepo, ['commit', '-q', '-m', 'seed'])

  const doneMock = join(ctrlDir, 'done.ts')
  const slowMock = join(ctrlDir, 'slow.ts')
  writeFileSync(doneMock, doneMockSource(ctrlDir))
  writeFileSync(slowMock, slowMockSource(ctrlDir))

  const db = createInMemoryDb()
  const agentId = ulid()
  await agentFixture(db, {
    id: agentId,
    name: 'rfc294-worker',
    description: 'RFC-294 execution compatibility oracle',
    outputs: JSON.stringify(['out']),
    permission: '{}',
    skills: '[]',
    frontmatterExtra: '{}',
    bodyMd: '',
  })
  const definition: WorkflowDefinition = {
    $schema_version: 3,
    inputs: [],
    nodes: [
      {
        id: 'work',
        kind: 'agent-single',
        agentId,
        agentName: 'rfc294-worker',
      },
    ] as unknown as WorkflowDefinition['nodes'],
    edges: [],
  }
  const workflowId = ulid()
  await workflowFixture(db, {
    id: workflowId,
    name: 'rfc294-execution-oracle',
    definition: JSON.stringify(definition),
  })
  return {
    db,
    root,
    appHome,
    sourceRepo,
    ctrlDir,
    workflowId,
    definition,
    doneMock,
    slowMock,
    taskIds: new Set(),
  }
}

async function seedTask(
  harness: Harness,
  status: 'pending' | 'failed',
): Promise<{ taskId: string; failedRunId?: string }> {
  const taskId = ulid()
  const branch = `rfc294/${taskId}`
  const worktreePath = join(harness.appHome, 'seeded-worktrees', taskId)
  mkdirSync(resolve(worktreePath, '..'), { recursive: true })
  await runGit(harness.sourceRepo, ['worktree', 'add', '-q', '-b', branch, worktreePath, 'main'])
  const head = (await runGit(worktreePath, ['rev-parse', 'HEAD'])).stdout.trim()
  await taskFixture(harness.db, {
    id: taskId,
    name: `rfc294-${status}`,
    workflowId: harness.workflowId,
    workflowSnapshot: JSON.stringify(harness.definition),
    repoPath: harness.sourceRepo,
    worktreePath,
    baseBranch: 'main',
    branch,
    baseCommit: head,
    status,
    inputs: '{}',
    startedAt: Date.now() - 1_000,
    finishedAt: status === 'failed' ? Date.now() - 500 : null,
    errorSummary: status === 'failed' ? 'seed failure' : null,
    errorMessage: status === 'failed' ? 'seed failure' : null,
    failedNodeId: status === 'failed' ? 'work' : null,
  })
  harness.taskIds.add(taskId)
  if (status === 'pending') return { taskId }

  const failedRunId = ulid()
  await nodeRunFixture(harness.db, {
    id: failedRunId,
    taskId,
    nodeId: 'work',
    status: 'failed',
    retryIndex: 0,
    iteration: 0,
    startedAt: Date.now() - 1_000,
    finishedAt: Date.now() - 500,
    errorMessage: 'seed failure',
  })
  return { taskId, failedRunId }
}

function runtimeDeps(harness: Harness, mock: string) {
  return {
    humanGateOpen: composeHumanGateOpenParticipantFactory(),
    db: harness.db,
    schedulerDriver: createTaskExecutionTestTopology({ db: harness.db, driver: 'real' })
      .schedulerDriver,
    taskRecoveryOperations: taskRecoveryOperations(harness.db),
    appHome: harness.appHome,
    binaryOverride: [process.execPath, 'run', mock],
    defaultNodeRetries: 0,
  }
}

function spawnLog(harness: Harness): string {
  const path = join(harness.ctrlDir, 'spawn-log')
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await check()) return
    await Bun.sleep(25)
  }
  throw new Error(`timeout waiting for ${what}`)
}

async function taskRow(db: DbClient, taskId: string) {
  return (await readTaskFixtures(db, { id: taskId }))[0]
}

async function waitForStatus(db: DbClient, taskId: string, status: string) {
  await waitFor(async () => (await taskRow(db, taskId))?.status === status, `task ${status}`)
  return (await taskRow(db, taskId))!
}

afterEach(async () => {
  const current = h
  h = undefined
  if (current === undefined) return
  for (const taskId of current.taskIds) {
    const row = await taskRow(current.db, taskId)
    if (
      row !== undefined &&
      ['pending', 'running', 'awaiting_review', 'awaiting_human'].includes(row.status)
    ) {
      try {
        await cancelViaEngine(current.db, taskId)
      } catch {
        // A concurrently settling scheduler can legitimately win this cleanup race.
      }
    }
    await waitFor(() => !isTaskActive(taskId), `task ${taskId} driver release`)
  }
  current.db.$client.close()
  rmSync(current.root, { recursive: true, force: true })
})

describe('RFC-294 task execution/lifecycle compatibility oracles', () => {
  test('two simultaneous runTask kicks: pending claim, process dispatch and terminal settlement happen exactly once', async () => {
    h = await buildHarness()
    const { taskId } = await seedTask(h, 'pending')
    const opts = {
      taskId,
      db: h.db,
      appHome: h.appHome,
      binaryOverride: [process.execPath, 'run', h.doneMock],
      defaultNodeRetries: 0,
    }

    await Promise.all([runTask(opts), runTask(opts)])

    const final = await taskRow(h.db, taskId)
    expect(final?.status).toBe('done')
    const rows = await readNodeRunFixtures(h.db, { taskId })
    const workRows = rows.filter((row) => row.nodeId === 'work')
    expect(workRows).toHaveLength(1)
    expect(workRows[0]?.status).toBe('done')
    expect(workRows[0]?.retryIndex).toBe(0)
    expect(spawnLog(h)).toBe('F')
  }, 30_000)

  test('resumeTask racing retryNode: one heterogeneous owner wins; loser mints no placeholder and starts no process', async () => {
    h = await buildHarness()
    const seeded = await seedTask(h, 'failed')
    const failedRunId = seeded.failedRunId!
    const deps = runtimeDeps(h, h.slowMock)

    const results = await Promise.allSettled([
      createResumeEngine(h.db, {
        appHome: h.appHome,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        runConfig: { binaryOverride: [process.execPath, 'run', h.slowMock], defaultNodeRetries: 0 },
      }).resume(seeded.taskId),
      createRetryEngine(h.db, {
        resumeWith: deps,
      }).retry({
        taskId: seeded.taskId,
        nodeRunId: failedRunId,
        cascade: true,
      }),
    ])

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult
    const error = rejected.reason as { code?: string; category?: string }
    expect(error.code === 'task-not-resumable' || error.code === 'task-still-running').toBe(true)
    expect(error.category).toBe('conflict')

    await waitFor(() => existsSync(join(h!.ctrlDir, 'slow-started')), 'single slow process')
    expect(spawnLog(h)).toBe('S')
    const beforeCancel = await readNodeRunFixtures(h.db, { taskId: seeded.taskId })
    const indexes = beforeCancel.filter((row) => row.nodeId === 'work').map((row) => row.retryIndex)
    expect(new Set(indexes).size).toBe(indexes.length)
    const placeholders = beforeCancel.filter((row) => row.errorMessage === 'queued for retry')
    const retryWon = results[1]?.status === 'fulfilled'
    expect(placeholders).toHaveLength(retryWon ? 1 : 0)

    await cancelViaEngine(h.db, seeded.taskId)
    const final = await waitForStatus(h.db, seeded.taskId, 'canceled')
    expect(final.status).toBe('canceled')
    await waitFor(() => !isTaskActive(seeded.taskId), 'mixed-race owner release')
    expect(spawnLog(h)).toBe('S')
  }, 30_000)

  test('daemon shutdown settles node and task as interrupted; resume owns a fresh generation and reaches done', async () => {
    h = await buildHarness()
    const started = await launchTestTaskWithLocalRepo(
      {
        workflowId: h.workflowId,
        name: 'rfc294-daemon-resume',
        inputs: {},
        repoPath: h.sourceRepo,
        baseBranch: 'main',
      },
      runtimeDeps(h, h.slowMock),
    )
    h.taskIds.add(started.id)

    await waitFor(() => existsSync(join(h!.ctrlDir, 'slow-started')), 'pre-shutdown process')
    await waitFor(() => isTaskActive(started.id), 'registered task driver')
    expect(abortAllActiveTasks(DAEMON_SHUTDOWN_ABORT_REASON)).toContain(started.id)

    const interrupted = await waitForStatus(h.db, started.id, 'interrupted')
    await waitFor(() => !isTaskActive(started.id), 'shutdown owner release')
    expect(interrupted.errorSummary).toBe(DAEMON_RESTART_ERROR_SUMMARY)
    const { nodeRuns, taskExecutionOwners, taskExecutionEffects } = tablesOf(h.db)
    const firstGeneration = await h.db
      .select()
      .from(nodeRuns)
      .where(eq(nodeRuns.taskId, started.id))
    expect(firstGeneration.filter((row) => row.nodeId === 'work')).toHaveLength(1)
    expect(firstGeneration.find((row) => row.nodeId === 'work')?.status).toBe('interrupted')

    const resumed = await createResumeEngine(h.db, {
      schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
        .schedulerDriver,
      awaitScheduler: true,
      runConfig: {
        ...runtimeDeps(h, h.doneMock),
        awaitScheduler: true,
      },
    }).resume(started.id)
    expect(resumed.status).toBe('done')
    const generations = (await readNodeRunFixtures(h.db, { taskId: started.id }))
      .filter((row) => row.nodeId === 'work')
      .sort((a, b) => a.retryIndex - b.retryIndex)
    expect(generations.map((row) => [row.retryIndex, row.status])).toEqual([
      [0, 'interrupted'],
      [1, 'done'],
    ])
    expect(spawnLog(h)).toBe('SF')
    expect(isTaskActive(started.id)).toBe(false)
    const owner = (
      await h.db
        .select({ epoch: taskExecutionOwners.epoch, state: taskExecutionOwners.state })
        .from(taskExecutionOwners)
        .where(eq(taskExecutionOwners.taskId, started.id))
    )[0]
    expect(owner).toEqual({ epoch: 2, state: 'released' })
    const processGenerations = (
      await h.db
        .select({
          kind: taskExecutionEffects.kind,
          state: taskExecutionEffects.state,
          operationGeneration: taskExecutionEffects.operationGeneration,
        })
        .from(taskExecutionEffects)
        .where(eq(taskExecutionEffects.taskId, started.id))
    )
      .filter((effect) => effect.kind === 'process')
      .sort((left, right) => left.operationGeneration - right.operationGeneration)
    expect(processGenerations).toEqual([
      { kind: 'process', state: 'succeeded', operationGeneration: 0 },
      { kind: 'process', state: 'succeeded', operationGeneration: 1 },
    ])
  }, 30_000)

  test('pre-materialized failure handoff wins over deferred repository preparation and preserves handed-off task identity', async () => {
    h = await buildHarness()
    const taskId = ulid()
    const sentinel = 'rfc294-pre-materialized-failure-sentinel'
    const materializedSpace: MaterializedSpace = {
      kind: 'single',
      spaceKind: 'remote',
      taskId,
      worktreePath: '',
      branch: '',
      baseCommit: null,
      earlyError: sentinel,
      resolvedSources: [],
      repos: [],
      nodePaths: [],
      cleanup: {
        taskId,
        ownedRoot: null,
        worktrees: [],
        state: 'owned',
        report: null,
      },
    }

    const result = await launchTestTask(
      {
        workflowId: h.workflowId,
        name: 'rfc294-materialized-handoff',
        inputs: {},
        repoUrl: 'https://example.invalid/must-not-be-resolved.git',
      },
      {
        humanGateOpen: composeHumanGateOpenParticipantFactory(),
        db: h.db,
        schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
          .schedulerDriver,
        appHome: h.appHome,
        launchProvenance: { kind: 'direct-json', initiator: 'manual' },
        deferRepoPreparation: true,
        materializedSpace,
        awaitScheduler: true,
      },
    )
    h.taskIds.add(result.id)

    expect(result.id).toBe(taskId)
    expect(result.status).toBe('failed')
    expect(result.errorMessage).toBe(sentinel)
    expect(result.errorSummary).toContain(sentinel)
    expect(materializedSpace.cleanup.state).toBe('committed')
    const { nodeRuns } = tablesOf(h.db)
    const rows = await h.db.select().from(nodeRuns).where(eq(nodeRuns.taskId, taskId))
    expect(rows).toHaveLength(0)
    expect(rows.some((row) => row.nodeId === '__repo_prep__')).toBe(false)
    expect(isTaskActive(taskId)).toBe(false)
  }, 30_000)
})
