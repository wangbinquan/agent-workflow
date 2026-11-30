// RFC-633 §8.3 (digital-employee row of the rule table) — what the digital-employee statistics read
// from the projection, and the layout of a case's own fact rows, which the assembler writes
// (`application/projection/employeeAssembly.ts`) and the SQL reads
// (`infrastructure/statistics/employeeQueries.ts`). One layout, here, so the two cannot drift.
//
// The rows (design §3.2 `de-round` / `de-block` / `de-approval`):
//
//   de-round    `<round id>`    one round of the case (obsolete ones are no rounds): its work
//                               item, state, span and, once settled, its duration
//   de-round    `case`          the case as a whole, judged by its own type revision (design
//                               §2.2 #1, #2a, #2b): outcome bucket, boundary, feedback, whether
//                               its revision declares rework
//   de-block    `blocked:<n>`   one blocked span (`k_status` `span`)
//   de-block    `current`       the reason the case is blocked right now
//   de-block    `operations`    resume and terminate operations on the case
//   de-approval `approval:<n>`  one approval: submitted, settled, status
//
// Cases have one view: none of these rows depends on the viewer.

import type { ProcessEmployeeOutcomes } from '@agent-workflow/shared'
import type { QuantileAggregate } from '../../domain/process/measureAggregates'
import type { FactValues } from '../../domain/projection/rows'
import type { StatisticsScope } from './ports'

/** Row key of the case's own `de-round` row. */
export const DE_CASE_ROW = 'case'
/** `k_status` of the `de-block` rows. */
export const DE_BLOCK_SPAN = 'span'
export const DE_BLOCK_CURRENT = 'current'
export const DE_BLOCK_OPERATIONS = 'operations'

/** `de-round` `<round id>`. */
export const DE_ROUND = {
  workItem: 'kItem',
  state: 'kStatus',
  createdAt: 'tStart',
  settledAt: 'tEnd',
  /** Created to settled; null while the round has not settled. */
  durationMs: 'nDurationMs',
} as const satisfies Record<string, keyof FactValues>

/** `de-round` `case`. */
export const DE_CASE = {
  /** `merged`, `noChange`, `otherFinished`, `failed`; null while the case is not terminal. */
  bucket: 'kOutcome',
  /** When the first region's spine finished, by the case's own revision; null when it never did. */
  boundaryAt: 'tEnd',
  /** Human feedback items; null when the type provides none. */
  feedback: 'nValue',
  /** The case's own type revision declares rework work items (first pass applies to it). */
  reworkDeclared: 'bDecided',
} as const satisfies Record<string, keyof FactValues>

/** `de-block` rows. */
export const DE_BLOCK = {
  /** `DE_BLOCK_SPAN`, `DE_BLOCK_CURRENT` or `DE_BLOCK_OPERATIONS`. */
  row: 'kStatus',
  /** A span: void (it lasted until the case ended), opened, closed, its length once closed. */
  void: 'bVoid',
  openedAt: 'tStart',
  closedAt: 'tEnd',
  waitMs: 'nWaitMs',
  outcome: 'kOutcome',
  /** `current`: the block reason. */
  reason: 'kCode',
  /** `operations`: resume and terminate operations. */
  resumes: 'nValue',
  terminations: 'nValue2',
} as const satisfies Record<string, keyof FactValues>

/** `de-approval` rows. */
export const DE_APPROVAL = {
  status: 'kStatus',
  submittedAt: 'tStart',
  /** null while pending. */
  settledAt: 'tEnd',
  waitMs: 'nWaitMs',
} as const satisfies Record<string, keyof FactValues>

/** What `employeeMetrics` and the summary add up over the cases of a scope. */
export interface EmployeeCaseSums {
  readonly units: number
  readonly ended: number
  readonly outcomes: ProcessEmployeeOutcomes
  /** Ended cases that merged (the merge rate's numerator). */
  readonly mergedEnded: number
  /** Cases blocked at least once, and their blocked spans. */
  readonly blockedUnits: number
  readonly blockedSpans: number
  /** Ended cases whose type provides feedback: the items, and how many cases. */
  readonly feedbackSum: number
  readonly feedbackUnits: number
  readonly resumes: number
  readonly terminations: number
  /** Cases whose own type revision declares rework. */
  readonly reworkDeclared: number
}

/** The split of merged cases at their boundary (`cycleOf`). */
export interface EmployeeCycleRead {
  /** Merged, ended cases. */
  readonly merged: number
  /** Of those, the ones whose boundary was reached. */
  readonly split: number
  readonly beforeBoundary: QuantileAggregate
  readonly afterBoundary: QuantileAggregate
  readonly wait: QuantileAggregate
}

export interface EmployeeQueries {
  /** The newest case of a scope (start, then id), with its type json; null when it has none. */
  newestCase(
    scope: StatisticsScope,
  ): Promise<{ readonly unitId: string; readonly typeJson: unknown } | null>
  /** The work items the cases' executions ran, in the order the cases met them (newest first). */
  executedItems(scope: StatisticsScope): Promise<readonly string[]>
  /** The sums of the cases of a scope: one group (`''`), or one per capability (`type:capability`). */
  caseSums(
    scope: StatisticsScope,
    by: 'none' | 'capability',
  ): Promise<ReadonlyMap<string, EmployeeCaseSums>>
  /** Reasons of the cases blocked now, with how many cases each. */
  blockReasons(
    scope: StatisticsScope,
  ): Promise<readonly { readonly reason: string; readonly units: number }[]>
  /** Closed, valid blocked spans. */
  blockedDurations(scope: StatisticsScope): Promise<QuantileAggregate>
  /** Settled approvals: how many in ended cases, and the waits of all of them. */
  approvals(scope: StatisticsScope): Promise<{
    readonly endedSettled: number
    readonly waits: QuantileAggregate
  }>
  /** Settled round durations by work item. */
  roundDurations(scope: StatisticsScope): Promise<ReadonlyMap<string, QuantileAggregate>>
  /** First executions (rounds) and the other executions (attempts) by work item. */
  roundsByItem(
    scope: StatisticsScope,
  ): Promise<ReadonlyMap<string, { readonly rounds: number; readonly attempts: number }>>
  cycle(scope: StatisticsScope): Promise<EmployeeCycleRead>
}
