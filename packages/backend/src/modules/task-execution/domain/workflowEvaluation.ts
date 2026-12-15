import {
  pendingReviewReceipt,
  reviewReceiptSettled,
  type EvaluationAttempt,
  type EvaluationAnswerConflict,
  type EvaluationBlindQueue,
  type EvaluationCell,
  type EvaluationDetail,
  type EvaluationFactsSnapshot,
  type EvaluationOracle,
  type EvaluationPreview,
  type EvaluationReportRef,
  type EvaluationSample,
  type EvaluationSpec,
  type EvaluationStatus,
  type EvaluationSummary,
  type EvaluationVerdictInput,
  type ReviewRunReceipt,
} from '@agent-workflow/shared'
import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import { reviewDigest } from './reviewExperiment'
import {
  correctedAnswerConflicts,
  type EvaluationPackage,
  type EvaluationSeries,
} from './evaluationPreview'

interface RecordAttempt extends EvaluationAttempt {
  opened: number
  // Only superseded intermediate receipts are kept here. Raw output is stored
  // once, on the terminal attempt. Corrections never mutate that receipt.
  previous: { until: number; receipt: ReviewRunReceipt }[]
  judgedAt: number[]
}
type RecordCell = Omit<EvaluationCell, 'attempts'> & { attempts: RecordAttempt[] }
export interface EvaluationRecord {
  id: string
  version: number
  owner: string
  createdAt: number
  updatedAt: number
  spec: EvaluationSpec
  preview: EvaluationPreview
  series: EvaluationSeries
  status: EvaluationStatus
  stopReason: string | null
  cells: RecordCell[]
  reports: EvaluationReportRef[]
  changes: EvaluationDetail['changes']
  revealed: boolean
  requests: Record<string, string>
  corrections: {
    key: string
    from: number
    oracle: EvaluationOracle
    conflicts?: EvaluationAnswerConflict[]
  }[]
  failureReset: number
}
export interface Allocation {
  taskId: string
  nonce: string
  now: number
}
export const closed = (record: EvaluationRecord) =>
  ['completed', 'failed', 'stopped'].includes(record.status)
export const tail = (cell: EvaluationCell) => cell.attempts.at(-1)
const unstarted = (cell: EvaluationCell) => !cell.attempts.length
function active(cell: RecordCell) {
  const a = cell.attempts.at(-1)
  return !!a && !reviewReceiptSettled(a.receipt.state)
}
const eligible = (a: EvaluationAttempt) =>
  a.receipt.state === 'completed' && a.receipt.output?.status === 'completed'
function usage(row: EvaluationRecord) {
  const attempts = row.cells.flatMap((c) => c.attempts)
  const { budget, totalTokens, totalDurationMs } = row.spec.policy
  // Never reclaim uncertain consumption. A provider can report an overrun;
  // charge the larger of it and the original reservation before admitting more.
  let tokens = totalTokens,
    ms = totalDurationMs,
    failures = 0
  for (const { receipt: r } of attempts) {
    tokens -= Math.max((r.inputTokens ?? 0) + (r.outputTokens ?? 0), budget.maxTotalTokens)
    ms -= Math.max(
      r.startedAt !== null && r.finishedAt !== null ? r.finishedAt - r.startedAt : 0,
      budget.maxDurationMs,
    )
    if (reviewReceiptSettled(r.state) && r.state !== 'completed') failures++
  }
  return {
    remainingTokens: Math.max(0, tokens),
    remainingMs: Math.max(0, ms),
    available: tokens >= budget.maxTotalTokens && ms >= budget.maxDurationMs,
    failures,
  }
}
function canRetry(row: EvaluationRecord, c: RecordCell) {
  const a = tail(c),
    p = row.spec.policy
  return (
    !!a &&
    a.number <= p.retries &&
    reviewReceiptSettled(a.receipt.state) &&
    p.retryOn.some((s) => s === a.receipt.state)
  )
}
function retryable(row: EvaluationRecord) {
  return row.status === 'running' && usage(row).available
    ? row.cells.filter((c) => canRetry(row, c)).map((c) => c.id)
    : []
}
export function evaluationPending(row: EvaluationRecord) {
  return (
    row.status === 'queued' ||
    row.status === 'stopping' ||
    (row.status === 'running' && row.cells.some((c) => active(c) || unstarted(c)))
  )
}
function oracleAt(row: EvaluationRecord, sample: EvaluationSample, revision: number) {
  return (
    row.corrections
      .slice()
      .reverse()
      .find((c) => c.key === sample.key && c.from <= revision)?.oracle ?? sample.oracle
  )
}
function judged(a: EvaluationAttempt, oracle: EvaluationOracle) {
  return a.verdicts.at(-1)?.oracleVersion === oracle.version
}
function refreshStatus(row: EvaluationRecord) {
  const pending = row.cells.some(active),
    newWork = row.cells.some(unstarted)
  if (row.status === 'stopping') {
    if (!pending) row.status = newWork ? 'stopped' : 'completed'
    return
  }
  if (row.status !== 'running' || pending) return
  const u = usage(row),
    limit = row.spec.policy.stopAfterFailures
  if (newWork && (!u.available || (limit > 0 && u.failures - row.failureReset >= limit))) {
    row.status = 'stopped'
    row.stopReason = !u.available ? 'budget' : 'failure-limit'
  } else if (!newWork && !retryable(row).length) {
    row.status = 'completed'
  }
}
export function revise(
  row: EvaluationRecord,
  now: number,
  action: string,
  actor?: string,
  reason = '',
) {
  row.version++
  row.updatedAt = now
  if (actor) row.changes.push({ revision: row.version, actor, at: now, action, reason })
  const oracleDigest = row.corrections.length
    ? reviewDigest(
        row.preview.samples.map((s) => [s.key, reviewDigest(oracleAt(row, s, row.version))]),
      )
    : row.preview.oracleDigest
  row.reports.push({
    revision: row.version,
    createdAt: now,
    reason: action,
    oracleDigest,
    provisional: !closed(row),
  })
}
export function newEvaluation(
  id: string,
  owner: string,
  spec: EvaluationSpec,
  preview: EvaluationPreview,
  series: EvaluationSeries,
  now: number,
): EvaluationRecord {
  const cells: RecordCell[] = []
  let order = 0
  for (let repeat = 1; repeat <= spec.policy.repeats; repeat++) {
    for (const sample of preview.samples) {
      const keys = preview.variants.map((v) => v.key)
      // Reverse alternate pairs and rotate the start for 3/4 way comparisons.
      const rotation = keys.length === 2 ? order % 2 : order % keys.length
      const variants = keys.slice(rotation).concat(keys.slice(0, rotation))
      for (const variant of variants)
        cells.push({
          id: reviewDigest([id, sample.key, repeat, variant]),
          caseKey: sample.key,
          variant,
          repeat,
          attempts: [],
        })
      order++
    }
  }
  const row: EvaluationRecord = {
    id,
    owner,
    spec,
    preview,
    series,
    status: 'queued',
    version: 0,
    stopReason: null,
    createdAt: now,
    updatedAt: now,
    cells,
    reports: [],
    changes: [],
    revealed: false,
    requests: {},
    corrections: [],
    failureReset: 0,
  }
  revise(row, now, 'freeze', owner)
  return row
}
function publicCell(c: RecordCell, revision: number): EvaluationCell {
  return {
    ...c,
    attempts: c.attempts
      .filter((a) => a.opened <= revision)
      .map((a) => ({
        number: a.number,
        reviewId: a.reviewId,
        requestedAt: a.requestedAt,
        receipt: a.previous.find((h) => revision < h.until)?.receipt ?? a.receipt,
        verdicts: a.verdicts.filter((_, i) => a.judgedAt[i]! <= revision),
      })),
  }
}
export function evaluationSummary(row: EvaluationRecord): EvaluationSummary {
  const { remainingTokens, remainingMs } = usage(row)
  const a = row.preview.variants[0]!.method
  const inFlight = row.cells.filter(active).length,
    notStarted = row.cells.filter(unstarted).length
  const pendingReviews = row.cells.reduce((sum, c) => {
    const oracle = oracleAt(row, row.preview.samples.find((s) => s.key === c.caseKey)!, row.version)
    return sum + c.attempts.filter((a) => eligible(a) && !judged(a, oracle)).length
  }, 0)
  return {
    id: row.id,
    name: row.spec.name,
    workflowId: a.id,
    workflowRevision: a.revision,
    owner: row.owner,
    reviewer: row.spec.reviewerId,
    version: row.version,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    planned: row.cells.length,
    settled: row.cells.length - notStarted - inFlight,
    inFlight,
    unstarted: notStarted,
    pendingReviews,
    retryable: retryable(row).length,
    remainingTokens,
    remainingMs,
    stopReason: row.stopReason,
    reviewOnly: false,
    revealed: row.revealed,
    reports: row.reports.filter((r) => !r.provisional || r.revision === row.version),
  }
}
export function summaryFor(summary: EvaluationSummary, user: string): EvaluationSummary {
  if (user === summary.owner || summary.revealed) return summary
  // Neither workflow version nor trial titles, per-run timestamps or reports
  // are disclosed while the assigned user is working through the blind set.
  return {
    ...summary,
    origin: undefined,
    name: summary.id,
    workflowId: '',
    workflowRevision: 0,
    owner: '',
    reviewOnly: true,
    reports: [],
    retryable: 0,
    remainingMs: 0,
    remainingTokens: 0,
    stopReason: null,
    settled: 0,
    inFlight: 0,
    unstarted: 0,
    updatedAt: summary.createdAt,
  }
}
function answerConflictsAt(row: EvaluationRecord, revision: number) {
  const active = new Map(row.corrections.filter((c) => c.from <= revision).map((c) => [c.key, c]))
  return [...active.values()].flatMap(
    (c) => c.conflicts ?? correctedAnswerConflicts(c.key, c.oracle, row.preview),
  )
}
export function evaluationDetail(row: EvaluationRecord, revision = row.version): EvaluationDetail {
  const report = row.reports.find((r) => r.revision === revision)
  if (!report) throw new NotFoundError('evaluation-report-missing', 'Report revision unavailable')
  const samples = row.preview.samples.map((s) => {
    const oracle = oracleAt(row, s, revision)
    return { ...s, oracle, oracleDigest: reviewDigest(oracle) }
  })
  return {
    ...evaluationSummary(row),
    answerConflicts: answerConflictsAt(row, revision),
    spec: {
      ...row.spec,
      cases: row.spec.cases.map((c, i) => ({ ...c, oracle: samples[i]!.oracle })),
    },
    preview: { ...row.preview, samples, oracleDigest: report.oracleDigest },
    cells: row.cells.map((c) => publicCell(c, revision)),
    retryableIds: revision === row.version ? retryable(row) : [],
    changes: row.changes.filter((change) =>
      change.revision !== undefined ? change.revision <= revision : change.at <= report.createdAt,
    ),
  }
}
export function evaluationFacts(
  row: EvaluationRecord,
  revision = row.version,
): EvaluationFactsSnapshot {
  const report = row.reports.find((r) => r.revision === revision)
  if (!report) throw new NotFoundError('evaluation-report-missing', 'Report revision unavailable')
  return {
    id: row.id,
    report,
    policy: row.spec.policy,
    answerConflicts: answerConflictsAt(row, revision),
    template: row.spec.template,
    declared: row.spec.declared,
    warnings: row.preview.warnings.map((w) => w.code),
    variants: row.preview.variants.map(({ key, method, changes, prices }) => ({
      key,
      method,
      changes,
      prices,
    })),
    samples: row.preview.samples.map((s) => ({
      key: s.key,
      familyKey: s.familyKey,
      scenario: s.scenario,
      partition: s.partition,
      relation: s.relation,
      oracle: {
        ...oracleAt(row, s, revision),
        basis: '',
        owner: '',
        applies: '',
        issues: oracleAt(row, s, revision).issues.map((i) => ({ ...i, description: '' })),
      },
    })),
    cells: row.cells.map((cell) => {
      const c = publicCell(cell, revision)
      return {
        ...c,
        attempts: c.attempts.map((a) => ({
          ...a,
          reviewId: '',
          receipt: {
            ...a.receipt,
            raw: null,
            output: a.receipt.output
              ? {
                  ...a.receipt.output,
                  actual: '',
                  artifacts: [],
                  findings: a.receipt.output.findings.map((f) => ({ ...f, text: '' })),
                  checks: a.receipt.output.checks.map((check) => ({ ...check, observation: '' })),
                }
              : null,
          },
          verdicts: a.verdicts.map((v) => ({
            ...v,
            basis: '',
            reason: '',
            requestId: '',
            actor: '',
            reviewId: '',
          })),
        })),
      }
    }),
  }
}
function allocate(cell: RecordCell, row: EvaluationRecord, allocation: Allocation) {
  const { taskId, nonce, now } = allocation
  if (!usage(row).available) throw new ConflictError('budget', 'Insufficient remaining budget')
  cell.attempts.push({
    number: cell.attempts.length + 1,
    reviewId: reviewDigest([nonce, cell.id]),
    requestedAt: now,
    receipt: pendingReviewReceipt(taskId),
    verdicts: [],
    previous: [],
    judgedAt: [],
    opened: row.version + 1,
  })
}
export function nextExecution(row: EvaluationRecord, allocation: Allocation) {
  const inflight = row.cells.find(active)
  if (inflight) return inflight.id
  if (row.status === 'queued') row.status = 'running'
  if (row.status !== 'running') return null
  const cell = row.cells.find(unstarted)
  if (!cell) return null
  allocate(cell, row, allocation)
  revise(row, allocation.now, 'dispatch')
  return cell.id
}
export function recordReceipt(
  row: EvaluationRecord,
  id: string,
  before: ReviewRunReceipt,
  receipt: ReviewRunReceipt,
  now: number,
) {
  const cell = row.cells.find((c) => c.id === id),
    a = cell?.attempts.at(-1)
  if (
    !cell ||
    !a ||
    !active(cell) ||
    receipt.taskId !== a.receipt.taskId ||
    reviewDigest(before) !== reviewDigest(a.receipt) ||
    reviewDigest(receipt) === reviewDigest(before)
  )
    return
  a.previous.push({ until: row.version + 1, receipt: a.receipt })
  a.receipt = receipt
  refreshStatus(row)
  revise(row, now, reviewReceiptSettled(receipt.state) ? 'settle' : 'progress')
}
export function control(
  row: EvaluationRecord,
  action: 'stop' | 'resume' | 'finish' | 'reveal',
  actor: string,
  now: number,
) {
  switch (action) {
    case 'stop':
      if (!['queued', 'running'].includes(row.status))
        throw new ConflictError('evaluation-cannot-stop', 'No dispatch to stop')
      row.stopReason = 'user'
      row.status = 'stopping'
      refreshStatus(row)
      break
    case 'resume':
      if (
        row.status !== 'stopped' ||
        !usage(row).available ||
        row.revealed ||
        !row.cells.some(unstarted)
      )
        throw new ConflictError('evaluation-cannot-resume', 'Copy the plan to adjust its budget')
      row.failureReset = usage(row).failures
      row.stopReason = null
      row.status = 'running'
      break
    case 'finish':
      if (row.status !== 'running' || row.cells.some((c) => active(c) || unstarted(c)))
        throw new ConflictError('evaluation-not-finished', 'Wait for all scheduled cells')
      row.status = 'completed'
      row.stopReason = 'retries-waived'
      break
    case 'reveal':
      if (!closed(row) || row.revealed)
        throw new ConflictError('evaluation-not-ready', 'Only a settled review can be revealed')
      row.revealed = true
      break
  }
  revise(row, now, action, actor)
}
export function retryEvaluation(
  row: EvaluationRecord,
  id: string,
  expected: number,
  actor: string,
  allocation: Allocation,
) {
  const cell = row.cells.find((c) => c.id === id)
  if (!cell || cell.attempts.length !== expected || !retryable(row).includes(id))
    throw new ConflictError('evaluation-not-retryable', 'This attempt cannot be repeated')
  allocate(cell, row, allocation)
  revise(row, allocation.now, 'retry', actor, id)
}

export function blindQueue(row: EvaluationRecord): EvaluationBlindQueue {
  const items: EvaluationBlindQueue['items'] = []
  if (closed(row))
    for (const cell of row.cells) {
      const sample = row.preview.samples.find((s) => s.key === cell.caseKey)!
      for (const a of cell.attempts) {
        if (!eligible(a)) continue
        const output = a.receipt.output!,
          oracle = oracleAt(row, sample, row.version)
        items.push({
          reviewId: a.reviewId,
          sequence: a.verdicts.length,
          oracle,
          input: sample.input,
          scenario: sample.scenario,
          files: sample.snapshot.files,
          actual: output.actual,
          findings: output.findings,
          checks: output.checks,
          blind: !row.revealed,
          previous: judged(a, oracle) ? a.verdicts.at(-1)! : null,
        })
      }
    }
  items.sort(
    (a, b) => Number(!!a.previous) - Number(!!b.previous) || a.reviewId.localeCompare(b.reviewId),
  )
  return {
    id: row.id,
    status: row.status,
    version: row.version,
    items,
    required: items.length,
    remaining: items.filter((i) => !i.previous).length,
    ready: closed(row),
    revealed: row.revealed,
  }
}

export function judge(
  row: EvaluationRecord,
  input: EvaluationVerdictInput,
  actor: string,
  now: number,
) {
  if (!closed(row))
    throw new ConflictError('evaluation-not-ready', 'Review begins after settlement')
  const cell = row.cells.find((c) => c.attempts.some((a) => a.reviewId === input.reviewId))
  const a = cell?.attempts.find((a) => a.reviewId === input.reviewId)
  if (!cell || !a || !eligible(a))
    throw new NotFoundError('evaluation-result-unavailable', 'Review item unavailable')
  const oracle = oracleAt(
    row,
    row.preview.samples.find((s) => s.key === cell.caseKey)!,
    row.version,
  )
  if (input.expectedSequence !== a.verdicts.length || input.oracleVersion !== oracle.version)
    throw new ConflictError('evaluation-review-changed', 'Review or oracle changed')
  if (judged(a, oracle) && !input.reason.trim())
    throw new ValidationError('evaluation-reason', 'Explain a replacement')
  const seen = [
    ...input.matches.map((m) => m.findingId),
    ...input.falsePositives,
    ...input.unresolved,
  ]
  const actual = new Set(a.receipt.output!.findings.map((f) => f.id))
  const matched = input.matches.map((m) => m.issueId)
  if (
    new Set(seen).size !== seen.length ||
    seen.some((id) => !actual.has(id)) ||
    (!input.abstain && seen.length !== actual.size) ||
    matched.length !== new Set(matched).size ||
    matched.some((id) => !oracle.issues.some((v) => v.id === id))
  )
    throw new ValidationError(
      'evaluation-match',
      'Match each finding and each known issue at most once. Classify every finding or abstain.',
    )
  a.verdicts.push({
    ...input,
    actor,
    at: now,
    sequence: a.verdicts.length + 1,
    blind: !row.revealed,
  })
  a.judgedAt.push(row.version + 1)
  revise(row, now, 'verdict', actor, input.reason)
}
export function correctOracle(
  row: EvaluationRecord,
  key: string,
  oracle: EvaluationOracle,
  actor: string,
  now: number,
  reason: string,
  pkg?: EvaluationPackage,
) {
  const sample = row.preview.samples.find((s) => s.key === key)
  if (!sample || !closed(row) || oracle.version !== oracleAt(row, sample, row.version).version + 1)
    throw new ConflictError('evaluation-oracle-changed', 'Use the next oracle revision')
  const conflicts = correctedAnswerConflicts(key, oracle, row.preview, pkg)
  row.corrections.push({ key, from: row.version + 1, oracle, conflicts })
  revise(row, now, 'oracle', actor, reason)
}
