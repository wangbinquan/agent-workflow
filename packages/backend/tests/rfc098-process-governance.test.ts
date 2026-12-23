import { composeTaskMemorySnapshotPort } from '@/modules/memory/composition'
// RFC-098 WP-8 — process-tree governance oracle (scheduler audit S-15).
//
// The cooperative mock-opencode dies on first SIGTERM, so it can never
// exercise the escalation machinery. These tests drive the ADVERSARIAL
// fixture (tests/fixtures/stubborn-opencode.ts: traps SIGTERM, setInterval
// keep-alive, spawns a SIGTERM-trapping grandchild that holds our stdout
// pipe, 60s absolute self-destruct) and lock in:
//
//   1. runner timeout path returns 'failed' within a bounded wall clock
//      (timeout + grace + margin) — no unbounded `await child.exited` — and
//      the group kill reaps BOTH the child and the grandchild (ESRCH).
//   2. runner abort path: same bounded reaping, status 'canceled'.
//   3. reapOrphanRuns group-kills a still-alive orphan (TERM→KILL) before
//      flipping the row to interrupted; rows outside the 48h startedAt
//      window are left alive (PID-reuse noise gate).
//   4. resumeTask kill-then-proceed: a failed row whose recorded child is
//      still alive gets its process tree killed before the rollback runs.
//
// 对抗检视修订 #4: every spawned pid is recorded and afterEach best-effort
// SIGKILLs the whole group so a red assertion can't leak process trees.

import {
  nodeRunFixture,
  readTaskFixtures,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { afterEach, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ulid } from 'ulid'

import type { Agent } from '@agent-workflow/shared'

import { createInMemoryDb } from './helpers/sqliteDatabase'
import type { DbClient } from '../src/platform/persistence/sqlite/databaseClient'
import { reapOrphanRuns } from '../src/modules/task-execution/infrastructure/local/orphanRunReap'
import { runNode } from './helpers/runner'
import { createResumeEngine } from './helpers/resumeEngine'
import { isProcessAlive, STALE_RUN_PID_MAX_AGE_MS } from '../src/platform/execution/local/process'
import { createTaskExecutionTestTopology } from './helpers/taskExecutionTestTopology'
import { taskRecoveryOperations } from './helpers/taskRecoveryOperations'

const STUBBORN = resolve(import.meta.dir, 'fixtures', 'stubborn-opencode.ts')

// RFC-280 T4 (2026-08-11): TIMEOUT_MS 500 → 1500. The node timeout doubles as
// the window in which the stubborn fixture must fork its grandchild AND write
// the pid file BEFORE the TERM→KILL chain fires; on a fully-loaded 4-shard
// gate (which now also spawns real bun children for the unified-executor
// suites) the double process startup reproducibly overran 500ms, failing the
// `waitForFile(pidFile)` step — the grandchild never existed to be
// group-killed. 1.5s keeps the intent (bounded wall clock, group kill reaches
// the grandchild) while giving startup room under load; the per-test 30s cap
// still bounds the whole case.
const TIMEOUT_MS = 1_500
const GRACE_MS = 700
const MARGIN_MS = 5_000

// ---------------------------------------------------------------------------
// pid bookkeeping (修订 #4): kill every recorded group on the way out.
// ---------------------------------------------------------------------------

const trackedPids: number[] = []

function track(pid: number | null | undefined): void {
  if (typeof pid === 'number' && pid > 0) trackedPids.push(pid)
}

afterEach(() => {
  for (const pid of trackedPids) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // group already gone / not a leader
    }
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  trackedPids.length = 0
})

function pidAlive(pid: number): boolean {
  return isProcessAlive(pid)
}

async function waitDead(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true
    await Bun.sleep(50)
  }
  return !pidAlive(pid)
}

/**
 * 等到 pid 文件**有可解析的内容**，而不只是「存在」。
 *
 * 「存在」不是就绪信号：`writeFileSync` 先把目标截成 0 字节再写内容，读者可能落进那个零长度
 * 窗口，`readGrandchildPid` 于是解出 NaN。macOS CI 分片实撞过（`c458572e5` 的 shard 1/6）。
 * 产出侧已经改成「写临时文件再 rename」的原子落盘；这里同批收紧就绪判据，让这条链两头都不
 * 依赖时序——将来任何人把产出侧改回非原子写，这里也不会变成随机红。
 */
async function waitForFile(path: string, timeoutMs = 5_000): Promise<boolean> {
  const readable = (): boolean => {
    if (!existsSync(path)) return false
    const pid = Number.parseInt(readFileSync(path, 'utf8').trim(), 10)
    return Number.isInteger(pid) && pid > 0
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (readable()) return true
    await Bun.sleep(25)
  }
  return readable()
}

function readGrandchildPid(pidFile: string): number {
  const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
  expect(Number.isInteger(pid) && pid > 0).toBe(true)
  track(pid)
  return pid
}

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

interface Harness {
  db: DbClient
  appHome: string
  worktreePath: string
  taskId: string
  pidFile: string
  cleanup: () => void
}

async function buildHarness(taskStatus: 'running' | 'failed' = 'running'): Promise<Harness> {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-rfc098-wp8-'))
  const worktreePath = join(appHome, 'worktree-fake')
  mkdirSync(worktreePath, { recursive: true })
  const db = createInMemoryDb()
  const workflowId = ulid()
  const taskId = ulid()
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    definition: JSON.stringify({ $schema_version: 2, inputs: [], nodes: [], edges: [] }),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  await taskFixture(db, {
    name: 'fixture-task',
    id: taskId,
    workflowId,
    workflowSnapshot: JSON.stringify({ $schema_version: 2, inputs: [], nodes: [], edges: [] }),
    repoPath: '/tmp/repo',
    worktreePath,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: taskStatus,
    inputs: '{}',
    startedAt: Date.now(),
    finishedAt: taskStatus === 'failed' ? Date.now() : null,
    errorSummary: taskStatus === 'failed' ? 'boom' : null,
  })
  return {
    db,
    appHome,
    worktreePath,
    taskId,
    pidFile: join(appHome, 'grandchild.pid'),
    cleanup: () => rmSync(appHome, { recursive: true, force: true }),
  }
}

async function insertRun(
  db: DbClient,
  taskId: string,
  opts: { status?: 'pending' | 'running' | 'failed'; pid?: number; startedAt?: number } = {},
): Promise<string> {
  const id = ulid()
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId: 'node1',
    status: opts.status ?? 'pending',
    retryIndex: 0,
    iteration: 0,
    ...(opts.pid !== undefined ? { pid: opts.pid } : {}),
    startedAt: opts.startedAt ?? Date.now(),
  })
  return id
}

function makeAgent(): Agent {
  return {
    id: ulid(),
    name: 'test-agent',
    description: 'an agent',
    outputs: ['summary'],
    syncOutputsOnIterate: true,
    permission: {},
    skills: [],
    dependsOn: [],
    mcp: [],
    plugins: [],
    frontmatterExtra: {},
    bodyMd: 'You are a test agent.',
    schemaVersion: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
}

function withEnv<T>(env: Record<string, string>, body: () => Promise<T>): Promise<T> {
  const prev: Record<string, string | undefined> = {}
  for (const k of Object.keys(env)) {
    prev[k] = process.env[k]
    process.env[k] = env[k]
  }
  return body().finally(() => {
    for (const k of Object.keys(env)) {
      const p = prev[k]
      if (p === undefined) delete process.env[k]
      else process.env[k] = p
    }
  })
}

function spawnStubborn(pidFile: string): Bun.Subprocess {
  const child = Bun.spawn({
    cmd: ['bun', 'run', STUBBORN, 'run', 'prompt', '--agent', 'x', '--format', 'json'],
    env: { ...process.env, STUBBORN_OPENCODE_GRANDCHILD_PID_FILE: pidFile },
    stdout: 'ignore',
    stderr: 'ignore',
    stdin: 'ignore',
    detached: true,
  })
  track(child.pid)
  return child
}

// ---------------------------------------------------------------------------
// 1+2. runner escalation paths
// ---------------------------------------------------------------------------

describe('RFC-098 WP-8 — runner escalation against a stubborn child', () => {
  let h: Harness
  afterEach(() => h?.cleanup())

  test('timeout: failed within (timeout+grace+margin); child AND grandchild group-killed', async () => {
    h = await buildHarness()
    const nodeRunId = await insertRun(h.db, h.taskId)
    const t0 = Date.now()
    const result = await withEnv({ STUBBORN_OPENCODE_GRANDCHILD_PID_FILE: h.pidFile }, () =>
      runNode({
        memorySnapshots: composeTaskMemorySnapshotPort(),
        taskId: h.taskId,
        nodeRunId,
        nodeId: 'node1',
        agent: makeAgent(),
        inputs: {},
        worktreePath: h.worktreePath,
        templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
        skills: [],
        appHome: h.appHome,
        binaryOverride: ['bun', 'run', STUBBORN],
        db: h.db,
        timeoutMs: TIMEOUT_MS,
        killEscalationGraceMs: GRACE_MS,
      }),
    )
    const elapsed = Date.now() - t0

    // Bounded wall clock — the unbounded `await child.exited` is gone.
    expect(elapsed).toBeLessThan(TIMEOUT_MS + GRACE_MS + MARGIN_MS)
    // The child DID die (SIGKILL escalation) so this is a plain node-timeout
    // failure, not child-unkillable.
    expect(result.status).toBe('failed')
    expect(result.errorMessage).toContain('node-timeout')

    // Child pid was persisted by the runner; group kill reaped it.
    const row = (await readNodeRunFixtures(h.db, { id: nodeRunId }))[0]!
    expect(typeof row.pid).toBe('number')
    track(row.pid)
    expect(await waitDead(row.pid as number)).toBe(true)

    // Grandchild died WITH the group — the single-pid SIGTERM of old could
    // never reach it.
    expect(await waitForFile(h.pidFile)).toBe(true)
    const grandchildPid = readGrandchildPid(h.pidFile)
    expect(await waitDead(grandchildPid)).toBe(true)
  }, 30_000)

  test('abort: canceled within bounds; group dead', async () => {
    h = await buildHarness()
    const nodeRunId = await insertRun(h.db, h.taskId)
    const controller = new AbortController()
    const runPromise = withEnv({ STUBBORN_OPENCODE_GRANDCHILD_PID_FILE: h.pidFile }, () =>
      runNode({
        memorySnapshots: composeTaskMemorySnapshotPort(),
        taskId: h.taskId,
        nodeRunId,
        nodeId: 'node1',
        agent: makeAgent(),
        inputs: {},
        worktreePath: h.worktreePath,
        templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
        skills: [],
        appHome: h.appHome,
        binaryOverride: ['bun', 'run', STUBBORN],
        db: h.db,
        signal: controller.signal,
        killEscalationGraceMs: GRACE_MS,
      }),
    )
    // Under full-suite load, a fixed 150ms timer can fire before the stubborn
    // fixture has spawned its grandchild. Wait for the behavior under test to
    // be ready, then measure the cancellation path itself.
    const ready = await waitForFile(h.pidFile)
    const abortAt = Date.now()
    controller.abort()
    const result = await runPromise
    const elapsed = Date.now() - abortAt

    expect(ready).toBe(true)
    expect(elapsed).toBeLessThan(GRACE_MS + MARGIN_MS)
    expect(result.status).toBe('canceled')
    expect(result.errorMessage).toContain('aborted')

    const row = (await readNodeRunFixtures(h.db, { id: nodeRunId }))[0]!
    track(row.pid)
    expect(await waitDead(row.pid as number)).toBe(true)
    const grandchildPid = readGrandchildPid(h.pidFile)
    expect(await waitDead(grandchildPid)).toBe(true)
  }, 30_000)
})

// ---------------------------------------------------------------------------
// 3. orphan reaping
// ---------------------------------------------------------------------------

describe('RFC-098 WP-8 — reapOrphanRuns kills live orphans before flipping', () => {
  let h: Harness
  afterEach(() => h?.cleanup())

  test('live orphan within the window: TERM→KILL group kill, then interrupted', async () => {
    h = await buildHarness()
    const child = spawnStubborn(h.pidFile)
    expect(await waitForFile(h.pidFile)).toBe(true)
    const grandchildPid = readGrandchildPid(h.pidFile)
    const runId = await insertRun(h.db, h.taskId, {
      status: 'running',
      pid: child.pid,
      startedAt: Date.now(),
    })

    const r = await reapOrphanRuns(taskRecoveryOperations(h.db))
    expect(r).toEqual({ tasks: 1, runs: 1 })

    // The stubborn child trapped SIGTERM — only the KILL escalation (and the
    // group signal, for the grandchild) explains both pids dying.
    expect(await waitDead(child.pid)).toBe(true)
    expect(await waitDead(grandchildPid)).toBe(true)

    const { nodeRuns } = tablesOf(h.db)
    const row = (await h.db.select().from(nodeRuns).where(eq(nodeRuns.id, runId)))[0]!
    expect(row.status).toBe('interrupted')
    const t = (await readTaskFixtures(h.db, { id: h.taskId }))[0]!
    expect(t.status).toBe('interrupted')
  }, 30_000)

  test('startedAt outside the 48h window: pid left alone (PID-reuse gate), row still flipped', async () => {
    h = await buildHarness()
    const child = spawnStubborn(h.pidFile)
    expect(await waitForFile(h.pidFile)).toBe(true)
    const runId = await insertRun(h.db, h.taskId, {
      status: 'running',
      pid: child.pid,
      startedAt: Date.now() - STALE_RUN_PID_MAX_AGE_MS - 60_000,
    })

    const r = await reapOrphanRuns(taskRecoveryOperations(h.db))
    expect(r).toEqual({ tasks: 1, runs: 1 })

    // Window gate refused the kill — the process is presumed PID-reuse.
    expect(pidAlive(child.pid)).toBe(true)
    const { nodeRuns } = tablesOf(h.db)
    const row = (await h.db.select().from(nodeRuns).where(eq(nodeRuns.id, runId)))[0]!
    expect(row.status).toBe('interrupted')
  }, 30_000)
})

// ---------------------------------------------------------------------------
// 4. resumeTask kill-then-proceed
// ---------------------------------------------------------------------------

describe('RFC-098 WP-8 — resumeTask kills the target row’s live child before rollback', () => {
  let h: Harness
  afterEach(() => h?.cleanup())

  test('failed row with a live pid: process tree dead by the time resumeTask returns', async () => {
    h = await buildHarness('failed')
    const child = spawnStubborn(h.pidFile)
    expect(await waitForFile(h.pidFile)).toBe(true)
    const grandchildPid = readGrandchildPid(h.pidFile)
    await insertRun(h.db, h.taskId, {
      status: 'failed',
      pid: child.pid,
      startedAt: Date.now(),
    })

    const after = await createResumeEngine(h.db, {
      appHome: h.appHome,
      schedulerDriver: createTaskExecutionTestTopology({ db: h.db, driver: 'real' })
        .schedulerDriver,
      runConfig: {
        binaryOverride: ['/usr/bin/env', 'true'],
      },
    }).resume(h.taskId)
    expect(after.status).toBe('pending')

    // Kill-then-proceed ran synchronously before the rollback: both pids gone.
    expect(await waitDead(child.pid)).toBe(true)
    expect(await waitDead(grandchildPid)).toBe(true)
  }, 30_000)
})
