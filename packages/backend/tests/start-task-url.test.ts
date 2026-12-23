import { composeHumanGateOpenParticipantFactory } from '@/modules/collaboration/composition'
// RFC-395 II-pre：改接生产启动 / 读取路径，保留原断言意图。
// RFC-024 T4 — locks the URL-mode branch of launchTestTask:
//   1. Cold path: clones the URL into the cache, materializes a worktree
//      under appHome/worktrees/, persists tasks.repoUrl, does NOT touch
//      recent_repos.
//   2. Warm path: same URL on a second launch reuses the cache (single row
//      in cached_repos).
//   3. ref-not-found rewrap: a missing ref produces ValidationError
//      `repo-ref-not-found` whose details carry availableRefs[] + redacted URL.

import { tablesOf } from '@/platform/persistence/sessionTables'
import { queryRows } from '@/platform/persistence/queryHelpers'
import { beforeAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { startGitHttpRemote, remoteUrlFor } from './helpers/gitHttpRemote'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_PROTOCOL_RETRY_BUDGET } from '@agent-workflow/shared'
import { createInMemoryDb } from './helpers/sqliteDatabase'
import { seedTestDefaultOpencodeRuntime } from './helpers/executionRuntimeFixture'
import { makeVersionedStubOpencode } from './fixtures/versionedStubOpencode'
import { abortAllActiveTasks, isTaskActive } from './helpers/taskDriverRegistry'
import { launchTestTask as launchTestTaskBase } from './helpers/productionTaskLaunch'
import { nonInteractiveGitEnv } from '../src/platform/execution/local/gitProcess'
import { repoSlug } from '../src/modules/source-control/infrastructure/local/gitRepository'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import { createAgent, createWorkflow } from './helpers/model/resourceWrites'

const GIT_TIMEOUT_MS = 10_000
const NODE_TIMEOUT_MS = 10_000
const FLOW_TIMEOUT_MS = 20_000
const ACTIVE_TASK_SETTLE_TIMEOUT_MS = 5_000

let cleanupDir: string | undefined
let watchdog: ReturnType<typeof setTimeout> | undefined

beforeEach(() => {
  cleanupDir = undefined
  watchdog = setTimeout(() => abortAllActiveTasks('test-timeout'), FLOW_TIMEOUT_MS)
})

afterEach(async () => {
  if (watchdog !== undefined) clearTimeout(watchdog)
  try {
    await abortActiveTasksAndWait('test-cleanup')
  } finally {
    if (cleanupDir !== undefined) rmSync(cleanupDir, { recursive: true, force: true })
  }
})

async function abortActiveTasksAndWait(reason: string): Promise<void> {
  const taskIds = abortAllActiveTasks(reason)
  const deadline = Date.now() + ACTIVE_TASK_SETTLE_TIMEOUT_MS
  while (taskIds.some((taskId) => isTaskActive(taskId)) && Date.now() < deadline) {
    await Bun.sleep(20)
  }
  const stuck = taskIds.filter((taskId) => isTaskActive(taskId))
  if (stuck.length > 0) throw new Error(`active test tasks failed to settle: ${stuck.join(', ')}`)
}

function git(...args: string[]): void {
  execFileSync('git', args, {
    stdio: 'ignore',
    timeout: GIT_TIMEOUT_MS,
    env: nonInteractiveGitEnv(),
  })
}

function launchTestTask(
  input: Parameters<typeof launchTestTaskBase>[0],
  deps: Parameters<typeof launchTestTaskBase>[1],
) {
  return launchTestTaskBase(input, {
    launchProvenance: { kind: 'direct-json', initiator: 'manual' },
    ...deps,
    defaultPerNodeTimeoutMs: NODE_TIMEOUT_MS,
    defaultNodeRetries: DEFAULT_PROTOCOL_RETRY_BUDGET,
  })
}

// RFC-254 T32: shared command-array stub (see fixtures/versionedStubOpencode.ts
// for why the bash fake binary had to go — Windows EFTYPE).
function makeStubOpencode(dir: string): string[] {
  return makeVersionedStubOpencode(dir, { v1: 'hello', port: 'out' })
}

async function setup() {
  const tmp = mkdtempSync(join(tmpdir(), 'aw-start-url-'))
  cleanupDir = tmp
  const appHome = join(tmp, 'home')
  mkdirSync(appHome, { recursive: true })
  const db = createInMemoryDb()
  await seedTestDefaultOpencodeRuntime(db)

  // Build a fixture bare repo we can clone via file://.
  const working = join(tmp, 'src')
  mkdirSync(working, { recursive: true })
  git('init', '-b', 'main', working)
  git('-C', working, 'config', 'user.email', 't@t.test')
  git('-C', working, 'config', 'user.name', 't')
  writeFileSync(join(working, 'README.md'), '# repo\n')
  git('-C', working, 'add', '.')
  git('-C', working, '-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'init')
  const bare = join(tmp, 'remote.git')
  git('clone', '--bare', working, bare)
  const remoteUrl = remoteUrlFor(bare)

  const stubOpencode = makeStubOpencode(tmp)

  const echoer = await createAgent(db, {
    name: 'echoer',
    description: '',
    outputs: ['out'],
    outputKinds: { out: 'string' },
    syncOutputsOnIterate: true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    frontmatterExtra: {},
    bodyMd: '',
  })

  const wf = await createWorkflow(db, {
    name: 'trivial',
    description: '',
    definition: {
      $schema_version: 2,
      inputs: [{ kind: 'text', key: 'topic', label: 'topic' }],
      nodes: [
        { id: 'in_1', kind: 'input', inputKey: 'topic' },
        {
          id: 'echoer',
          kind: 'agent-single',
          agentId: echoer.id,
          agentName: 'echoer',
          promptTemplate: '{{topic}}',
        },
      ],
      edges: [
        {
          id: 'e1',
          source: { nodeId: 'in_1', portName: 'topic' },
          target: { nodeId: 'echoer', portName: 'topic' },
        },
      ],
    },
  })

  return { tmp, appHome, db, stubOpencode, wf, remoteUrl }
}

beforeAll(async () => {
  await startGitHttpRemote()
})

describe('launchTestTask URL mode (RFC-024)', () => {
  test(
    'cold launch clones URL, persists repoUrl, does not write recent_repos',
    async () => {
      const { appHome, db, stubOpencode, wf, remoteUrl } = await setup()
      const task = await launchTestTask(
        {
          workflowId: wf.id,
          name: 'fixture-task',
          repoUrl: remoteUrl,
          inputs: { topic: 'orders' },
        },
        {
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          db,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          appHome,
          binaryOverride: stubOpencode,
          awaitScheduler: true,
        },
      )
      expect(task.repoUrl).toBe(remoteUrl)
      expect(task.repoPath.startsWith(join(appHome, 'repos'))).toBe(true)
      // The worktree was created from the cache. One repository keeps the `{repoSlug}/{taskId}` place (RFC-066); only the
      // members of a repository group are placed by their mount paths.
      expect(task.worktreePath).toBe(join(appHome, 'worktrees', repoSlug(task.repoPath), task.id))
      const { cachedRepos } = tablesOf(db)
      // cached_repos got exactly one row (recent_repos retired by RFC-165).
      expect(queryRows(db.select().from(cachedRepos)).length).toBe(1)
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  // RFC-175 §2c: the immediate-submit workflow-version OCC guard for relaunch.
  test(
    'expectedWorkflowVersion mismatch → 409 before any materialization',
    async () => {
      const { appHome, db, wf, remoteUrl } = await setup()
      // Fires right after getWorkflow (pre-materialize / pre-input-validation), so
      // a relaunch that normalized inputs against version N cannot silently store
      // them into a concurrently-PUT N+1 snapshot. No repo/scheduler is reached.
      await expect(
        launchTestTask(
          {
            workflowId: wf.id,
            name: 'stale-relaunch',
            repoUrl: remoteUrl,
            inputs: { topic: 'x' },
            expectedWorkflowVersion: wf.version + 999,
          },
          {
            humanGateOpen: composeHumanGateOpenParticipantFactory(),
            db,
            schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' })
              .schedulerDriver,
            appHome,
          },
        ),
      ).rejects.toMatchObject({ code: 'workflow-version-mismatch' })
      const { cachedRepos } = tablesOf(db)
      // No task row, no cached clone (guard short-circuited before repo work).
      expect((await db.select().from(cachedRepos)).length).toBe(0)
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  test(
    'warm launch (second task same URL) reuses cache',
    async () => {
      const { appHome, db, stubOpencode, wf, remoteUrl } = await setup()
      const t1 = await launchTestTask(
        { workflowId: wf.id, name: 'fixture-task', repoUrl: remoteUrl, inputs: { topic: 'a' } },
        {
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          db,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          appHome,
          binaryOverride: stubOpencode,
          awaitScheduler: true,
        },
      )
      const t2 = await launchTestTask(
        { workflowId: wf.id, name: 'fixture-task', repoUrl: remoteUrl, inputs: { topic: 'b' } },
        {
          humanGateOpen: composeHumanGateOpenParticipantFactory(),
          db,
          schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' }).schedulerDriver,
          appHome,
          binaryOverride: stubOpencode,
          awaitScheduler: true,
        },
      )
      expect(t1.repoPath).toBe(t2.repoPath)
      const { cachedRepos } = tablesOf(db)
      expect(queryRows(db.select().from(cachedRepos)).length).toBe(1)
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )

  test(
    'unknown ref → ValidationError repo-ref-not-found with available refs',
    async () => {
      const { appHome, db, stubOpencode, wf, remoteUrl } = await setup()
      let err: unknown
      try {
        await launchTestTask(
          {
            workflowId: wf.id,
            name: 'fixture-task',
            repoUrl: remoteUrl,
            ref: 'this-ref-does-not-exist',
            inputs: { topic: 'orders' },
          },
          {
            humanGateOpen: composeHumanGateOpenParticipantFactory(),
            db,
            schedulerDriver: createTaskExecutionTestTopology({ db, driver: 'real' })
              .schedulerDriver,
            appHome,
            binaryOverride: stubOpencode,
            awaitScheduler: true,
          },
        )
      } catch (e) {
        err = e
      }
      // @ts-expect-error runtime probe
      expect(err?.code).toBe('repo-ref-not-found')
      // @ts-expect-error runtime probe
      const details = err?.details as { availableRefs?: string[]; url?: string; ref?: string }
      expect(Array.isArray(details?.availableRefs)).toBe(true)
      expect((details?.availableRefs ?? []).includes('main')).toBe(true)
      expect(details?.ref).toBe('this-ref-does-not-exist')
    },
    FLOW_TIMEOUT_MS + ACTIVE_TASK_SETTLE_TIMEOUT_MS + 5_000,
  )
})
