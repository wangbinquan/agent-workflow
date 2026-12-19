// RFC-395 II-pre：生产启动 / 延续依赖及工作区租约改接线，保留既有断言。
// RFC-284 T20（§4）—— buildChildRuntime/buildChildDeps 子任务继承面的双向锁。
//
// 方向一（防漏配）：INHERITABLE_RUN_CONFIG_KEYS 是唯一登记，buildChildRuntime
// 生成窄义 resume envelope，buildChildDeps 再整体透传；picker 语义与旧逐字段
// `!== undefined` 展开逐字节同构（undefined 不落键、appHome 必填恒在）。
// 方向二（防顺手多配）：处置表以 `satisfies Record<keyof RunTaskOptions, …>`
// 编译期穷尽——RunTaskOptions 新增任何字段，此文件不表态就不编译；把 dropped
// 改标 inherit 还要同时动 registry 与本文件两处快照，评审必然可见。
// dropped 侧 10 键的逐字段处置（design §4 路 2 P2 要求的登记表；T30 修配后
// script 两键已离开本组，处置理由保留如下供追溯）：
//   - scriptInterpreters / scriptDepsInstallTimeoutMs：已随 RFC-284 T30 修配
//     **转 inherit**（用户拍板）——追查发现根任务同样断线（launch 臂 runtime
//     携带、TaskContinuationDependencies 缺席、runtimeConfigOpts 丢弃），根侧修通 + 子任务
//     下传一并落地（proposal C9）。
//   - codeHostConnections / codeHostFetch：**刻意不下传（T30 更正原「疑似漏配」
//     判读）**——scheduler 在消费点自带 keyfile 自解析兜底
//     （`opts.codeHostConnections ?? resolveCodeHostConnectionsFromKeyFile`，
//     scheduler.ts）；opts 注入是纯测试缝，子任务与根任务同样走自解析，无断线。
//   - fanoutMaxShardTotal：仍回落引擎默认常量（256），会话配置投影不提供此键。
//   - RFC-386: 内建 commit/merge Agent 设置与提炼观察者
//     由工厂每次读会话实时配置（session-live），不经父快照继承；以前实际上回落
//     默认设置且无观察者，原注释所称「子任务 launch 亦重解析」直到本 RFC 才成立。
//     commitPushExcludePatterns 仍按登记继承，父值覆盖会话；不改变是否提交 / 推送。
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  INHERITABLE_RUN_CONFIG_KEYS,
  pickInheritableRunConfig,
} from '@/modules/task-execution/application/ports/taskExecutionTopology'
import type { RunTaskOptions } from '../src/modules/task-execution/composition/taskEngineRuntimeOptions'

type Disposition = 'per-task' | 'inherit' | 'session-live' | 'intent-kind' | 'dropped-registered'

const DISPOSITION = {
  taskId: 'per-task',
  log: 'per-task',
  signal: 'per-task',
  // RFC-328: every child submits/claims its own intent; parent epoch authority
  // is never inherited across the call boundary.
  executionContext: 'per-task',
  // RFC-347: the daemon driver injects the one delegated factory at every
  // drive boundary; it is not serialized through the child run-config bag.
  identityAccess: 'dropped-registered',
  persistence: 'dropped-registered',
  memoryInjectionQueries: 'dropped-registered',
  memorySnapshots: 'dropped-registered',
  // RFC-371: each child receives its selected accounting participant from bootstrap.
  observationInvocations: 'dropped-registered',
  runtimeSessionLeases: 'dropped-registered',
  runtimeRegistry: 'dropped-registered',
  // RFC-360: the daemon injects a live transaction selection adapter for each drive.
  nodeRunRuntime: 'dropped-registered',
  // RFC-370: the live content service is re-bound by every child drive.
  nodeRunPrompts: 'dropped-registered',
  portArtifacts: 'dropped-registered',
  taskAgentRuns: 'dropped-registered',
  // RFC-370: each child selects its complete script family at its own drive.
  taskScriptRuns: 'dropped-registered',
  // The complete factory is re-supplied; a parent canonical scene is never inherited.
  isolationWorkspaces: 'dropped-registered',
  // Each child reuses its selected factory and binds its own repository workspaces.
  repositoryGitWorkspaces: 'dropped-registered',
  // RFC-725: the deployment's workspace git operations are re-supplied by the registered participants.
  workspaceGitOperations: 'dropped-registered',
  // RFC-370: each child binds the selected profiles at its own runtime composition.
  workspaceExcludeProfiles: 'dropped-registered',
  // RFC-370: the selected driver binds current settings for every child drive.
  operationConfiguration: 'dropped-registered',
  taskDagCollaboration: 'dropped-registered',
  collaborationRuntime: 'dropped-registered',
  workgroupTurns: 'dropped-registered',
  childLaunch: 'dropped-registered',
  // RFC-669: the application's task topic and its node status port are re-supplied to every drive.
  realtime: 'dropped-registered',
  nodeStatus: 'dropped-registered',
  dynamicWorkflow: 'dropped-registered',
  executionPermits: 'dropped-registered',
  processConcurrencyScope: 'dropped-registered',
  appHome: 'inherit',
  binaryOverride: 'inherit',
  configPath: 'inherit',
  defaultPerNodeTimeoutMs: 'inherit',
  defaultNodeRetries: 'inherit',
  // RFC-313: 与重试预算同族的全局执行策略，子任务同样继承。
  sessionRestartBudget: 'inherit',
  defaultRuntime: 'inherit',
  maxConcurrentNodes: 'inherit',
  maxConcurrentScriptNodes: 'inherit',
  maxConcurrentCodeHostCalls: 'inherit',
  codeHostRequestTimeoutMs: 'inherit',
  codeHostResponseMaxBytes: 'inherit',
  multiProcessSubprocessConcurrency: 'inherit',
  maxActiveChildTasks: 'inherit',
  maxInvocationDepth: 'inherit',
  subagentLiveCapture: 'inherit',
  scriptInterpreters: 'inherit',
  scriptDepsInstallTimeoutMs: 'inherit',
  fanoutMaxShardTotal: 'dropped-registered',
  codeHostConnections: 'dropped-registered',
  // RFC-449: injected with the connections by the same registered participants.
  codeHostRequests: 'dropped-registered',
  codeHostFetch: 'dropped-registered',
  repositoryPublicationTransport: 'dropped-registered',
  // RFC-304: the daemon generation fencing MR leases. INHERITED, unlike the
  // service instances above — it identifies the process, and a child task runs
  // in the same one. Giving a child a different generation would make it treat
  // its own parent's live leases as void and take an MR out from under it.
  daemonGeneration: 'inherit',
  commitPushModel: 'session-live',
  commitPushRuntime: 'session-live',
  commitPushMaxRepairRetries: 'session-live',
  commitPushDiffMaxBytes: 'session-live',
  commitPushExcludePatterns: 'inherit',
  commitPushLang: 'session-live',
  ensureWorkspaceProfiles: 'intent-kind',
  mergeAgentModel: 'session-live',
  mergeAgentRuntime: 'session-live',
  // RFC-386: the factory supplies the session observer after reading live configuration.
  agentRunSettled: 'session-live',
} as const satisfies Record<keyof RunTaskOptions, Disposition>

const keysWith = (d: Disposition): string[] =>
  Object.entries(DISPOSITION)
    .filter(([, v]) => v === d)
    .map(([k]) => k)
    .sort()

describe('RFC-284 T20 — 子任务继承面双向锁', () => {
  test('inherit 标签集 ≡ INHERITABLE_RUN_CONFIG_KEYS（登记单源，双向集合相等）', () => {
    expect(keysWith('inherit')).toEqual([...INHERITABLE_RUN_CONFIG_KEYS].sort())
  })

  test('dropped 集合明确登记快照（改标签必须动这里，评审可见）', () => {
    expect(keysWith('dropped-registered')).toEqual(
      [
        'fanoutMaxShardTotal',
        'identityAccess',
        'persistence',
        'memoryInjectionQueries',
        // RFC-399 A10: the memory snapshot port is supplied by bootstrap like the injection queries.
        'memorySnapshots',
        'observationInvocations',
        'runtimeSessionLeases',
        'runtimeRegistry',
        'nodeRunRuntime',
        'nodeRunPrompts',
        'taskAgentRuns',
        'taskScriptRuns',
        'portArtifacts',
        'isolationWorkspaces',
        'repositoryGitWorkspaces',
        'workspaceGitOperations',
        'workspaceExcludeProfiles',
        'operationConfiguration',
        'taskDagCollaboration',
        'collaborationRuntime',
        'workgroupTurns',
        'childLaunch',
        'realtime',
        'nodeStatus',
        'dynamicWorkflow',
        'executionPermits',
        'processConcurrencyScope',
        'codeHostConnections',
        'codeHostRequests',
        'codeHostFetch',
        'repositoryPublicationTransport',
      ].sort(),
    )
  })

  test('RFC-386: live session settings and intent-kind policy are explicit', () => {
    expect(keysWith('session-live')).toEqual([
      'agentRunSettled',
      'commitPushDiffMaxBytes',
      'commitPushLang',
      'commitPushMaxRepairRetries',
      'commitPushModel',
      'commitPushRuntime',
      'mergeAgentModel',
      'mergeAgentRuntime',
    ])
    expect(keysWith('intent-kind')).toEqual(['ensureWorkspaceProfiles'])
  })

  test('picker 与登记面同构：全值透传含 RFC-308 policy，undefined 不落键', () => {
    const full: RunTaskOptions = {
      daemonGeneration: 'gen-1',
      taskId: 't1',
      appHome: '/home',
      binaryOverride: ['bin'],
      configPath: '/cfg.json',
      defaultPerNodeTimeoutMs: 1,
      defaultNodeRetries: 2,
      sessionRestartBudget: 1,
      defaultRuntime: 'opencode',
      maxConcurrentNodes: 3,
      maxConcurrentScriptNodes: 4,
      maxConcurrentCodeHostCalls: 5,
      codeHostRequestTimeoutMs: 6,
      codeHostResponseMaxBytes: 7,
      multiProcessSubprocessConcurrency: 8,
      maxActiveChildTasks: 9,
      maxInvocationDepth: 10,
      subagentLiveCapture: { pollMs: 11, consecutiveFailureLimit: 12 },
      // T30 修配转正两键（RFC-253）：现在必须出现在 picker 输出里
      scriptInterpreters: { python: '/py' },
      scriptDepsInstallTimeoutMs: 13,
      commitPushExcludePatterns: ['*.trace'],
      // dropped 侧给值：绝不能出现在 picker 输出里
      fanoutMaxShardTotal: 99,
      commitPushModel: 'm',
    }
    const picked = pickInheritableRunConfig(full)
    expect(Object.keys(picked).sort()).toEqual([...INHERITABLE_RUN_CONFIG_KEYS].sort())
    expect(picked.appHome).toBe('/home')
    expect(picked.subagentLiveCapture).toEqual({ pollMs: 11, consecutiveFailureLimit: 12 })
    expect(picked.scriptInterpreters).toEqual({ python: '/py' })
    expect(picked.scriptDepsInstallTimeoutMs).toBe(13)
    expect('fanoutMaxShardTotal' in picked).toBe(false)
    expect('commitPushModel' in picked).toBe(false)

    const sparse = pickInheritableRunConfig({
      taskId: 't2',
      appHome: '/h2',
    })
    expect(Object.keys(sparse)).toEqual(['appHome']) // undefined 不落键（exactOptional 同构）
  })

  test('源码锁：child runtime 只经单一 picker 构造、deps 整体透传且旧逐字段展开归零', () => {
    // RFC-404：buildChildRuntime 随调用节点的绑定迁到 composition/childCallNodeExecution.ts；
    // 两条发起臂与续跑都由绑定补 runtime，engine 主体只组装本节点的请求、不碰 task 级继承面。
    // RFC-420：buildChildRuntime 本体迁入 application/childCallInheritance.ts，三处调用仍在绑定。
    const taskExecution = resolve(import.meta.dir, '..', 'src', 'modules', 'task-execution')
    const src = readFileSync(
      resolve(taskExecution, 'composition', 'childCallNodeExecution.ts'),
      'utf8',
    )
    const inheritance = readFileSync(
      resolve(taskExecution, 'application', 'childCallInheritance.ts'),
      'utf8',
    )
    const start = inheritance.indexOf('function buildChildRuntime')
    expect(start).toBeGreaterThan(-1)
    const section = inheritance.slice(start, inheritance.indexOf('\n}\n', start))
    expect(section).toContain('runConfig: pickInheritableRunConfig(parent.opts)')
    expect(src).not.toContain('function buildChildRuntime')
    const between = (from: string, to: string): string => {
      const begin = src.indexOf(from)
      const end = src.indexOf(to, begin)
      expect(begin, from).toBeGreaterThan(-1)
      expect(end, to).toBeGreaterThan(begin)
      return src.slice(begin, end)
    }
    expect(between('launchWorkflow: (request) =>', 'launchWorkgroup:')).toContain(
      'runtime: buildChildRuntime(state)',
    )
    expect(between('launchWorkgroup: (request) =>', 'resumeChild:')).toContain(
      'runtime: buildChildRuntime(state)',
    )
    expect(between('resumeChild: async (childTaskId) =>', 'cancelChild:')).toContain(
      'const childRuntime = buildChildRuntime(state)',
    )
    for (const key of INHERITABLE_RUN_CONFIG_KEYS) {
      expect(section.includes(`opts.${key}`)).toBe(false)
      expect(section.includes(`state.opts.${key}`)).toBe(false)
    }
    const childCall = (file: string): string =>
      readFileSync(resolve(taskExecution, 'engine', 'node', 'shared', 'child-call', file), 'utf8')
    for (const file of ['runChildCallNode.ts', 'launchChildCall.ts']) {
      const body = childCall(file)
      expect(body, file).not.toContain('buildChildRuntime')
      expect(body, file).not.toContain('pickInheritableRunConfig')
      expect(body, file).not.toContain('runConfig')
      expect(body, file).not.toContain('schedulerDriver')
    }
    const launch = childCall('launchChildCall.ts')
    for (const call of ['ports.children.launchWorkflow({', 'ports.children.launchWorkgroup({']) {
      const at = launch.indexOf(call)
      expect(at, call).toBeGreaterThan(-1)
      const end = launch.indexOf('\n  })', at)
      expect(end, call).toBeGreaterThan(at)
      // The node's launch request never carries the task-level runtime; the binding adds it.
      expect(launch.slice(at, end), call).not.toMatch(/\bruntime:/)
    }
  })
})
