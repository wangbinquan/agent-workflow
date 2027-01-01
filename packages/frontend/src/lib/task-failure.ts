// RFC-203 T4 — the ONE oracle for "how do we explain a failed task/node to a
// human". Three tiers (audit P1 F-2: every failure surface used to render the
// raw English machine token from errorSummary):
//
//   1. `failureCode` (RFC-145 machine taxonomy, now projected into
//      Task/TaskSummary/NodeRun DTOs) → `tasks.failure.<code>`.
//   2. Known errorSummary tokens (exact or prefix — the summary column is a
//      machine protocol, task-wizard.ts even string-matches it; we NEVER
//      change the writers, only translate at display time) →
//      `tasks.failure.summary.<key>`.
//   3. Generic domain copy; the raw summary/message stay available for the
//      collapsible detail block.

import i18n from 'i18next'
import type { FailureCode } from '@agent-workflow/shared'

/** How a person has a task go on: by its button, through the task that has called it, by retrying its canceled node, or not. */
export type TaskGoesOn = 'here' | 'through-its-caller' | 'by-its-node' | 'not'

export interface TaskFailureInput {
  failureCode?: FailureCode | null
  errorSummary?: string | null
  errorMessage?: string | null
  /** Left out where only the title is shown: the hint then says no more than what can be done about the cause. */
  goesOn?: TaskGoesOn
}

export interface TaskFailureCopy {
  /** Localized, human explanation — never a machine token. */
  title: string
  /** Localized next-step guidance when authored. */
  hint?: string
  /** Raw machine summary/message for the collapsible detail block. */
  raw?: string
  /** Which tier matched (test anchor + telemetry). */
  matched: 'failure-code' | 'summary-token' | 'generic'
}

/** Exact-match summary tokens → i18n key suffix. */
const EXACT_TOKENS: Record<string, string> = {
  'snapshot-lost': 'snapshotLost',
  'snapshot-invalid': 'snapshotInvalid',
  'snapshot-missing': 'snapshotMissing',
  'live-child-survived': 'liveChildSurvived',
  'daemon-restart': 'daemonRestart',
  'orphan-reconcile': 'orphanReconcile',
  'canceled by user': 'canceledByUser',
  // RFC-626：升级到新的大版本结构时，旧版本的运行记录接不上的任务被结束。
  'ended by upgrade': 'endedByUpgrade',
  'scheduler error': 'schedulerError',
  // RFC-328 §7.3: an operation broke off, and nobody knows whether it was carried out.
  'execution-effect-outcome-unknown': 'outcomeUnknown',
  'dw-generate-exhausted': 'dwGenerateExhausted',
  'dw-reject-exhausted': 'dwRejectExhausted',
  // RFC-350：不活跃超时收割（僵尸任务）。
  'task-idle-timeout': 'idleTimeout',
}

/** Prefix-match summary tokens (writers append detail after the prefix). */
const PREFIX_TOKENS: ReadonlyArray<readonly [string, string]> = [
  ['node-timeout', 'nodeTimeout'],
  ['child-unkillable', 'childUnkillable'],
  ['scheduler stalled', 'schedulerStalled'],
  ['merge failed', 'mergeFailed'],
  ['worktree creation failed', 'worktreeCreationFailed'],
  ['workgroup hit max_rounds', 'workgroupMaxRounds'],
]

// `... exited with code N` carries the runtime name first — match anywhere.
const EXITED_WITH_CODE = /exited with code \d+/

function summaryTokenKey(summary: string): string | null {
  const exact = EXACT_TOKENS[summary]
  if (exact !== undefined) return exact
  for (const [prefix, key] of PREFIX_TOKENS) {
    if (summary.startsWith(prefix)) return key
  }
  if (EXITED_WITH_CODE.test(summary)) return 'exitedWithCode'
  return null
}

/** After these it is worth having the task go on. With the others there is more to change first, or nothing to be done. */
const WORTH_GOING_ON: ReadonlySet<string> = new Set([
  'runtime-stream-interrupted',
  'runtime-session-identity-invalid',
  'envelope-missing',
  'call-owner-inactive',
  'branch-port-not-declared',
  'branch-marker-malformed',
  'port-validation-failed',
  'summary.liveChildSurvived',
  'summary.outcomeUnknown',
  'summary.mergeFailed',
  'summary.schedulerStalled',
  'summary.idleTimeout',
  'summary.nodeTimeout',
  'summary.exitedWithCode',
])

const WAYS_ON = {
  here: 'here',
  'through-its-caller': 'throughItsCaller',
  'by-its-node': 'byItsNode',
} as const

/**
 * The next step: what to do about the cause (`<key>__hint`), then how the task goes on. The second part depends on the task, not
 * on the cause, and is written once for each kind; only where the button does something else than usual has a failure its own
 * words for it (`<key>__here`). Written into every hint, it named the button also where there is none, or where it is refused.
 */
function nextStep(key: string, goesOn: TaskGoesOn | undefined): string | undefined {
  const text = (name: string): string[] =>
    i18n.exists(`tasks.failure.${name}`) ? [i18n.t(`tasks.failure.${name}`)] : []
  const wayOn = (): string[] => {
    if (goesOn === undefined || goesOn === 'not' || !WORTH_GOING_ON.has(key)) return []
    const own = goesOn === 'here' ? text(`${key}__here`) : []
    return own.length > 0 ? own : text(`goesOn.${WAYS_ON[goesOn]}`)
  }
  const [first, second] = [...text(`${key}__hint`), ...wayOn()]
  return second === undefined ? first : i18n.t('tasks.failure.goesOn.both', { first, second })
}

export function describeTaskFailure(input: TaskFailureInput): TaskFailureCopy {
  const t = i18n.t.bind(i18n)
  const raw =
    input.errorSummary !== null &&
    input.errorSummary !== undefined &&
    input.errorSummary.trim() !== ''
      ? input.errorSummary
      : (input.errorMessage ?? undefined)

  if (input.failureCode !== null && input.failureCode !== undefined) {
    const key = `tasks.failure.${input.failureCode}`
    if (i18n.exists(key)) {
      const hint = nextStep(input.failureCode, input.goesOn)
      return {
        title: t(key),
        ...(hint !== undefined ? { hint } : {}),
        ...(raw !== undefined ? { raw } : {}),
        matched: 'failure-code',
      }
    }
  }

  if (input.errorSummary !== null && input.errorSummary !== undefined) {
    const tokenKey = summaryTokenKey(input.errorSummary)
    if (tokenKey !== null) {
      const key = `tasks.failure.summary.${tokenKey}`
      if (i18n.exists(key)) {
        const hint = nextStep(`summary.${tokenKey}`, input.goesOn)
        return {
          title: t(key),
          ...(hint !== undefined ? { hint } : {}),
          ...(raw !== undefined ? { raw } : {}),
          matched: 'summary-token',
        }
      }
    }
  }

  return {
    title: t('tasks.failure.generic'),
    ...(raw !== undefined ? { raw } : {}),
    matched: 'generic',
  }
}
