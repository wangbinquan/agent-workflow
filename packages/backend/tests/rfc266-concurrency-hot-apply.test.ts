import type { TaskExecutionPermitRegistry } from '@/modules/task-execution/application/ports/taskExecutionPermits'
import type { ChildTaskBudgetRuntime } from '@/modules/task-execution/infrastructure/childBudget'
// RFC-266 —— 并发参数保存即生效（含运行中任务与排队中节点）。
//
// 为什么这些测试存在：用户报「最大并发节点数改了也不立即生效」。核实属实——
// 全局闸虽是 daemon 级共享单例、`Semaphore.resize` 本身也正确（增容 drain 排队者、
// 缩容不抢占），但**唯一的 resize 调用方是 runTask**，所以保存的新值要等下一个
// 任务启动才被套上；没有新任务启动就永远不生效，正在排队等名额的节点也不会被放行。
// 这里锁定 PUT /api/config 作为线性化点：响应可观测时，三个池（agent / script /
// 每任务扇出）都已按新值生效。
//
// 另一条同等重要的断言：`deps.db` 必须与调度器持有的 DbClient 是**同一个对象**，
// 否则 WeakMap 键控会命中另一份预算，热生效表面成功、实际改不到跑任务的那把闸。

import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

import { join, resolve } from 'node:path'

import { loadConfig } from '@/platform/configuration/fileConfiguration'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  describeEachProviderHttpApplication,
  type ProviderHttpApplicationScope,
} from './helpers/providerHttpApplicationScope'
import type { ProviderHttpApplication } from './helpers/providerHttpApplication'
import { seedBuiltinRuntimes, updateRuntime } from './helpers/runtimeRegistryApplication'
import { runtimeRegistryPersistence } from './helpers/runtimeRegistryPersistence'
import { JS_TIMER_MAX_MS } from '@agent-workflow/shared'
import { createLogger } from '@/platform/logging/logger'
import { useScopedLogger } from './helpers/scopedLogger'

const TOKEN = 'd'.repeat(64)
const scopedLogger = useScopedLogger()

afterEach(() => {
  scopedLogger.restore()
})

interface Harness {
  executionPermits: TaskExecutionPermitRegistry
  /** RFC-533: the session's child-task budget. */
  childTaskBudget: ChildTaskBudgetRuntime
  db: PersistenceDb
  /**
   * 池的 scope key **按 provider 不同**（SQLite 用 db，PG 用 provider runtime），所以判据不能
   * 拿 `h.db` 当 key——那只在 SQLite 上成立，在 PG 上取到的是另一个命名空间里的空池，
   * 「PUT /api/config 应当当场改容量」就静默失效了（迁移当天 PG 侧三条红）。
   */
  poolScope: object
  configPath: string
  /** RFC-536: the application configuration's applied listeners. */
  configApplied: ProviderHttpApplication['configApplied']
  put: (patch: Record<string, unknown>) => Promise<Response>
}

// `slug` 保留在签名里只为让失败时看得出是哪条用例的装配；临时目录已由作用域拥有。
async function harness(scope: ProviderHttpApplicationScope, _slug: string): Promise<Harness> {
  const db = scope.harness.db
  await seedBuiltinRuntimes(runtimeRegistryPersistence(db))
  await updateRuntime(runtimeRegistryPersistence(db), 'opencode', { model: 'openai/gpt-5' })
  // 判据要**回读配置文件**证明 PUT 真的落盘了，所以 configPath 必须是应用实际读写的那一个
  // ——作用域现建的那份，不是用例自建的。
  const {
    app,
    appHome,
    executionPermits,
    childTaskBudget,
    configApplied,
    processConcurrencyScope: poolScope,
  } = await scope.open()
  const configPath = join(appHome, 'config.json')
  loadConfig(configPath)
  return {
    db,
    poolScope,
    executionPermits,
    childTaskBudget,
    configPath,
    configApplied,
    put: async (patch) =>
      await app.request('/api/config', {
        method: 'PUT',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      }),
  }
}

// RFC-359 AC-6：两个引擎各跑一遍。
describeEachProviderHttpApplication(
  'RFC-266 concurrency hot-apply',
  {
    token: TOKEN,
    opencodeVersion: null,
    dbVersion: 1,
    tempPrefix: 'aw-rfc266-hot-apply-',
  },
  (scope) => {
    test('PUT /api/config resizes both daemon pools before responding', async () => {
      const h = await harness(scope, 'pools')
      // 模拟一个已在跑的 daemon：两把闸已按旧值建立。
      const agent = h.executionPermits.getNodePoolSemaphore(h.poolScope, 'agent', 4)
      const script = h.executionPermits.getNodePoolSemaphore(h.poolScope, 'script', 4)

      const res = await h.put({ maxConcurrentNodes: 9, maxConcurrentScriptNodes: 2 })
      expect(res.status).toBe(200)

      // 响应可观测时即已生效，且是同一实例被 resize（换实例 = 预算分裂）。
      expect(agent.capacity).toBe(9)
      expect(script.capacity).toBe(2)
      expect(h.executionPermits.getNodePoolSemaphore(h.poolScope, 'agent', 9)).toBe(agent)
      expect(h.executionPermits.getNodePoolSemaphore(h.poolScope, 'script', 2)).toBe(script)
      expect(loadConfig(h.configPath).maxConcurrentScriptNodes).toBe(2)
    })

    // RFC-533 regression: the call depth's hot apply was dropped on 2026-09-01 (`d38ada9ed` removed the
    // `setMaxInvocationDepth(updated.maxInvocationDepth)` call while the settings page still says "applies on save"); a
    // saved depth only applied from the next root task. The save now hands the depth and the child cap to the session's
    // budget with the node pools.
    test('PUT /api/config applies the call depth and the child cap to the session budget', async () => {
      const h = await harness(scope, 'child-budget')
      expect(h.childTaskBudget.maxInvocationDepth(3)).toBe(3)
      const res = await h.put({ maxInvocationDepth: 5, maxActiveChildTasks: 2 })
      expect(res.status).toBe(200)
      // The depth judgment reads the saved value whatever the running task froze.
      expect(h.childTaskBudget.maxInvocationDepth(3)).toBe(5)
      expect(h.childTaskBudget.maxInvocationDepth(undefined)).toBe(5)
      // The saved cap is the budget's capacity from its first use (the task's seed no longer wins). `acquire` decides
      // synchronously — a grantable request comes back already resolved — so one microtask turn is the causal barrier:
      // the third request is still queued after it, and a released unit grants it within the next one (no sleep).
      const budget = await h.childTaskBudget.ensure(() => 8)
      const first = await budget.acquire([])
      const second = await budget.acquire([])
      let third = false
      void budget.acquire([]).then(() => {
        third = true
      })
      await Promise.resolve()
      expect(third).toBe(false)
      first.release()
      await Promise.resolve()
      expect(third).toBe(true)
      second.release()
      expect(loadConfig(h.configPath).maxInvocationDepth).toBe(5)
    })

    test('growing releases nodes ALREADY QUEUED for a slot — no launch required', async () => {
      const h = await harness(scope, 'grow')
      const agent = h.executionPermits.getNodePoolSemaphore(h.poolScope, 'agent', 1)
      const holder = await agent.acquire()

      let queuedEntered = false
      const queued = agent.acquire().then((release: () => void) => {
        queuedEntered = true
        return release
      })
      await Promise.resolve()
      expect(queuedEntered).toBe(false)

      const res = await h.put({ maxConcurrentNodes: 2 })
      expect(res.status).toBe(200)

      const releaseQueued = await queued // 未释放任何持有者就被放行
      expect(queuedEntered).toBe(true)
      releaseQueued()
      holder()
    })

    test('shrinking never preempts an in-flight node and does not refill past the new cap', async () => {
      const h = await harness(scope, 'shrink')
      const agent = h.executionPermits.getNodePoolSemaphore(h.poolScope, 'agent', 2)
      const r1 = await agent.acquire()
      const r2 = await agent.acquire()

      expect((await h.put({ maxConcurrentNodes: 1 })).status).toBe(200)
      expect(agent.capacity).toBe(1)

      let thirdEntered = false
      const third = agent.acquire().then((release: () => void) => {
        thirdEntered = true
        return release
      })
      r1() // 释放一个 → inUse 仍等于新容量，不得补位
      await Promise.resolve()
      expect(thirdEntered).toBe(false)

      r2()
      const r3 = await third
      expect(thirdEntered).toBe(true)
      r3()
    })

    test('a RUNNING task’s fan-out sub-pool is resized too', async () => {
      const h = await harness(scope, 'fanout')
      const taskId = 'rfc266-hot-apply-task'
      const sem = h.executionPermits.getTaskFanoutSem(taskId, 4)

      expect((await h.put({ multiProcessSubprocessConcurrency: 7 })).status).toBe(200)
      expect(sem.capacity).toBe(7)
      expect(h.executionPermits.getTaskFanoutSem(taskId, 7)).toBe(sem)

      // 注册表是模块级 Map，同进程内跨测试文件共享 —— 断言「本条目已回收」而不是
      // 「全局计数归零」，否则别的测试文件留下的条目会让这条假红。
      const before = h.executionPermits.taskFanoutPoolCount()
      h.executionPermits.gcTaskFanoutSem(taskId)
      expect(h.executionPermits.taskFanoutPoolCount()).toBe(before - 1)
      expect(h.executionPermits.getTaskFanoutSem(taskId, 7)).not.toBe(sem)
      h.executionPermits.gcTaskFanoutSem(taskId)
    })

    test('an unrelated patch leaves the pools at their configured capacities', async () => {
      const h = await harness(scope, 'unrelated')
      const agent = h.executionPermits.getNodePoolSemaphore(h.poolScope, 'agent', 4)
      const script = h.executionPermits.getNodePoolSemaphore(h.poolScope, 'script', 4)
      const lines: string[] = []
      scopedLogger.setStdoutWriter((line) => lines.push(line))
      expect((await h.put({ logLevel: 'debug' })).status).toBe(200)
      // 未变的键由 mergeDefaults 保持既有值 → resize 到同一容量，实例不换。
      expect(agent.capacity).toBe(4)
      expect(script.capacity).toBe(4)
      createLogger('settings-hot-apply-test').debug('debug level is live')
      expect(lines.some((line) => line.includes('debug level is live'))).toBe(true)
    })

    test('bounded Settings writes notify live consumers only after persistence', async () => {
      const h = await harness(scope, 'bounded-notify')
      const observed: number[] = []
      const unregister = h.configApplied.register((config) => {
        observed.push(config.periodicOrphanReconcileMs)
      })
      try {
        const accepted = await h.put({ periodicOrphanReconcileMs: 120_000 })
        expect(accepted.status).toBe(200)
        expect(loadConfig(h.configPath).periodicOrphanReconcileMs).toBe(120_000)
        expect(observed).toEqual([120_000])

        const rejected = await h.put({ defaultPerNodeTimeoutMs: JS_TIMER_MAX_MS + 1 })
        expect(rejected.status).toBe(422)
        expect((await rejected.json()) as { code?: string }).toMatchObject({
          code: 'config-invalid',
        })
        expect(observed).toEqual([120_000])
      } finally {
        unregister()
      }
    })

    test('the route reaches the SAME selected-provider scope the scheduler keys its pools by', () => {
      // RFC-349 之后路由不再取 DbClient；它只调用已选 provider 组装的
      // hot-apply command。SQLite compatibility 与 PostgreSQL production composition 都必须
      // 把同一 daemon scope 同时交给 scheduler pools 与 hot apply，否则修改会
      // 静默落到另一组 WeakMap 预算上。
      const routesSrc = readFileSync(
        resolve(
          import.meta.dir,
          '..',
          'src',
          'modules',
          'system-operations',
          'application',
          'applicationConfiguration.ts',
        ),
        'utf8',
      )
      expect(routesSrc).toContain('await deps.concurrencyHotApply.apply({')

      const serverSrc = readFileSync(
        resolve(import.meta.dir, '..', 'src', 'bootstrap/daemonHttpComposition.ts'),
        'utf8',
      )
      // RFC-533: the session's child-task budget is the third receiver (the cap and the call depth).
      expect(serverSrc).toMatch(
        /composeConfigConcurrencyHotApply\(\s*taskExecutionProvider\.processConcurrencyScope,\s*taskExecutionProvider\.executionPermits,\s*taskExecutionProvider\.childTaskBudget,?\s*\)/,
      )
      expect(serverSrc).toContain('resizeAllNodePools(daemonScope, {')

      const postgresqlSrc = readFileSync(
        resolve(import.meta.dir, '..', 'src', 'bootstrap', 'daemonApplication.ts'),
        'utf8',
      )
      const adapters = readFileSync(
        resolve(import.meta.dir, '..', 'src', 'bootstrap', 'daemonModules', 'adapters.ts'),
        'utf8',
      )
      expect(
        readFileSync(resolve(import.meta.dir, '../src/bootstrap/daemonSessionAdapters.ts'), 'utf8'),
      ).toMatch(
        /DAEMON_TASK_EXECUTION_ADAPTERS\.postgresql\(\{\s*db: input\.db,\s*runtime: input\.provider\.runtime,?\s*\}/,
      )
      expect(adapters).toContain('processConcurrencyScope: runtime')
      const bundle = readFileSync(
        resolve(import.meta.dir, '../src/bootstrap/daemonModules/taskExecution.ts'),
        'utf8',
      )
      expect(
        bundle.match(/processConcurrencyScope: input.adapters.processConcurrencyScope/g),
      ).toHaveLength(2)
      expect(postgresqlSrc).toContain('taskExecution: taskExecutionModules')
      expect(postgresqlSrc).toContain('adapters: adapter.taskExecution(input)')
      expect(postgresqlSrc).not.toContain('resizeAllNodePools(')
    })
  },
)
