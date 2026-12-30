// RFC-747: the texts of the card "background jobs that keep failing" on the settings page.

import type { CountedDaemonJobKey } from '@agent-workflow/shared'

/** What the maintenance jobs leave undone, by kind; their names are the ones of the maintenance card. */
export type MaintenanceStandstill =
  | 'notCleaned'
  | 'notFinished'
  | 'alertsNotUpdated'
  | 'databaseLogGrows'

export interface FailingJobMessages {
  title: string
  hint: string
  /** A job together with the piece of its work that fails. */
  withPiece: string
  failed: string
  reason: string
  noReason: string
  /** Several that fail for the same reason: exactly two, and more than two. */
  two: string
  several: string
  each: string
  hide: string
  more: string
  announcement_one: string
  announcement_other: string
  setAside: string
  setAsideHint: string
  /** Typed by job, so that a job without a name in one of the languages does not compile. */
  jobs: Record<CountedDaemonJobKey, { name: string; standstill: string }>
  maintenance: Record<MaintenanceStandstill, string>
}

export const failingJobsZh: FailingJobMessages = {
  title: '一直失败的后台作业',
  hint: '只列连续失败 {{count}} 次以上的。作业会按自己的节奏再试，成功一次就从这里消失。完整记录在守护进程日志。',
  withPiece: '{{job}}（{{piece}}）',
  failed: '{{job}} · 自 {{since}} 起连续失败 {{count}} 次',
  reason: '最近一次（{{last}}）的原因：{{message}}（{{code}}）',
  noReason: '没有记下原因，见守护进程日志',
  two: '{{first}}、{{second}}',
  several: '{{first}}、{{second}} 等 {{count}} 项',
  each: '各自的次数',
  hide: '收起',
  more: '展开其余 {{count}} 行',
  announcement_one: '有 {{count}} 项后台作业一直失败',
  announcement_other: '有 {{count}} 项后台作业一直失败',
  setAside: '{{job}} · 自 {{since}} 起收不进来，已搁到一边',
  setAsideHint: '平台不再自动试它。文件在 webhook-spool/failed/：挪回上一层会重新收，删掉就不再列',
  jobs: {
    'task-auto-repair': { name: '任务自动修复', standstill: '已开启的自动修复没有执行' },
    'task-heartbeat-kill': { name: '卡死进程的终止', standstill: '卡死的节点不会被自动结束' },
    'task-orphan-reconcile': {
      name: '失联任务的收尾',
      standstill: '进程已经不在的任务仍显示运行中',
    },
    'scheduled-tasks': { name: '定时任务', standstill: '到点的定时任务没有启动' },
    'workgroup-room-continuation': {
      name: '工作组接话',
      standstill: '工作组房间里的新消息没有人接',
    },
    'mcp-runtime-tests': { name: 'MCP 测试的收尾', standstill: '结束的 MCP 测试没有收尾' },
    'webhook-terminal-control': {
      name: 'MR 关闭后的停止',
      standstill: 'MR 已关闭或合并，它的任务还在跑',
    },
    'human-gate-continuation': {
      name: '反问与评审之后的续跑',
      standstill: '答完的反问、评完的评审没有让任务继续',
    },
    'committed-event-dispatcher': {
      name: '任务事件的投递',
      standstill: '任务结束后的通知、清理与统计没有进行',
    },
    'memory-distill': { name: '记忆提炼', standstill: '新的提炼任务一直等待' },
    'digital-employee-os': { name: '数字员工调度', standstill: '所有数字员工停着' },
    'event-center': { name: '事件中心', standstill: '事件没有收取，也没有派发' },
    'webhook-spool-replay': {
      name: 'Webhook 暂存重放',
      standstill: '切库期间收到的 webhook 还没有处理',
    },
    'fusion-reconcile': { name: '记忆融合的收尾', standstill: '融合一直显示进行中' },
    'resource-limits': { name: '时长与 token 上限', standstill: '超过上限的任务不会被停下' },
    'task-idle-timeout': { name: '不活跃任务的结束', standstill: '没人管的任务不会被取消' },
    'scheduled-backup': { name: '定时备份', standstill: '没有新的备份' },
    'submodule-refresh': {
      name: '仓库自动刷新',
      standstill: '本地仓库副本不是最新的；仓库页上“自动刷新”写的是最近一次尝试的时间，失败的也算',
    },
    'review-experiments': { name: '评审试跑的收取', standstill: '试跑与对比的结果没有更新' },
    'process-insight': { name: '过程度量分析', standstill: '分析一直排队' },
    'development-wake': { name: '使命唤醒扫描', standstill: '等待中的使命没有继续' },
    'observation-projection': {
      name: '运行观测：汇总',
      standstill: '观测页的数字不是最新的',
    },
    'observation-backfill': { name: '运行观测：历史补算', standstill: '历史数字还没有补齐' },
    'observation-retention': {
      name: '运行观测：过期清理',
      standstill: '过期的统计数据没有删',
    },
    'observation-statistic-jobs': {
      name: '运行观测：大范围统计',
      standstill: '大范围的统计一直在算',
    },
    'observation-hint-merger': { name: '运行观测：变化提示', standstill: '观测页要手动刷新' },
    'observation-version-poller': {
      name: '运行观测：页面自动更新',
      standstill: '观测页要手动刷新',
    },
    'hosted-execution-settlement': {
      name: '平台执行的结算',
      standstill: '交接前的执行没有收尾',
    },
    'hosted-workspace-command-reconciliation': {
      name: '工作卷命令的对账',
      standstill: '交接前的命令没有收尾',
    },
    'hosted-workspace-lifecycle': {
      name: '空闲容器的暂停',
      standstill: '空闲的任务容器还占着额度',
    },
    'hosted-recovery-requests': {
      name: '平台恢复请求',
      standstill: '平台上点的恢复没有执行',
    },
  },
  maintenance: {
    notCleaned: '过期的数据或文件没有清掉，占用会继续增长',
    notFinished: '中断的工作没有收尾',
    alertsNotUpdated: '任务上的告警没有更新',
    databaseLogGrows: '数据库的日志文件会继续变大',
  },
}

export const failingJobsEn: FailingJobMessages = {
  title: 'Background jobs that keep failing',
  hint: 'Only what failed at least {{count}} times in a row. A job tries again at its own pace and leaves this list with its first success. The daemon log has the full record.',
  withPiece: '{{job}} ({{piece}})',
  failed: '{{job}} · failed {{count}} times in a row since {{since}}',
  reason: 'Last reason ({{last}}): {{message}} ({{code}})',
  noReason: 'No reason was recorded; see the daemon log',
  two: '{{first}} and {{second}}',
  several: '{{first}}, {{second}} and others, {{count}} in all',
  each: 'Each one',
  hide: 'Hide',
  more: 'Show {{count}} more',
  announcement_one: '{{count}} background job keeps failing',
  announcement_other: '{{count}} background jobs keep failing',
  setAside: '{{job}} · not received since {{since}}, set aside',
  setAsideHint:
    'It is not tried again. The file is in webhook-spool/failed/: move it one level up to have it received again, or delete it to clear this line',
  jobs: {
    'task-auto-repair': {
      name: 'Automatic task repair',
      standstill: 'Repairs you switched on are not applied',
    },
    'task-heartbeat-kill': { name: 'Ending hung programs', standstill: 'Hung nodes are not ended' },
    'task-orphan-reconcile': {
      name: 'Lost task clean-up',
      standstill: 'Tasks whose program is gone still show as running',
    },
    'scheduled-tasks': {
      name: 'Scheduled tasks',
      standstill: 'Schedules that are due do not start',
    },
    'workgroup-room-continuation': {
      name: 'Workgroup replies',
      standstill: 'New messages in workgroup rooms are not picked up',
    },
    'mcp-runtime-tests': {
      name: 'MCP test clean-up',
      standstill: 'Finished MCP tests are not tidied up',
    },
    'webhook-terminal-control': {
      name: 'Stopping work of closed MRs',
      standstill: 'Tasks of closed or merged MRs keep running',
    },
    'human-gate-continuation': {
      name: 'Continuing after answers and reviews',
      standstill: 'Answered questions and finished reviews do not continue their task',
    },
    'committed-event-dispatcher': {
      name: 'Task event delivery',
      standstill: 'Notices, clean-up and statistics after a task are not done',
    },
    'memory-distill': {
      name: 'Memory distillation',
      standstill: 'New distillation jobs keep waiting',
    },
    'digital-employee-os': {
      name: 'Digital employee scheduling',
      standstill: 'All digital employees stand still',
    },
    'event-center': {
      name: 'Event centre',
      standstill: 'Events are neither collected nor delivered',
    },
    'webhook-spool-replay': {
      name: 'Webhook spool replay',
      standstill: 'Webhooks received during a database move are not processed',
    },
    'fusion-reconcile': {
      name: 'Finishing memory merges',
      standstill: 'Merges stay in progress',
    },
    'resource-limits': {
      name: 'Time and token limits',
      standstill: 'Tasks over their limit are not stopped',
    },
    'task-idle-timeout': {
      name: 'Ending idle tasks',
      standstill: 'Abandoned tasks are not cancelled',
    },
    'scheduled-backup': { name: 'Scheduled backup', standstill: 'No new backups are made' },
    'submodule-refresh': {
      name: 'Repository refresh',
      standstill:
        'The local copy is out of date. The refresh time on the repositories page is that of the last attempt, failed ones included',
    },
    'review-experiments': {
      name: 'Collecting trial reviews',
      standstill: 'Trial and comparison results are not updated',
    },
    'process-insight': { name: 'Process analysis', standstill: 'Analyses stay queued' },
    'development-wake': {
      name: 'Mission wake sweep',
      standstill: 'Waiting missions do not continue',
    },
    'observation-projection': {
      name: 'Run statistics: roll-up',
      standstill: 'Figures on the observation page are out of date',
    },
    'observation-backfill': {
      name: 'Run statistics: history',
      standstill: 'Figures for earlier runs are incomplete',
    },
    'observation-retention': {
      name: 'Run statistics: clean-up',
      standstill: 'Expired statistics are not removed',
    },
    'observation-statistic-jobs': {
      name: 'Run statistics: wide queries',
      standstill: 'Wide statistics never finish',
    },
    'observation-hint-merger': {
      name: 'Run statistics: change notices',
      standstill: 'The observation page has to be reloaded by hand',
    },
    'observation-version-poller': {
      name: 'Run statistics: live updates',
      standstill: 'The observation page has to be reloaded by hand',
    },
    'hosted-execution-settlement': {
      name: 'Settling platform runs',
      standstill: 'Runs from before the hand-over are not settled',
    },
    'hosted-workspace-command-reconciliation': {
      name: 'Reconciling volume commands',
      standstill: 'Commands from before the hand-over are not settled',
    },
    'hosted-workspace-lifecycle': {
      name: 'Pausing idle containers',
      standstill: 'Idle task containers still use quota',
    },
    'hosted-recovery-requests': {
      name: 'Platform recovery requests',
      standstill: 'Recoveries asked for on the platform are not done',
    },
  },
  maintenance: {
    notCleaned: 'Expired data or files are not removed and keep taking space',
    notFinished: 'Interrupted work is not finished',
    alertsNotUpdated: 'Alerts on tasks are not updated',
    databaseLogGrows: "The database's log file keeps growing",
  },
}
