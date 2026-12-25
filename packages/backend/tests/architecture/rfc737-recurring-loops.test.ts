// RFC-737 / RFC-739 — 业务模块与 `bootstrap/` 里每一处常驻的循环都有主。
//
// 为什么有这一条：任务后台里有六个循环，2026-12 之前没有登记在生命周期程序里，也没有谁拦得住第七个：RFC-529 只看“谁直接调全局的
// `setInterval`”，RFC-379 只看“谁另写一份作业名单”。循环有三种写法（`recurringLoops.ts`），这里把认到的每一处与下面的清单逐条比，
// 每一条说清它归谁：
//   · job —— 它是哪个作业的，名字必须在生命周期程序的表里；
//   · within —— 只在一次调用之内，写明是什么调用；
//   · heldBy —— 由谁持有、什么时候停（只有三处，它们不可能是表里的作业）。
// 多一处、少一处、作业名对不上、没有理由，都红；同一个函数里有几处同一种的，行末写 `×几`。装配文件里不许有任何定时器。
//
// RFC-739 起 `bootstrap/` 也在内：RFC-737 只看业务模块，作业的轮询本身写在 `bootstrap/` 里，不在清单上。同时补认两种写法：在交进来的定时器上
// 重排自己（在线状态的宽限），与换了名字的时钟（统计读取线程的重启退避）；这两处当时都没有登记。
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
const SOURCE = 'packages/backend/src/'
const MODULES = SOURCE + 'modules/'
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
  // 统计读取的线程死了隔一会儿再起一个，越来越久；握手、出错与收尾的几个定时器都绕回这里。作业停下时它们一起停。
  'run-observability/infrastructure/statistics/readWorker/statisticsReadSupervisor.ts startStatisticsReadSupervisor.scheduleRestart rearmed-timeout':
    { job: 'observation-statistics-readers' },
  'run-observability/infrastructure/statistics/readWorker/statisticsReadSupervisor.ts startStatisticsReadSupervisor.retire rearmed-timeout':
    { job: 'observation-statistics-readers' },
  'run-observability/infrastructure/statistics/readWorker/statisticsReadSupervisor.ts startStatisticsReadSupervisor.spawn rearmed-timeout ×2':
    { job: 'observation-statistics-readers' },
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
  // 隔一段时间跑一轮的作业共用这一个轮询，逐个在 `daemonSession.ts` 里装好。
  'bootstrap/daemonProviderRuntimeHandles.ts createPollingDaemonRuntimeHandleFactory.start waiting-loop':
    {
      job: [
        'task-auto-repair',
        'task-heartbeat-kill',
        'task-orphan-reconcile',
        'scheduled-tasks',
        'workgroup-room-continuation',
        'memory-distill',
        'digital-employee-os',
        'event-center',
        'webhook-spool-replay',
        'fusion-reconcile',
        'resource-limits',
        'task-idle-timeout',
        'review-experiments',
        'process-insight',
        'development-wake',
      ],
    },

  // --- 由谁持有、什么时候停 ----------------------------------------------------------------------------------------------
  'system-operations/infrastructure/crewstation/crewStationExecutionAuthority.ts createCrewStationExecutionAuthority.schedule rearmed-timeout':
    {
      heldBy:
        '托管实例的执行权：续约从启动跑到交还执行权为止；后台作业要等它给出执行权才启动，它自己不可能是表里的作业',
    },
  'run-observability/application/statistics/resultCache.ts createResultCache.schedulePending rearmed-timeout':
    { heldBy: '统计结果的缓存：一条结果过期后延后刷新一次，随应用关闭；没有人看的统计不刷新' },
  'identity-access/application/commands/trackUserPresence.ts TrackUserPresence.armGrace rearmed-timeout':
    {
      heldBy:
        '在线状态：有人断线后等一会儿再算离线，只排最早到期的那一次；没有人在等的时候不排，也不占住进程',
    },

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
  'system-operations/infrastructure/local/autoUpgradeChild.ts runAutoUpgradeChild timer': {
    within: '一次启动里的自动升级：子进程很久没有输出就说一句它还在做，子进程结束就停',
  },
  'system-operations/infrastructure/local/autoUpgradeSessionLock.ts startSessionLockMonitor timer':
    { within: '一次自动升级：看着启动它的进程还在不在，交还锁的时候停' },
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

/** What the ledger calls a file: a module's from its context on, one of `bootstrap/` with the folder's name. */
const ledgerName = (path: string): string =>
  path.slice((isInBootstrap(path) ? SOURCE : MODULES).length)
const isInBootstrap = (path: string): boolean => path.startsWith(SOURCE + 'bootstrap/')

function loopsOf(units: readonly SourceUnit[]): string[] {
  const counts = new Map<string, number>()
  for (const unit of units.filter((one) => isModuleUnit(one) || isInBootstrap(one.path)))
    for (const { symbol, kind } of recurringLoops(unit)) {
      const loop = `${ledgerName(unit.path)} ${symbol} ${kind}`
      counts.set(loop, (counts.get(loop) ?? 0) + 1)
    }
  return [...counts].map(([loop, count]) => (count === 1 ? loop : `${loop} ×${count}`)).sort()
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
    expect(Object.values(OWNERS).filter((owner) => 'heldBy' in owner)).toHaveLength(3)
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

  test('在交进来的定时器上重排自己；安排一次、不再绕回来的不算', () => {
    expect(
      loops(
        'class A { grace() { this.deps.timer.arm(5, () => this.reap()) } reap() { work(); this.grace() } }',
      ),
    ).toEqual(['A.grace rearmed-timeout'])
    expect(
      loops(
        'class A { record() { this.deps.timer.arm(5, () => this.flush()) } flush() { work() } }',
      ),
    ).toEqual([])
    // 名字像、不是定时器的成员：第二个参数不会再走到自己这里。
    expect(loops('function a() { robot.arm(5, () => done()) }\nfunction done() {}')).toEqual([])
  })

  test('换了名字的时钟：注入时的替身，与再包一层的函数', () => {
    const wrapped =
      'function watch(o) { const setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms))\n' +
      'const startTimer = (fn, ms) => { const h = setTimer(fn, ms); return h }\n'
    expect(
      loops(
        wrapped +
          'function restart() { startTimer(() => spawn(), 5) }\nfunction spawn() { restart() } }',
      ),
    ).toEqual(['watch.restart rearmed-timeout'])
    expect(loops(wrapped + 'function restart() { setTimer(() => restart(), 5) } }')).toEqual([
      'watch.restart rearmed-timeout',
    ])
    expect(
      loops(wrapped + 'function once() { startTimer(() => done(), 5) }\nfunction done() {} }'),
    ).toEqual([])
    // 一个函数用了时钟，但不是替别人转手，它的名字不是时钟的别名。
    expect(
      loops(
        'const later = (fn) => { setTimeout(() => done(), 5); fn() }\nfunction a() { later(() => a()) }\nfunction done() {}',
      ),
    ).toEqual([])
  })

  test('同一个函数里有两处，清单上写得出来', () => {
    expect(loops('function a() { setTimeout(() => a(), 5); setTimeout(() => a(), 9) }')).toEqual([
      'a rearmed-timeout ×2',
    ])
  })

  test('`bootstrap/` 里的也算，名字带着目录', () => {
    expect(
      loopsOf([
        sourceUnit(
          SOURCE + 'bootstrap/daemonSession.ts',
          'export function createProbe() { startInterval({ owner: "x", everyMs: 1, tick }) }',
        ),
        sourceUnit(SOURCE + 'platform/probe.ts', 'export function a() { setTimeout(a, 5) }'),
      ]),
    ).toEqual(['bootstrap/daemonSession.ts createProbe timer'])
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
