// RFC-062: in-flight inventory fallback. When the runner hasn't yet read
// inventory.json off disk and persisted it to `node_runs.inventory_snapshot_json`
// (i.e. the agent run is still `status='running'`), GET /inventory should
// transparently read runRoot/inventory.json instead of returning a misleading
// `file-missing` reason that blames the dump plugin. Locks in:
//   - AC-1 running + file exists → captured snapshot
//   - AC-2 running + file missing → reason='in-flight'
//   - AC-3 running + file corrupt → reason='parse-failed' (propagated)
//   - AC-4 running + DB column has data → DB still wins (no disk read needed)
//   - AC-5 terminal states (done/canceled/failed) + file on disk → NULL stays
//          NULL (DB is authoritative; runRoot may not be cleaned yet)
//   - AC-7 non-agent kind → 410 still wins, in-flight branch never reached
//   - AC-8 pending state → file-missing (not in-flight; opencode not started)
//   - dump-plugin-written {captured:false, reason:'dump-plugin-internal-error'}
//          stub is NOT promoted to 'in-flight' — propagate verbatim so the
//          original plugin failure surface stays visible.

import { nodeRunFixture, taskFixture, workflowFixture } from './helpers/model'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import type { Hono } from 'hono'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ulid } from 'ulid'
import { resetBroadcastersForTests } from '../src/platform/websocket/broadcaster'
import { runRootFor } from '../src/modules/runtime-management/infrastructure/drivers/opencode/inventory'
import type {
  InventorySnapshot,
  RuntimeInventoryResponse,
  WorkflowDefinition,
  WorkflowNode,
} from '@agent-workflow/shared'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { describeEachProvider } from './helpers/eachProvider'
import {
  createProviderHttpApplication,
  type ProviderHttpApplication,
} from './helpers/providerHttpApplication'

const TOKEN = 'a'.repeat(64)

async function req(app: Hono, path: string): Promise<Response> {
  return app.request(path, { headers: { Authorization: `Bearer ${TOKEN}` } })
}

type NodeRunStatus = 'pending' | 'running' | 'done' | 'canceled' | 'failed'
type NodeKind =
  | 'agent-single'
  | 'input'
  | 'output'
  | 'wrapper-git'
  | 'wrapper-loop'
  | 'wrapper-fanout'
  | 'review'
  | 'clarify'

interface SeedOpts {
  nodeKind?: NodeKind
  runStatus?: NodeRunStatus
  inventoryJson?: string | null
}

async function seed(
  db: PersistenceDb,
  opts: SeedOpts = {},
  lineage?: (id: string) => { executionLineageId: string; lineageSlotPathJson: string },
): Promise<{ taskId: string; nodeRunId: string }> {
  const taskId = `task_${ulid()}`
  const workflowId = `wf_${taskId}`
  const nodeId = 'n1'
  const def: WorkflowDefinition = {
    $schema_version: 3,
    inputs: [],
    nodes: [
      {
        id: nodeId,
        kind: opts.nodeKind ?? 'agent-single',
        agentName: 'coder',
      } as WorkflowNode,
    ],
    edges: [],
    outputs: [],
  }
  await workflowFixture(db, {
    id: workflowId,
    name: 'wf',
    description: '',
    definition: JSON.stringify(def),
    version: 1,
    schemaVersion: 3,
  })
  await taskFixture(db, {
    name: 'fixture-task',
    id: taskId,
    workflowId,
    workflowSnapshot: JSON.stringify(def),
    repoPath: '/tmp/test',
    worktreePath: '/tmp/test',
    baseBranch: 'main',
    branch: `agent-workflow/${taskId}`,
    status: opts.runStatus === 'running' ? 'running' : 'done',
    inputs: '{}',
    startedAt: 1000,
    ...(lineage?.(taskId) ?? {}),
  })
  const nodeRunId = ulid()
  await nodeRunFixture(db, {
    id: nodeRunId,
    taskId,
    nodeId,
    iteration: 0,
    retryIndex: 0,
    reviewIteration: 0,
    status: opts.runStatus ?? 'done',
    promptText: 'go',
    startedAt: 1000,
    inventorySnapshotJson: opts.inventoryJson ?? null,
  })
  return { taskId, nodeRunId }
}

function makeCapturedSnapshot(label = 'coder'): InventorySnapshot {
  return {
    captured: true,
    schemaVersion: 1,
    capturedAt: 1700000000000,
    agents: [
      {
        name: label,
        mode: 'primary',
        modelProviderId: 'anthropic',
        modelId: 'claude-opus-4-7',
        source: 'inline',
      },
    ],
    skills: [{ name: 'foo', source: 'managed', path: '/x', description: null }],
    mcps: [{ name: 'memcache', type: 'local', status: 'connected', hint: null }],
    plugins: [{ specifier: 'file:///a.mjs', source: 'inline' }],
  }
}

let appHomeOverride: string
const originalAppHome = process.env.AGENT_WORKFLOW_HOME

beforeAll(() => {
  appHomeOverride = mkdtempSync(join(tmpdir(), 'aw-rfc062-'))
  process.env.AGENT_WORKFLOW_HOME = appHomeOverride
})
afterAll(() => {
  if (originalAppHome === undefined) delete process.env.AGENT_WORKFLOW_HOME
  else process.env.AGENT_WORKFLOW_HOME = originalAppHome
  rmSync(appHomeOverride, { recursive: true, force: true })
})

beforeEach(() => {
  resetBroadcastersForTests()
})
afterEach(() => {
  resetBroadcastersForTests()
})

describe('RFC-062 GET /inventory in-flight fallback', () => {
  registerProviderApplication((buildApp, seed) => {
    test('AC-1: running + DB NULL + runRoot has valid inventory.json → captured snapshot', async () => {
      const { db, app } = await buildApp()
      const { taskId, nodeRunId } = await seed(db, { runStatus: 'running', inventoryJson: null })
      const runRoot = runRootFor(taskId, nodeRunId)
      mkdirSync(runRoot, { recursive: true })
      writeFileSync(
        join(runRoot, 'inventory.json'),
        JSON.stringify(makeCapturedSnapshot()),
        'utf-8',
      )
      const res = await req(app, `/api/tasks/${taskId}/node-runs/${nodeRunId}/inventory`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as RuntimeInventoryResponse
      expect(body.observation.state).toBe('captured')
      if (body.observation.state === 'captured') {
        const { faces } = body.observation
        expect(faces.agents?.[0]?.name).toBe('coder')
        expect(faces.skills?.[0]?.name).toBe('foo')
        expect(faces.mcps?.[0]?.status).toBe('connected')
        // plugins 的面内键是 specifier（RFC-297 统一形状把它同时放进 key 与 name）。
        expect(faces.plugins?.[0]?.key).toBe('file:///a.mjs')
      }
    })
  })

  registerProviderApplication((buildApp, seed) => {
    test('AC-2: running + DB NULL + runRoot dir exists but inventory.json absent → in-flight', async () => {
      // Realistic queueMicrotask race window: runner.ts:376 already
      // mkdirSync'd runRoot before launching opencode, but the dump plugin's
      // first dump() call hasn't completed yet so inventory.json doesn't exist.
      const { db, app } = await buildApp()
      const { taskId, nodeRunId } = await seed(db, { runStatus: 'running', inventoryJson: null })
      mkdirSync(runRootFor(taskId, nodeRunId), { recursive: true })
      const res = await req(app, `/api/tasks/${taskId}/node-runs/${nodeRunId}/inventory`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as RuntimeInventoryResponse
      // RFC-297: 「还在跑，清单尚未生成」是正常状态 → not-produced，不是故障。
      expect(body.observation.state).toBe('not-produced')
      if (body.observation.state === 'not-produced') {
        expect(body.observation.reason).toBe('in-flight')
        expect(body.observation.message).toBeNull()
      }
    })
  })

  registerProviderApplication((buildApp, seed) => {
    test('running + runRoot dir NEVER created → reason=plugin-load-failed (real diagnostic)', async () => {
      // Distinct from AC-2: when runRoot itself is missing, the runner couldn't
      // mkdir it (disk full / permission denied / runner crashed before launch).
      // `plugin-load-failed` is the accurate diagnostic; don't mask it with
      // 'in-flight' which would imply "the plugin is still working on it".
      const { db, app } = await buildApp()
      const { taskId, nodeRunId } = await seed(db, { runStatus: 'running', inventoryJson: null })
      // Intentionally do NOT create runRoot.
      const res = await req(app, `/api/tasks/${taskId}/node-runs/${nodeRunId}/inventory`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as RuntimeInventoryResponse
      expect(body.observation.state).toBe('unavailable')
      if (body.observation.state === 'unavailable') {
        expect(body.observation.reason).toBe('plugin-load-failed')
      }
    })
  })

  registerProviderApplication((buildApp, seed) => {
    test('AC-3: running + DB NULL + runRoot file corrupt → reason=parse-failed', async () => {
      const { db, app } = await buildApp()
      const { taskId, nodeRunId } = await seed(db, { runStatus: 'running', inventoryJson: null })
      const runRoot = runRootFor(taskId, nodeRunId)
      mkdirSync(runRoot, { recursive: true })
      writeFileSync(join(runRoot, 'inventory.json'), '{ this is not json', 'utf-8')
      const res = await req(app, `/api/tasks/${taskId}/node-runs/${nodeRunId}/inventory`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as RuntimeInventoryResponse
      // 观测源在但坏了 → malformed（与「压根没有」区分开）。
      expect(body.observation.state).toBe('malformed')
      if (body.observation.state === 'malformed') {
        expect(body.observation.reason).toBe('parse-failed')
      }
    })
  })

  registerProviderApplication((buildApp, seed) => {
    test('AC-4: running + DB has valid JSON → DB path wins (file on disk is ignored)', async () => {
      const { db, app } = await buildApp()
      const dbSnap = makeCapturedSnapshot('from-db')
      const { taskId, nodeRunId } = await seed(db, {
        runStatus: 'running',
        inventoryJson: JSON.stringify(dbSnap),
      })
      // Plant a *different* snapshot on disk; the DB should still win.
      const runRoot = runRootFor(taskId, nodeRunId)
      mkdirSync(runRoot, { recursive: true })
      writeFileSync(
        join(runRoot, 'inventory.json'),
        JSON.stringify(makeCapturedSnapshot('from-disk')),
        'utf-8',
      )
      const res = await req(app, `/api/tasks/${taskId}/node-runs/${nodeRunId}/inventory`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as RuntimeInventoryResponse
      expect(body.observation.state).toBe('captured')
      if (body.observation.state === 'captured') {
        expect(body.observation.faces.agents?.[0]?.name).toBe('from-db')
      }
    })
  })

  // AC-5 terminal states (done/canceled/failed): DB NULL is authoritative even
  // when a stale runRoot file is still on disk. The service has no per-status
  // branching — its only discriminant is the binary `if (status === 'running')`
  // guard, so all three terminal values drive the identical fallback. Table-driven
  // over the three so each real terminal value stays exercised without 3× the
  // byte-identical body. (AC-5a models the underlying race: runner step 12 cleanup
  // failed but step 11 DB write also didn't happen — DB NULL wins for terminal rows.)
  for (const runStatus of ['done', 'canceled', 'failed'] as const) {
    registerProviderApplication((buildApp, seed) => {
      test(`AC-5(${runStatus}): status=${runStatus} + DB NULL + runRoot file on disk → file-missing`, async () => {
        const { db, app } = await buildApp()
        const { taskId, nodeRunId } = await seed(db, { runStatus, inventoryJson: null })
        const runRoot = runRootFor(taskId, nodeRunId)
        mkdirSync(runRoot, { recursive: true })
        writeFileSync(
          join(runRoot, 'inventory.json'),
          JSON.stringify(makeCapturedSnapshot()),
          'utf-8',
        )
        const res = await req(app, `/api/tasks/${taskId}/node-runs/${nodeRunId}/inventory`)
        expect(res.status).toBe(200)
        const body = (await res.json()) as RuntimeInventoryResponse
        expect(body.observation.state).toBe('unavailable')
        if (body.observation.state === 'unavailable') {
          expect(body.observation.reason).toBe('file-missing')
        }
      })
    })
  }

  registerProviderApplication((buildApp, seed) => {
    test('AC-7: non-agent kinds still return 410 (in-flight branch never reached)', async () => {
      const { db, app } = await buildApp()
      for (const kind of ['wrapper-git', 'review', 'clarify', 'input', 'output'] as const) {
        const { taskId, nodeRunId } = await seed(db, {
          nodeKind: kind,
          runStatus: 'running',
          inventoryJson: null,
        })
        const runRoot = runRootFor(taskId, nodeRunId)
        mkdirSync(runRoot, { recursive: true })
        writeFileSync(
          join(runRoot, 'inventory.json'),
          JSON.stringify(makeCapturedSnapshot()),
          'utf-8',
        )
        const res = await req(app, `/api/tasks/${taskId}/node-runs/${nodeRunId}/inventory`)
        expect(res.status).toBe(410)
      }
    })
  })

  registerProviderApplication((buildApp, seed) => {
    test('AC-8: status=pending + DB NULL + no runRoot → reason=file-missing (NOT in-flight)', async () => {
      // Pending = opencode not yet started; "in-flight" would mislead the user
      // into thinking inventory is being generated when it really isn't yet.
      const { db, app } = await buildApp()
      const { taskId, nodeRunId } = await seed(db, { runStatus: 'pending', inventoryJson: null })
      const res = await req(app, `/api/tasks/${taskId}/node-runs/${nodeRunId}/inventory`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as RuntimeInventoryResponse
      expect(body.observation.state).toBe('unavailable')
      if (body.observation.state === 'unavailable') {
        expect(body.observation.reason).toBe('file-missing')
      }
    })
  })

  registerProviderApplication((buildApp, seed) => {
    test('dump-plugin internal error stub is propagated verbatim — NOT promoted to in-flight', async () => {
      const { db, app } = await buildApp()
      const { taskId, nodeRunId } = await seed(db, { runStatus: 'running', inventoryJson: null })
      const runRoot = runRootFor(taskId, nodeRunId)
      mkdirSync(runRoot, { recursive: true })
      writeFileSync(
        join(runRoot, 'inventory.json'),
        JSON.stringify({
          captured: false,
          reason: 'dump-plugin-internal-error',
          message: 'agents() call threw',
        }),
        'utf-8',
      )
      const res = await req(app, `/api/tasks/${taskId}/node-runs/${nodeRunId}/inventory`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as RuntimeInventoryResponse
      expect(body.observation.state).toBe('unavailable')
      if (body.observation.state === 'unavailable') {
        expect(body.observation.reason).toBe('dump-plugin-internal-error')
        // RFC-297：统一形状必须原样带上插件给的诊断详情，不许因为「统一」吃掉它。
        expect(body.observation.message).toBe('agents() call threw')
      }
    })
  })
})

describe('RFC-062 runRootFor helper', () => {
  test('honours AGENT_WORKFLOW_HOME override (test isolation)', () => {
    // The test suite-level beforeAll sets AGENT_WORKFLOW_HOME to a tmpdir;
    // runRootFor MUST honour that so plant/read in this same test file work.
    const p = runRootFor('task_abc', 'noderun_xyz')
    expect(p.startsWith(appHomeOverride)).toBe(true)
    expect(p.endsWith(join('runs', 'task_abc', 'noderun_xyz'))).toBe(true)
  })

  test('path layout matches runner — runs/{taskId}/{nodeRunId}', () => {
    const p = runRootFor('T', 'N')
    expect(p).toBe(join(appHomeOverride, 'runs', 'T', 'N'))
  })
})

describe('RFC-062 grep guard', () => {
  test("the runtime-neutral inventory read operation owns the 'in-flight' fallback", async () => {
    // RFC-349: the provider-neutral read operation owns task/run status and
    // delegates only the opencode file decoding mechanism to inventory.ts.
    const src = await Bun.file(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        'task-execution',
        'infrastructure',
        'runtimeInventoryRead.ts',
      ),
    ).text()
    expect(src).toContain("'in-flight'")
    // RFC-370 keeps the original live-file behavior behind the selected
    // content owner; hosted readers must never probe a service-local run dir.
    expect(src).toContain('content.readLive({ taskId, nodeRunId })')
    expect(src).not.toContain('runRootFor(')
    const local = await Bun.file(
      resolve(
        import.meta.dir,
        '..',
        'src',
        'modules',
        // RFC-491: the in-flight read moved to runtime-management.
        'runtime-management',
        'infrastructure',
        'local',
        'taskRuntimeInventoryContent.ts',
      ),
    ).text()
    expect(local).toContain('runRootFor(taskId, nodeRunId)')
    expect(local).toContain('readSnapshotFromRunDir(')
  })
})

// RFC-359 W49: keep native fixtures while running the original selected calls on each provider.
function registerProviderApplication(
  register: (
    // RFC-359 AC-6 —— 模块级那个自建 SQLite 的 `buildApp` 已无调用方（所有用例都在注册器的
    // 回调里用同名参数），随之删除；这里改写显式形状，不再从它推导。
    buildProviderApp: () => Promise<{ db: PersistenceDb; app: Hono }>,
    seedForCase: typeof seed,
  ) => void,
): void {
  describeEachProvider('provider', (harness) => {
    describe('application lifetime', () => {
      let application: ProviderHttpApplication | undefined
      async function buildApp() {
        const appHome = appHomeOverride
        application = await createProviderHttpApplication(harness, {
          token: TOKEN,
          configPath: join(appHome, 'config.json'),
          opencodeVersion: '1.15.0',
          dbVersion: 1,
          appHome,
        })
        return { db: harness.db, app: application.app }
      }
      afterEach(async () => {
        try {
          await application?.dispose()
        } finally {
          application = undefined
        }
      })
      register(buildApp, (db, opts) => seed(db, opts, providerTaskLineage))
    })
  })
}

function providerTaskLineage(id: string) {
  return {
    executionLineageId: id,
    lineageSlotPathJson: JSON.stringify([
      { stableNodeKey: 'task-root', frozenOccurrenceKey: id, workflowRevision: null },
    ]),
  }
}
