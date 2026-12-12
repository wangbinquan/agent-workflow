// RFC-395 II-pre：生产启动 / 延续依赖及工作区租约改接线，保留既有断言。
// RFC-048 — scheduler/runner passthrough source-level guard.
//
// Locks the data path that carries `config.subagentLiveCapture` from the
// HTTP / multipart route → TaskContinuationDependencies → RunTaskOptions →
// runNode(opts.subagentLiveCapture). A runtime end-to-end already runs in
// runner-subagent-live-capture.test.ts; this file pins down the wire so a
// future refactor can't silently drop the field somewhere in the middle of
// the chain.

import { readTaskAgentSources } from './helpers/taskAgentSource'
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { readTaskServiceSuccessors } from './helpers/taskServiceSuccessors'

const REPO = resolve(import.meta.dir, '..', '..', '..')

function read(p: string): string {
  return readFileSync(resolve(REPO, p), 'utf-8')
}

describe('RFC-048 subagentLiveCapture passthrough', () => {
  test('task engine RunTaskOptions declares the field', () => {
    const src = read(
      'packages/backend/src/modules/task-execution/composition/taskEngineRuntimeOptions.ts',
    )
    expect(src).toContain(
      'subagentLiveCapture?: { pollMs: number; consecutiveFailureLimit: number }',
    )
  })

  test('scheduler forwards opts.subagentLiveCapture into runNode (every call site)', () => {
    // RFC-405 / RFC-406: both agent-executor lanes (the DAG body and the workgroup host) add their
    // task-level run fields through the agent binding's one `withTaskRunFields`.
    const src =
      // RFC-412: the commit&push binding (no live subagent capture, as before) replaced services/scheduler.ts.
      read('packages/backend/src/modules/task-execution/composition/commitPushBinding.ts') +
      read('packages/backend/src/modules/task-execution/composition/wrapperMechanics.ts') +
      read('packages/backend/src/modules/task-execution/composition/agentNodeExecution.ts')
    const topology = read(
      'packages/backend/src/modules/task-execution/application/ports/taskExecutionTopology.ts',
    )
    const matches = src.match(/subagentLiveCapture: opts\.subagentLiveCapture/g) ?? []
    // RFC-060 PR-D added wrapper-fanout dispatch sites (dispatchFanoutShard +
    // dispatchFanoutAggregator); RFC-060 PR-E removed agent-multi's
    // runFanOutNode call site. RFC-164 added buildWorkgroupHooks.runHostNode.
    // Currently: agent-single + dispatchFanoutShard + dispatchFanoutAggregator
    // + workgroup runHostNode = 4. RFC-243 buildChildDeps 的第 5 处字面展开
    // 随 RFC-284 T20 收进 INHERITABLE_RUN_CONFIG_KEYS；RFC-331 再把 child resume
    // envelope 切成 buildChildRuntime.runConfig，下面同时锁登记、picker 与展开三段，
    // 保证子任务继承语义不变，计数仍是 4 个 runNode 直传点。
    // RFC-406：agent-single 与 workgroup host 两条 lane 都经 agent 绑定的同一个 `withTaskRunFields`
    // 补 task 级字段，直传点合成一处：fanout 分片 + 聚合 + agent 绑定 = 3；两条 lane 都只经
    // `ports.runtime.runAgent(` 发起，绑定的 `runAgent` 只用 `withTaskRunFields`。
    // RFC-407：fanout 分片 / 聚合两条线迁入 engine/node/agent-single/，同样只经 `ports.runtime.runAgent(`
    // 发起（旧调用逐项直传的 task 级字段与 `withTaskRunFields` 补的完全相同），直传点只剩 agent 绑定 = 1。
    expect(matches.length).toBe(1)
    for (const lane of [
      'packages/backend/src/modules/task-execution/engine/node/agent-single/runAgentSingleNode.ts',
      'packages/backend/src/modules/task-execution/engine/node/agent-single/runWorkgroupHost.ts',
      'packages/backend/src/modules/task-execution/engine/node/agent-single/runFanoutShard.ts',
      'packages/backend/src/modules/task-execution/engine/node/agent-single/runFanoutAggregator.ts',
    ]) {
      const body = read(lane)
      expect(body.match(/ports\.runtime\.runAgent\(/g), lane).toHaveLength(1)
      expect(body, lane).not.toContain('subagentLiveCapture')
    }
    expect(
      read('packages/backend/src/modules/task-execution/composition/agentNodeExecution.ts'),
    ).toContain(
      'runTaskAgentWithFamily(opts.taskAgentRuns, withTaskRunFields(opts, request), launch)',
    )
    expect(topology).toContain("'subagentLiveCapture',")
    // RFC-404: the child runtime picker moved with the call-node binding; RFC-420: into
    // application/childCallInheritance.ts, which the binding calls for both launch arms and the resume.
    expect(
      read('packages/backend/src/modules/task-execution/application/childCallInheritance.ts'),
    ).toContain('runConfig: pickInheritableRunConfig(parent.opts)')
    // RFC-359 AC-1（plan §5hn 批次二 ⑤）：`sqliteChildExecutionLaunchOperations.ts` 已随
    // 子任务启动合一删除，两个引擎共用 `childExecutionLaunchOperations.ts`。
    // 这份清单锁的是「每一条子启动路都把 runConfig 透传下去」，少一个文件不代表少一条路。
    // RFC-694: the child resume's inherit-parent run configuration moved with the resume to application.
    const childLaunchAdapters = [
      'packages/backend/src/modules/task-execution/infrastructure/taskExecutionRuntimeParticipants.ts',
      'packages/backend/src/modules/task-execution/application/taskResume.ts',
      // RFC-695: the child launch is task-execution's application use case.
      'packages/backend/src/modules/task-execution/application/launch/childTaskLaunch.ts',
    ]
      .map(read)
      .join('\n')
    expect(childLaunchAdapters).toContain('parent: request.runtime.runConfig')
    expect(childLaunchAdapters).toContain('parent: input.runtime.runConfig')
    const factory = read(
      'packages/backend/src/modules/task-execution/application/drive/taskDriveCoordinatorFactory.ts',
    )
    expect(factory).toContain('pickInheritableRunConfig(profile.runConfig.parent)')
    expect(factory).toContain('...context.runtime.runtime,')
  })

  test('TaskContinuationDependencies declares the field and the coordinator freezes it once for every drive path', () => {
    // RFC-478: the continuation dependency bag moved verbatim from services/task.ts into the test helpers, and the
    // rest of the file into task-execution; both stand in for it.
    const src = `${read('packages/backend/tests/helpers/taskContinuationDependencies.ts')}\n${readTaskServiceSuccessors()}`
    expect(src).toContain(
      'subagentLiveCapture?: { pollMs: number; consecutiveFailureLimit: number }',
    )
    // RFC-332 folds the former three hand-written runTask spreads into one
    // coordinator construction. The resolved immutable runtime profile is the
    // sole hand-off, so start/resume/retry cannot drift independently.
    // RFC-424: the test-only wrapper (and its own resolution of live capture) moved
    // to tests/helpers; the production run configuration is the bootstrap bundle's,
    // and it has exactly one spread point for this knob.
    const bundle = read('packages/backend/src/bootstrap/daemonModules/taskExecution.ts')
    expect(bundle.match(/subagentLiveCapture: fresh\.subagentLiveCapture/g)).toHaveLength(1)
    expect(bundle).toContain('async function runConfiguration()')
    expect(src).not.toContain('async runConfiguration()')
    const factory = read(
      'packages/backend/src/modules/task-execution/application/drive/taskDriveCoordinatorFactory.ts',
    )
    // The shared factory reads the run configuration on every drive.
    expect(factory).toContain('const live = await options.runConfiguration()')
    expect(factory).toContain('...context.runtime.runtime,')
    // 构造时解析一次的旧形状不许回来。
    expect(src).not.toContain('const runtime = resolveTaskDriveConfig({')
  })

  test('bootstrap assembles subagentLiveCapture while the route stays provider-neutral', () => {
    // RFC-159 T2: resolveSubagentLiveCapture + buildStartTaskDeps moved to
    // @/services/startTaskDeps (shared with the scheduled-task scheduler). The wire
    // is unchanged — buildStartTaskDeps resolves the value and conditionally spreads
    // it into TaskContinuationDependencies.
    const deps = read('packages/backend/tests/helpers/startTaskDeps.ts')
    expect(deps).toContain('function resolveSubagentLiveCapture(')
    expect(deps).toContain('...(subagentLiveCapture !== undefined ? { subagentLiveCapture } : {})')
    // RFC-382: each session gets capture from the bundle's live configuration.
    for (const path of ['packages/backend/src/bootstrap/daemonApplication.ts'])
      expect(read(path)).toContain('composeDaemonTaskExecutionModules({')
    const assembly = read('packages/backend/src/bootstrap/daemonModules/taskExecution.ts')
    expect(assembly).toContain('const fresh = await taskLaunchConfiguration.start()')
    expect(assembly).toContain('{ subagentLiveCapture: fresh.subagentLiveCapture }')

    // RFC-359 AC-1（plan §5hn 批次二 ⑥⑦）改锚：multipart 那条路原本自己
    // `resolveSubagentLiveCapture(deps.configPath)` 一次、喂给两条交接
    //（`services/multipartTaskStart.ts`，已整份删除）。它现在与 PostgreSQL 共用启动参与者，
    // 这个旋钮随协调器的依赖束走（`buildStartTaskDeps` / `resolveLaunchRuntimeConfig`），
    // 装配方解析一次交给协调器——路由仍然一个字都不自解析（下面那条负锁不变）。
    const startTaskDeps = read('packages/backend/tests/helpers/startTaskDeps.ts')
    expect(startTaskDeps).toContain('resolveSubagentLiveCapture(configPath)')
    const route = read('packages/backend/src/modules/task-execution/inbound/http/taskRoutes.ts')
    expect(route).not.toContain('DbClient')
    expect(route).not.toContain('buildStartTaskDeps(')
  })

  test('runner declares the option and falls back to compile-time defaults when omitted', () => {
    const src = readTaskAgentSources()
    expect(src).toContain(
      'subagentLiveCapture?: { pollMs: number; consecutiveFailureLimit: number }',
    )
    // The fallback chain — both literal defaults must be present so omitted
    // callers degrade to the same numbers the shared DEFAULT_SUBAGENT_LIVE_CAPTURE
    // const locks in.
    expect(src).toContain('opts.subagentLiveCapture?.pollMs ?? 1500')
    expect(src).toContain('opts.subagentLiveCapture?.consecutiveFailureLimit ?? 5')
  })
})
