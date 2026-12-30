// RFC-747 — which background jobs count their failures (`platform/background/jobOutcomes.ts`), and why the others do not.
//
// Every job `daemonLifecycleProgram.ts` declares has its line here: a new job without one does not compile, and neither does
// a counted job without its name on the settings page, because the shared list below is what the page's tables are keyed by.
import type { CountedDaemonJobKey, FailingJobKey } from '@agent-workflow/shared'
import type {
  BackgroundJobOutcomes,
  JobOutcomes,
  SessionJobOutcomes,
} from '@/platform/background/jobOutcomes'
import type {
  DAEMON_BACKGROUND_JOBS,
  DAEMON_INSTANCE_JOBS,
  DAEMON_RUNTIME_JOBS,
} from './daemonLifecycleProgram'

type DeclaredDaemonJobId = (
  | (typeof DAEMON_RUNTIME_JOBS)[number]
  | (typeof DAEMON_BACKGROUND_JOBS)[number]
  | (typeof DAEMON_INSTANCE_JOBS)[number]
)['id']

/** `rounds`: a round fails or it does not. `rounds-and-pieces`: one piece may fail while the others are done. */
type Counting = 'rounds' | 'rounds-and-pieces'
/** Why a job is not counted, in more than one word. */
type Reason = `${string} ${string}`

export const DAEMON_JOB_OUTCOMES = {
  'intent-queued-resumption':
    'woken only when a conversation waits and tried again a second later; the conversation shows as queued until then',
  'task-execution': 'drives the tasks and has no rounds; every task has a status of its own',
  'task-auto-repair': 'rounds',
  'task-heartbeat-kill': 'rounds',
  'task-orphan-reconcile': 'rounds-and-pieces',
  'scheduled-tasks': 'rounds',
  'workgroup-room-continuation': 'rounds-and-pieces',
  maintenance: 'its own jobs are counted one by one',
  'mcp-runtime-tests': 'rounds',
  'webhook-terminal-control': 'rounds-and-pieces',
  'after-commit-event-pump': 'what it misses is delivered by committed-event-dispatcher',
  'human-gate-continuation': 'rounds-and-pieces',
  'committed-event-dispatcher': 'rounds',
  'memory-distill': 'rounds',
  'digital-employee-os': 'rounds',
  'event-center': 'rounds-and-pieces',
  'webhook-spool-replay': 'rounds-and-pieces',
  'fusion-reconcile': 'rounds-and-pieces',
  'resource-limits': 'rounds-and-pieces',
  'task-idle-timeout': 'rounds-and-pieces',
  'scheduled-backup': 'rounds',
  'submodule-refresh': 'rounds-and-pieces',
  'batch-import-gc': 'tidies a table in memory; nothing it does can fail',
  'review-experiments': 'rounds',
  'process-insight': 'rounds',
  'development-wake': 'rounds',
  'observation-projection': 'rounds',
  'observation-backfill': 'rounds',
  'observation-retention': 'rounds',
  'observation-statistic-jobs': 'rounds',
  'hosted-execution-settlement': 'rounds-and-pieces',
  'hosted-workspace-command-reconciliation': 'rounds-and-pieces',
  'hosted-workspace-lifecycle': 'rounds-and-pieces',
  'hosted-recovery-requests': 'rounds',
  'observation-statistics-readers': 'restarts itself and shows its state in /health',
  'observation-hint-merger': 'rounds',
  'observation-version-poller': 'rounds',
} as const satisfies Readonly<
  Record<CountedDaemonJobKey, Counting> &
    Record<Exclude<DeclaredDaemonJobId, CountedDaemonJobKey>, Reason>
>

/** The jobs counted above, and those of the maintenance Worker. */
type CountedJob =
  | {
      [Id in DeclaredDaemonJobId]: (typeof DAEMON_JOB_OUTCOMES)[Id] extends Counting ? Id : never
    }[DeclaredDaemonJobId]
  | Exclude<FailingJobKey, CountedDaemonJobKey>

/** The daemon's one counting object. */
export type DaemonJobOutcomes = BackgroundJobOutcomes<CountedJob>
export type DaemonSessionJobOutcomes = SessionJobOutcomes<CountedJob>
/** What the composed application reports to and reads: it neither begins nor ends a session. */
export type ApplicationJobOutcomes = JobOutcomes<CountedJob>
