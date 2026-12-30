// RFC-395 II-pre：守卫改锁生产路径或删除后的精确存量，保留原扫描判据。
// RFC-108 PR-B (AR-01) — per-node hard-timeout floor launch-path wiring lock.
//
// 为什么这条测试存在：`defaultPerNodeTimeoutMs`（config 默认 30min）在 RFC-108 之前
// 「定义了但消费方为零」——`resolveLaunchRuntimeConfig` 只返回 commitPush +
// maxConcurrentNodes，于是 default 配置下节点跑在「无硬超时」，hung-but-alive 的
// opencode 子进程实质永生。本测试锁定：
//   ① resolveLaunchRuntimeConfig 现在把 per-node timeout floor 从 settings 解析出来；
//   ② 该 resolver 已上移到共享模块 @/services/launchRuntimeConfig，被**所有**
//      scheduler-kicking 路由复用——tasks（start/resume/retry/repair）、fusions、
//      parked clarify/review resume（Codex 实现 gate P2：floor 须到达全部
//      TaskContinuationDependencies 构造点，不止 task 路由）。
//
// 注：per-task 预算（defaultPerTaskMaxDurationMs/Tokens）的自动接线在实现期被移出
// PR-B——存量 config 文件已持久化旧的 1h 默认值（loadConfig 无版本迁移），一旦消费
// 会把它当硬上限、limits ticker 取消任务，而 canceled 非 resumable（Codex 实现 gate
// P1）。per-node floor 已兜住 hung 子进程的成本/挂死，per-task 预算自动默认推后。
// RFC-746：那两个键从来没有接上，已经从配置里去掉；旧文件里还写着的照样能读，启动的任务不因此带上限。

import { readDaemonGraphSource } from './helpers/daemonGraphSource'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { DEFAULT_CONFIG } from '@agent-workflow/shared'

import { resolveLaunchRuntimeConfig } from './helpers/launchRuntimeConfig'

describe('RFC-108 T4 resolveLaunchRuntimeConfig — 接线 per-node timeout floor', () => {
  let tmp: string
  let path: string

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'aw-rfc108-cfg-'))
    path = join(tmp, 'config.json')
  })
  afterEach(() => rmSync(tmp, { recursive: true, force: true }))

  test('显式 defaultPerNodeTimeoutMs 从 settings 解析出来', async () => {
    writeFileSync(path, JSON.stringify({ $schema_version: 1, defaultPerNodeTimeoutMs: 120_000 }))
    expect((await resolveLaunchRuntimeConfig(path)).defaultPerNodeTimeoutMs).toBe(120_000)
  })

  test('default 配置也接线 30min floor（不再恒 undefined）', async () => {
    writeFileSync(path, JSON.stringify({ $schema_version: 1 }))
    const out = await resolveLaunchRuntimeConfig(path)
    expect(out.defaultPerNodeTimeoutMs).toBe(DEFAULT_CONFIG.defaultPerNodeTimeoutMs)
    expect(out.defaultPerNodeTimeoutMs).toBe(30 * 60 * 1000)
  })

  test('旧文件里写着的 per-task 预算不进启动参数（防 stale-config 误杀）', async () => {
    writeFileSync(path, JSON.stringify({ $schema_version: 1 }))
    const without = await resolveLaunchRuntimeConfig(path)
    writeFileSync(
      path,
      JSON.stringify({
        $schema_version: 1,
        defaultPerTaskMaxDurationMs: 3_600_000,
        defaultPerTaskMaxTotalTokens: 500_000,
      }),
    )
    expect(await resolveLaunchRuntimeConfig(path)).toEqual(without)
    expect(without).not.toHaveProperty('defaultPerTaskMaxDurationMs')
    expect(without).not.toHaveProperty('defaultPerTaskMaxTotalTokens')
  })
})

describe('RFC-108 T4 源码层接线断言（floor 覆盖全部 TaskContinuationDependencies 站点）', () => {
  const src = (rel: string): string =>
    rel === 'bootstrap/daemonStart.ts'
      ? readDaemonGraphSource()
      : readFileSync(join(import.meta.dir, '../src', rel), 'utf8')

  test('共享 resolver 读 defaultPerNodeTimeoutMs', () => {
    expect(src('modules/task-execution/application/launchConfiguration.ts')).toContain(
      'cfg.defaultPerNodeTimeoutMs',
    )
  })

  test('gate continuation and fusion share the session configuration floor', () => {
    const start = src('bootstrap/daemonStart.ts')
    const bundle = src('bootstrap/daemonModules/taskExecution.ts')
    expect(start).toContain('drive: runtime.driveHumanGateContinuation')
    expect(bundle).toContain('const fresh = await taskLaunchConfiguration.start()')
    expect(bundle).toContain('...runtimeConfigOpts(fresh)')
    expect(bundle).toContain('const gateContinuation = createGateContinuationDriver({')
    expect(src('modules/collaboration/inbound/http/clarifyRoutes.ts')).toContain(
      'requireClarifyOperations(operations).submitDecision({',
    )
    expect(src('modules/collaboration/inbound/http/reviewRoutes.ts')).toContain(
      'requireReviewOperations(operations).submitDecision({',
    )
    const providers = src('modules/task-execution/composition/providerRuntime.ts')
    // RFC-695: the application use case over the launch store's dependency factory.
    const fusions = [
      ...providers.matchAll(
        /fusion: createFusionEngineTaskOperations\(\s*createFusionEngineTaskDependencies\(\{([\s\S]*?)\}\)/g,
      ),
    ]
    expect(fusions).toHaveLength(1)
    for (const fusion of fusions)
      expect(fusion[1]).toContain('coordinator: dependencies.coordinatorFactory.session')
    expect(providers.match(/fusion: createFusionEngineTaskOperations\(/g)).toHaveLength(1)
  })

  test('fusion delegates runtime configuration to the factory engine envelope', () => {
    const factory = src('modules/task-execution/application/drive/taskDriveCoordinatorFactory.ts')
    expect(factory).toContain('...context.runtime.runtime,')
    expect(src('modules/knowledge-evolution/application/fusionOrchestration.ts')).toContain(
      'completionMode: deps.completionMode',
    )
    expect(src('modules/knowledge-evolution/inbound/http/fusionRoutes.ts')).not.toContain(
      'resolveLaunchRuntimeConfig',
    )
  })

  test('生产根启动不再用 per-task 预算 fallback（自动接线已移出）', () => {
    // RFC-486: the kernel moved to application, the task INSERT to the admission adapter.
    const taskSrc =
      src('modules/task-execution/application/launch/rootTaskLaunch.ts') +
      src('modules/task-execution/infrastructure/rootTaskAdmission.ts')
    expect(taskSrc).toContain('maxDurationMs: input.task.maxDurationMs ?? null')
    expect(taskSrc).not.toContain('deps.defaultPerTaskMaxDurationMs')
  })
})
