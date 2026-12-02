// RFC-633 §4 step 3 — one unit's facts and numbers, flattened into the rows of the projection.
//
// Everything a statistic needs from a unit is decided here, once, from the same facts and numbers
// the in-memory engine of RFC-616/630 computes with (`ProcessUnitFacts`, `unitNumbers`). Values
// that depend on more than one unit (catalogues, "the newest unit", the viewer) are not decided
// here: the queries apply them when they read (design §2.2). Values of a running unit that depend
// on the present (its lead time, how long a gate has been open) are left out: they are computed
// when read, for the rows a page shows (design §2.2, "用到此刻的值").

import {
  PROCESS_GATE_KINDS,
  type ProcessGateKind,
  type ProcessOperationAction,
} from '@agent-workflow/shared'
import { firstOpenOf } from '../process/gateSummary'
import { GATE_DECISIONS } from '../process/measures'
import {
  RECOVERY_ACTIONS,
  capabilityKeyOf,
  unitEnded,
  type ProcessCallSlice,
  type ProcessGateRound,
  type ProcessModelSlice,
  type ProcessUnitFacts,
} from '../process/model'
import { gateSpan, unionLength, type ProcessSpan } from '../process/timeline'
import type { ProcessUnitNumbers } from '../process/unitSummary'
import { stableJson } from './rowDiff'
import {
  SHARED_VARIANT,
  factIdentity,
  rowKeyOf,
  type FactValues,
  type ProjectedDefinitionRow,
  type ProjectedFactRow,
  type ProjectedUnit,
  type ProjectedUnitRow,
  type ProjectedUnitStatus,
  type ProjectedUnitType,
  type ProjectedViewerRow,
} from './rows'
import type { ProjectionFactKind, ProjectionUnitKind, ProjectionViewerRole } from './vocabulary'

/** Where one call of the unit belongs (design §3.2 `call-place`). */
export interface CallPlaceInput {
  readonly callId: string
  readonly taskId: string
  readonly stageKey: string
  readonly cause: string
  readonly systemKind: string | null
  readonly runId: string | null
  readonly nodeRunId: string | null
  readonly nodeId: string | null
}

/** An alert raised on one of the unit's tasks (design §3.2 `alert`). */
export interface AlertInput {
  readonly id: string
  readonly taskId: string
  readonly openedAt: number
  readonly resolvedAt: number | null
  /** The row the page shows, kept as it was read. */
  readonly payload: unknown
}

/** A row the subject kind adds (workgroup rounds and members, digital-employee rounds, …). */
export interface KindFactInput {
  readonly kind: ProjectionFactKind
  readonly rowKey: string
  readonly values: FactValues
}

export interface FlattenInput {
  readonly unitKind: ProjectionUnitKind
  readonly facts: ProcessUnitFacts
  readonly numbers: ProcessUnitNumbers
  /** task-execution's terminal moment (interrupted included); the case's end. */
  readonly terminalAt: number | null
  readonly viewers: readonly { readonly userId: string; readonly role: ProjectionViewerRole }[]
  readonly workgroupMode: string | null
  readonly typeJson: unknown
  /** A case's host and tool tasks (design §7.3). */
  readonly hostTaskIds: readonly string[]
  readonly callPlaces: readonly CallPlaceInput[]
  /** Follow-up generation calls of the unit (`gateSummary.ts` mindmap). */
  readonly followups: readonly {
    readonly callId: string
    readonly durationMs: number | null
    readonly tokens: number
  }[]
  readonly alerts: readonly AlertInput[]
  readonly kindFacts: readonly KindFactInput[]
  readonly definitions: readonly ProjectedDefinitionRow[]
  /**
   * A mind-map round: how many of its stage's configured top-level categories its questions cover,
   * and how many are configured (`mindmapSummaryOf`), by the unit's own definition. Null: none
   * configured, the round counts toward neither.
   */
  readonly mindmapCoverage?: (
    gate: ProcessGateRound,
  ) => { readonly covered: number; readonly configured: number } | null
  readonly now: number
  /**
   * Design §2.2 #7 — a workgroup's facts as an account without `tasks:read:all` reads them, its
   * human members folded into one: the rows that differ are written once per view (`withMemberVariants`).
   */
  readonly folded?: Pick<FlattenInput, 'facts' | 'numbers' | 'callPlaces' | 'kindFacts'>
}

/** The view a gate kind records, from which its response time is read. */
const VIEW_ACTION: Partial<Record<ProcessGateKind, ProcessOperationAction>> = {
  review: 'review.view',
  clarify: 'clarify.view',
}

const sumOf = (values: readonly number[]) => values.reduce((total, value) => total + value, 0)

/** Rows that share a key are one row: their counts add up (an assembler may emit them split). */
class RowCollector {
  private readonly rows = new Map<
    string,
    { kind: ProjectionFactKind; rowKey: string; values: Record<string, unknown> }
  >()
  /** Per-kind sequence counter so adding one row of kind A never shifts `seq` of kind B (design §3.7). */
  private readonly orderByKind = new Map<ProjectionFactKind, number>()
  private readonly seqOf = new Map<string, number>()

  constructor(
    private readonly base: Pick<
      ProjectedFactRow,
      'unitId' | 'startedAt' | 'type' | 'capability' | 'unitStatus'
    >,
  ) {}

  /** Add a row; on a repeated key the listed fields are added, everything else is kept. */
  add(
    kind: ProjectionFactKind,
    rowKey: string,
    values: FactValues,
    additive: readonly (keyof FactValues)[] = [],
  ): void {
    const identity = `${kind}\u0000${rowKey}`
    const existing = this.rows.get(identity)
    if (existing === undefined) {
      this.rows.set(identity, { kind, rowKey, values: { ...values } })
      const next = this.orderByKind.get(kind) ?? 0
      this.orderByKind.set(kind, next + 1)
      this.seqOf.set(identity, next)
      return
    }
    if (additive.length === 0) throw new Error(`projection row ${kind}/${rowKey} produced twice`)
    for (const field of additive) {
      const value = values[field]
      if (typeof value !== 'number') continue
      const previous = existing.values[field]
      existing.values[field] = (typeof previous === 'number' ? previous : 0) + value
    }
  }

  rowsOut(): ProjectedFactRow[] {
    return [...this.rows.entries()].map(([identity, row]) => ({
      ...this.base,
      kVariant: SHARED_VARIANT,
      ...(row.values as FactValues),
      kind: row.kind,
      rowKey: row.rowKey,
      seq: this.seqOf.get(identity) ?? 0,
    }))
  }
}

/**
 * Design §2.2 #7 — a workgroup's rows as an account that reads every task sees them, and as any
 * other account does (human members folded into `member-human`). A row both views have alike is
 * written once (`''`); any other once per view (`raw`, `folded`), so each view's interval unions
 * and "units touched" stay its own — they cannot be added up from the other's.
 */
export function withMemberVariants(
  raw: readonly ProjectedFactRow[],
  folded: readonly ProjectedFactRow[],
): ProjectedFactRow[] {
  const shapeOf = (row: ProjectedFactRow) => stableJson({ ...row, seq: 0 })
  const foldedOf = new Map(folded.map((row) => [factIdentity(row), row]))
  const out: ProjectedFactRow[] = []
  const paired = new Set<string>()
  for (const row of raw) {
    const identity = factIdentity(row)
    const twin = foldedOf.get(identity)
    if (twin !== undefined) {
      paired.add(identity)
      if (shapeOf(twin) === shapeOf(row)) {
        out.push(row)
        continue
      }
      out.push({ ...twin, kVariant: 'folded' })
    }
    out.push({ ...row, kVariant: 'raw' })
  }
  for (const row of folded)
    if (!paired.has(factIdentity(row))) out.push({ ...row, kVariant: 'folded' })
  return out
}

const SLICE_ADDITIVE: readonly (keyof FactValues)[] = [
  'nCalls',
  'nEnded',
  'nFailed',
  'nIncomplete',
  'nUnpriced',
  'nDurationMs',
  'nTokInput',
  'nTokCacheRead',
  'nTokCacheWrite',
  'nTokOutput',
  'nTokens',
  'nCostNano',
]

const EXECUTION_ADDITIVE: readonly (keyof FactValues)[] = [
  'nRuns',
  'nEndedRuns',
  'nFailedRuns',
  'nInterruptedRuns',
  'nActiveMs',
]

function placeKey(slice: ProcessCallSlice | ProcessModelSlice): (string | null)[] {
  return [
    slice.stageKey,
    slice.cause,
    slice.systemKind ?? null,
    slice.runId,
    slice.nodeRunId,
    slice.agentKey,
    slice.runtimeKey,
    slice.withoutRun?.taskId ?? null,
    slice.withoutRun?.purpose ?? null,
    slice.withoutRun?.systemKind ?? null,
  ]
}

function placeValues(slice: ProcessCallSlice | ProcessModelSlice): FactValues {
  return {
    kStage: slice.stageKey,
    kCause: slice.cause,
    kSystem: slice.systemKind ?? null,
    kRun: slice.runId,
    kNodeRun: slice.nodeRunId,
    kAgent: slice.agentKey,
    kRuntime: slice.runtimeKey,
    jExtra: slice.withoutRun === undefined ? null : { withoutRun: slice.withoutRun },
  }
}

/** A stable key for a gate round inside its unit. */
function gateKeys(gates: readonly ProcessGateRound[]): string[] {
  const used = new Map<string, number>()
  return gates.map((gate) => {
    const base = rowKeyOf([
      gate.kind,
      gate.instanceKey,
      gate.ordinal,
      gate.openedAt,
      gate.childTaskId ?? null,
      gate.stageKey,
    ])
    const seen = used.get(base) ?? 0
    used.set(base, seen + 1)
    return seen === 0 ? base : rowKeyOf([base, seen])
  })
}

/**
 * Review rework: the time between a round sent back and the next round of the same instance,
 * on the sent round (`reviewSummaryOf`). Instances are the unit's own, valid rounds by ordinal.
 */
function reviewReworkOf(gates: readonly ProcessGateRound[]): Map<ProcessGateRound, number> {
  const byInstance = new Map<string, ProcessGateRound[]>()
  for (const gate of gates) {
    if (gate.kind !== 'review' || gate.inherited === true || gate.void) continue
    const list = byInstance.get(gate.instanceKey)
    if (list) list.push(gate)
    else byInstance.set(gate.instanceKey, [gate])
  }
  const rework = new Map<ProcessGateRound, number>()
  for (const rounds of byInstance.values()) {
    const sorted = [...rounds].sort((a, b) => a.ordinal - b.ordinal)
    for (let index = 0; index + 1 < sorted.length; index++) {
      const sent = sorted[index]!
      const next = sorted[index + 1]!
      if (sent.closedAt === null) continue
      if (sent.outcome !== 'iterated' && sent.outcome !== 'rejected') continue
      rework.set(sent, Math.max(0, next.openedAt - sent.closedAt))
    }
  }
  return rework
}

const MEASURE_COLUMNS = {
  comments: 'mComments',
  commenters: 'mCommenters',
  documents: 'mDocuments',
  documentsAccepted: 'mDocumentsAccepted',
  questions: 'mQuestions',
  questionsWithRecommendation: 'mQuestionsWithRecommendation',
  answersRecommended: 'mAnswersRecommended',
  answersOther: 'mAnswersOther',
  answersCustom: 'mAnswersCustom',
  answersSkipped: 'mAnswersSkipped',
  depthSum: 'mDepthSum',
  depthMax: 'mDepthMax',
  followupRequests: 'mFollowupRequests',
  questionsInitial: 'mQuestionsInitial',
  questionsFollowup: 'mQuestionsFollowup',
  maturityDecided: 'mMaturityDecided',
  maturityProvisional: 'mMaturityProvisional',
  maturityUnmarked: 'mMaturityUnmarked',
} as const satisfies Record<string, keyof FactValues>

function measureValues(gate: ProcessGateRound): FactValues {
  const values: Record<string, number | null> = {}
  for (const [measure, column] of Object.entries(MEASURE_COLUMNS)) {
    const value = (gate.measures as Readonly<Record<string, number | undefined>>)[measure]
    values[column] = value === undefined ? null : value
  }
  return values as FactValues
}

export function flattenUnit(input: FlattenInput): ProjectedUnit {
  const { facts, numbers, now } = input
  const unit = facts.unit
  const ended = unitEnded(unit)
  const type = unit.type as ProjectedUnitType
  const status = unit.status as ProjectedUnitStatus
  const capability = capabilityKeyOf(unit)
  const rows = new RowCollector({
    unitId: unit.id,
    startedAt: unit.startedAt,
    type,
    capability,
    unitStatus: status,
  })

  // Executions, runs, failure codes.
  for (const execution of facts.executions) {
    rows.add(
      'execution',
      rowKeyOf([
        execution.stageKey,
        execution.cause,
        execution.systemKind ?? null,
        execution.round,
      ]),
      {
        kStage: execution.stageKey,
        kCause: execution.cause,
        kSystem: execution.systemKind ?? null,
        kRound: execution.round,
        nRuns: execution.runs,
        nEndedRuns: execution.endedRuns,
        nFailedRuns: execution.failedRuns,
        nInterruptedRuns: execution.interruptedRuns,
        nActiveMs: execution.activeMs,
      },
      EXECUTION_ADDITIVE,
    )
  }
  for (const run of facts.runs) {
    rows.add('run', run.id, {
      kStage: run.stageKey,
      kCause: run.cause,
      kSystem: run.systemKind,
      kRound: run.round,
      kRun: run.id,
      kStatus: run.status,
      kCode: run.failureCode,
      bFailed: run.failed,
      bInterrupted: run.interrupted,
      tStart: run.startedAt,
      tEnd: run.endedAt,
    })
  }
  for (const failure of facts.failureCodes) {
    rows.add(
      'failure-code',
      rowKeyOf([failure.stageKey, failure.code]),
      { kStage: failure.stageKey, kCode: failure.code, nRuns: failure.runs },
      ['nRuns'],
    )
  }

  // Calls, by place and by model.
  for (const slice of facts.usage) {
    rows.add(
      'call-slice',
      rowKeyOf(placeKey(slice)),
      {
        ...placeValues(slice),
        kAgentName: slice.agentName,
        nCalls: slice.calls,
        nEnded: slice.endedCalls,
        nFailed: slice.failedCalls,
        nIncomplete: slice.incompleteCalls,
        nUnpriced: slice.unpricedCalls,
        nDurationMs: slice.durationMs,
        nTokInput: slice.tokenClasses.input,
        nTokCacheRead: slice.tokenClasses.cacheRead,
        nTokCacheWrite: slice.tokenClasses.cacheWrite,
        nTokOutput: slice.tokenClasses.output,
        nTokens: slice.tokens,
        nCostNano: slice.costNano,
      },
      SLICE_ADDITIVE,
    )
  }
  for (const slice of facts.models) {
    rows.add(
      'model-slice',
      rowKeyOf([...placeKey(slice), slice.model]),
      {
        ...placeValues(slice),
        kModel: slice.model,
        kRuntimeName: slice.runtimeName,
        kProtocol: slice.protocol,
        nCalls: slice.calls,
        nEnded: slice.endedCalls,
        nFailed: slice.failedCalls,
        nUnpriced: slice.unpricedCalls,
        nDurationMs: slice.durationMs,
        nTokInput: slice.tokenClasses.input,
        nTokCacheRead: slice.tokenClasses.cacheRead,
        nTokCacheWrite: slice.tokenClasses.cacheWrite,
        nTokOutput: slice.tokenClasses.output,
        nTokens: slice.tokens,
        nCostNano: slice.costNano,
      },
      SLICE_ADDITIVE.filter((field) => field !== 'nIncomplete'),
    )
  }
  for (const place of input.callPlaces) {
    rows.add('call-place', place.callId, {
      kRef: place.callId,
      kSourceTask: place.taskId,
      kStage: place.stageKey,
      kCause: place.cause,
      kSystem: place.systemKind,
      kRun: place.runId,
      kNodeRun: place.nodeRunId,
      kNode: place.nodeId,
    })
  }
  for (const call of facts.attributedCalls) {
    rows.add('attributed-call', call.callId, { kRef: call.callId, kStage: call.stageKey })
  }

  // Wrappers.
  for (const wrapper of facts.wrappers) {
    rows.add('wrapper', wrapper.id, {
      kStage: wrapper.stageKey,
      kCause: wrapper.cause,
      kStatus: wrapper.status,
      kRun: wrapper.id,
      nRounds: wrapper.rounds,
      nShards: wrapper.shards,
      nDurationMs: wrapper.durationMs,
      tStart: wrapper.startedAt,
      tEnd: wrapper.finishedAt,
    })
  }

  // Human gates: every round, and each person of each counted round.
  const keys = gateKeys(facts.gates)
  const rework = reviewReworkOf(facts.gates)
  facts.gates.forEach((gate, index) => {
    const key = keys[index]!
    const own = gate.inherited !== true
    const closed = gate.closedAt !== null
    const counted = own && !gate.void && closed
    const decisions = GATE_DECISIONS[gate.kind]
    const decided =
      decisions !== undefined && gate.outcome !== null && decisions.decided.has(gate.outcome)
    const action = VIEW_ACTION[gate.kind]
    const firstOpen = action === undefined ? null : firstOpenOf(gate, facts.operations, action)
    const firstReview = gate.kind === 'review' && own && !gate.void && gate.ordinal === 1 && closed
    const coverage = gate.mindmap ? (input.mindmapCoverage?.(gate) ?? null) : null
    rows.add('gate-round', key, {
      kStage: gate.stageKey,
      kRelated: gate.relatedStageKey,
      kGateKind: gate.kind,
      kInstance: gate.instanceKey,
      kOutcome: gate.outcome,
      kUser: gate.deciderUserId,
      kRef: gate.childTaskId ?? null,
      kRound: gate.round ?? null,
      nOrdinal: gate.ordinal,
      bVoid: gate.void,
      bInherited: !own,
      bClosed: closed,
      bMindmap: gate.mindmap,
      bDecided: decided,
      bRejected: decided && decisions!.rejected.has(gate.outcome!),
      bFirstReview: firstReview,
      bFirstApproved: firstReview && gate.outcome === 'approved',
      nWaitMs: closed ? Math.max(0, gate.closedAt! - gate.openedAt) : null,
      nReworkMs: rework.get(gate) ?? null,
      tStart: gate.openedAt,
      tEnd: gate.closedAt,
      tFirstOpen: firstOpen,
      nResponseMs: firstOpen === null ? null : firstOpen - gate.openedAt,
      nHandlingMs: firstOpen === null || !closed ? null : gate.closedAt! - firstOpen,
      nValue: coverage?.covered ?? null,
      nValue2: coverage?.configured ?? null,
      ...measureValues(gate),
      jExtra: {
        subject: gate.subject,
        ...(gate.categories === undefined ? {} : { categories: gate.categories }),
      },
    })
    if (!counted) return
    const involved = new Map<string, { comments: number; answers: number }>()
    if (gate.deciderUserId !== null) involved.set(gate.deciderUserId, { comments: 0, answers: 0 })
    for (const person of gate.people) {
      const entry = involved.get(person.userId) ?? { comments: 0, answers: 0 }
      entry.comments += person.comments
      entry.answers += person.answers
      involved.set(person.userId, entry)
    }
    for (const [userId, entry] of involved) {
      const opened =
        action === undefined ? null : firstOpenOf(gate, facts.operations, action, userId)
      rows.add('gate-person', rowKeyOf([key, userId]), {
        kStage: gate.stageKey,
        kRelated: gate.relatedStageKey,
        kGateKind: gate.kind,
        kInstance: gate.instanceKey,
        kUser: userId,
        kRef: key,
        bDecided: gate.deciderUserId === userId,
        nValue: entry.comments,
        nValue2: entry.answers,
        tStart: gate.openedAt,
        tFirstOpen: opened,
        nResponseMs: opened === null ? null : opened - gate.openedAt,
      })
    }
  })

  // Where the unit waited, per stage (`stageTotalsOf`) and per kind (`splitUnitTime`).
  const start = unit.startedAt
  const end = Math.max(start, unit.endedAt ?? now)
  const held = new Map<string, { rounds: number; spans: ProcessSpan[] }>()
  for (const gate of facts.gates) {
    const entry = held.get(gate.stageKey) ?? { rounds: 0, spans: [] }
    const span = gateSpan(gate, start, end)
    if (span !== null) entry.spans.push(span)
    if (!gate.void && gate.closedAt !== null && gate.inherited !== true) entry.rounds++
    held.set(gate.stageKey, entry)
  }
  for (const [stageKey, entry] of held) {
    rows.add('stage-wait', stageKey, {
      kStage: stageKey,
      nRounds: entry.rounds,
      // A running unit's spans run to now: only an ended unit's is final.
      nWaitMs: ended ? unionLength(entry.spans) : null,
    })
  }
  if (ended) {
    for (const wait of numbers.time.waits) {
      rows.add('unit-wait', wait.kind, { kGateKind: wait.kind, nWaitMs: wait.ms })
    }
  }

  // What the unit started; a case's host and tool tasks.
  facts.invoked.forEach((item) => {
    rows.add('invoked', item.taskId, { kRef: item.taskId, kStage: item.stageKey })
  })
  for (const taskId of new Set(input.hostTaskIds)) {
    rows.add('host-ref', taskId, { kRef: taskId, kStatus: 'present' })
  }

  // Follow-up generation calls, alerts, and the subject kind's own rows.
  input.followups.forEach((call) => {
    rows.add('mindmap-call', call.callId, {
      kRef: call.callId,
      nDurationMs: call.durationMs,
      nTokens: call.tokens,
    })
  })
  for (const alert of input.alerts) {
    rows.add('alert', alert.id, {
      kRef: alert.id,
      kSourceTask: alert.taskId,
      kStatus: alert.resolvedAt === null ? 'open' : 'resolved',
      tStart: alert.openedAt,
      tEnd: alert.resolvedAt,
      jExtra: alert.payload,
    })
  }
  for (const row of input.kindFacts) rows.add(row.kind, row.rowKey, row.values)

  const executions = facts.executions
  const unitRow: ProjectedUnitRow = {
    unitId: unit.id,
    rowState: 'projected',
    unitKind: input.unitKind,
    type,
    subjectId: unit.subjectId,
    subjectRevision: unit.subjectRevision,
    // Workgroups and agents are named by the name frozen on the task; the others by their live name.
    subjectNameFrozen: type === 'workgroup' || type === 'agent' ? unit.subjectName : null,
    capability,
    name: unit.name,
    nameFolded: unit.name.toLocaleLowerCase(),
    origin: unit.origin,
    ownerUserId: unit.ownerUserId,
    status,
    outcome: unit.outcome,
    terminalAt: input.terminalAt,
    startedAt: unit.startedAt,
    endedAt: unit.endedAt,
    limitCanceled: unit.limitCanceled,
    waiting: unit.waiting,
    leadMs: ended ? numbers.time.leadMs : null,
    autoMs: ended ? numbers.time.autoMs : null,
    waitMs: ended ? numbers.time.waitMs : null,
    otherMs: ended ? numbers.time.otherMs : null,
    autoRecordMs: unit.autoMs,
    hasUsageRecord: facts.hasUsageRecord,
    tokenSample: numbers.tokenSample,
    calls: facts.usageTotals.calls,
    callsEnded: sumOf(facts.usage.map((slice) => slice.endedCalls)),
    callsFailed: sumOf(facts.usage.map((slice) => slice.failedCalls)),
    callsIncomplete: facts.usageTotals.incompleteCalls,
    callsUnpriced: facts.usageTotals.unpricedCalls,
    tokInput: facts.usageTotals.tokenClasses.input,
    tokCacheRead: facts.usageTotals.tokenClasses.cacheRead,
    tokCacheWrite: facts.usageTotals.tokenClasses.cacheWrite,
    tokOutput: facts.usageTotals.tokenClasses.output,
    costNano: facts.usageTotals.costNano,
    runs: sumOf(executions.map((execution) => execution.runs)),
    endedRuns: sumOf(executions.map((execution) => execution.endedRuns)),
    failedRuns: numbers.failedRuns,
    interruptedRuns: numbers.interruptedRuns,
    retryRuns: numbers.autoRetries,
    activeMs: sumOf(executions.map((execution) => execution.activeMs)),
    manualRetries: facts.manualRetries,
    failedWrappers: facts.failedWrappers,
    runsWithoutCause: facts.runsWithoutCause,
    recoveries: numbers.recoveries,
    interventionOps: numbers.operations,
    repairOps: facts.operations.filter((operation) => RECOVERY_ACTIONS.has(operation.action))
      .length,
    ownGateRounds: sumOf([...numbers.gateRounds.values()]),
    interventions: numbers.interventions,
    firstPass: numbers.firstPass,
    workgroupMode: input.workgroupMode,
    typeJson: input.typeJson ?? null,
  }

  const viewers = new Map<string, ProjectedViewerRow>()
  for (const viewer of input.viewers) {
    viewers.set(`${viewer.userId}\u0000${viewer.role}`, {
      unitId: unit.id,
      userId: viewer.userId,
      role: viewer.role,
    })
  }

  const { folded, ...whole } = input
  return {
    unit: unitRow,
    facts:
      folded === undefined
        ? rows.rowsOut()
        : withMemberVariants(rows.rowsOut(), flattenUnit({ ...whole, ...folded }).facts),
    viewers: [...viewers.values()],
    definitions: input.definitions,
  }
}

/**
 * A row for a task that belongs to no unit (design §4 step 2). `caseId`: the digital-employee case
 * the task serves as a host or tool task, kept in `subjectId` — the archive reads it to wait for
 * that case's projection before the task's facts are taken away (design §7.3), also while the
 * case has not written its `host-ref` row yet.
 */
export function nonUnitRow(input: {
  readonly taskId: string
  readonly ownerUserId: string | null
  readonly startedAt: number | null
  readonly terminalAt: number | null
  readonly caseId?: string | null
}): ProjectedUnitRow {
  return {
    ...EMPTY_UNIT_NUMBERS,
    unitId: input.taskId,
    rowState: 'non-unit',
    unitKind: 'task',
    subjectId: input.caseId ?? null,
    ownerUserId: input.ownerUserId,
    startedAt: input.startedAt,
    terminalAt: input.terminalAt,
  }
}

/** A row for a task that is gone (design §4 step 2, §7.2). */
export function tombstoneRow(taskId: string, kind: ProjectionUnitKind = 'task'): ProjectedUnitRow {
  return { ...EMPTY_UNIT_NUMBERS, unitId: taskId, rowState: 'tombstone', unitKind: kind }
}

const EMPTY_UNIT_NUMBERS: Omit<ProjectedUnitRow, 'unitId' | 'rowState' | 'unitKind'> = {
  type: null,
  subjectId: null,
  subjectRevision: null,
  subjectNameFrozen: null,
  capability: null,
  name: null,
  nameFolded: null,
  origin: null,
  ownerUserId: null,
  status: null,
  outcome: null,
  terminalAt: null,
  startedAt: null,
  endedAt: null,
  limitCanceled: false,
  waiting: false,
  leadMs: null,
  autoMs: null,
  waitMs: null,
  otherMs: null,
  autoRecordMs: null,
  hasUsageRecord: false,
  tokenSample: false,
  calls: 0,
  callsEnded: 0,
  callsFailed: 0,
  callsIncomplete: 0,
  callsUnpriced: 0,
  tokInput: 0,
  tokCacheRead: 0,
  tokCacheWrite: 0,
  tokOutput: 0,
  costNano: 0,
  runs: 0,
  endedRuns: 0,
  failedRuns: 0,
  interruptedRuns: 0,
  retryRuns: 0,
  activeMs: 0,
  manualRetries: 0,
  failedWrappers: 0,
  runsWithoutCause: 0,
  recoveries: 0,
  interventionOps: 0,
  repairOps: 0,
  ownGateRounds: 0,
  interventions: 0,
  firstPass: null,
  workgroupMode: null,
  typeJson: null,
}

/** Every gate kind's waiting time the time split carries (`PROCESS_GATE_KINDS` order). */
export const UNIT_WAIT_KINDS: readonly ProcessGateKind[] = PROCESS_GATE_KINDS
