// RFC-747 — the card of the jobs that keep failing sends whoever reads it to the daemon log.
//
// A task over its limit that could not be stopped was counted there 91 times, and the log had not a word of it: both jobs
// that cancel tasks wrote it at the debug level, which is off. They come back every second and every few minutes, so a line
// each time would drown the rest. Written is what is news: the first refusal in a row, and one for another reason.
import type { FailingJobKey } from '@agent-workflow/shared'
import { expect, test } from 'bun:test'
import { DrizzleQueryError } from 'drizzle-orm'
import type { TaskRoundFailureNews } from '@/modules/task-execution/application/ports/periodicRounds'
import { enforceLimits } from '@/modules/task-execution/application/resourceLimitEnforcement'
import { runTaskIdleTimeoutSweep } from '@/modules/task-execution/application/taskIdleTimeoutReaper'
import { createBackgroundJobOutcomes } from '@/platform/background/jobOutcomes'
import { withLogLines } from './helpers/logLines'
import { oneJobRound } from './helpers/oneJobRound'

const TASK = '01KD0000000000000000000000'
const DAY = 86_400_000

/** One round of each job over the one task, whose cancel does what `cancel` does. */
const JOBS = {
  'resource-limits': {
    message: 'a task over its limit was not stopped',
    async round(cancel: () => void, taskFailed: TaskRoundFailureNews) {
      let canceled = false
      await enforceLimits(
        {
          persistence: {
            listRunningTasks: async () => [
              {
                id: TASK,
                maxDurationMs: 1_000,
                maxTotalTokens: null,
                runningMs: 5_000,
                runningSince: null,
              },
            ],
            callHumanWaits: async () => [],
            listTaskStatuses: async () => [],
            sumTaskTokens: async () => 0,
            readTaskClock: async () => null,
            writeLimitReason: async () => canceled,
            recordLimitCancellation: async () => undefined,
          },
          async cancelTask() {
            cancel()
            canceled = true
          },
        },
        taskFailed,
      )
    },
  },
  'task-idle-timeout': {
    message: 'an idle task was not ended',
    async round(cancel: () => void, taskFailed: TaskRoundFailureNews) {
      let canceled = false
      await runTaskIdleTimeoutSweep(
        {
          persistence: {
            listIdleCandidateRoots: async () => [TASK],
            loadTreeActivity: async () => ({
              rootTaskId: TASK,
              members: [{ taskId: TASK, status: 'running', activityAt: 0 }],
              liveRuns: [],
            }),
            writeIdleTimeoutReason: async () => canceled,
            recordReapAudit: async () => undefined,
          },
          async cancelTask() {
            cancel()
            canceled = true
          },
          killRunProcessTree: async () => 'killed',
        },
        { enabled: true, idleHours: 1 },
        taskFailed,
        { now: DAY },
      )
    },
  },
} satisfies Partial<
  Record<
    FailingJobKey,
    {
      message: string
      round: (cancel: () => void, taskFailed: TaskRoundFailureNews) => Promise<void>
    }
  >
>

test.each(Object.keys(JOBS) as (keyof typeof JOBS)[])(
  '%s writes that a task was not stopped when it begins, and when the reason is another',
  async (job) => {
    const outcomes = createBackgroundJobOutcomes<FailingJobKey>({ now: Date.now })
    let refusal: Error | null = null
    const round = oneJobRound(outcomes, job, async (taskFailed) => {
      await JOBS[job].round(() => {
        if (refusal !== null) throw refusal
      }, taskFailed)
    })
    const held = (seconds: number) => new Error(`the task is held for ${seconds} s`)
    // As PostgreSQL hands it on: the message is the statement, and the log is to say what the card says.
    const locked = new DrizzleQueryError('update "tasks" …', [], new Error('the row is locked'))
    const { lines } = await withLogLines(JOBS[job].message, async () => {
      // Stopped the fifth time; what refuses after that is a new failure.
      for (const thrown of [held(5), held(6), locked, locked, null, locked]) {
        refusal = thrown
        await round()
      }
    })
    expect(lines).toEqual(
      ['the task is held for 5 s', 'the row is locked', 'the row is locked'].map((error) =>
        expect.objectContaining({ level: 'warn', taskId: TASK, error }),
      ),
    )
    // Written or not, each of them counts.
    expect(outcomes.failing()).toMatchObject([{ job, piece: TASK, failures: 1 }])
  },
)
