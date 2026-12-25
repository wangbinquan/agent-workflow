import { composeTaskMemorySnapshotPort } from '@/modules/memory/composition'
// Integration tests for the opencode runner (P-1-13b).
//
// Strategy: opencode is replaced with a Bun-script mock fixture that the
// runner spawns instead of the real binary. The mock validates that the
// runner set OPENCODE_CONFIG_DIR / OPENCODE_CONFIG_CONTENT correctly, then
// emits configurable JSON events + envelope. The DB is in-memory.

import {
  nodeRunFixture,
  patchNodeRunFixture,
  readNodeRunOutputFixtures,
  taskFixture,
  workflowFixture,
  readNodeRunFixtures,
} from './helpers/model'
import { tablesOf } from '@/platform/persistence/sessionTables'
import { first, rawExec } from '@/platform/persistence/queryHelpers'
import {
  DAEMON_SHUTDOWN_ABORT_REASON,
  PROVIDER_SESSION_CLOSE_ABORT_REASON,
  PROVIDER_SESSION_PAUSE_ABORT_REASON,
  type Agent,
} from '@agent-workflow/shared'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { eq, sql } from 'drizzle-orm'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ulid } from 'ulid'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import { runNode } from './helpers/runner'
import type { Logger } from '../src/platform/logging/logger'
import { composeRunObservationCalls } from '../src/modules/run-observability/composition/runObservation'
import { NO_PROCESS_FACT_CHANGES } from '@/platform/contracts/processFactChanges'
import type { CallObservations } from '../src/modules/run-observability/public/participants'
import { withScopedEnv as withEnv } from './helpers/scopedEnv'

const MOCK_OPENCODE = resolve(import.meta.dir, 'fixtures', 'mock-opencode.ts')

interface Harness {
  db: PersistenceDb
  appHome: string
  worktreePath: string
  taskId: string
  workflowId: string
  cleanup: () => void
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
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
    ...overrides,
  }
}

async function buildHarness(db: PersistenceDb): Promise<Harness> {
  const appHome = mkdtempSync(join(tmpdir(), 'aw-runner-'))
  const worktreePath = join(appHome, 'worktree-fake')
  mkdirSync(worktreePath, { recursive: true })
  const workflowId = ulid()
  const taskId = ulid()
  // Seed workflow + task so the FK from node_runs.task_id stays satisfied.
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    definition: JSON.stringify({ $schema_version: 1, inputs: [], nodes: [], edges: [] }),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  })
  await taskFixture(db, {
    name: 'fixture-task',

    id: taskId,
    workflowId,
    workflowSnapshot: '{}',
    repoPath: '/tmp/repo',
    worktreePath,
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: 'running',
    inputs: '{}',
    startedAt: Date.now(),
  })
  return {
    db,
    appHome,
    worktreePath,
    taskId,
    workflowId,
    cleanup: () => rmSync(appHome, { recursive: true, force: true }),
  }
}

async function insertNodeRun(db: PersistenceDb, taskId: string, nodeId = 'node1'): Promise<string> {
  const id = ulid()
  await nodeRunFixture(db, {
    id,
    taskId,
    nodeId,
    status: 'pending',
  })
  return id
}

// We pass mock env vars through to the spawned bun subprocess. The runner
// inherits process.env; we set/unset them in test scope before/after each call.

function proxyDbInsert(db: PersistenceDb, intercept: (table: unknown) => void): PersistenceDb {
  return new Proxy(db, {
    get(target, property) {
      if (property === 'insert') {
        return (table: unknown) => {
          intercept(table)
          return (target.insert as unknown as (value: unknown) => unknown)(table)
        }
      }
      const value = Reflect.get(target, property, target) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as PersistenceDb
}

/**
 * RFC-359 W4-D24 —— 统一事务原语用 `BEGIN IMMEDIATE`（`db.run`），不是 drizzle 的 `db.transaction`。
 * 想数「整笔事务被重试了几次」，插桩点就得跟着挪到真正的事务起点上。
 */
function proxyDbBeginImmediate(db: PersistenceDb, intercept: () => void): PersistenceDb {
  return new Proxy(db, {
    get(target, property) {
      if (property === 'run') {
        return (...args: unknown[]) => {
          const [query] = args as [{ readonly queryChunks?: unknown } | undefined]
          if (JSON.stringify(query ?? '').includes('BEGIN IMMEDIATE')) intercept()
          return (Reflect.get(target, 'run') as (...values: unknown[]) => unknown).apply(
            target,
            args,
          )
        }
      }
      const value = Reflect.get(target, property, target) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as PersistenceDb
}

function captureWarnings(): { log: Logger; warnings: Array<Record<string, unknown>> } {
  const warnings: Array<Record<string, unknown>> = []
  const log: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: (message, fields) => warnings.push({ message, ...(fields ?? {}) }),
    error: () => undefined,
    child: () => log,
  }
  return { log, warnings }
}

describeEachProvider('runNode', (harness) => {
  let h: Harness
  beforeEach(async () => {
    h = await buildHarness(harness.db)
  })
  afterEach(() => h.cleanup())

  // RFC-371 v2 §4: every runtime process is recorded as its own call before it
  // is spawned; a node run that dispatches twice records two calls.
  test('records each process as a call before spawning and ends it with the node status', async () => {
    const agent = makeAgent()
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    const calls = composeRunObservationCalls(h.db, Date.now, NO_PROCESS_FACT_CHANGES)
    const accepted: string[] = []
    const observationInvocations: CallObservations = {
      async accept(call) {
        await calls.accept(call)
        const { observationCalls } = tablesOf(h.db)
        // Persisted (running) before the child exists.
        expect(
          await first(h.db.select().from(observationCalls).where(eq(observationCalls.id, call.id))),
        ).toMatchObject({ status: 'running', usageState: 'pending' })
        accepted.push(call.id)
      },
      usage: (id, usage) => calls.usage(id, usage),
      finish: (id, outcome) => calls.finish(id, outcome),
    }
    const invoke = () =>
      runNode({
        memorySnapshots: composeTaskMemorySnapshotPort(),
        taskId: h.taskId,
        nodeRunId,
        nodeId: 'node1',
        agent,
        inputs: {},
        worktreePath: h.worktreePath,
        skills: [],
        appHome: h.appHome,
        db: h.db,
        templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
        binaryOverride: ['bun', 'run', MOCK_OPENCODE],
        observationInvocations,
        runtimeObservationIdentity: {
          registrationId: 'frozen-runtime',
          configurationRevision: 7,
          acceptedName: 'frozen-profile',
        },
        observationSystemKind: 'commit-push',
      })
    await withEnv({ MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'accepted' }) }, async () => {
      expect((await invoke()).status).toBe('done')
      await patchNodeRunFixture(h.db, { id: nodeRunId }, { status: 'pending' })
      expect((await invoke()).status).toBe('done')
    })
    expect(accepted).toHaveLength(2)
    expect(new Set(accepted).size).toBe(2)
    for (const id of accepted) {
      const { observationCalls } = tablesOf(h.db)
      const row = await first(
        h.db.select().from(observationCalls).where(eq(observationCalls.id, id)),
      )
      expect(row).toMatchObject({
        purpose: 'system',
        systemKind: 'commit-push',
        taskId: h.taskId,
        nodeRunId,
        agentId: agent.id,
        agentName: agent.name,
        runtimeId: 'frozen-runtime',
        runtimeName: 'frozen-profile',
        protocol: 'opencode',
        status: 'done',
      })
      expect(row!.endedAt).not.toBeNull()
    }
  })

  test('acceptance failure prevents the child from starting', async () => {
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    const marker = join(h.appHome, 'must-not-spawn.jsonl')
    const finished: string[] = []
    const result = await withEnv({ MOCK_OPENCODE_CAPTURE_ENV_TO: marker }, () =>
      runNode({
        memorySnapshots: composeTaskMemorySnapshotPort(),
        taskId: h.taskId,
        nodeRunId,
        nodeId: 'node1',
        agent: makeAgent(),
        inputs: {},
        worktreePath: h.worktreePath,
        skills: [],
        appHome: h.appHome,
        db: h.db,
        templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
        binaryOverride: ['bun', 'run', MOCK_OPENCODE],
        observationInvocations: {
          accept: async () => {
            throw new Error('observation-unavailable')
          },
          usage: async () => {},
          finish: async (id) => {
            finished.push(id)
          },
        },
      }),
    )
    expect(result.status).toBe('failed')
    expect(existsSync(marker)).toBe(false)
    expect(finished).toEqual([])
    expect((await readNodeRunFixtures(h.db, { id: nodeRunId }))[0]?.pid).toBeNull()
  })

  // RFC-371 v2 §4: the stream meter de-duplicates steps by id; the final write
  // replaces the snapshot in place (no ledger, no background projection).
  test('records metered usage in place and ends the call', async () => {
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    const step = (id: string) => ({
      type: 'step_finish',
      sessionID: 'usage-native',
      part: {
        id,
        tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 20, write: 3 } },
      },
    })
    const result = await withEnv(
      {
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'observed' }),
        MOCK_OPENCODE_EVENTS: JSON.stringify([step('a'), step('a'), step('b')]),
        // No native store for this fixture: the stream snapshot is final.
        OPENCODE_DB: ':memory:',
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent: makeAgent(),
          inputs: {},
          worktreePath: h.worktreePath,
          skills: [],
          appHome: h.appHome,
          db: h.db,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          observationInvocations: composeRunObservationCalls(
            h.db,
            Date.now,
            NO_PROCESS_FACT_CHANGES,
          ),
        }),
    )
    expect(result.status).toBe('done')
    const { observationCalls, observationCallModels } = tablesOf(h.db)
    const row = await first(
      h.db.select().from(observationCalls).where(eq(observationCalls.nodeRunId, nodeRunId)),
    )
    expect(row).toMatchObject({
      purpose: 'task',
      status: 'done',
      usageState: 'complete',
      inputTokens: 200,
      cacheReadTokens: 40,
      cacheWriteTokens: 6,
      outputTokens: 30,
      reasoningTokens: 10,
      costState: 'unpriced',
    })
    const models = await h.db
      .select()
      .from(observationCallModels)
      .where(eq(observationCallModels.callId, row!.id))
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({ model: '', inputTokens: 200, costNano: null })
  })

  // P-4-05 / RFC-735: the pump adds up what each event carries; the resource limits and the task page read these columns.
  test('the token totals of a run are the sum over its events', async () => {
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    const result = await withEnv(
      {
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'counted' }),
        MOCK_OPENCODE_EVENTS: JSON.stringify([
          { type: 'step_finish', tokens: { input: 10, output: 5, cache: { read: 3, write: 2 } } },
          { type: 'text', text: 'no tokens here' },
          { type: 'step_finish', tokens: { input: 7, output: 3, cache: { read: 40, write: 1 } } },
        ]),
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent: makeAgent(),
          inputs: {},
          worktreePath: h.worktreePath,
          skills: [],
          appHome: h.appHome,
          db: h.db,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
        }),
    )
    expect(result.status).toBe('done')
    expect(result.tokenUsage).toEqual({
      input: 17,
      output: 8,
      cacheCreate: 3,
      cacheRead: 43,
      total: 71,
    })
    expect((await readNodeRunFixtures(h.db, { id: nodeRunId }))[0]).toMatchObject({
      tokInput: 17,
      tokOutput: 8,
      tokCacheCreate: 3,
      tokCacheRead: 43,
      tokTotal: 71,
    })
  })

  test('happy path: parses envelope, persists outputs, status=done', async () => {
    const agent = makeAgent({ outputs: ['summary', 'findings'] })
    const nodeRunId = await insertNodeRun(h.db, h.taskId)

    const result = await withEnv(
      {
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'all good', findings: 'none' }),
        MOCK_OPENCODE_EVENTS: JSON.stringify([
          { type: 'step_start' },
          { type: 'text', text: 'hi' },
        ]),
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: {
            repoPath: '/tmp/repo',
            baseBranch: 'main',
            taskId: h.taskId,
          },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
        }),
    )

    expect(result.status).toBe('done')
    expect(result.exitCode).toBe(0)
    expect(result.outputs.summary).toBe('all good')
    expect(result.outputs.findings).toBe('none')
    expect(result.prompt).toContain('<workflow-output>')

    const { nodeRunEvents } = tablesOf(h.db)
    // DB side-effects
    const rows = await readNodeRunFixtures(h.db, { id: nodeRunId })
    const row = rows[0]
    expect(row?.status).toBe('done')
    expect(row?.exitCode).toBe(0)
    expect(row?.promptText).toBe(result.prompt)
    expect(typeof row?.startedAt).toBe('number')
    expect(typeof row?.finishedAt).toBe('number')

    const outputRows = await readNodeRunOutputFixtures(h.db, { nodeRunId })
    expect(outputRows.length).toBe(2)
    expect(outputRows.find((r) => r.portName === 'summary')?.content).toBe('all good')

    const eventRows = await h.db
      .select()
      .from(nodeRunEvents)
      .where(eq(nodeRunEvents.nodeRunId, nodeRunId))
    // 2 explicit events + the synthetic text event that carries the envelope.
    expect(eventRows.length).toBe(3)
    expect(eventRows.find((e) => e.kind === 'step_start')).toBeTruthy()
    expect(eventRows.filter((e) => e.kind === 'text').length).toBe(2)

    // Run dir cleaned up
    expect(existsSync(join(h.appHome, 'runs', h.taskId, nodeRunId))).toBe(false)
  })

  test('registered handlers normalize persisted and returned content (signal body is discarded)', async () => {
    const agent = makeAgent({
      outputs: ['done_signal'],
      outputKinds: { done_signal: 'signal' },
    })
    const nodeRunId = await insertNodeRun(h.db, h.taskId)

    const result = await withEnv(
      { MOCK_OPENCODE_OUTPUTS: JSON.stringify({ done_signal: 'must-not-carry-data' }) },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: {
            repoPath: '/tmp/repo',
            baseBranch: 'main',
            taskId: h.taskId,
          },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
        }),
    )

    expect(result.status).toBe('done')
    expect(result.outputs.done_signal).toBe('')
    const outputRows = await readNodeRunOutputFixtures(h.db, { nodeRunId })
    expect(outputRows).toHaveLength(1)
    expect(outputRows[0]?.kind).toBe('signal')
    expect(outputRows[0]?.content).toBe('')
  })

  test('missing envelope -> status=failed with explanatory errorMessage', async () => {
    const agent = makeAgent()
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    const result = await withEnv({ MOCK_OPENCODE_SKIP_ENVELOPE: '1' }, () =>
      runNode({
        memorySnapshots: composeTaskMemorySnapshotPort(),
        taskId: h.taskId,
        nodeRunId,
        nodeId: 'node1',
        agent,
        inputs: {},
        worktreePath: h.worktreePath,
        templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
        skills: [],
        appHome: h.appHome,
        binaryOverride: ['bun', 'run', MOCK_OPENCODE],
        db: h.db,
      }),
    )
    expect(result.status).toBe('failed')
    expect(result.errorMessage).toContain('envelope')

    const { nodeRuns } = tablesOf(h.db)
    const rows = await h.db.select().from(nodeRuns).where(eq(nodeRuns.id, nodeRunId))
    const row = rows[0]
    expect(row?.status).toBe('failed')
    expect(row?.errorMessage).toContain('envelope')
  })

  test('non-zero exit -> status=failed', async () => {
    const agent = makeAgent()
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    const result = await withEnv(
      { MOCK_OPENCODE_EXIT_CODE: '7', MOCK_OPENCODE_SKIP_ENVELOPE: '1' },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
        }),
    )
    expect(result.status).toBe('failed')
    expect(result.exitCode).toBe(7)
    expect(result.errorMessage).toContain('exited with code 7')
  })

  // RFC-310 T132 实撞：一个裸退出码是**不可归因的**。windows 那格的 Agent 动作红了
  // 一整天，上层（development-automation 的 blockDetail）能拿到的全部信息就是
  // 「opencode exited with code 1」——stderr 虽然逐行落进 node_run_events，却不在
  // 任何失败回执里，于是只能靠猜或靠本机复现。非零退出时把 stderr 尾巴拼进
  // errorMessage，这条路径才自带归因。
  test('non-zero exit carries a bounded stderr tail in errorMessage', async () => {
    const agent = makeAgent()
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    const result = await withEnv(
      {
        MOCK_OPENCODE_EXIT_CODE: '1',
        MOCK_OPENCODE_SKIP_ENVELOPE: '1',
        MOCK_OPENCODE_STDERR: 'stub-development-agent: requirement bundle manifest is not mounted',
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
        }),
    )
    expect(result.status).toBe('failed')
    expect(result.errorMessage).toContain('exited with code 1')
    expect(result.errorMessage).toContain('stderr tail:')
    expect(result.errorMessage).toContain('requirement bundle manifest is not mounted')
  })

  // 成功路径一个字节都不多带：尾巴只在非零退出时拼接。
  test('a clean exit never carries a stderr tail even when the child wrote to stderr', async () => {
    const agent = makeAgent()
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    const result = await withEnv(
      {
        MOCK_OPENCODE_STDERR: 'warming up',
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({ answer: 'ok' }),
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
        }),
    )
    expect(result.status).toBe('done')
    expect(result.errorMessage ?? '').not.toContain('stderr tail:')
  })

  test('stderr lines captured into node_run_events with kind=stderr', async () => {
    const agent = makeAgent()
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    await withEnv(
      {
        MOCK_OPENCODE_STDERR: 'warning: deprecated\nerror: failed thing',
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'ok' }),
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
        }),
    )
    const { nodeRunEvents } = tablesOf(h.db)
    const allEvents = await h.db
      .select()
      .from(nodeRunEvents)
      .where(eq(nodeRunEvents.nodeRunId, nodeRunId))
    const errEvents = allEvents.filter((e) => e.kind === 'stderr')
    expect(errEvents.length).toBe(2)
    expect(errEvents.map((e) => e.payload).sort()).toEqual([
      'error: failed thing',
      'warning: deprecated',
    ])
  })

  // Regression: the historical runner settlePump path killed the child after a
  // line-persistence exception but discarded the exception itself. Keep the
  // bounded kill/reap behavior while making the root cause diagnosable.
  test('stream persistence failure preserves the masked root cause', async () => {
    // 这条判据靠一个包住 `db.insert` 的 Proxy 注入故障。统一事务原语在 SQLite 上把事务句柄
    // **就是 db 对象本身**，于是持久化里 `tx.insert(...)` 会穿过这个 Proxy；PostgreSQL 上 `tx`
    // 是另一个对象，注入点一次都不触发（`eventInsertAttempts` 恒为 0），判据零预言力。
    // 正解是把注入点做进持久化本身（`cancelTask` 的 `beforeStatusCas` 即先例），那要动生产代码，
    // 已登记在 `docs/audit-backlog.md`；在此之前这条判据留在 SQLite 上，本文件其余判据两引擎都跑。
    if (harness.capabilities.provider !== 'sqlite') return
    const agent = makeAgent()
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    await rawExec(
      h.db,
      sql`
      CREATE TRIGGER fail_node_run_event_insert
      BEFORE INSERT ON node_run_events
      BEGIN
        SELECT RAISE(
          ABORT,
          'forced node-run-event persistence failure --token=settle-pump-secret'
        );
      END
    `,
    )

    const result = await withEnv(
      {
        MOCK_OPENCODE_EVENTS: JSON.stringify([{ type: 'step_start' }]),
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'unreachable' }),
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
        }),
    )

    expect(result.status).toBe('failed')
    expect(result.failureCode).toBe('runtime-stream-interrupted')
    expect(result.errorMessage).toContain('forced node-run-event persistence failure')
    expect(result.errorMessage).not.toContain('settle-pump-secret')

    const { nodeRuns } = tablesOf(h.db)
    const row = (await h.db.select().from(nodeRuns).where(eq(nodeRuns.id, nodeRunId)))[0]
    expect(row?.status).toBe('failed')
    expect(row?.failureCode).toBe('runtime-stream-interrupted')
    expect(row?.errorMessage).toBe(result.errorMessage)
  })

  test('a transient SQLITE_BUSY event insert is retried without stopping the agent', async () => {
    // 这条判据靠一个包住 `db.insert` 的 Proxy 注入故障。统一事务原语在 SQLite 上把事务句柄
    // **就是 db 对象本身**，于是持久化里 `tx.insert(...)` 会穿过这个 Proxy；PostgreSQL 上 `tx`
    // 是另一个对象，注入点一次都不触发（`eventInsertAttempts` 恒为 0），判据零预言力。
    // 正解是把注入点做进持久化本身（`cancelTask` 的 `beforeStatusCas` 即先例），那要动生产代码，
    // 已登记在 `docs/audit-backlog.md`；在此之前这条判据留在 SQLite 上，本文件其余判据两引擎都跑。
    if (harness.capabilities.provider !== 'sqlite') return
    const agent = makeAgent()
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    const { log } = captureWarnings()
    let eventInsertAttempts = 0
    let failNextEventInsert = true
    const transientDb = proxyDbInsert(h.db, (table) => {
      const { nodeRunEvents } = tablesOf(h.db)
      if (table !== nodeRunEvents) return
      eventInsertAttempts += 1
      if (!failNextEventInsert) return
      failNextEventInsert = false
      const error = new Error('database is locked') as Error & { code: string }
      error.name = 'SQLiteError'
      error.code = 'SQLITE_BUSY'
      throw error
    })

    const result = await withEnv(
      {
        MOCK_OPENCODE_EVENTS: JSON.stringify([{ type: 'step_start' }]),
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'survived contention' }),
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: transientDb,
          log,
        }),
    )

    expect(result.status).toBe('done')
    expect(result.outputs.summary).toBe('survived contention')
    expect(eventInsertAttempts).toBeGreaterThanOrEqual(2)
    const { nodeRunEvents } = tablesOf(h.db)
    const events = await h.db
      .select()
      .from(nodeRunEvents)
      .where(eq(nodeRunEvents.nodeRunId, nodeRunId))

    expect(events.some((event) => event.kind === 'step_start')).toBe(true)
  })

  test('a transient SQLITE_BUSY session-lease claim retries the whole transaction', async () => {
    // 这条判据靠一个包住 `db.insert` 的 Proxy 注入故障。统一事务原语在 SQLite 上把事务句柄
    // **就是 db 对象本身**，于是持久化里 `tx.insert(...)` 会穿过这个 Proxy；PostgreSQL 上 `tx`
    // 是另一个对象，注入点一次都不触发（`eventInsertAttempts` 恒为 0），判据零预言力。
    // 正解是把注入点做进持久化本身（`cancelTask` 的 `beforeStatusCas` 即先例），那要动生产代码，
    // 已登记在 `docs/audit-backlog.md`；在此之前这条判据留在 SQLite 上，本文件其余判据两引擎都跑。
    if (harness.capabilities.provider !== 'sqlite') return
    const agent = makeAgent()
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    const { log } = captureWarnings()
    let transactionAttempts = 0
    let failNextTransaction = true
    const transientDb = proxyDbBeginImmediate(h.db, () => {
      transactionAttempts += 1
      if (!failNextTransaction) return
      failNextTransaction = false
      const error = new Error('database is locked') as Error & { code: string }
      error.name = 'SQLiteError'
      error.code = 'SQLITE_BUSY_SNAPSHOT'
      throw error
    })

    const result = await withEnv(
      {
        MOCK_OPENCODE_EMIT_SESSION_ID: 'session-busy-retry',
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'lease survived contention' }),
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: transientDb,
          log,
        }),
    )

    expect(result.status).toBe('done')
    expect(result.sessionId).toBe('session-busy-retry')
    expect(transactionAttempts).toBeGreaterThanOrEqual(2)
    const row = (await readNodeRunFixtures(h.db, { id: nodeRunId }))[0]
    expect(row?.opencodeSessionId).toBe('session-busy-retry')
  })

  test('pre-spawn session-reset insert failure returns failed instead of stranding running', async () => {
    // 这条判据靠一个包住 `db.insert` 的 Proxy 注入故障。统一事务原语在 SQLite 上把事务句柄
    // **就是 db 对象本身**，于是持久化里 `tx.insert(...)` 会穿过这个 Proxy；PostgreSQL 上 `tx`
    // 是另一个对象，注入点一次都不触发（`eventInsertAttempts` 恒为 0），判据零预言力。
    // 正解是把注入点做进持久化本身（`cancelTask` 的 `beforeStatusCas` 即先例），那要动生产代码，
    // 已登记在 `docs/audit-backlog.md`；在此之前这条判据留在 SQLite 上，本文件其余判据两引擎都跑。
    if (harness.capabilities.provider !== 'sqlite') return
    const agent = makeAgent()
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    const spawnMarker = join(h.appHome, 'must-not-spawn.jsonl')
    await rawExec(
      h.db,
      sql`
      CREATE TRIGGER fail_session_reset_event
      BEFORE INSERT ON node_run_events
      BEGIN
        SELECT RAISE(ABORT, 'forced session reset persistence failure');
      END
    `,
    )

    const result = await withEnv(
      {
        MOCK_OPENCODE_CAPTURE_ARGV_TO: spawnMarker,
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'must not run' }),
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
          resumeSessionId: 'session-without-an-owner',
        }),
    )

    expect(result.status).toBe('failed')
    expect(result.errorMessage).toContain('runtime-session-reset-persistence-failed')
    expect(result.errorMessage).toContain('forced session reset persistence failure')
    expect(existsSync(spawnMarker)).toBe(false)
    const { nodeRuns } = tablesOf(h.db)
    const row = (await h.db.select().from(nodeRuns).where(eq(nodeRuns.id, nodeRunId)))[0]
    expect(row?.status).toBe('failed')
    expect(row?.errorMessage).toBe(result.errorMessage)
  })

  test('declared outputs persist atomically and retain the failing insert reason', async () => {
    // 这条判据靠一个包住 `db.insert` 的 Proxy 注入故障。统一事务原语在 SQLite 上把事务句柄
    // **就是 db 对象本身**，于是持久化里 `tx.insert(...)` 会穿过这个 Proxy；PostgreSQL 上 `tx`
    // 是另一个对象，注入点一次都不触发（`eventInsertAttempts` 恒为 0），判据零预言力。
    // 正解是把注入点做进持久化本身（`cancelTask` 的 `beforeStatusCas` 即先例），那要动生产代码，
    // 已登记在 `docs/audit-backlog.md`；在此之前这条判据留在 SQLite 上，本文件其余判据两引擎都跑。
    if (harness.capabilities.provider !== 'sqlite') return
    const agent = makeAgent({ outputs: ['summary', 'findings'] })
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    await rawExec(
      h.db,
      sql`
      CREATE TRIGGER fail_findings_output
      BEFORE INSERT ON node_run_outputs
      WHEN NEW.port_name = 'findings'
      BEGIN
        SELECT RAISE(ABORT, 'forced findings output persistence failure');
      END
    `,
    )

    const result = await withEnv(
      {
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({
          summary: 'would otherwise commit first',
          findings: 'must roll the batch back',
        }),
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
        }),
    )

    expect(result.status).toBe('failed')
    expect(result.outputs).toEqual({})
    expect(result.errorMessage).toContain('runtime-output-persistence-failed')
    expect(result.errorMessage).toContain('forced findings output persistence failure')
    const { nodeRuns } = tablesOf(h.db)
    const outputRows = await readNodeRunOutputFixtures(h.db, { nodeRunId })

    expect(outputRows).toEqual([])
    const row = (await h.db.select().from(nodeRuns).where(eq(nodeRuns.id, nodeRunId)))[0]
    expect(row?.status).toBe('failed')
    expect(row?.errorMessage).toBe(result.errorMessage)
  })

  test('timeout -> status=failed with node-timeout error', async () => {
    const agent = makeAgent()
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    const result = await withEnv(
      {
        // Mock sleeps longer than the runner's timeout.
        MOCK_OPENCODE_DELAY_MS: '2000',
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'too late' }),
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
          timeoutMs: 200,
        }),
    )
    expect(result.status).toBe('failed')
    expect(result.errorMessage).toContain('node-timeout')
  })

  test('AbortSignal -> status=canceled', async () => {
    const agent = makeAgent()
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    const controller = new AbortController()
    // Fire the abort soon after the runner has spawned the child.
    setTimeout(() => controller.abort(), 100)
    const result = await withEnv(
      {
        MOCK_OPENCODE_DELAY_MS: '2000',
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'unreachable' }),
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent,
          inputs: {},
          worktreePath: h.worktreePath,
          templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
          signal: controller.signal,
        }),
    )
    expect(result.status).toBe('canceled')
    expect(result.errorMessage).toContain('aborted')
  })

  // RFC-712: every daemon-level interruption persists the agent node `interrupted` (resume rolls it back to its pre-run
  // snapshot); only a user cancel stays `canceled`. Before RFC-712 only `daemon-shutdown` did, so a provider switch's
  // session pause (`provider-session-paused`) left the node `canceled` and resume revived it over its partial writes.
  for (const [reason, persisted] of [
    [PROVIDER_SESSION_PAUSE_ABORT_REASON, 'interrupted'],
    [PROVIDER_SESSION_CLOSE_ABORT_REASON, 'interrupted'],
    [DAEMON_SHUTDOWN_ABORT_REASON, 'interrupted'],
    [undefined, 'canceled'],
  ] as const) {
    test(`abort reason ${reason ?? '(user cancel)'} persists ${persisted}`, async () => {
      const agent = makeAgent()
      const nodeRunId = await insertNodeRun(h.db, h.taskId)
      const controller = new AbortController()
      setTimeout(() => (reason === undefined ? controller.abort() : controller.abort(reason)), 100)
      const result = await withEnv(
        {
          MOCK_OPENCODE_DELAY_MS: '2000',
          MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'unreachable' }),
        },
        () =>
          runNode({
            memorySnapshots: composeTaskMemorySnapshotPort(),
            taskId: h.taskId,
            nodeRunId,
            nodeId: 'node1',
            agent,
            inputs: {},
            worktreePath: h.worktreePath,
            templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
            skills: [],
            appHome: h.appHome,
            binaryOverride: ['bun', 'run', MOCK_OPENCODE],
            db: h.db,
            signal: controller.signal,
          }),
      )
      // Control flow is unchanged: the scope sees a canceled node either way.
      expect(result.status).toBe('canceled')
      const { nodeRuns } = tablesOf(h.db)
      const row = await first(h.db.select().from(nodeRuns).where(eq(nodeRuns.id, nodeRunId)))
      expect(row?.status).toBe(persisted)
      if (reason === undefined) expect(row?.errorMessage).toBe('aborted by signal')
      else expect(row?.errorMessage).toStartWith(`${reason}: node interrupted mid-run`)
    })
  }

  test('managed skill is copied + project skill skipped', async () => {
    // Set up a managed-skill source dir on disk.
    const skillSource = mkdtempSync(join(tmpdir(), 'aw-skill-src-'))
    writeFileSync(join(skillSource, 'SKILL.md'), '---\nname: helper\ndescription: x\n---\nbody')
    try {
      const agent = makeAgent()
      const nodeRunId = await insertNodeRun(h.db, h.taskId)
      const result = await withEnv(
        {
          MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'ok' }),
          // The mock will fail if OPENCODE_CONFIG_CONTENT lacks the inline agent
          // prompt — i.e. proves runner is wiring the env right.
          MOCK_OPENCODE_REQUIRE_TOKEN: '1',
        },
        () =>
          runNode({
            memorySnapshots: composeTaskMemorySnapshotPort(),
            taskId: h.taskId,
            nodeRunId,
            nodeId: 'node1',
            agent,
            inputs: {},
            worktreePath: h.worktreePath,
            templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
            skills: [
              { name: 'helper', sourceKind: 'managed', sourcePath: skillSource },
              { name: 'repo-skill', sourceKind: 'project' }, // skipped
            ],
            appHome: h.appHome,
            binaryOverride: ['bun', 'run', MOCK_OPENCODE],
            db: h.db,
          }),
      )
      expect(result.status).toBe('done')

      // After the run dir cleanup, we can't inspect the injected files —
      // but the mock would have failed if env wasn't right, and a sanity-check
      // on the runner's behavior is the exit code + outputs.
      expect(result.outputs.summary).toBe('ok')
    } finally {
      rmSync(skillSource, { recursive: true, force: true })
    }
  })

  test('built-in template variables substituted into prompt', async () => {
    const agent = makeAgent({ bodyMd: '' })
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    const result = await withEnv(
      {
        MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'ok' }),
      },
      () =>
        runNode({
          memorySnapshots: composeTaskMemorySnapshotPort(),
          taskId: h.taskId,
          nodeRunId,
          nodeId: 'node1',
          agent,
          inputs: { changes: 'diff text' },
          worktreePath: h.worktreePath,
          templateMeta: {
            repoPath: '/Users/me/repo',
            baseBranch: 'develop',
            taskId: h.taskId,
          },
          promptTemplate: 'audit {{__base_branch__}} of {{__repo_path__}}: {{changes}}',
          skills: [],
          appHome: h.appHome,
          binaryOverride: ['bun', 'run', MOCK_OPENCODE],
          db: h.db,
        }),
    )
    expect(result.status).toBe('done')
    expect(result.prompt).toContain('audit develop of /Users/me/repo: ')
    expect(result.prompt).toContain('name="changes"')
    expect(result.prompt).toContain('>\ndiff text\n</aw-input>')
  })

  test('reads the same workdir we passed (cwd hook)', async () => {
    // Use a sentinel file in the worktree and have the mock detect it via pwd
    // is overkill — we just verify that runner doesn't crash when worktreePath
    // is a valid dir. (Real cwd verification is covered by the daemon e2e once
    // the scheduler lands.)
    const agent = makeAgent()
    const nodeRunId = await insertNodeRun(h.db, h.taskId)
    writeFileSync(join(h.worktreePath, 'marker.txt'), 'present')
    const result = await withEnv({ MOCK_OPENCODE_OUTPUTS: JSON.stringify({ summary: 'ok' }) }, () =>
      runNode({
        memorySnapshots: composeTaskMemorySnapshotPort(),
        taskId: h.taskId,
        nodeRunId,
        nodeId: 'node1',
        agent,
        inputs: {},
        worktreePath: h.worktreePath,
        templateMeta: { repoPath: '/tmp/repo', baseBranch: 'main', taskId: h.taskId },
        skills: [],
        appHome: h.appHome,
        binaryOverride: ['bun', 'run', MOCK_OPENCODE],
        db: h.db,
      }),
    )
    expect(result.status).toBe('done')
    // Marker still present (mock doesn't touch it).
    expect(readFileSync(join(h.worktreePath, 'marker.txt'), 'utf-8')).toBe('present')
  })
})
