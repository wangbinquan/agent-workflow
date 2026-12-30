// RFC-747 (design §5.2) — what the card says about each of the 49 jobs: its name, what stands still while it fails, and the
// page to go on to.
//
// The tables behind it are typed by job, so none can be missing; two that are swapped compile all the same, and an
// administrator then looks for a fault where there is none. The expectations below are written by hand, from the design. A
// job of the maintenance card has the name it has there.

import { FailingJobKeySchema, type FailingJobKey } from '@agent-workflow/shared'
import { cleanup, fireEvent, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'

import i18n from '../src/i18n'
import { failing, renderCard, rows, theCard, words } from './helpers/failingJobsCard'

interface Expected {
  readonly name: string
  readonly standstill: string
  readonly page?: string
}
/** Chinese, English, and where the link of both goes. */
type Row = readonly [zh: Expected, en: Expected, href?: string]

const NOT_CLEANED = [
  '过期的数据或文件没有清掉，占用会继续增长',
  'Expired data or files are not removed and keep taking space',
] as const
const NOT_FINISHED = ['中断的工作没有收尾', 'Interrupted work is not finished'] as const
const ALERTS = ['任务上的告警没有更新', 'Alerts on tasks are not updated'] as const
const maintenance = (
  zh: string,
  en: string,
  [zhStandstill, enStandstill]: readonly [string, string],
): Row => [
  { name: zh, standstill: zhStandstill },
  { name: en, standstill: enStandstill },
]

const OBSERVABILITY = '/observability'
const observation = (zh: readonly [string, string], en: readonly [string, string]): Row => [
  { name: zh[0], standstill: zh[1], page: '运行观测与统计' },
  { name: en[0], standstill: en[1], page: 'Run observability' },
  OBSERVABILITY,
]

const TABLE: Record<FailingJobKey, Row> = {
  'task-auto-repair': [
    { name: '任务自动修复', standstill: '已开启的自动修复没有执行', page: '恢复' },
    {
      name: 'Automatic task repair',
      standstill: 'Repairs you switched on are not applied',
      page: 'Recovery',
    },
    '/settings?tab=recovery',
  ],
  'task-heartbeat-kill': [
    { name: '卡死进程的终止', standstill: '卡死的节点不会被自动结束', page: '恢复' },
    { name: 'Ending hung programs', standstill: 'Hung nodes are not ended', page: 'Recovery' },
    '/settings?tab=recovery',
  ],
  'task-orphan-reconcile': [
    { name: '失联任务的收尾', standstill: '进程已经不在的任务仍显示运行中' },
    { name: 'Lost task clean-up', standstill: 'Tasks whose program is gone still show as running' },
  ],
  'scheduled-tasks': [
    { name: '定时任务', standstill: '到点的定时任务没有启动', page: '定时任务' },
    {
      name: 'Scheduled tasks',
      standstill: 'Schedules that are due do not start',
      page: 'Scheduled',
    },
    '/scheduled',
  ],
  'workgroup-room-continuation': [
    { name: '工作组接话', standstill: '工作组房间里的新消息没有人接' },
    { name: 'Workgroup replies', standstill: 'New messages in workgroup rooms are not picked up' },
  ],
  'mcp-runtime-tests': [
    { name: 'MCP 测试的收尾', standstill: '结束的 MCP 测试没有收尾', page: 'MCP' },
    { name: 'MCP test clean-up', standstill: 'Finished MCP tests are not tidied up', page: 'MCPs' },
    '/mcps',
  ],
  'webhook-terminal-control': [
    { name: 'MR 关闭后的停止', standstill: 'MR 已关闭或合并，它的任务还在跑', page: '事件中心' },
    {
      name: 'Stopping work of closed MRs',
      standstill: 'Tasks of closed or merged MRs keep running',
      page: 'Event Center',
    },
    '/events?tab=deliveries',
  ],
  'human-gate-continuation': [
    { name: '反问与评审之后的续跑', standstill: '答完的反问、评完的评审没有让任务继续' },
    {
      name: 'Continuing after answers and reviews',
      standstill: 'Answered questions and finished reviews do not continue their task',
    },
  ],
  'committed-event-dispatcher': [
    {
      name: '任务事件的投递',
      standstill: '任务结束后的通知、清理与统计没有进行',
      page: '事件中心',
    },
    {
      name: 'Task event delivery',
      standstill: 'Notices, clean-up and statistics after a task are not done',
      page: 'Event Center',
    },
    '/events',
  ],
  'memory-distill': [
    { name: '记忆提炼', standstill: '新的提炼任务一直等待', page: '提炼任务' },
    {
      name: 'Memory distillation',
      standstill: 'New distillation jobs keep waiting',
      page: 'Distill Jobs',
    },
    '/memory?tab=distill-jobs',
  ],
  'digital-employee-os': [
    { name: '数字员工调度', standstill: '所有数字员工停着' },
    { name: 'Digital employee scheduling', standstill: 'All digital employees stand still' },
  ],
  'event-center': [
    { name: '事件中心', standstill: '事件没有收取，也没有派发', page: '事件中心' },
    {
      name: 'Event Center',
      standstill: 'Events are neither collected nor delivered',
      page: 'Event Center',
    },
    '/events',
  ],
  'webhook-spool-replay': [
    { name: 'Webhook 暂存重放', standstill: '收到的 webhook 在排队，还没有处理' },
    {
      name: 'Webhook spool replay',
      standstill: 'Webhooks that arrived wait in line and are not processed yet',
    },
  ],
  'fusion-reconcile': [
    { name: '记忆融合的收尾', standstill: '融合一直显示进行中', page: '融合' },
    { name: 'Finishing memory merges', standstill: 'Merges stay in progress', page: 'Fusion' },
    '/memory?tab=fusion',
  ],
  // Its tab "Limits" has neither of the two: they are set at the task.
  'resource-limits': [
    { name: '时长与 token 上限', standstill: '超过上限的任务不会被停下' },
    { name: 'Time and token limits', standstill: 'Tasks over their limit are not stopped' },
  ],
  'task-idle-timeout': [
    { name: '不活跃任务的结束', standstill: '没人管的任务不会被取消' },
    { name: 'Ending idle tasks', standstill: 'Abandoned tasks are not cancelled' },
  ],
  'scheduled-backup': [
    { name: '定时备份', standstill: '没有新的备份', page: 'GC' },
    { name: 'Scheduled backup', standstill: 'No new backups are made', page: 'GC' },
    '/settings?tab=gc',
  ],
  'submodule-refresh': [
    {
      name: '仓库自动刷新',
      standstill: '本地仓库副本不是最新的；仓库页上“自动刷新”写的是最近一次尝试的时间，失败的也算',
      page: '远端仓',
    },
    {
      name: 'Repository refresh',
      standstill:
        'The local copy is out of date. The refresh time on the repositories page is that of the last attempt, failed ones included',
      page: 'Repos',
    },
    '/repos',
  ],
  'review-experiments': [
    { name: '评审试跑的收取', standstill: '试跑与对比的结果没有更新' },
    {
      name: 'Collecting trial reviews',
      standstill: 'Trial and comparison results are not updated',
    },
  ],
  'process-insight': observation(
    ['过程度量分析', '分析一直排队'],
    ['Process analysis', 'Analyses stay queued'],
  ),
  'development-wake': [
    { name: '使命唤醒扫描', standstill: '等待中的使命没有继续' },
    { name: 'Mission wake sweep', standstill: 'Waiting missions do not continue' },
  ],
  'observation-projection': observation(
    ['运行观测：汇总', '观测页的数字不是最新的'],
    ['Run statistics: roll-up', 'Figures on the observation page are out of date'],
  ),
  'observation-backfill': observation(
    ['运行观测：历史补算', '历史数字还没有补齐'],
    ['Run statistics: history', 'Figures for earlier runs are incomplete'],
  ),
  'observation-retention': observation(
    ['运行观测：过期清理', '过期的统计数据没有删'],
    ['Run statistics: clean-up', 'Expired statistics are not removed'],
  ),
  'observation-statistic-jobs': observation(
    ['运行观测：大范围统计', '大范围的统计一直在算'],
    ['Run statistics: wide queries', 'Wide statistics never finish'],
  ),
  'observation-hint-merger': observation(
    ['运行观测：变化提示', '观测页的数字晚一分钟左右'],
    ['Run statistics: change notices', 'Figures on the observation page lag by about a minute'],
  ),
  'observation-version-poller': observation(
    ['运行观测：页面自动更新', '观测页每 30 秒才更新一次，自定义时间段要手动刷新'],
    [
      'Run statistics: live updates',
      'The observation page updates only every 30 seconds; a custom period only when refreshed',
    ],
  ),
  'hosted-execution-settlement': [
    { name: '平台执行的结算', standstill: '交接前的执行没有收尾' },
    {
      name: 'Settling platform runs',
      standstill: 'Runs from before the hand-over are not settled',
    },
  ],
  'hosted-workspace-command-reconciliation': [
    { name: '工作卷命令的对账', standstill: '交接前的命令没有收尾' },
    {
      name: 'Reconciling volume commands',
      standstill: 'Commands from before the hand-over are not settled',
    },
  ],
  'hosted-workspace-lifecycle': [
    { name: '空闲容器的暂停', standstill: '空闲的任务容器还占着额度' },
    { name: 'Pausing idle containers', standstill: 'Idle task containers still use quota' },
  ],
  'hosted-recovery-requests': [
    { name: '平台恢复请求', standstill: '平台上点的恢复没有执行' },
    {
      name: 'Platform recovery requests',
      standstill: 'Recoveries asked for on the platform are not done',
    },
  ],
  worktreeGc: maintenance('工作树清理', 'Worktree cleanup', NOT_CLEANED),
  webhookDeliveryGc: maintenance('Webhook 投递清理', 'Webhook delivery cleanup', NOT_CLEANED),
  eventsArchive: maintenance('事件归档', 'Event archive', NOT_CLEANED),
  retentionSweep: maintenance('保留期清理', 'Retention cleanup', NOT_CLEANED),
  taskArchive: maintenance('终态任务归档', 'Settled-task archive', NOT_CLEANED),
  backupPrune: maintenance('备份清理', 'Backup cleanup', NOT_CLEANED),
  pluginGenerationGc: maintenance('插件生成物清理', 'Plugin generation cleanup', NOT_CLEANED),
  developmentUploadGc: maintenance('开发上传清理', 'Development upload cleanup', NOT_CLEANED),
  developmentRetentionSweep: maintenance(
    '开发记录保留期清理',
    'Development retention cleanup',
    NOT_CLEANED,
  ),
  employeeInputGc: maintenance('数字员工输入清理', 'Employee input cleanup', NOT_CLEANED),
  intentScratchGc: maintenance('意图草稿清理', 'Intent scratch cleanup', NOT_CLEANED),
  tokenAuditGc: maintenance('令牌审计记录清理', 'Token audit cleanup', NOT_CLEANED),
  workspaceRecovery: maintenance('工作区清理恢复', 'Workspace cleanup recovery', NOT_FINISHED),
  intentRecovery: maintenance('意图恢复', 'Intent recovery', NOT_FINISHED),
  hostedObjectRecovery: maintenance(
    '托管对象恢复与回收',
    'Hosted object recovery and cleanup',
    NOT_FINISHED,
  ),
  lifecycleInvariants: maintenance('生命周期一致性检查', 'Lifecycle invariant check', ALERTS),
  stuckTaskDetector: maintenance('卡住任务检测', 'Stuck-task detection', ALERTS),
  walCheckpoint: maintenance('WAL checkpoint', 'WAL checkpoint', [
    '数据库的日志文件会继续变大',
    "The database's log file keeps growing",
  ]),
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

test.each([
  { language: 'zh-CN', column: 0, more: '展开其余 44 行' },
  { language: 'en-US', column: 1, more: 'Show 44 more' },
] as const)(
  'RFC-747: $language: every job by its name, with what stands still and the page to go on to',
  async ({ language, column, more }) => {
    await i18n.changeLanguage(language)
    const jobs = FailingJobKeySchema.options
    await renderCard({
      // Each for a reason of its own, so that each has a row of its own.
      failingJobs: jobs.map((job) => failing({ job, reason: { code: job, message: 'why' } })),
    })
    fireEvent.click(within(theCard()!).getByRole('button', { name: more }))
    const said = rows().map((row) => {
      const [headline, , standstill] = [...row.children]
      const link = row.querySelector('a')
      const page = words(link)
      return {
        name: words(headline).split(' · ')[0],
        standstill: words(standstill).slice(0, link === null ? undefined : -` · ${page}`.length),
        ...(link === null ? {} : { page, href: link.getAttribute('href') }),
      }
    })
    expect(said).toEqual(
      jobs.map((job) => {
        const href = TABLE[job][2]
        return { ...TABLE[job][column], ...(href === undefined ? {} : { href }) }
      }),
    )
  },
)
