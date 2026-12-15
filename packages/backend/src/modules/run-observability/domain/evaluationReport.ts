import type {
  EvaluationAttempt,
  EvaluationCell,
  EvaluationEffect,
  EvaluationFactsSnapshot,
  EvaluationMetrics,
  EvaluationPair,
  EvaluationQuality,
  EvaluationReport,
  EvaluationReportQuery,
  EvaluationScore,
  EvaluationVariantKey,
} from '@agent-workflow/shared'
import { ValidationError } from '@/platform/errors/domainErrors'

type Facts = EvaluationFactsSnapshot
type Sample = Facts['samples'][number]
type Variant = Facts['variants'][number]
interface Judgment {
  failedChecks: string[]
  missingChecks: string[]
  quality: EvaluationQuality
  reason: string | null
  detected: string[]
  missed: string[]
  falsePositives: string[]
  verdict: number | null
}
function assess(
  attempt: EvaluationAttempt | undefined,
  oracle: Sample['oracle'],
  variant: Variant,
  excluded: boolean,
): Judgment {
  const verdict = attempt?.verdicts.at(-1)
  const unknown = (reason: string): Judgment => ({
    reason,
    quality: 'unknown',
    failedChecks: [],
    missingChecks: [],
    detected: [],
    missed: [],
    falsePositives: [],
    verdict: verdict?.sequence ?? null,
  })
  if (excluded) return unknown('oracle-material-conflict')
  if (!attempt) return unknown('not-started')
  const { receipt: r } = attempt
  if (r.state !== 'completed') return unknown(r.state)
  if (!r.output || r.output.status !== 'completed')
    return unknown(r.error ?? r.output?.status ?? 'missing-result')
  if (
    r.environmentDigest !== variant.method.dimensions.environment ||
    !r.models.length ||
    r.models.some((model) => !variant.method.agents.some((agent) => agent.model === model)) ||
    variant.method.agents.some((agent) => !r.models.includes(agent.model))
  )
    return unknown('runtime-drift')
  const checks = new Map(r.output.checks.map((c) => [c.id, c.passed]))
  const failedChecks = oracle.requiredChecks.filter((id) => checks.get(id) === false)
  const missingChecks = oracle.requiredChecks.filter((id) => !checks.has(id))
  if (!verdict || verdict.oracleVersion !== oracle.version || !verdict.blind)
    return {
      ...unknown(!verdict ? 'awaiting-review' : !verdict.blind ? 'unblinded' : 'oracle-changed'),
      failedChecks,
      missingChecks,
    }
  const pending = verdict.abstain || verdict.unresolved.length > 0
  const detected = verdict.matches.map((m) => m.issueId)
  const missed = pending
    ? []
    : oracle.issues
        .filter((i) => i.severity !== 'advisory' && !detected.includes(i.id))
        .map((i) => i.id)
  const reason = missed.length
    ? 'missed-required'
    : failedChecks.length
      ? 'check-failed'
      : verdict.falsePositives.length
        ? 'false-positive'
        : null
  // Pending findings cannot erase a confirmed false positive or failed check.
  // They also cannot establish that an unmatched issue was missed.
  if (!reason && (pending || missingChecks.length))
    return { ...unknown(pending ? 'unresolved' : 'missing-check'), missingChecks }
  return {
    failedChecks,
    missingChecks,
    quality: reason ? 'failed' : 'qualified',
    reason,
    detected,
    missed,
    falsePositives: verdict.falsePositives,
    verdict: verdict.sequence,
  }
}
function score(
  c: EvaluationCell,
  s: Sample,
  v: Variant,
  which: 'first' | 'final',
  excluded: boolean,
): EvaluationScore {
  const first = assess(c.attempts[0], s.oracle, v, excluded),
    last = assess(c.attempts.at(-1), s.oracle, v, excluded)
  const chosen = which === 'first' ? first : last,
    attempt = which === 'first' ? c.attempts[0] : c.attempts.at(-1)
  const detail = (result: Judgment, a: EvaluationAttempt | undefined) => {
    const v = a?.verdicts.at(-1)
    return {
      ...result,
      number: a?.number ?? 0,
      execution: a?.receipt.state ?? 'not-started',
      taskId: a?.receipt.taskId ?? null,
      confirmed: result.quality !== 'unknown',
      pendingFindings: !!v && (v.abstain || v.unresolved.length > 0),
    }
  }
  return {
    byAttempt: { first: detail(first, c.attempts[0]), final: detail(last, c.attempts.at(-1)) },
    cellId: c.id,
    caseKey: s.key,
    variant: c.variant,
    repeat: c.repeat,
    family: s.familyKey,
    scenario: s.scenario,
    partition: s.partition,
    relation: s.relation,
    first: first.quality,
    final: last.quality,
    ...detail(chosen, attempt),
    paired: false,
    normal: s.oracle.normal,
    critical: s.oracle.issues.filter((i) => i.severity === 'critical').map((i) => i.id),
    attempts: c.attempts.length,
    evidence: c.attempts.map(({ number, receipt: r, verdicts }) => ({
      number,
      state: r.state,
      taskId: r.taskId,
      modelCost: r.modelCost,
      toolCost: r.toolCost,
      priceRevision: r.priceRevision,
      digest: r.digest,
      models: r.models,
      verdicts: verdicts.length,
    })),
    priceIds: [
      ...new Set(
        c.attempts.flatMap(
          (a) => a.receipt.observedPriceIds ?? a.receipt.priceRevision?.split(',') ?? [],
        ),
      ),
    ],
  }
}
const sum = <T>(xs: T[], value: (x: T) => number) => xs.reduce((n, x) => n + value(x), 0)
function known<T>(xs: T[], property: (x: T) => number | null) {
  const values = xs.map(property)
  return values.length && values.every((n): n is number => n !== null)
    ? sum(values, (n) => n)
    : null
}
function cost(xs: EvaluationAttempt[]) {
  const modelCost = sum(xs, (a) => a.receipt.modelCost ?? a.receipt.knownModelCost ?? 0)
  const toolCost = sum(xs, (a) => a.receipt.toolCost ?? 0)
  const costGaps = xs.filter(
    (a) => a.receipt.modelCost === null || a.receipt.toolCost === null,
  ).length
  return {
    modelCost,
    toolCost,
    costGaps,
    totalCost: costGaps || !xs.length ? null : modelCost + toolCost,
  }
}
function metrics(
  key: EvaluationVariantKey,
  rows: EvaluationScore[],
  cells: Map<string, EvaluationCell>,
  paired: boolean,
): EvaluationMetrics {
  const plan = rows.filter((r) => r.variant === key),
    scope = plan.filter((r) => !paired || r.paired)
  const attempts = (rs: EvaluationScore[]) => rs.flatMap((r) => cells.get(r.cellId)!.attempts)
  const visible = attempts(scope),
    all = attempts(plan)
  const pairedCost = cost(attempts(plan.filter((r) => r.paired))).totalCost
  const full = cost(all)
  const good = (rs: EvaluationScore[], which: 'first' | 'final') =>
    rs.filter((r) => r[which] === 'qualified').length
  const uncertain = (which: 'first' | 'final') => scope.filter((r) => r[which] === 'unknown').length
  const allFirstQualified = good(plan, 'first'),
    allFinalQualified = good(plan, 'final')
  const confirmed = scope.filter((r) => r.confirmed),
    normals = confirmed.filter((r) => r.normal)
  const reviewed = confirmed.filter((r) => !r.pendingFindings)
  const criticalTotal = sum(reviewed, (r) => r.critical.length)
  const criticalFound = sum(
    reviewed,
    (r) => r.critical.filter((id) => r.detected.includes(id)).length,
  )
  const units = (count: number) =>
    count && full.totalCost !== null ? full.totalCost / count : null
  const byCase: EvaluationMetrics['byCase'] = []
  for (const caseKey of new Set(plan.map((r) => r.caseKey))) {
    const scheduled = plan.filter((r) => r.caseKey === caseKey),
      sample = scope.filter((r) => r.caseKey === caseKey)
    if (!sample.length) continue
    const passed = sample.filter((r) => r.quality === 'qualified').length
    byCase.push({
      caseKey,
      planned: scheduled.length,
      passed,
      quality: sample.some((r) => r.quality === 'failed')
        ? 'failed'
        : passed === scheduled.length
          ? 'qualified'
          : 'unknown',
    })
  }
  const countExecution = (...states: string[]) =>
    scope.filter((r) => states.includes(r.execution)).length
  const verdicts = visible.flatMap((a) => a.verdicts)
  return {
    key,
    planned: plan.length,
    inScope: scope.length,
    ran: scope.filter((r) => r.attempts > 0).length,
    judged: confirmed.length,
    unjudged: scope.length - confirmed.length,
    notStarted: countExecution('not-started'),
    failed: countExecution('failed', 'environment-missing'),
    timeouts: countExecution('timeout'),
    canceled: countExecution('canceled'),
    criticalFound,
    criticalTotal,
    criticalMisses: criticalTotal - criticalFound,
    falsePositives: sum(confirmed, (r) => r.falsePositives.length),
    normalFalsePositives: normals.filter((r) => r.falsePositives.length > 0).length,
    normalTotal: normals.length,
    firstQualified: good(scope, 'first'),
    firstUnknown: uncertain('first'),
    finalQualified: good(scope, 'final'),
    finalUnknown: uncertain('final'),
    ...cost(visible),
    pairedCost,
    allFirstQualified,
    allFinalQualified,
    firstUnitCost: units(allFirstQualified),
    finalUnitCost: units(allFinalQualified),
    humanMs: known(verdicts, (v) => v.humanMs),
    waitMs: known(visible, (a) =>
      a.receipt.startedAt === null ? null : Math.max(0, a.receipt.startedAt - a.requestedAt),
    ),
    runtimeMs: known(visible, ({ receipt: r }) =>
      r.finishedAt === null || r.startedAt === null
        ? null
        : Math.max(0, r.finishedAt - r.startedAt),
    ),
    tokens: known(visible, ({ receipt: r }) =>
      r.inputTokens === null || r.outputTokens === null ? null : r.inputTokens + r.outputTokens,
    ),
    byCase,
  }
}

function comparePairs(
  rows: EvaluationScore[],
  left: EvaluationVariantKey,
  right: EvaluationVariantKey,
) {
  const pairs = new Map<string, Map<EvaluationVariantKey, EvaluationScore>>()
  for (const row of rows) {
    const id = JSON.stringify([row.caseKey, row.repeat])
    let group = pairs.get(id)
    if (!group) {
      group = new Map()
      pairs.set(id, group)
    }
    group.set(row.variant, row)
  }
  const complete: [EvaluationScore, EvaluationScore][] = []
  const interaction: EvaluationReport['interaction'] = []
  let missed = 0,
    fp = 0
  for (const group of pairs.values()) {
    const l = group.get(left),
      r = group.get(right)
    if (l?.confirmed && r?.confirmed && !l.pendingFindings && !r.pendingFindings) {
      l.paired = r.paired = true
      complete.push([l, r])
      missed += r.critical.filter(
        (id) => l.detected.includes(id) && !r.detected.includes(id),
      ).length
      fp += Math.max(0, r.falsePositives.length - l.falsePositives.length)
    }
    if (group.has('D')) {
      const sample = group.values().next().value!
      const value = (key: EvaluationVariantKey) => Number(group.get(key)?.quality === 'qualified')
      interaction.push({
        caseKey: sample.caseKey,
        repeat: sample.repeat,
        delta: (['A', 'B', 'C', 'D'] as const).every(
          (k) => group.get(k)?.confirmed && !group.get(k)?.pendingFindings,
        )
          ? value('C') - value('B') - (value('D') - value('A'))
          : null,
      })
    }
  }
  return { complete, missed, fp, interaction }
}

function assessComparison(
  group: 'all' | 'development' | 'holdout',
  facts: Facts,
  rows: EvaluationScore[],
  a: EvaluationVariantKey,
  b: EvaluationVariantKey,
  cells: Map<string, EvaluationCell>,
) {
  // Never let a paired-only view or a successful retry hide a safety regression
  // in the first dispatch. The recommendation is fixed for the report + pair.
  const { complete, missed, fp } = comparePairs(rows, a, b)
  const [l, r] = [metrics(a, rows, cells, false), metrics(b, rows, cells, false)]
  const { policy } = facts
  const reasons = new Set<string>(),
    regressions = new Set<string>()
  if (facts.report.provisional) reasons.add('provisional')
  if (facts.template === 'combined') reasons.add('combined-only')
  const left = facts.variants.find((v) => v.key === a)!.method.dimensions
  const right = facts.variants.find((v) => v.key === b)!.method.dimensions
  const changes = (Object.keys(left) as Array<keyof typeof left>).filter(
    (d) => left[d] !== right[d],
  )
  if ((facts.template === 'change' && new Set(facts.declared).size > 1) || changes.length > 1)
    reasons.add('multiple-changes')
  if (changes.includes('environment')) reasons.add('environment-change')
  const holdout = new Set(
    complete.flatMap(([s]) => (s!.partition === 'holdout' ? [s!.family] : [])),
  )
  if (group !== 'development' && holdout.size < Math.max(policy.minHoldout, 1))
    reasons.add('holdout-short')
  // minPairs is the batch floor. Do not apply it a second time to each partition.
  if (complete.length < (group === 'all' ? policy.minPairs : 1) || complete.length !== l.planned)
    reasons.add('pairs-short')
  if (!r.allFirstQualified) reasons.add('zero-qualified')
  if (l.costGaps || r.costGaps) reasons.add('cost-missing')
  if (l.humanMs === null || r.humanMs === null) reasons.add('time-missing')
  for (const s of rows) {
    if (s.variant !== a && s.variant !== b) continue
    if (!s.confirmed && s.reason) reasons.add(s.reason)
    if (s.pendingFindings) reasons.add('unresolved')
    if (s.missingChecks.length) reasons.add('missing-check')
    if (s.variant === b && s.failedChecks.length) reasons.add('check-failed')
    const variant = facts.variants.find((v) => v.key === s.variant)!
    if (s.priceIds.some((id) => !variant.prices.some((p) => p.priceId === id)))
      reasons.add('price-drift')
  }
  const [pairedLeft, pairedRight] = [metrics(a, rows, cells, true), metrics(b, rows, cells, true)]
  if (
    missed > policy.maxAdditionalCriticalMisses ||
    pairedRight.criticalMisses > pairedLeft.criticalMisses
  )
    regressions.add('critical-regression')
  else if (missed > 0) reasons.add('new-critical-miss')
  if (fp > policy.maxAdditionalFalsePositives) regressions.add('false-positive-regression')
  if (
    complete.some(
      ([x, y]) =>
        y!.missed.some((id) => x!.detected.includes(id)) ||
        y!.failedChecks.some(
          (id) => !x!.failedChecks.includes(id) && !x!.missingChecks.includes(id),
        ),
    )
  )
    regressions.add('required-regression')
  const improved = complete.filter(
    ([x, y]) => x.quality === 'failed' && y.quality === 'qualified',
  ).length
  const regressed = complete.filter(
    ([x, y]) => x.quality === 'qualified' && y.quality === 'failed',
  ).length
  // A tolerance is not an improvement. Keep per-case vetoes above even
  // when another case compensates for the loss in the aggregate.
  if (regressed > improved) reasons.add('qualification-regression')
  const qualityGain =
    improved > regressed ||
    pairedLeft.criticalMisses > pairedRight.criticalMisses ||
    pairedLeft.falsePositives > pairedRight.falsePositives
  const costGain =
    l.firstUnitCost !== null && r.firstUnitCost !== null && r.firstUnitCost < l.firstUnitCost
  // Only compare one independent blind judgment on each first dispatch.
  // An amended pair still contributes to quality and total effort.
  const firstJudgments = (s: EvaluationScore) => cells.get(s.cellId)!.attempts[0]?.verdicts ?? []
  const timed = complete.filter((pair) =>
    pair.every((s) => {
      const vs = firstJudgments(s)
      return vs.length === 1 && vs[0]!.humanMs !== null
    }),
  )
  const reviewMs = [0, 1].map((i) => known(timed, (pair) => firstJudgments(pair[i]!)[0]!.humanMs))
  const extraMs = [a, b].map((key) => {
    const extra = rows
      .filter((s) => s.variant === key)
      .flatMap((s) =>
        cells.get(s.cellId)!.attempts.flatMap((t, i) => t.verdicts.slice(i === 0 ? 1 : 0)),
      )
    return extra.length ? known(extra, (j) => j.humanMs) : 0
  })
  const timeGain =
    timed.length === complete.length && timed.length > 0 && reviewMs[1]! < reviewMs[0]!
  const basis = {
    timePairs: timed.length,
    reviewMs,
    extraMs,
    unitCost: [l.firstUnitCost, r.firstUnitCost],
    complete: complete.length,
    planned: l.planned,
    improved,
    regressed,
    criticalDelta: pairedRight.criticalMisses - pairedLeft.criticalMisses,
    fpDelta: pairedRight.falsePositives - pairedLeft.falsePositives,
  }
  if (!qualityGain && !costGain && !timeGain && !regressions.size && !reasons.size)
    reasons.add('no-gain')
  const result: EvaluationReport['decision'] = facts.report.provisional
    ? 'insufficient'
    : regressions.size
      ? 'do-not-adopt'
      : reasons.size
        ? 'insufficient'
        : 'consider'
  const effect: EvaluationEffect = {
    improved,
    regressed,
    outcome:
      result === 'consider'
        ? 'gain'
        : result === 'do-not-adopt'
          ? 'regression'
          : reasons.size === 1 && reasons.has('no-gain')
            ? 'no-gain'
            : 'insufficient',
    complete: complete.length,
    planned: l.planned,
    families: new Set(complete.map(([s]) => s!.family)).size,
    reasons: [...regressions, ...reasons],
  }
  return { decision: result, effect, basis }
}

function decision(
  facts: Facts,
  rows: EvaluationScore[],
  a: EvaluationVariantKey,
  b: EvaluationVariantKey,
  cells: Map<string, EvaluationCell>,
): Pick<EvaluationReport, 'decision' | 'effects' | 'reasons' | 'basis'> {
  const all = assessComparison('all', facts, rows, a, b, cells)
  const partition = (key: 'development' | 'holdout') =>
    assessComparison(
      key,
      facts,
      rows.filter((r) => r.partition === key),
      a,
      b,
      cells,
    ).effect
  const effects = { development: partition('development'), holdout: partition('holdout') }
  const reasons = new Set(all.effect.reasons)
  let recommendation = all.decision
  // A gain on development or exploratory material cannot establish transfer.
  // Filtering the report or retrying cannot lift a first-attempt veto.
  if (effects.holdout.outcome === 'regression') {
    recommendation = 'do-not-adopt'
    for (const reason of effects.holdout.reasons) reasons.add(reason)
  } else if (effects.holdout.outcome !== 'gain' && recommendation === 'consider') {
    recommendation = 'insufficient'
    reasons.add(effects.holdout.outcome === 'no-gain' ? 'no-holdout-gain' : 'holdout-inconclusive')
  }
  return { decision: recommendation, basis: all.basis, effects, reasons: [...reasons] }
}

export function projectEvaluation(facts: Facts, query: EvaluationReportQuery): EvaluationReport {
  const variants = new Map(facts.variants.map((v) => [v.key, v]))
  const samples = new Map(facts.samples.map((s) => [s.key, s]))
  const cells = new Map(facts.cells.map((c) => [c.id, c]))
  const pairs: EvaluationPair[] =
    facts.template === 'combined'
      ? ['AC']
      : facts.template === 'change'
        ? ['AB']
        : variants.has('D')
          ? ['AB', 'BC', 'AD', 'DC']
          : ['AB', 'BC']
  const pair = query.pair ?? pairs[0]!
  if (!pairs.includes(pair))
    throw new ValidationError('evaluation-invalid-pair', 'Select a planned comparison')
  const [a, b] = pair.split('') as [EvaluationVariantKey, EvaluationVariantKey]
  // A corrected answer can occur in another case's material. Neither case
  // can contribute a complete pair, even after a new review or a retry.
  const excluded = new Set<string>()
  for (const { caseKey, code, field } of facts.answerConflicts ?? []) {
    excluded.add(caseKey)
    if (code !== 'answer-in-method') excluded.add(field)
  }
  const scored = (attempt: 'first' | 'final') =>
    facts.cells.map((c) =>
      score(c, samples.get(c.caseKey)!, variants.get(c.variant)!, attempt, excluded.has(c.caseKey)),
    )
  const selected = scored(query.attempt).filter(
    (s) => query.sample === 'all' || query.sample === s.partition || query.sample === s.relation,
  )
  const { complete, missed, fp, interaction } = comparePairs(selected, a, b)
  const rows = selected.filter((s) => s.variant === a || s.variant === b)
  const paired = query.scope === 'paired'
  const l = metrics(a, rows, cells, paired),
    r = metrics(b, rows, cells, paired)
  // The two columns may show the whole plan. Differences always compare the
  // same cases and repeat indices on both sides, including their own spend.
  const pl = paired ? l : metrics(a, rows, cells, true)
  const pr = paired ? r : metrics(b, rows, cells, true)
  return {
    id: facts.id,
    report: facts.report,
    answerConflicts: facts.answerConflicts ?? [],
    query: { ...query, pair, revision: facts.report.revision },
    pair,
    pairs,
    rows,
    metrics: [l, r],
    complete: complete.length,
    planned: l.planned,
    interaction,
    ...decision(facts, scored('first'), a, b, cells),
    differences: {
      criticalMisses: complete.length ? pr.criticalMisses - pl.criticalMisses : null,
      falsePositives: complete.length ? pr.falsePositives - pl.falsePositives : null,
      firstQualified: complete.length ? pr.firstQualified - pl.firstQualified : null,
      knownCost:
        pr.totalCost === null || pl.totalCost === null ? null : pr.totalCost - pl.totalCost,
      additionalCriticalMisses: complete.length ? missed : null,
      additionalFalsePositives: complete.length ? fp : null,
    },
  }
}
