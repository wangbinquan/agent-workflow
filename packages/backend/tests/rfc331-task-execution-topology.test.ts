// RFC-395 II-pre：守卫改锁生产路径或删除后的精确存量，保留原扫描判据。
// RFC-331 — topology cut behavior and architecture ratchets.
// Functionality only: these tests lock request shape, status/call-graph parity,
// explicit fixture topology and the three dependency cuts.

import { wsRef } from './helpers/workspaceRefs'
import { localRevisionContent } from './helpers/workspaceInsightReads'
import { taskFixture, workflowFixture } from './helpers/model'
import { readDaemonGraphSource } from './helpers/daemonGraphSource'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { createTaskExecutionOwnReadModels } from '../src/modules/task-execution/infrastructure/taskExecutionReadModels'
import { createTaskInsightSnapshotQuery } from '../src/modules/task-execution/infrastructure/taskInsightSnapshotQuery'
import type { TaskInsightSnapshot } from '../src/modules/task-execution/public/types'
import type { SchedulerDriverPort } from '../src/modules/task-execution/public/commands'
import {
  createCallGraphIndexCache,
  getCallTargets,
} from '../src/modules/workspace-insight/application/callGraph/callTargets'
import { backendUnits, importEdges, sourceUnit, type SourceUnit } from './architecture/census'
import {
  createNoopSchedulerDriver,
  createPoisonSchedulerDriver,
  createRecordingSchedulerDriver,
} from './helpers/taskExecutionTestTopology'
import { describeEachProvider } from './helpers/eachProvider'

type TaskDriveRequest = Parameters<SchedulerDriverPort['drive']>[0]

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..')

function source(path: string): string {
  return /(?:^|\/)bootstrap\/daemonStart\.ts$/.test(path)
    ? readDaemonGraphSource()
    : readFileSync(resolve(REPO_ROOT, path), 'utf8')
}

const RFC331_LEGACY_CONSUMERS = new Set([
  'packages/backend/src/bootstrap/daemonApplication.ts',
  // RFC-579: routes/clarify, reviews and taskQuestions moved into collaboration's inbound layer — module files now, which
  // the module boundary guards cover; they left this legacy-consumer set.
  // RFC-588: routes/tasks.ts moved into task-execution's inbound layer (a module file now), leaving this set.
  // RFC-452: services/autoRepair.ts moved into task-execution application/recovery (no longer a legacy consumer).
  'packages/backend/src/modules/knowledge-evolution/application/fusionOrchestration.ts',
  // RFC-359 AC-1（plan §5hn 批次二 ⑥⑦）：`services/multipartTaskStart.ts` 整份删除——
  // multipart 路由改走与 PostgreSQL 共用的启动参与者，这个 legacy 消费者随之出账。
  // RFC-412: services/scheduler.ts deleted (its last mechanics moved into task-execution engine files).
  // RFC-453: services/structuralDiff/callGraph/expandService.ts moved into workspace-insight (no longer a legacy consumer).
  // RFC-478: services/task.ts deleted (its content moved into task-execution by layer; no longer a legacy consumer).
])

const REGISTERED_PREEXISTING_DEEP_IMPORTS = new Set<string>([
  // RFC-434: `routes/tasks.ts` takes task recovery from the task-execution public participants now.
  // RFC-452: the two `services/autoRepair.ts` edges left with the file (now task-execution application/recovery).
  // RFC-424：`services/task.ts` → `application/resumeRollbackTargets` 与 →
  // `infrastructure/frozenTaskTriggerPreflight` 两条边随测试专用的 `resumeKick` 一起删除（销账）。
  // RFC-478：`services/task.ts` 删除，它余下的三条边（`runtimeSessionLeaseOperations`、`taskRecoveryOperations`、
  // `repositoryPreparationLookup` 三个端口类型）一并销账。
])

function legacyDeepImports(units: readonly SourceUnit[]): string[] {
  const imports: string[] = []
  for (const unit of units) {
    if (!RFC331_LEGACY_CONSUMERS.has(unit.path)) continue
    for (const edge of importEdges(unit)) {
      if (
        /^@\/modules\/task-execution\/(?:application|infrastructure)(?:\/|$)/.test(edge.specifier)
      ) {
        imports.push(`${unit.path}:${edge.specifier}`)
      }
    }
  }
  return [...new Set(imports)].sort()
}

function topologyBoundaryViolations(units: readonly SourceUnit[]): string[] {
  const violations: string[] = []
  for (const unit of units) {
    for (const edge of importEdges(unit)) {
      const target = edge.specifier
      if (
        unit.path === 'packages/backend/src/services/task.ts' &&
        /(?:^@\/services\/scheduler$|(?:^|\/)scheduler$)/.test(target)
      ) {
        violations.push(`task-to-scheduler:${edge.syntax}`)
      }
      if (
        unit.path === 'packages/backend/src/services/scheduler.ts' &&
        /(?:^@\/services\/task$|(?:^|\/)task$)/.test(target)
      ) {
        violations.push(`scheduler-to-task:${edge.syntax}`)
      }
      if (
        unit.path ===
          'packages/backend/src/modules/workspace-insight/application/callGraph/callTargets.ts' &&
        /(?:^@\/services\/task$|(?:^|\/)task$)/.test(target)
      ) {
        violations.push(`callgraph-to-task:${edge.syntax}`)
      }
      if (
        RFC331_LEGACY_CONSUMERS.has(unit.path) &&
        /^@\/modules\/task-execution\/(?:application|infrastructure)(?:\/|$)/.test(target)
      ) {
        const key = `${unit.path}:${target}`
        if (!REGISTERED_PREEXISTING_DEEP_IMPORTS.has(key)) {
          violations.push(`legacy-deep-import:${key}`)
        }
      }
      if (target.includes('tests/helpers/taskExecutionTestTopology')) {
        violations.push(`production-test-topology:${unit.path}`)
      }
    }
  }
  return violations.sort()
}

function objectKeys(node: ts.ObjectLiteralExpression, file: ts.SourceFile): Set<string> {
  const keys = new Set<string>()
  for (const property of node.properties) {
    if (ts.isSpreadAssignment(property)) continue
    if (
      ts.isPropertyAssignment(property) ||
      ts.isShorthandPropertyAssignment(property) ||
      ts.isMethodDeclaration(property)
    ) {
      keys.add(property.name.getText(file).replace(/^['"]|['"]$/g, ''))
    }
  }
  return keys
}

function driveRequestObjects(): Array<Set<string>> {
  const path =
    'packages/backend/src/modules/task-execution/application/drive/taskDriveCoordinatorFactory.ts'
  const text = source(path)
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const requests: Array<Set<string>> = []
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'drive' &&
      node.expression.expression.getText(file) === '(profile.engine ?? options.engine())' &&
      node.arguments[0] !== undefined &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      requests.push(objectKeys(node.arguments[0], file))
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return requests
}

describe('RFC-331 scheduler topology contract', () => {
  test('recording/no-op/poison drivers are instance-local and explicit', async () => {
    const recording = createRecordingSchedulerDriver((taskId) => taskId === 'active-child')
    const request = {
      taskId: 'root',
      appHome: '/tmp/rfc331',
      signal: new AbortController().signal,
      executionContext: {} as TaskDriveRequest['executionContext'],
    } satisfies TaskDriveRequest
    await recording.driver.drive(request)
    await recording.driver.cancelChild({
      taskId: 'cancel-child',
      cause: { kind: 'parent-cascade', parentTaskId: 'root' },
    })
    await recording.driver.resumeChild({
      taskId: 'resume-child',
      runtime: { runConfig: { appHome: '/tmp/rfc331' } },
    })
    expect(recording.driver.isTaskActive('active-child')).toBe(true)
    expect(recording.kicks).toEqual([request])
    expect(recording.cancellations).toEqual([
      { taskId: 'cancel-child', cause: { kind: 'parent-cascade', parentTaskId: 'root' } },
    ])
    expect(recording.resumptions.map((item) => item.taskId)).toEqual(['resume-child'])
    expect(recording.activeChecks).toEqual(['active-child'])

    const noop = createNoopSchedulerDriver()
    await expect(noop.drive(request)).resolves.toBeUndefined()
    expect(noop.isTaskActive('anything')).toBe(false)
    const poison = createPoisonSchedulerDriver('rfc331-poison')
    await expect(poison.drive(request)).rejects.toThrow('rfc331-poison')
    expect(() => poison.isTaskActive('anything')).toThrow('rfc331-poison')
  })

  test('the single TaskEngine application adapter carries the required envelope and never leaks db', () => {
    const requests = driveRequestObjects()
    expect(requests).toHaveLength(1)
    for (const keys of requests) {
      expect([...keys].sort()).toEqual(
        expect.arrayContaining(['appHome', 'executionContext', 'signal', 'taskId']),
      )
      expect(keys.has('db')).toBe(false)
    }
    // RFC-478: the continuation dependency bag moved verbatim from services/task.ts into the test helpers.
    const task = source('packages/backend/tests/helpers/taskContinuationDependencies.ts')
    expect(task).toContain("schedulerDriver: Pick<SchedulerDriverPort, 'drive'>")
    expect(task).not.toContain('schedulerDriver?:')
  })
})

describeEachProvider('RFC-331 purpose-specific read models', (harness) => {
  test('status projection and legacy single-repo fallback preserve the old read shape', async () => {
    const db = harness.db
    await workflowFixture(db, {
      id: 'wf-rfc331',
      name: 'wf-rfc331',
      definition: JSON.stringify({ $schema_version: 3, inputs: [], nodes: [], edges: [] }),
      description: '',
      version: 1,
      schemaVersion: 3,
    })
    await taskFixture(db, {
      id: 'task-rfc331',
      name: 'task-rfc331',
      workflowId: 'wf-rfc331',
      workflowSnapshot: JSON.stringify({ $schema_version: 3, inputs: [], nodes: [], edges: [] }),
      repoPath: '/tmp/rfc331/repo',
      worktreePath: '/tmp/rfc331/worktree',
      baseBranch: 'main',
      branch: 'agent-workflow/task-rfc331',
      status: 'failed',
      errorSummary: 'fixture-error',
      inputs: '{}',
      startedAt: Date.now(),
      executionLineageId: 'task-rfc331',
      lineageSlotPathJson:
        '[{"stableNodeKey":"task-root","frozenOccurrenceKey":"task-rfc331","workflowRevision":null}]',
    })

    const reads = createTaskExecutionOwnReadModels(db)
    expect(await reads.statusProjection.find('task-rfc331')).toEqual({
      taskId: 'task-rfc331',
      status: 'failed',
      errorSummary: 'fixture-error',
    })
    // RFC-730: the call graph's workspace read moved to the task insight snapshot (same single-repo fallback).
    const snapshots = createTaskInsightSnapshotQuery(db)
    expect(await snapshots.find('task-rfc331')).toMatchObject({
      taskId: 'task-rfc331',
      worktreePath: wsRef('/tmp/rfc331/worktree'),
      repos: [{ mountPath: '', worktreePath: wsRef('/tmp/rfc331/worktree') }],
    })
    expect(await reads.statusProjection.find('missing')).toBeNull()
    expect(await snapshots.find('missing')).toBeNull()
  })
})

/** RFC-730: a task insight snapshot over the given mounts (the call targets read only the references). */
function snapshotOf(
  taskId: string,
  worktreePath: string,
  repos: readonly { mountPath: string; worktreePath: string }[],
): TaskInsightSnapshot {
  return {
    taskId,
    status: 'running',
    spaceKind: 'repo-group',
    generation: null,
    worktreePath: wsRef(worktreePath),
    baseCommit: null,
    repos: repos.map((repo) => ({
      mountPath: repo.mountPath,
      worktreePath: wsRef(repo.worktreePath),
      baseCommit: null,
    })),
  }
}

describe('RFC-331 purpose-specific read models', () => {
  test('call-graph keeps task-missing first and multi-repo unresolved behavior', async () => {
    await expect(
      getCallTargets(
        createCallGraphIndexCache(),
        { find: async () => null },
        'missing',
        'src/A.ts#A.run',
        localRevisionContent,
      ),
    ).rejects.toMatchObject({ code: 'task-not-found', category: 'not-found' })

    await expect(
      getCallTargets(
        createCallGraphIndexCache(),
        {
          find: async () =>
            snapshotOf('multi', '/unused', [
              { mountPath: 'a', worktreePath: '/unused/a' },
              { mountPath: 'b', worktreePath: '/unused/b' },
            ]),
        },
        'multi',
        'c/src/A.ts#A.run',
        localRevisionContent,
      ),
    ).rejects.toMatchObject({ code: 'call-target-repo-unresolved', category: 'not-found' })
  })
})

describe('RFC-331 architecture cuts', () => {
  // 预算而非性能门：这条断的是「三刀切齐 + consumer 只走 public + 生产语料不 import 测试拓扑」，
  // 判据是 AST 结构，与耗时无关。但它每次都要把 `packages/backend/src` 整棵树（>800 文件）解析一遍，
  // 本机单跑约 2s，CI 四分片同跑时曾整整卡满 bun 默认的 5s 上限而红
  // （run 33652905661，macos/ubuntu shard 3/4 各一次，实测 5909ms）。语料只会继续长，
  // 所以给一个说得出理由的显式预算，而不是等它再红一次。
  test('production corpus has all three cuts, public-only consumers and no test topology import', () => {
    const units = backendUnits(REPO_ROOT)
    expect(units.length).toBeGreaterThan(800)
    expect(
      [...RFC331_LEGACY_CONSUMERS].every((path) => units.some((unit) => unit.path === path)),
    ).toBe(true)
    expect(legacyDeepImports(units)).toEqual([...REGISTERED_PREEXISTING_DEEP_IMPORTS].sort())
    expect(topologyBoundaryViolations(units)).toEqual([])
  }, 30_000)

  test('each forbidden edge has an independent negative fixture', () => {
    const mutations = [
      sourceUnit(
        'packages/backend/src/services/task.ts',
        "import { runTaskWithTopology } from '@/services/scheduler'\n",
      ),
      sourceUnit(
        'packages/backend/src/services/scheduler.ts',
        "const task = await import('@/services/task')\n",
      ),
      sourceUnit(
        'packages/backend/src/modules/workspace-insight/application/callGraph/callTargets.ts',
        "import type { Task } from '@/services/task'\n",
      ),
      sourceUnit(
        // RFC-478: services/task.ts left the legacy consumer set; another registered consumer carries the fixture.
        // RFC-588: routes/tasks.ts left it too; the daemon application (still registered) carries the fixture.
        'packages/backend/src/bootstrap/daemonApplication.ts',
        "import { createTaskExecutionOwnReadModels } from '@/modules/task-execution/infrastructure/taskExecutionReadModels'\n",
      ),
      sourceUnit(
        'packages/backend/src/services/task.ts',
        "import { createTaskExecutionTestTopology } from '../../tests/helpers/taskExecutionTestTopology'\n",
      ),
    ]
    expect(mutations.map((unit) => topologyBoundaryViolations([unit]))).toEqual([
      ['task-to-scheduler:static-import'],
      ['scheduler-to-task:dynamic-import'],
      ['callgraph-to-task:static-import'],
      [
        'legacy-deep-import:packages/backend/src/bootstrap/daemonApplication.ts:@/modules/task-execution/infrastructure/taskExecutionReadModels',
      ],
      ['production-test-topology:packages/backend/src/services/task.ts'],
    ])
  })

  test('direct scheduler fixtures use the explicit test topology entry', () => {
    const testUnits = source('packages/backend/tests/helpers/taskExecutionTestTopology.ts')
    expect(testUnits).toContain('runTaskWithRealTestTopology')
    // RFC-412: the scheduler file is gone altogether.
    expect(() => source('packages/backend/src/services/scheduler.ts')).toThrow()
  })

  test('ephemeral status projector cannot create a second durable event path', () => {
    const unit = sourceUnit(
      'packages/backend/src/modules/task-execution/infrastructure/taskLifecycleWsProjector.ts',
      source(
        'packages/backend/src/modules/task-execution/infrastructure/taskLifecycleWsProjector.ts',
      ),
    )
    const specifiers = importEdges(unit).map((edge) => edge.specifier)
    // RFC-671: its frames go only to the two realtime topics it is handed (Task Execution's `./realtimeTopics` types);
    // it no longer reaches a process-wide broadcaster, and still nothing durable.
    expect(specifiers).toContain('./realtimeTopics')
    expect(specifiers).not.toContain('@/platform/websocket/broadcaster')
    expect(specifiers.some((value) => /outbox|sqliteStore|event-center/i.test(value))).toBe(false)
  })
})
