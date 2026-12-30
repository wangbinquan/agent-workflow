import { readDaemonGraphSource } from './helpers/daemonGraphSource'
// RFC-349 回归防护 —— SQLite daemon 的周期写手必须归 provider session 管，能被冻结。
//
// 为什么这条测试存在：一次数据库迁移先**冻结** SQLite 源，再证明它在拷贝期间没动过
// （`sqliteLogicalSource.assertUnchanged`：data_version / page_count / file_bytes 三选一
// 变了就判 `sqlite-source-mutated`）。冻结的实现是把 provider session 上注册的 handle
// 全部 stop + drain——**没注册的写手不受影响，会一路写穿整个冻结窗口**。
// PostgreSQL daemon 早就把 limits / backup / submodule-refresh / batch-import-gc 四条
// 组装成可暂停 handle；SQLite daemon 这一侧却在 §8 直接 `startXxx()` 起裸 ticker，
// 其中 resource-limits 是 1Hz 的。这条不对称正是 hosted `postgresql-evidence` 的大迁移
// 反复以 `sqlite-source-mutated` 收场时第一个要排除的嫌疑。
//
// 判据：①四条都出现在 SQLite 那份 `providerBackgroundWriterFactories` 里；
// ②两个 daemon 组装的这四个 id 一一对应（不对称就是回归）；
// ③关机路径不再逐个 `.stop()` 它们——那意味着它们又回到了 session 之外；
// ④`startLimitsTicker` 这个裸 ticker 入口已经没有生产调用者。
//
// RFC-747：每一轮怎么结束要报给守护进程，下面几条作业的原文因此多了“哪一件没做成”这个入参。

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

import {
  DAEMON_BACKGROUND_JOBS,
  DAEMON_INSTANCE_JOBS,
  DAEMON_RUNTIME_JOBS,
} from '../src/bootstrap/daemonLifecycleProgram'
import { propertyBodies } from './helpers/daemonProgramSource'

const backendRoot = resolve(import.meta.dir, '..')
const START = readDaemonGraphSource()

/** handle id ⇄ the factory const each daemon registers under it. */
const PAUSABLE_WRITERS = [
  { id: 'resource-limits', factory: 'limitsRuntimeFactory' },
  { id: 'scheduled-backup', factory: 'backupRuntimeFactory' },
  { id: 'submodule-refresh', factory: 'submoduleRefreshRuntimeFactory' },
  { id: 'batch-import-gc', factory: 'batchImportRuntimeFactory' },
  // RFC-350 AC-15：不活跃超时收割器同样是周期写手（它 cancel 任务、写原因与审计），
  // 更不能写穿冻结窗口。两个 daemon 各注册一次。
  { id: 'task-idle-timeout', factory: 'idleTimeoutRuntimeFactory' },
  // 2026-09-02：post-commit 投影泵不是 ticker，但同样会往源库写——任何一笔漏出的
  // 提交都会让它 `publishNow` 落投影/账本行。PostgreSQL daemon 早就把它组装成
  // handle，SQLite daemon 这一侧曾是在 §8 直接 `registerAfterCommitEventPump(pump)`
  // 的裸注册，于是整个冻结窗口里它都挂着。
  { id: 'after-commit-event-pump', factory: 'afterCommitPumpFactory' },
  // RFC-616：过程度量的文本主题分析队列每拍认领并写回一行分析记录，同样是周期写手。
  { id: 'process-insight', factory: 'processInsightRuntimeFactory' },
  // RFC-702/703: dispatch and reconciliation pause with the owning session.
  { id: 'review-experiments', factory: 'reviewExperimentRuntimeFactory' },
  // RFC-633：运行统计投影的四个要执行权的写手——排空循环（写投影行与清标记）、回填（置标记）、
  // 每日保留期清理（删行）、后台统计任务（写任务行）。漏掉任何一个，它都会写穿迁移的冻结窗口。
  { id: 'observation-projection', factory: 'observationProjectionRuntimeFactory' },
  { id: 'observation-backfill', factory: 'observationBackfillRuntimeFactory' },
  { id: 'observation-retention', factory: 'observationRetentionRuntimeFactory' },
  { id: 'observation-statistic-jobs', factory: 'observationStatisticJobsRuntimeFactory' },
] as const

/**
 * RFC-633 D9 —— 每个提供服务的实例都跑的写手（提示合并器每 100 ms 批量写标记；版本轮询只读，但同属
 * 这一类）。它们不等执行权，却同样必须是会话的句柄：冻结窗口里一条提示的批量写入就足以让拷贝以
 * `sqlite-source-mutated` 收场。
 */
const INSTANCE_WRITERS = [
  {
    id: 'observation-statistics-readers',
    factory: 'observationStatisticsReadersBindings.runtimeFactory',
  },
  { id: 'observation-hint-merger', factory: 'observationHintMergerRuntimeFactory' },
  { id: 'observation-version-poller', factory: 'observationVersionPollerRuntimeFactory' },
] as const

/**
 * RFC-737 —— 任务的周期写手：从前是任务后台里没有登记的循环，现在各是会话的一个句柄，停在任务驱动之前。每个作业多久一轮、日志里叫什么、
 * 跑的是哪一轮、第一次启动之前做什么，都写在这里逐字对：两个作业接反了一样能编译，也没有别的用例看得出。
 */
const TASK_ROUND_WRITERS = [
  {
    id: 'task-auto-repair',
    factory: 'taskAutoRepairFactory',
    call: {
      intervalMs: 'DAEMON_CADENCE.autoRepair',
      round: "'auto-repair'",
      run: 'taskRounds.autoRepair',
    },
  },
  {
    id: 'task-heartbeat-kill',
    factory: 'taskHeartbeatKillFactory',
    call: {
      intervalMs: 'DAEMON_CADENCE.autoKill',
      round: "'heartbeat-kill'",
      run: 'taskRounds.heartbeatKill',
    },
  },
  {
    id: 'task-orphan-reconcile',
    factory: 'taskOrphanReconcileFactory',
    call: {
      intervalMs: 'DAEMON_CADENCE.orphanReconcileSupervisory',
      round: "'orphan-reconcile'",
      beforeStart: 'taskRounds.startReconcilePeriod',
      run: 'taskRounds.orphanReconcile',
    },
  },
  {
    id: 'scheduled-tasks',
    factory: 'scheduledTasksFactory',
    call: {
      intervalMs: 'DAEMON_CADENCE.scheduledTasks',
      round: "'scheduled-task'",
      run: 'createScheduledTaskRound({ operations: runtime.scheduledTasks.operations, identityAccess: runtime.scheduledTaskIdentityAccess, buildLaunch: runtime.taskExecution.trigger.buildScheduleLaunch, configuration: input.configuration, })',
    },
  },
  {
    id: 'workgroup-room-continuation',
    factory: 'roomContinuationFactory',
    call: {
      intervalMs: 'DAEMON_CADENCE.workgroupRoomContinuation',
      round: "'room-continuation'",
      run: '(taskFailed) => runtime.taskExecutionModules.roomContinuation.reconcile( runtime.taskExecutionModules.persistence.roomWake, taskFailed, )',
    },
  },
] as const

/** 托管部署才有：平台要求恢复的任务。没有工厂名，直接接在运行期作业的最后。 */
const HOSTED_ROUND_WRITER = {
  id: 'hosted-recovery-requests',
  call: {
    intervalMs: 'DAEMON_CADENCE.hostedRecoveryRequests',
    round: "'hosted-recovery'",
    run: 'recoveryRequests.tick',
  },
} as const

/**
 * RFC-739 —— 会话自己的其余周期作业：间隔、第一轮之前做什么、每一轮做什么。实现门检视把其中一个作业的事件源、另一个作业的后半轮拿掉，没有一条
 * 用例变红：装配根只装配，剩下能写错的就是这些实参，它们与任务的那几个作业一样逐字对。
 */
const SESSION_ROUND_WRITERS = {
  'memory-distill': {
    intervalMs: '1_000',
    beforeStart: '() => runUncountedWrites(() => runtime.memory.distillWorker.recoverRunning())',
    run: '(_lifecycle, signal) => memoryDistillRound(signal)',
  },
  'digital-employee-os': {
    intervalMs: 'digitalEmployeeOsIntervalMs',
    runImmediately: 'true',
    run: 'async run() { await runDigitalEmployeeOsCycle({ runtime: runtime.digitalEmployee.runtime.worker, log: input.log, }) }',
  },
  'event-center': {
    intervalMs: 'digitalEmployeeOsIntervalMs',
    runImmediately: 'true',
    run: '(_lifecycle, _signal, notReceived) => runEventCenterCycle({ worker: runtime.eventCenter.worker, sources: runtime.eventSources, notReceived, log: input.log, })',
  },
  'webhook-spool-replay': {
    intervalMs: 'DAEMON_CADENCE.webhookSpoolReplay',
    runImmediately: 'true',
    run: '(_lifecycle, _signal, deliveryFailed) => runWebhookSpoolReplayRound(runtime.webhookSpoolReplay, deliveryFailed, input.log)',
  },
  'fusion-reconcile': {
    intervalMs: 'DAEMON_CADENCE.fusionReconcile',
    run: '(_lifecycle, _signal, fusionFailed) => runFusionReconcileRound({ operations: runtime.fusion }, fusionFailed, input.log)',
  },
  'resource-limits': {
    intervalMs: 'DAEMON_CADENCE.resourceLimits',
    run: 'async run(_lifecycle, _signal, taskFailed) { await enforceLimits(runtime.resourceLimits, taskFailed) }',
  },
  'task-idle-timeout': {
    intervalMs: 'DAEMON_CADENCE.taskIdleTimeout',
    run: 'async run(_lifecycle, _signal, taskFailed) { await runTaskIdleTimeoutSweep( runtime.taskIdleTimeout, (await input.configuration.read()).taskIdleTimeout, taskFailed, ) }',
  },
  'review-experiments': {
    intervalMs: 'DAEMON_CADENCE.reviewExperiments',
    run: '() => settleBoth( () => runtime.reviewChecks.tick(), () => runtime.workflowEvaluations.tick(), )',
  },
  'process-insight': {
    intervalMs: 'DAEMON_CADENCE.processInsight',
    beforeStart: '() => runUncountedWrites(() => runtime.processInsights.repairInterrupted())',
    run: '(_lifecycle, signal) => runtime.processInsights.tick(signal)',
  },
  'development-wake': {
    intervalMs: 'DAEMON_CADENCE.developmentWakeSweep',
    beforeStart: 'missionWakeRounds.startPeriod',
    run: 'missionWakeRounds.run',
  },
} as const

/**
 * RFC-739 —— 自己起停、不按周期排的五个作业：起的是什么，停下之后等谁。种错误时把提交泵的“等排空”去掉，七十多条用例没有一条变红，而它停下时
 * 若还有一笔投影在写，拷贝或关库就会撞上。不等的只有两个：批量导入的清理一拍就做完；回调的终态控制自己的 `stop` 已经等到在做的那一件做完。
 */
const STARTED_WRITERS = {
  'after-commit-event-pump':
    '() => ({ stop: attachAfterCommitEventPump(db, committedEventPump), awaitIdle: () => committedEventPump.awaitDrained(), })',
  'scheduled-backup':
    "async () => startBackupScheduler({ createScheduledBackup: application.core.systemOperations.scheduledBackup, intervalMs: (await input.configuration.read()).backupIntervalMs, outcomes: jobOutcomeReporter(jobOutcomes, 'scheduled-backup'), recordedFailures: application.core.systemOperations.scheduledBackupFailures, onBackupSettled: () => maintenanceService.runSoon('backupPrune'), })",
  'submodule-refresh':
    "async start() { const ticker = await input.repositoryMirrorRefresh({ store: application.core.repositoryWorkspaceStore, configuration: input.configuration, rounds: jobOutcomeReporter(jobOutcomes, 'submodule-refresh'), appHome: Paths.root, secretBox: input.secretBox, }) const unregister = input.applicationConfiguration.listeners.register(() => ticker.reconfigure().then(() => undefined), ) return { stop() { unregister() ticker.stop() }, awaitIdle: () => ticker.awaitIdle(), } }",
  'batch-import-gc':
    'async () => ({ ...startBatchImportGc( application.runtime.repositoryBatchImports, undefined, (await input.configuration.read()).repoBatchImportRetentionMs, ), awaitIdle: null, })',
  'webhook-terminal-control':
    'start() { runtime.webhookTerminalControl.resume() return { stop: () => runtime.webhookTerminalControl.stop(), awaitIdle: null } }',
} as const

/**
 * RFC-747 —— 不走轮询工厂的作业，各自以哪个名字报每一轮的结局：交给哪一次调用、成员名、报给哪一个计数对象、作业名。名字写错一样能编译，失败会
 * 记在另一个作业头上；两个作业对调了名字也一样，所以名字与它交给的那一次调用要一起对。定时备份与仓库刷新在上面那张表里已经逐字对过，这里一并
 * 列出，免得有人在别处再绑一次。
 */
const REPORTED_BY_NAME = [
  [
    'createHumanGateContinuationWorkerDefinition',
    'rounds',
    'jobOutcomes',
    'human-gate-continuation',
  ],
  [
    'createCommittedEventDispatcherWorkerDefinition',
    'rounds',
    'jobOutcomes',
    'committed-event-dispatcher',
  ],
  ['startBackupScheduler', 'outcomes', 'jobOutcomes', 'scheduled-backup'],
  ['input.repositoryMirrorRefresh', 'rounds', 'jobOutcomes', 'submodule-refresh'],
  [
    'composeDaemonObservationModules',
    'mcpRuntimeTestRounds',
    'input.jobOutcomes',
    'mcp-runtime-tests',
  ],
  [
    'composeDaemonIntegrationModules',
    'terminalControlRounds',
    'input.jobOutcomes',
    'webhook-terminal-control',
  ],
] as const

/** 一种作业工厂的每一次调用 `<factory>({ … })`：作业 id → 其余成员的原文（去掉行注释，空白压成一个）。 */
function factoryCalls(source: string, factory: string): Record<string, Record<string, string>> {
  const file = ts.createSourceFile('daemon.ts', source, ts.ScriptTarget.Latest, true)
  const calls: Record<string, Record<string, string>> = {}
  const visit = (node: ts.Node): void => {
    const [options] = ts.isCallExpression(node) ? node.arguments : []
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(file) === factory &&
      options !== undefined &&
      ts.isObjectLiteralExpression(options)
    ) {
      const { id = '', ...members } = Object.fromEntries(
        options.properties.map((property) => [
          property.name?.getText(file) ?? property.getText(file),
          (ts.isPropertyAssignment(property) ? property.initializer : property)
            .getText(file)
            .replace(/\/\/[^\n]*/g, '')
            .replace(/\s+/g, ' '),
        ]),
      )
      // `createTaskRoundFactory` 自己也调用轮询工厂，id 是它的入参而不是字面量。
      if (id.startsWith("'")) calls[id.slice(1, -1)] = members
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return calls
}

/** 每一处 `<member>: jobOutcomeReporter(<outcomes>, '<job>')`，连同它交给的那一次调用。 */
function boundReporters(source: string): string[][] {
  const file = ts.createSourceFile('daemon.ts', source, ts.ScriptTarget.Latest, true)
  const bound: string[][] = []
  const visit = (node: ts.Node, handedTo: string): void => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isCallExpression(node.initializer) &&
      node.initializer.expression.getText(file) === 'jobOutcomeReporter'
    ) {
      const [outcomes = '', job = ''] = node.initializer.arguments.map((of) => of.getText(file))
      bound.push([handedTo, node.name.getText(file), outcomes, job.slice(1, -1)])
    }
    const callee = ts.isCallExpression(node) ? node.expression.getText(file) : handedTo
    ts.forEachChild(node, (child) => visit(child, callee))
  }
  visit(file, '')
  return bound
}

/** RFC-747 —— 每个周期作业都把一轮的结局报给会话的那一层壳；各处一样，所以从上面的表里拿掉，在这里一次说完。 */
function reportingToTheSession(
  calls: Record<string, Record<string, string>>,
): Record<string, Record<string, string>> {
  return Object.fromEntries(
    Object.entries(calls).map(([id, { outcomes, ...members }]) => {
      expect({ id, outcomes }).toEqual({ id, outcomes: 'jobOutcomes' })
      return [id, members]
    }),
  )
}

describe('RFC-349 SQLite daemon periodic writers are provider-session handles', () => {
  test('RFC-737: the periodic task writers are session handles, stopped before the task drivers', () => {
    const runtimeList = propertyBodies(START, 'runtimeJobs')
    expect(runtimeList).toHaveLength(1)
    const order: readonly string[] = DAEMON_RUNTIME_JOBS.map((job) => job.id)
    for (const writer of TASK_ROUND_WRITERS) {
      expect(propertyBodies(runtimeList[0]!, writer.id)).toEqual([writer.factory])
      // 句柄按表的反序停：排在 task-execution 后面，就停在它前面。
      expect(order.indexOf(writer.id)).toBeGreaterThan(order.indexOf('task-execution'))
    }
    // 六个都要等在跑的那一轮结束（托管的那一个接在托管段的最后）。
    expect(START.match(/createTaskRoundFactory\(\{/g)).toHaveLength(6)
    expect(START).toContain('finishRoundBeforeStop: true,')
  })

  test('RFC-737: each of them runs its own round, at its own pace, under its own name', () => {
    expect(reportingToTheSession(factoryCalls(START, 'createTaskRoundFactory'))).toEqual(
      Object.fromEntries(
        [...TASK_ROUND_WRITERS, HOSTED_ROUND_WRITER].map(({ id, call }) => [id, { ...call }]),
      ),
    )
  })

  test('RFC-739: so does every other periodic job of the session', () => {
    const jobs = Object.entries(
      reportingToTheSession(factoryCalls(START, 'createPollingDaemonRuntimeHandleFactory')),
    ).map(
      // 失败那一行怎么写由 `rfc739-failure-lines` 看着。
      ([id, { onError: _, ...members }]) => [id, members],
    )
    expect(Object.fromEntries(jobs)).toEqual(SESSION_ROUND_WRITERS)
  })

  test('RFC-739: a job that starts and stops by itself starts the right thing, and a stop waits for what it has under way', () => {
    expect(factoryCalls(START, 'createStartedDaemonRuntimeHandleFactory')).toEqual(
      Object.fromEntries(Object.entries(STARTED_WRITERS).map(([id, start]) => [id, { start }])),
    )
  })

  test('RFC-739: what only a hosted deployment runs is part of the session too', () => {
    expect(propertyBodies(START, 'profileJobs').map((body) => body.replace(/\s+/g, ' '))).toEqual([
      '[ ...input.hostedBackgroundOwners.map((owner) => createSignalledDaemonRuntimeHandleFactory(owner, DAEMON_SHUTDOWN_ABORT_REASON, jobOutcomes), ), ...recoveryRequestsFactories, ]',
    ])
  })

  test('RFC-747: a job that has a loop of its own reports its rounds under its own name', () => {
    expect(boundReporters(START)).toEqual(REPORTED_BY_NAME.map((entry) => [...entry]))
    // 观测的六个作业在自己的模块里报作业名，会话这边只给一个按名字取的口子。
    expect(START.match(/jobOutcomeReporter\(/g)).toHaveLength(REPORTED_BY_NAME.length)
  })

  test('the SQLite session owns all four periodic writers', () => {
    expect(propertyBodies(START, 'backgroundJobs')).toHaveLength(1)
    for (const writer of PAUSABLE_WRITERS)
      expect(DAEMON_BACKGROUND_JOBS.filter((job) => job.id === writer.id)).toHaveLength(1)
    const sqliteList = propertyBodies(START, 'backgroundJobs')[0]!
    for (const writer of PAUSABLE_WRITERS) {
      expect(
        sqliteList,
        `${writer.id} 不在 SQLite provider session 的写手清单里 ⇒ 它会写穿迁移的冻结窗口，` +
          '拷贝阶段随后以 sqlite-source-mutated 收场',
      ).toContain(writer.factory)
    }
  })

  test('both daemons compose the same four pausable writers', () => {
    const postgresqlList = propertyBodies(START, 'backgroundJobs')[0]!
    for (const writer of PAUSABLE_WRITERS) {
      expect(
        postgresqlList,
        `${writer.id} 不在 PostgreSQL 那份清单里 ⇒ 两侧的冻结保证不对称`,
      ).toContain(writer.factory)
      expect(DAEMON_BACKGROUND_JOBS.filter((job) => job.id === writer.id)).toHaveLength(1)
      expect(propertyBodies(postgresqlList, writer.id)).toEqual([writer.factory])
    }
  })

  test('RFC-633 D9: the every-instance writers are session handles too (the instance job list)', () => {
    expect(propertyBodies(START, 'instanceJobs')).toHaveLength(1)
    const instanceList = propertyBodies(START, 'instanceJobs')[0]!
    for (const writer of INSTANCE_WRITERS) {
      expect(DAEMON_INSTANCE_JOBS.filter((job) => job.id === writer.id)).toHaveLength(1)
      expect(
        propertyBodies(instanceList, writer.id),
        `${writer.id} 不在会话的 instanceJobs 里 ⇒ 它会写穿迁移的冻结窗口`,
      ).toEqual([writer.factory])
    }
    // And none of them is hidden in the execution-gated list (a standby would never run it).
    const backgroundList = propertyBodies(START, 'backgroundJobs')[0]!
    for (const writer of INSTANCE_WRITERS)
      expect(propertyBodies(backgroundList, writer.id)).toEqual([])
  })

  test('shutdown no longer stops them by hand: the session owns their lifecycle', () => {
    const begin = START.indexOf('async function serveDaemon(')
    const end = START.indexOf('const MAX_DEV_LOCK_HANDOFF_MS', begin)
    expect(begin).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(begin)
    const shutdown = START.slice(begin, end)
    expect(shutdown).toContain('await input.bootstrap.stop()')
    for (const ticker of [
      'limitsTicker.stop()',
      'backupTicker.stop()',
      'submoduleRefreshTicker.stop()',
      'batchImportGcTicker.stop()',
    ]) {
      expect(
        shutdown.includes(ticker),
        `${ticker} 还留在关机路径上 ⇒ 说明它又是一条 session 之外的裸 ticker`,
      ).toBe(false)
    }
  })

  test('neither daemon registers the post-commit pump outside a session handle', () => {
    // 允许的注册只有两处：两个 daemon 各自 handle 的 `start()`。任何裸注册都会
    // 让泵活过冻结窗口。摘除函数 `detachPump()` 是撤销，不受此限（RFC-537：泵挂在会话自己的库上）。
    const registrations =
      START.split('attachAfterCommitEventPump(db, committedEventPump)').length - 1
    expect(registrations, '注册 post-commit 泵的地方不是两处 ⇒ 有一侧改了组装形状').toBe(1)
    for (const [index] of [
      ...START.matchAll(/attachAfterCommitEventPump\(db, committedEventPump\)/g),
    ].map((match) => [match.index ?? 0] as const)) {
      const preceding = START.slice(Math.max(0, index - 400), index)
      expect(
        preceding,
        '这一处 post-commit 泵注册不在 after-commit-event-pump handle 的 start() 里 ⇒ 它会写穿冻结窗口',
      ).toContain("id: 'after-commit-event-pump'")
    }
  })

  test('the bare limits ticker entry point is gone', () => {
    // RFC-477: the policy moved from services/limits.ts into task-execution application.
    const limits = readFileSync(
      resolve(backendRoot, 'src/modules/task-execution/application/resourceLimitEnforcement.ts'),
      'utf8',
    )
    expect(
      limits,
      'startLimitsTicker 又回来了 ⇒ 下一个调用方会绕开 provider session 起一条 1Hz 写手',
    ).not.toContain('export function startLimitsTicker')
    expect(START).not.toContain('startLimitsTicker')
  })
})
