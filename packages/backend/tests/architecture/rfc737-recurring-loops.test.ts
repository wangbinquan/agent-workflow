// RFC-737 — 业务模块里每一处常驻的循环都有主。
//
// 为什么有这一条：任务后台里有六个循环，2026-12 之前没有登记在生命周期程序里，也没有谁拦得住第七个：RFC-529 只看“谁直接调全局的
// `setInterval`”，RFC-379 只看“谁另写一份作业名单”。循环有三种写法（`recurringLoops.ts`），这里把认到的每一处与下面的清单逐条比，
// 每一条说清它归谁：
//   · job —— 它是哪个作业的，名字必须在生命周期程序的表里；
//   · within —— 只在一次调用之内，写明是什么调用；
//   · heldBy —— 由谁持有、随它关闭（只有两处，它们不可能是表里的作业）。
// 多一处、少一处、作业名对不上、没有理由，都红。装配文件里不许有任何定时器。
import { describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import ts from 'typescript'
import {
  DAEMON_BACKGROUND_JOBS,
  DAEMON_INSTANCE_JOBS,
  DAEMON_RUNTIME_JOBS,
} from '../../src/bootstrap/daemonLifecycleProgram'
import { backendUnits, isModuleUnit, sourceUnit, type SourceUnit } from './census'
import { calleeName, recurringLoops } from './recurringLoops'
import { isWiringFile } from './wiringFiles'

const ROOT = resolve(import.meta.dir, '../../../..')
const MODULES = 'packages/backend/src/modules/'
const CORPUS_TIMEOUT = 30_000

type Owner =
  | { readonly job: string | readonly string[] }
  | { readonly within: string }
  | { readonly heldBy: string }

/** `<file> <symbol> <kind>` → whose it is. */
const OWNERS: Readonly<Record<string, Owner>> = {
  // --- 作业 -----------------------------------------------------------------------------------------------------------
  'collaboration/application/humanGateContinuationWorker.ts createHumanGateContinuationWorkerDefinition timer':
    { job: 'human-gate-continuation' },
  'integration/application/mrTerminalControlWorker.ts MrTerminalControlWorker.start timer': {
    job: 'webhook-terminal-control',
  },
  'integration/application/mrTerminalControlWorker.ts MrTerminalControlWorker.finishAttempt rearmed-timeout':
    { job: 'webhook-terminal-control' },
  'intent/application/queuedResumption.ts createQueuedIntentResumption.admit waiting-loop': {
    job: 'intent-queued-resumption',
  },
  'resource-catalog/application/mcps/runtimeDiagnostics.ts McpDiagnosticsApplication.installReconcileTimer timer':
    { job: 'mcp-runtime-tests' },
  'resource-catalog/application/mcps/runtimeDiagnostics.ts McpDiagnosticsApplication.scheduleIdleTimer rearmed-timeout':
    { job: 'mcp-runtime-tests' },
  'resource-catalog/infrastructure/crewstation/mcpDiagnosticsEffects.ts createCrewStationMcpDiagnosticsEffects.setInterval timer':
    { job: 'mcp-runtime-tests' },
  'resource-catalog/infrastructure/local/mcpDiagnosticsEffects.ts createLocalMcpDiagnosticsEffects.setInterval timer':
    { job: 'mcp-runtime-tests' },
  'run-observability/application/projection/jobs.ts intervalJob.start waiting-loop': {
    job: [
      'observation-backfill',
      'observation-retention',
      'observation-hint-merger',
      'observation-version-poller',
    ],
  },
  'run-observability/application/projection/jobs.ts createProjectionJobs.drainWorker waiting-loop':
    { job: 'observation-projection' },
  'run-observability/application/projection/jobs.ts createProjectionJobs.start waiting-loop': {
    job: 'observation-projection',
  },
  'run-observability/application/projection/jobs.ts createProjectionJobs waiting-loop': {
    job: 'observation-retention',
  },
  'run-observability/application/statistics/statisticJobs.ts createStatisticJobs.start waiting-loop':
    { job: 'observation-statistic-jobs' },
  'source-control/infrastructure/crewstation/workspaceLifecycle.ts hostedWorkspaceLifecycleOwner.run waiting-loop':
    { job: 'hosted-workspace-lifecycle' },
  'source-control/infrastructure/local/repositoryBatchImport.ts startBatchImportGc timer': {
    job: 'batch-import-gc',
  },
  'source-control/infrastructure/local/repositoryMirrorAutoRefresh.ts createSubmoduleRefreshLoop timer':
    { job: 'submodule-refresh' },
  'task-execution/infrastructure/crewstation/executionSettler.ts createHostedExecutionSettler.run waiting-loop':
    { job: 'hosted-execution-settlement' },
  'task-execution/infrastructure/crewstation/workspaceCommandReconciliation.ts createHostedWorkspaceCommandReconciliation.run waiting-loop':
    { job: 'hosted-workspace-command-reconciliation' },

  // --- 由谁持有、随它关闭 ------------------------------------------------------------------------------------------------
  'system-operations/infrastructure/crewstation/crewStationExecutionAuthority.ts createCrewStationExecutionAuthority.schedule rearmed-timeout':
    {
      heldBy:
        '托管实例的执行权：续约从启动跑到交还执行权为止；后台作业要等它给出执行权才启动，它自己不可能是表里的作业',
    },
  'run-observability/application/statistics/resultCache.ts createResultCache.schedulePending rearmed-timeout':
    { heldBy: '统计结果的缓存：一条结果过期后延后刷新一次，随应用关闭；没有人看的统计不刷新' },

  // --- 只在一次调用之内 ---------------------------------------------------------------------------------------------------
  'run-observability/application/statistics/statisticJobs.ts createStatisticJobs.run waiting-loop':
    { within: '一个统计任务：读连接都在忙时退一步再试' },
  'runtime-management/infrastructure/drivers/opencode/subagentLiveCapture.ts startLiveSubagentCapture timer':
    { within: '一次 OpenCode 运行：运行期间把子代理的会话搬过来' },
  'source-control/infrastructure/crewstation/taskWorkspace.ts createHostedTaskWorkspaces.ready waiting-loop':
    { within: '一次开工作区：等平台把它准备好' },
  'source-control/infrastructure/crewstation/taskWorkspace.ts createHostedTaskWorkspaces.allocate waiting-loop':
    { within: '一次开工作区：平台一时没有名额就再问' },
  'source-control/infrastructure/crewstation/taskWorkspace.ts createHostedTaskWorkspaces.replace waiting-loop':
    { within: '一次换工作区：等旧的退掉' },
  'source-control/infrastructure/crewstation/workspaceImageUpgrade.ts createHostedWorkspaceImageUpgrades.upgrade waiting-loop':
    { within: '一次工作区镜像升级：等平台那边做完' },
  'source-control/infrastructure/crewstation/workspaceImageUpgrade.ts createHostedWorkspaceImageUpgrades.upgradeOnDemand waiting-loop':
    { within: '用到工作区时的一次升级：等别人正在做的那一次' },
  'system-operations/infrastructure/crewstation/databaseBackups.ts createHostedDatabaseBackups.startHeartbeat timer':
    { within: '一次数据库备份：备份期间报平安' },
  'system-operations/infrastructure/crewstation/databaseBackups.ts createHostedDatabaseBackups.failBuilding waiting-loop':
    { within: '一次失败的备份：把它记成失败，数据库一时不可用就再试' },
  'system-operations/infrastructure/databaseMigrationCoordinator.ts createDatabaseMigrationCoordinator.afterRunSettles waiting-loop':
    { within: '一条换数据库的命令：等正在跑的那一步结束' },
  'system-operations/infrastructure/local/autoUpgradeSessionLock.ts createAutoUpgradeSessionLock.takeover waiting-loop':
    { within: '一次自动升级：等旧进程退出' },
  'system-operations/infrastructure/local/autoUpgradeSessionLock.ts createAutoUpgradeSessionLock.acquire waiting-loop':
    { within: '一次自动升级：等另一次升级结束' },
  'system-operations/infrastructure/local/autoUpgradeTestHooks.ts autoUpgradeTestCheckpoint waiting-loop':
    { within: '升级用例的停顿点：等用例放行，平时不停' },
  'system-operations/infrastructure/local/epochSwitchQuiesce.ts createLocalEpochQuiesce.quiesce waiting-loop':
    { within: '一次数据格式切换：等启动锁空出来' },
  'system-operations/infrastructure/local/nativeDaemonStartupLease.ts acquireStartLock.waitUpgrade waiting-loop':
    { within: '一次启动：等正在进行的升级' },
  'system-operations/infrastructure/local/nativeDaemonStartupLease.ts acquireStartLock waiting-loop':
    { within: '一次启动：拿启动锁' },
  'task-execution/application/effectResourceWait.ts waitForEffectResourceTurn waiting-loop': {
    within: '一次外部操作：等别的操作让出同一份资源',
  },
  'task-execution/engine/node/shared/child-call/runChildCallNode.ts runChildCallNode waiting-loop':
    { within: '一次子任务调用：等子任务结束' },
  'task-execution/engine/node/shared/child-call/runChildCallNode.ts runChildCallNode timer': {
    within: '一次子任务调用：等待期间看父任务有没有被取消',
  },
  'task-execution/infrastructure/childBudget.ts ChildTaskBudget.ensureWarnTimer timer': {
    within: '子任务在排队等名额的时候：等得太久就记一行，没有人等就停',
  },
  'task-execution/infrastructure/crewstation/execution.ts untilPlatformAnswers waiting-loop': {
    within: '一次托管执行：平台一时没有回答就再问',
  },
  'task-execution/infrastructure/crewstation/execution.ts createHostedExecution.sendCancelUntilAccepted waiting-loop':
    { within: '一次托管执行的取消：直到平台收下' },
  'task-execution/infrastructure/crewstation/execution.ts createHostedExecution.submit waiting-loop':
    { within: '一次托管执行的提交：直到平台收下' },
  'task-execution/infrastructure/crewstation/execution.ts createHostedExecution.observe waiting-loop':
    { within: '一次托管执行：看到它结束' },
  'task-execution/infrastructure/crewstation/isolationExecutions.ts createHostedIsolationExecutions.endAll waiting-loop':
    { within: '一次拆掉节点的隔离目录：等还在里面做事的执行结束' },
  'task-execution/infrastructure/deferredRepositoryPreparation.ts runDeferredRepoPreparation waiting-loop':
    { within: '一个任务的仓库准备：失败后隔一会儿再试，次数有限' },
  'task-execution/infrastructure/executionWatch.ts createTaskTerminalWatch.watch timer': {
    within: '一次等任务结束的观察：任务结束或不再有人等就停',
  },
  'task-execution/infrastructure/taskDriverLifecycle.ts startOwnerHeartbeat timer': {
    within: '一次任务驱动：驱动期间续它的主人记录',
  },
}

const JOBS = new Set<string>(
  [...DAEMON_RUNTIME_JOBS, ...DAEMON_BACKGROUND_JOBS, ...DAEMON_INSTANCE_JOBS].map(({ id }) => id),
)
const UNITS = backendUnits(ROOT)

function loopsOf(units: readonly SourceUnit[]): string[] {
  return units
    .filter(isModuleUnit)
    .flatMap((unit) =>
      recurringLoops(unit).map(
        ({ symbol, kind }) => `${unit.path.slice(MODULES.length)} ${symbol} ${kind}`,
      ),
    )
    .sort()
}

/** What the ledger says wrongly: a job the program does not know, or an owner without a reason. */
export function ownerErrors(owners: Readonly<Record<string, Owner>>): string[] {
  return Object.entries(owners).flatMap(([loop, owner]) => {
    if ('job' in owner)
      return [owner.job]
        .flat()
        .filter((job) => !JOBS.has(job))
        .map((job) => `${loop}: no job ${job}`)
    const reason = 'within' in owner ? owner.within : owner.heldBy
    return reason.trim().length < 8 ? [`${loop}: no reason`] : []
  })
}

/** Every clock call of an assembly file. */
export function wiringTimers(units: readonly SourceUnit[]): string[] {
  return units
    .filter((unit) => isWiringFile(unit.path))
    .flatMap((unit) => {
      const found: string[] = []
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && /^(?:setTimeout|setInterval)$/.test(calleeName(node)))
          found.push(`${unit.path} ${calleeName(node)}`)
        ts.forEachChild(node, visit)
      }
      visit(unit.source)
      return [
        ...found,
        ...recurringLoops(unit).map(({ symbol, kind }) => `${unit.path} ${symbol} ${kind}`),
      ]
    })
}

test(
  '每一处常驻的循环都有主，清单与代码逐条相等',
  () => {
    expect(UNITS.length).toBeGreaterThanOrEqual(3000)
    expect(loopsOf(UNITS)).toEqual(Object.keys(OWNERS).sort())
    expect(ownerErrors(OWNERS)).toEqual([])
    expect(Object.values(OWNERS).filter((owner) => 'heldBy' in owner)).toHaveLength(2)
  },
  CORPUS_TIMEOUT,
)

test(
  '装配文件里没有定时器',
  () => {
    expect(wiringTimers(UNITS)).toEqual([])
  },
  CORPUS_TIMEOUT,
)

describe('负对照', () => {
  const loops = (text: string) =>
    loopsOf([sourceUnit(`${MODULES}x/application/a.ts`, text)]).map((line) =>
      line.slice('x/application/a.ts '.length),
    )

  test('一拍交给平台或时钟的，注入的定时器也算', () => {
    expect(
      loops('export function a() { startInterval({ owner: "x", everyMs: 1, tick }) }'),
    ).toEqual(['a timer'])
    expect(loops('class A { b() { this.deps.effects.setInterval(() => {}, 5) } }')).toEqual([
      'A.b timer',
    ])
    expect(loops('const a = () => defineManagedWorker({ id: "x" })')).toEqual(['a timer'])
    expect(loops('function a() { Bun.cron("a", "* * * * *", tick) }')).toEqual(['a timer'])
    expect(loops('function a() { schedule.cron("* * * * *") }')).toEqual([])
    // 只有名字像、没有调用的不算。
    expect(loops('export interface P { setInterval(run: () => void): void }')).toEqual([])
  })

  test('自己重排的定时器：直接的，与经同文件的函数绕回来的；只响一次的不算', () => {
    expect(loops('function a() { setTimeout(a, 5) }')).toEqual(['a rearmed-timeout'])
    expect(
      loops('function arm() { setTimeout(() => run(), 5) }\nfunction run() { work(); arm() }'),
    ).toEqual(['arm rearmed-timeout'])
    expect(loops('function a() { setTimeout(() => done(), 5) }\nfunction done() {}')).toEqual([])
    // 自己的成员算；别的对象上同名的方法不算。
    expect(loops('class A { start() { setTimeout(() => this.start(), 5) } }')).toEqual([
      'A.start rearmed-timeout',
    ])
    expect(loops('class A { start() { setTimeout(() => this.worker.start(), 5) } }')).toEqual([])
  })

  test('没有尽头又在轮与轮之间等时间的循环：三种循环、四种等法；有限次的重试与等事件的不算', () => {
    expect(loops('async function a() { while (true) { work(); await Bun.sleep(5) } }')).toEqual([
      'a waiting-loop',
    ])
    expect(
      loops(
        'async function a() { for (;;) { await new Promise((r) => { setTimeout(r, 5) }); work() } }',
      ),
    ).toEqual(['a waiting-loop'])
    expect(
      loops('async function a(s) { do { work(); await waitOrAborted(5, s) } while (!s.aborted) }'),
    ).toEqual(['a waiting-loop'])
    // 等待藏在同文件的函数里，函数自己又只是把它转手。
    expect(
      loops(
        'const pause = () => rest()\nconst rest = async () => { await Bun.sleep(5) }\nasync function a() { while (on) { work(); await pause() } }',
      ),
    ).toEqual(['a waiting-loop'])
    // 等在循环自己的条件里；换了名字的平台等待。
    expect(loops('async function a() { while (await sleep(5)) work() }')).toEqual([
      'a waiting-loop',
    ])
    expect(
      loops(
        'import { setTimeout as pause } from "node:timers/promises"\nasync function a() { for (;;) { work(); await pause(5) } }',
      ),
    ).toEqual(['a waiting-loop'])
    expect(
      loops('async function a() { for (let i = 0; i < 3; i++) { await Bun.sleep(5) } }'),
    ).toEqual([])
    expect(loops('async function a(q) { while (true) { work(await q.next()) } }')).toEqual([])
    expect(loops('async function a() { while (true) { run(() => Bun.sleep(5)) } }')).toEqual([])
  })

  test('多一处、少一处都看得出；清单里的作业名写错、理由空着也看得出', () => {
    const planted = sourceUnit(
      `${MODULES}task-execution/application/providerBackground.ts`,
      'export function createLoop() { startInterval({ owner: "x", everyMs: 1_000, tick }) }',
    )
    expect(loopsOf([planted])).toEqual([
      'task-execution/application/providerBackground.ts createLoop timer',
    ])
    expect(Object.keys(OWNERS)).not.toContain(loopsOf([planted])[0]!)
    expect(ownerErrors({ x: { job: 'task-auto-repairs' } })).toEqual([
      'x: no job task-auto-repairs',
    ])
    expect(ownerErrors({ x: { job: ['maintenance', 'nobody'] } })).toEqual(['x: no job nobody'])
    expect(ownerErrors({ x: { within: ' ' } })).toEqual(['x: no reason'])
  })

  test('装配文件里的定时器：只响一次的也不行', () => {
    const wiring = (text: string) =>
      wiringTimers([sourceUnit(`${MODULES}x/composition/a.ts`, text)]).map((line) =>
        line.slice(`${MODULES}x/composition/a.ts `.length),
      )
    expect(wiring('export function composeA() { setTimeout(() => {}, 5) }')).toEqual(['setTimeout'])
    expect(
      wiring('export function composeA() { startInterval({ owner: "x", everyMs: 1, tick }) }'),
    ).toEqual(['composeA timer'])
    expect(wiring('export function composeA() { return createA() }')).toEqual([])
  })
})
