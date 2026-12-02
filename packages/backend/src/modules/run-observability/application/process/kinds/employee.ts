// RFC-616 §6.3 — digital employees. A unit is one case (an assignment); stages
// are the work items of the employee type's responsibility map. Rounds come
// from the employee ledger; tokens and human gates come from the host tasks the
// rounds ran in. Everything type-specific (which work items are rework, what
// counts as human feedback) is declared by the type itself.
//
// RFC-630 §5.2: only the rounds' internal host tasks are folded into the case.
// A workflow the employee runs as a tool is a unit of that workflow: the case
// waits while its rounds are open (inherited copies) and lists what it spent in
// `invoked`, as it does for whatever any host task started.

import {
  PROCESS_UNATTRIBUTED_STAGE,
  classifyTerminalKind,
  processSystemWorkOfCall,
  type ObservationCapabilityExtra,
  type ProcessCause,
  type ProcessEmployeeCycle,
  type ProcessEmployeeOutcomes,
  type ProcessEmployeeSummary,
  type ProcessMetricId,
  type ProcessStageKind,
  type ProcessUnitStatus,
  type ProcessWorkItemRow,
} from '@agent-workflow/shared'
import {
  PROCESS_EMPLOYEE_CASE_SUBJECT,
  type ProcessEmployeeCaseRow,
  type ProcessEmployeeManifest,
  type ProcessEmployeeTransitionRow,
  type ProcessTaskGateRoundRow,
} from '@/platform/contracts/processFacts'
import { gateDurationsOf, reviewSummaryOf } from '../../../domain/process/gateSummary'
import { hintsOf } from '../../../domain/process/hints'
import {
  NO_USAGE,
  addUsageTotals,
  unitEnded,
  usageRecorded,
  type ProcessCallSlice,
  type ProcessExecution,
  type ProcessGateRound,
  type ProcessInvokedTask,
  type ProcessModelSlice,
  type ProcessRun,
  type ProcessStage,
  type ProcessUnit,
  type ProcessUnitFacts,
} from '../../../domain/process/model'
import { stageRowsOf, stageTotalsOf } from '../../../domain/process/stageSummary'
import { mean, median, ratio, statOf, sum } from '../../../domain/process/stats'
import {
  commonMetrics,
  timeSplitOf,
  waitShareOf,
  type ProcessUnitNumbers,
  type ProcessUnitRowExtras,
} from '../../../domain/process/unitSummary'
import {
  chunked,
  groupBy,
  loadOperations,
  loadTaskBundle,
  type ProcessDepth,
  type ProcessSources,
} from '../sources'
import {
  baseSummary,
  gateHintFacts,
  firstPassUnitsOf,
  stageHintFacts,
  topWaitOf,
  type SummaryFrame,
} from '../summaryBase'
import { callSliceOf, modelSliceOf } from './taskUnits'

export interface EmployeeUnitExtras extends ProcessUnitRowExtras {
  readonly typeKey: string
  /** Where the employee's type page lists it now; null when no page does (see the case row). */
  readonly employeeTypeRef: ProcessEmployeeSummary['employeeTypeRef']
  readonly bucket: keyof ProcessEmployeeOutcomes | null
  readonly blockedSpans: number
  /** When the first region's spine finished; null when it never did. */
  readonly boundaryAt: number | null
  /** Human feedback items; null when the type provides none. */
  readonly feedback: number | null
  readonly blockReason: string | null
  /** Settled round durations by work item. */
  readonly roundMs: ReadonlyMap<string, readonly number[]>
}

export interface EmployeeLoad {
  readonly facts: readonly ProcessUnitFacts[]
  readonly extras: ReadonlyMap<string, EmployeeUnitExtras>
  /** The manifests read, by `typeId@typeRevision`: one per employee, its newest case's. */
  readonly manifests: ReadonlyMap<string, ProcessEmployeeManifest | null>
  /** Names of the employees the cases belong to. */
  readonly names: ReadonlyMap<string, string | null>
}

const typeKeyOf = (row: { readonly typeId: string; readonly typeRevision: number }) =>
  `${row.typeId}@${row.typeRevision}`

/**
 * The host task of a round that is measured as part of the case: the employee's own internal
 * host. Any other host is not folded in (design §5.1/§5.2): a workflow run as a tool is a unit of
 * that workflow, and a task without a definition (`unknown`) is a unit of nothing, whose calls
 * only the actual spend shows. The case lists such a host in `invoked` and waits on its rounds.
 */
const INTERNAL_HOST_KIND = 'digital-employee'

/** A case has no interrupted state: it is active until it is terminal. */
export function employeeUnitStatus(row: ProcessEmployeeCaseRow): ProcessUnitStatus {
  if (row.state !== 'terminal') return 'active'
  const kind = classifyTerminalKind(row.terminalKind)
  return !kind.failed ? 'succeeded' : kind.catalog === 'canceled' ? 'canceled' : 'failed'
}

function unitOfCase(row: ProcessEmployeeCaseRow, autoMs: number): ProcessUnit {
  const status = employeeUnitStatus(row)
  return {
    id: row.caseId,
    taskId: null,
    type: 'digital-employee',
    subjectId: row.employeeId,
    subjectName: row.employeeName,
    subjectRevision: row.employeeRevision,
    name: row.name,
    status,
    outcome: row.terminalKind ?? row.state,
    origin: row.origin,
    ownerUserId: row.ownerUserId,
    startedAt: row.createdAt,
    endedAt: unitEnded({ status }) ? (row.terminalAt ?? row.createdAt) : null,
    autoMs,
    limitCanceled: false,
    // Set once the case's own gates are known.
    waiting: false,
  }
}

/** The work item that ends the first region's main lane; delivery is split there. */
export function boundaryWorkItemOf(manifest: ProcessEmployeeManifest | null): string | null {
  if (manifest === null) return null
  const region = [...manifest.regions].sort((a, b) => a.order - b.order)[0]
  if (!region) return null
  const spine = [...region.lanes]
    .filter((lane) => lane.kind === 'spine')
    .sort((a, b) => a.order - b.order)[0]
  if (!spine) return null
  const items = manifest.workItems
    .filter((item) => item.regionId === region.regionId && item.laneId === spine.laneId)
    .sort((a, b) => a.order - b.order)
  return items.at(-1)?.workItemRef ?? null
}

function blockedGates(
  transitions: readonly ProcessEmployeeTransitionRow[],
  endedAt: number | null,
): ProcessGateRound[] {
  const gates: ProcessGateRound[] = []
  let openedAt: number | null = null
  // A round is "blocked until resumed". A block that lasts until the case ends was never
  // handled: the case was ended instead, and ending it is counted on its own. Such a span is
  // void — it still is time the case spent waiting, and still one block of the case.
  const close = (closedAt: number | null, resumed: boolean) => {
    if (openedAt === null) return
    gates.push({
      stageKey: PROCESS_UNATTRIBUTED_STAGE,
      relatedStageKey: null,
      kind: 'blocked',
      subject: null,
      instanceKey: `blocked:${gates.length}`,
      ordinal: 1,
      void: closedAt !== null && !resumed,
      openedAt,
      closedAt,
      outcome: closedAt === null ? null : resumed ? 'unblocked' : 'terminated',
      deciderUserId: null,
      mindmap: false,
      measures: {},
      people: [],
    })
    openedAt = null
  }
  for (const transition of [...transitions].sort((a, b) => a.at - b.at)) {
    if (transition.to === 'blocked') {
      if (openedAt === null) openedAt = transition.at
    } else {
      close(transition.at, transition.to !== 'terminal')
    }
  }
  // Still blocked: the span runs until the case ends, or is still open.
  close(endedAt, false)
  return gates
}

function manifestStages(manifest: ProcessEmployeeManifest | null): ProcessStage[] {
  if (manifest === null) return []
  const regionOrder = new Map(manifest.regions.map((region) => [region.regionId, region.order]))
  const laneOrder = new Map(
    manifest.regions.flatMap((region) =>
      region.lanes.map((lane) => [`${region.regionId}\u0000${lane.laneId}`, lane.order] as const),
    ),
  )
  const kindOf: Record<string, ProcessStageKind> = {
    'business-tool': 'work-item-tool',
    system: 'work-item-system',
    collaboration: 'work-item-collaboration',
  }
  return manifest.workItems.map((item) => ({
    key: item.workItemRef,
    label: item.label,
    kind: kindOf[item.nodeKind] ?? 'work-item-system',
    parentKey: null,
    order:
      (regionOrder.get(item.regionId) ?? 0) * 1_000_000 +
      (laneOrder.get(`${item.regionId}\u0000${item.laneId}`) ?? 0) * 1_000 +
      item.order,
    removed: false,
  }))
}

export async function loadEmployeeUnits(
  sources: ProcessSources,
  rows: readonly ProcessEmployeeCaseRow[],
  depth: ProcessDepth,
  /** RFC-633: the projection reads the host tasks' calls ended by its snapshot (`loadTaskBundle`). */
  options: { readonly endedAtOrBefore?: number } = {},
): Promise<EmployeeLoad> {
  const caseIds = rows.map((row) => row.caseId)
  const full = depth === 'full'
  const [roundRows, meteringRows, approvalRows, eventRows, feedbackRows, usageSince, operations] =
    await Promise.all([
      chunked(caseIds, (chunk) => sources.employees.rounds(chunk)),
      chunked(caseIds, (chunk) => sources.employees.metering(chunk)),
      chunked(caseIds, (chunk) => sources.employees.approvals(chunk)),
      chunked(caseIds, (chunk) => sources.events.history(PROCESS_EMPLOYEE_CASE_SUBJECT, chunk)),
      full
        ? chunked(caseIds, (chunk) => sources.employees.humanFeedbackCounts(chunk))
        : Promise.resolve([]),
      sources.calls.usageSince(),
      loadOperations(sources.operations, 'employee-case', caseIds),
    ])
  const rounds = groupBy(roundRows, (row) => row.caseId)
  const metering = groupBy(meteringRows, (row) => row.caseId)
  const approvals = groupBy(approvalRows, (row) => row.caseId)
  const transitions = groupBy(sources.employees.transitions(eventRows), (row) => row.caseId)
  const feedback = new Map(feedbackRows.map((row) => [row.caseId, row.items]))

  const hostRows = await chunked(
    roundRows.map((round) => round.roundId),
    (chunk) => sources.tasks.reactionHostTasks(chunk),
  )
  const hostTasks = groupBy(hostRows, (row) => row.roundId)
  // Host tasks are measured by round, never by node run. One batch for both kinds of host: the
  // internal ones give the case its own usage and gates, a workflow run as a tool gives its
  // totals (for `invoked`) and its rounds (for the waiting time).
  const bundle = await loadTaskBundle(
    sources,
    hostRows.map((row) => row.taskId),
    depth,
    options.endedAtOrBefore === undefined
      ? { withNodeRuns: false }
      : { withNodeRuns: false, endedAtOrBefore: options.endedAtOrBefore },
  )

  // RFC-630 §5.3: one manifest per employee, its newest case's (rows are newest first); it
  // classifies every case of that employee.
  const manifests = new Map<string, ProcessEmployeeManifest | null>()
  const typeKeyOfEmployee = new Map<string, string>()
  for (const row of rows) {
    if (typeKeyOfEmployee.has(row.employeeId)) continue
    const key = typeKeyOf(row)
    typeKeyOfEmployee.set(row.employeeId, key)
    if (!manifests.has(key))
      manifests.set(key, await sources.employees.manifest(row.typeId, row.typeRevision))
  }

  const extras = new Map<string, EmployeeUnitExtras>()
  const names = new Map<string, string | null>()
  const facts = rows.map((row): ProcessUnitFacts => {
    names.set(row.employeeId, row.employeeName)
    const typeKey = typeKeyOfEmployee.get(row.employeeId) ?? typeKeyOf(row)
    const manifest = manifests.get(typeKey) ?? null
    const caseRounds = (rounds.get(row.caseId) ?? []).filter((round) => round.state !== 'obsolete')
    const unit = unitOfCase(
      row,
      sum((metering.get(row.caseId) ?? []).map((receipt) => receipt.durationMs)),
    )

    const executions: ProcessExecution[] = []
    const runs: ProcessRun[] = []
    const roundMs = new Map<string, number[]>()
    const slices: ProcessCallSlice[] = []
    const models: ProcessModelSlice[] = []
    const gates: ProcessGateRound[] = []
    const invoked = new Map<string, ProcessInvokedTask>()
    const usageTaskIds: string[] = []
    // Runs that hold a gate of the case's own tool runs: who opened them, and when, is recorded per run.
    const gateRuns = new Set<string>()
    let usageTotals = NO_USAGE
    const roundCount = new Map<string, number>()
    const invoke = (taskId: string, stageKey: string) => {
      if (invoked.has(taskId)) return
      const totals = bundle.usageTotals.get(taskId) ?? NO_USAGE
      invoked.set(taskId, {
        taskId,
        stageKey,
        calls: totals.calls,
        tokens: totals.tokens,
        costNano: totals.costNano,
        unpriced: totals.unpricedCalls > 0,
      })
    }
    const pushGate = (gate: ProcessTaskGateRoundRow, stageKey: string, inherited: boolean) => {
      if (!inherited) gateRuns.add(gate.gateNodeRunId)
      gates.push({
        stageKey,
        relatedStageKey: inherited ? null : stageKey,
        kind: gate.kind,
        subject: { kind: 'node-run', id: gate.gateNodeRunId },
        // RFC-633: PostgreSQL text cannot hold NUL, so separate with ASCII unit separator (\u001f).
        instanceKey: `${gate.taskId}\u001f${gate.instanceKey}`,
        ordinal: gate.ordinal,
        void: gate.void,
        ...(inherited ? { inherited: true, childTaskId: gate.taskId } : {}),
        openedAt: gate.openedAt,
        closedAt: gate.closedAt,
        outcome: gate.outcome,
        deciderUserId: gate.deciderUserId,
        mindmap: gate.mindmap,
        measures: gate.measures,
        people: gate.people,
        ...(gate.categories === undefined ? {} : { categories: gate.categories }),
      })
    }
    for (const round of caseRounds) {
      const settled = round.settledAt !== null
      const duration = settled ? Math.max(0, round.settledAt! - round.createdAt) : 0
      runs.push({
        id: round.roundId,
        stageKey: round.workItemRef,
        cause: 'first',
        systemKind: null,
        round: null,
        startedAt: round.createdAt,
        endedAt: round.settledAt,
        status: round.state,
        failed: round.state === 'failed',
        interrupted: false,
        failureCode: null,
      })
      executions.push({
        stageKey: round.workItemRef,
        cause: 'first',
        round: null,
        runs: 1,
        endedRuns: settled ? 1 : 0,
        failedRuns: round.state === 'failed' ? 1 : 0,
        interruptedRuns: 0,
        activeMs: duration,
      })
      // Attempts beyond the first are the platform retrying the same round.
      if (round.attemptOrdinal > 0) {
        executions.push({
          stageKey: round.workItemRef,
          cause: 'auto-retry',
          round: null,
          runs: round.attemptOrdinal,
          endedRuns: 0,
          failedRuns: 0,
          interruptedRuns: 0,
          activeMs: 0,
        })
      }
      roundCount.set(round.workItemRef, (roundCount.get(round.workItemRef) ?? 0) + 1)
      if (settled) {
        const list = roundMs.get(round.workItemRef)
        if (list) list.push(duration)
        else roundMs.set(round.workItemRef, [duration])
      }
      ;(hostTasks.get(round.roundId) ?? []).forEach((host, attempt) => {
        const cause: ProcessCause = attempt === 0 ? 'first' : 'auto-retry'
        const stageKey = round.workItemRef
        const descendants = bundle.descendants.get(host.taskId) ?? []
        if (host.subjectKind !== INTERNAL_HOST_KIND) {
          // RFC-630 §5.2: a workflow the employee runs as a tool is a unit of that workflow. The
          // case lists what it (and what it started) spent, and waits while its rounds are open.
          for (const taskId of [host.taskId, ...descendants.map((item) => item.taskId)]) {
            invoke(taskId, stageKey)
            for (const gate of bundle.gates.get(taskId) ?? []) pushGate(gate, stageKey, true)
          }
          return
        }
        usageTaskIds.push(host.taskId)
        usageTotals = addUsageTotals(usageTotals, bundle.usageTotals.get(host.taskId) ?? NO_USAGE)
        // Platform work done for the tool run (memory extraction, change narration, …) is
        // system work of the work item, as it is for a workflow task. Only the full depth
        // reads calls by slice; the listing shows no split by cause.
        // A call without a node run is found by the call tables through what it was recorded
        // with (RFC-630 proposal §5.7): no node run leads to it.
        const place = (row: {
          readonly nodeRunId: string | null
          readonly purpose: 'task' | 'system'
          readonly systemKind: string | null
        }) => {
          const withoutRun =
            row.nodeRunId === null
              ? {
                  withoutRun: {
                    taskId: host.taskId,
                    purpose: row.purpose,
                    systemKind: row.systemKind,
                  },
                }
              : {}
          return row.purpose === 'system'
            ? {
                stageKey,
                cause: 'system' as const,
                systemKind: processSystemWorkOfCall(row.systemKind),
                runId: round.roundId,
                nodeRunId: row.nodeRunId,
                ...withoutRun,
              }
            : { stageKey, cause, runId: round.roundId, nodeRunId: row.nodeRunId, ...withoutRun }
        }
        for (const row of bundle.calls.get(host.taskId) ?? [])
          slices.push(callSliceOf(row, place(row)))
        for (const row of bundle.models.get(host.taskId) ?? [])
          models.push(modelSliceOf(row, place(row)))
        for (const gate of bundle.gates.get(host.taskId) ?? []) pushGate(gate, stageKey, false)
        // What the host started is a unit of its own capability: listed, never folded in.
        for (const descendant of descendants) {
          invoke(descendant.taskId, stageKey)
          for (const gate of bundle.gates.get(descendant.taskId) ?? [])
            pushGate(gate, stageKey, true)
        }
      })
    }
    ;(approvals.get(row.caseId) ?? []).forEach((approval, index) => {
      gates.push({
        stageKey: PROCESS_UNATTRIBUTED_STAGE,
        relatedStageKey: null,
        kind: 'approval',
        subject: null,
        instanceKey: `approval:${index}`,
        ordinal: 1,
        void: false,
        openedAt: approval.submittedAt,
        closedAt: approval.settledAt,
        outcome: approval.settledAt === null ? null : approval.status,
        deciderUserId: null,
        mindmap: false,
        measures: {},
        people: [],
      })
    })
    const blocked = blockedGates(transitions.get(row.caseId) ?? [], unit.endedAt)
    gates.push(...blocked)

    const reworkRefs = manifest?.reworkWorkItemRefs ?? null
    const rework = (reworkRefs ?? [])
      .map((key) => ({ key, rounds: roundCount.get(key) ?? 0 }))
      .filter((item) => item.rounds > 0)
    const bucket = row.state === 'terminal' ? classifyTerminalKind(row.terminalKind).bucket : null
    const boundary = boundaryWorkItemOf(manifest)
    const boundaryAt =
      boundary === null
        ? null
        : (caseRounds
            .filter(
              (round) =>
                round.workItemRef === boundary &&
                round.state === 'completed' &&
                round.settledAt !== null,
            )
            .map((round) => round.settledAt!)
            .sort((a, b) => a - b)[0] ?? null)
    extras.set(row.caseId, {
      rounds: null,
      assignments: null,
      completionRejections: null,
      capped: false,
      rework,
      typeKey,
      employeeTypeRef:
        row.employeeTypeId === null || row.employeeTypeRevision === null
          ? null
          : { typeId: row.employeeTypeId, revision: row.employeeTypeRevision },
      bucket,
      blockedSpans: blocked.length,
      boundaryAt,
      feedback: feedback.get(row.caseId) ?? null,
      blockReason: row.state === 'blocked' ? row.blockReason : null,
      roundMs,
    })

    // Waiting for a person: an approval, a block or a round of an internal host is open.
    const waiting =
      unit.status === 'active' &&
      gates.some((gate) => gate.inherited !== true && !gate.void && gate.closedAt === null)
    return {
      unit: waiting ? { ...unit, waiting } : unit,
      executions,
      runs,
      failureCodes: [],
      gates,
      usage: slices,
      models,
      usageTotals,
      hasUsageRecord: usageRecorded(unit.startedAt, usageTotals, usageSince),
      invoked: [...invoked.values()],
      usageTaskIds,
      attributedCalls: [],
      operations: [
        ...(operations.get(row.caseId) ?? []),
        ...[...gateRuns].flatMap((runId) => bundle.runOperations.get(runId) ?? []),
      ],
      manualRetries: 0,
      failedWrappers: 0,
      runsWithoutCause: 0,
      wrappers: [],
      // Only a merged case can be a first pass, and only when the type says what rework is.
      firstPassOverride:
        reworkRefs === null || bucket !== 'merged'
          ? null
          : rework.length === 0 && blocked.length === 0,
    }
  })
  return { facts, extras, manifests, names }
}

function employeeMetrics(
  numbers: readonly ProcessUnitNumbers[],
  extras: ReadonlyMap<string, EmployeeUnitExtras>,
): Partial<Record<ProcessMetricId, number | null>> {
  const terminal = numbers.filter((item) => unitEnded(item.facts.unit))
  const extra = (item: ProcessUnitNumbers) => extras.get(item.facts.unit.id)
  return {
    mergeRate: ratio(
      terminal.filter((item) => extra(item)?.bucket === 'merged').length,
      terminal.length,
    ),
    blockedRate: ratio(
      numbers.filter((item) => (extra(item)?.blockedSpans ?? 0) > 0).length,
      numbers.length,
    ),
  }
}

function outcomesOf(
  numbers: readonly ProcessUnitNumbers[],
  extras: ReadonlyMap<string, EmployeeUnitExtras>,
): ProcessEmployeeOutcomes {
  const outcomes = { merged: 0, noChange: 0, otherFinished: 0, failed: 0 }
  for (const item of numbers) {
    const bucket = extras.get(item.facts.unit.id)?.bucket
    if (bucket != null) outcomes[bucket]++
  }
  return outcomes
}

function cycleOf(
  numbers: readonly ProcessUnitNumbers[],
  extras: ReadonlyMap<string, EmployeeUnitExtras>,
  boundaryKey: string | null,
): ProcessEmployeeCycle | null {
  const merged = numbers.filter(
    (item) =>
      extras.get(item.facts.unit.id)?.bucket === 'merged' && item.facts.unit.endedAt !== null,
  )
  if (merged.length === 0) return null
  const split = merged.flatMap((item) => {
    const at = extras.get(item.facts.unit.id)?.boundaryAt ?? null
    return at === null ? [] : [{ item, at }]
  })
  return {
    sampleUnits: merged.length,
    beforeBoundaryMs: median(
      split.map(({ item, at }) => Math.max(0, at - item.facts.unit.startedAt)),
    ),
    afterBoundaryMs: median(
      split.map(({ item, at }) => Math.max(0, item.facts.unit.endedAt! - at)),
    ),
    waitMs: median(merged.map((item) => item.time.waitMs)),
    boundaryKey: split.length > 0 ? boundaryKey : null,
  }
}

export function employeeSummary(input: {
  readonly frame: SummaryFrame
  readonly load: EmployeeLoad
  readonly current: readonly ProcessUnitNumbers[]
  readonly baseline: readonly ProcessUnitNumbers[] | null
  readonly baselineExtras: ReadonlyMap<string, EmployeeUnitExtras> | null
  readonly people: boolean
  readonly now: number
}): ProcessEmployeeSummary {
  const { load, current, baseline, now } = input
  const facts = current.map((item) => item.facts)
  const extra = (item: ProcessUnitNumbers) => load.extras.get(item.facts.unit.id)
  // The responsibility map follows the newest case's type revision; the employee's own page is
  // under the revision the employee is on now, which may be newer.
  const newest = current.map(extra).find((value) => value !== undefined)
  const typeKey = newest?.typeKey ?? null
  const manifest = typeKey === null ? null : (load.manifests.get(typeKey) ?? null)
  const reworkRefs = new Set(manifest?.reworkWorkItemRefs ?? [])
  const stages = manifestStages(manifest)
  const known = new Set(stages.map((stage) => stage.key))
  let order = stages.length
  for (const unit of facts) {
    for (const execution of unit.executions) {
      if (known.has(execution.stageKey)) continue
      known.add(execution.stageKey)
      // A work item the newest manifest no longer lists: keep it, by its reference. Without a
      // manifest every work item comes this way, and none of them was removed from anything.
      stages.push({
        key: execution.stageKey,
        label: execution.stageKey,
        kind: 'work-item-system',
        parentKey: null,
        order: 1e9 + order++,
        removed: manifest !== null,
      })
    }
  }
  const rows = stageRowsOf({ stages, numbers: current, now })
  const itemById = new Map((manifest?.workItems ?? []).map((item) => [item.workItemRef, item]))
  const roundMs = new Map<string, number[]>()
  const roundsByItem = new Map<string, { rounds: number; attempts: number }>()
  for (const item of current) {
    for (const [key, values] of extra(item)?.roundMs ?? []) {
      const list = roundMs.get(key)
      if (list) list.push(...values)
      else roundMs.set(key, [...values])
    }
    for (const execution of item.facts.executions) {
      const entry = roundsByItem.get(execution.stageKey) ?? { rounds: 0, attempts: 0 }
      if (execution.cause === 'first') entry.rounds += execution.runs
      else entry.attempts += execution.runs
      roundsByItem.set(execution.stageKey, entry)
    }
  }
  const workItems: ProcessWorkItemRow[] = rows.map((row) => {
    const counts = roundsByItem.get(row.key) ?? { rounds: 0, attempts: 0 }
    return {
      key: row.key,
      label: row.label,
      kind: row.kind,
      regionId: itemById.get(row.key)?.regionId ?? null,
      // A region that declares no lanes gives its work items the empty lane id.
      laneId: itemById.get(row.key)?.laneId || null,
      order: row.order,
      rework: reworkRefs.has(row.key),
      units: row.units,
      roundsPerUnit: ratio(counts.rounds, row.units),
      roundMs: statOf(roundMs.get(row.key) ?? []),
      attemptsPerRound: ratio(counts.rounds + counts.attempts, counts.rounds),
      tokensPerUnit: row.tokensPerUnit,
      failureRate: row.failureRate,
      autoRetryRate: row.autoRetryRate,
      gateRoundsPerUnit: row.gateRoundsPerUnit,
      gateWaitMsPerUnit: row.gateWaitMsPerUnit,
    }
  })

  const time = timeSplitOf(current)
  const topWait = topWaitOf(time)
  const metrics = { ...commonMetrics(current), ...employeeMetrics(current, load.extras) }
  const blockedDurations = gateDurationsOf(facts, 'blocked')
  const blockedUnits = current.filter((item) => (extra(item)?.blockedSpans ?? 0) > 0)
  const reasons = new Map<string, number>()
  for (const item of current) {
    const reason = extra(item)?.blockReason
    if (reason) reasons.set(reason, (reasons.get(reason) ?? 0) + 1)
  }
  const ended = current.filter((item) => unitEnded(item.facts.unit))
  const feedback = ended.flatMap((item) => {
    const value = extra(item)?.feedback
    return value == null ? [] : [value]
  })
  const approvalWaits = gateDurationsOf(facts, 'approval')
  const operations = facts.flatMap((unit) => unit.operations)
  const totals = stageTotalsOf(current, now).totals
  const hints = hintsOf({
    kind: 'digital-employee',
    units: current.length,
    succeededUnits: current.filter((item) => item.facts.unit.status === 'succeeded').length,
    waitShare: waitShareOf(current),
    topWaitKind: topWait.kind,
    topWaitShare: topWait.share,
    gates: gateHintFacts(facts, ['review', 'clarify', 'approval', 'blocked']),
    stages: stageHintFacts(totals, (key) => ({
      roundsPerUnit: workItems.find((item) => item.key === key)?.roundsPerUnit ?? null,
    })),
    reworkTokenShare: null,
    reworkTokens: 0,
    reworkCostNano: 0,
    clarify: null,
    firstPassRate: metrics.firstPassRate ?? null,
    firstPassUnits: firstPassUnitsOf(current),
    coordinationShare: null,
    completion: null,
    delivery: null,
    blocked: {
      rate: metrics.blockedRate ?? null,
      p50: statOf(blockedDurations).p50,
      current: [...reasons.values()].reduce((count, value) => count + value, 0),
    },
  })
  return {
    ...baseSummary(input.frame, current, baseline, {
      metrics: employeeMetrics(current, load.extras),
      baselineMetrics:
        baseline === null ? null : employeeMetrics(baseline, input.baselineExtras ?? load.extras),
      hints,
      // A revision split divides the range's own units, so the picker lists both groups;
      // a period comparison's baseline belongs to another range and stays out of it.
      revisionUnits:
        input.frame.compare.mode === 'version' ? [...current, ...(baseline ?? [])] : current,
    }),
    kind: 'digital-employee',
    typeId: manifest?.typeId ?? null,
    typeRevision: manifest?.typeRevision ?? null,
    employeeTypeRef: newest?.employeeTypeRef ?? null,
    outcomes: outcomesOf(current, load.extras),
    cycle: cycleOf(current, load.extras, boundaryWorkItemOf(manifest)),
    firstPassApplicable: (manifest?.reworkWorkItemRefs ?? null) !== null,
    regions: manifest?.regions ?? [],
    workItems,
    review: reviewSummaryOf(facts, { people: input.people }),
    feedbackPerUnit: mean(feedback),
    approvals: {
      perUnit: ratio(sum(ended.map((item) => item.gateRounds.get('approval') ?? 0)), ended.length),
      waitMs: statOf(approvalWaits),
    },
    blocked: {
      units: blockedUnits.length,
      perUnit: ratio(sum(current.map((item) => extra(item)?.blockedSpans ?? 0)), current.length),
      durationMs: statOf(blockedDurations),
      resumes: operations.filter((operation) => operation.action === 'employee-case.resume').length,
      terminations: operations.filter((operation) => operation.action === 'employee-case.terminate')
        .length,
      current: [...reasons]
        .map(([reason, units]) => ({ reason, units }))
        .sort((a, b) => b.units - a.units || a.reason.localeCompare(b.reason)),
    },
  }
}

export { manifestStages as employeeStagesOf }

/**
 * RFC-630 §5.5 — the columns only digital employees have, on a row of a breakdown by capability
 * when the scope is the digital-employee type: the same numbers as the listing row of RFC-616.
 */
export function employeeCapabilityExtra(
  numbers: readonly ProcessUnitNumbers[],
  load: Pick<EmployeeLoad, 'extras'>,
): ObservationCapabilityExtra {
  const metrics = employeeMetrics(numbers, load.extras)
  return { mergeRate: metrics.mergeRate ?? null, blockedRate: metrics.blockedRate ?? null }
}
