import { graphExpectationConfirmed } from '@agent-workflow/shared'
import type {
  GraphAcceptanceReview,
  GraphDecisionWatch,
  GraphDesignDocument,
  GraphImplementationBasis,
  GraphObservationReceipt,
  GraphMrFact,
  GraphReviewItem,
  GraphReviewRow,
  GraphTraceLink,
  GraphWatchChange,
} from '@agent-workflow/shared'
import { graphContentRefs, graphDigest, staleGraphReads } from './model'
import { arrangementProblem, type GraphDeliveryOptions } from './arrangements'

export interface PipelineSnapshot {
  round: string
  head: string
  target: string | null
  status: 'pending' | 'passed' | 'failed' | 'unknown'
  runIds: string[]
  attempt: number | null
  readable: boolean
  failure?: string
  files: string[]
  order: number
}
export interface GraphCareHistory {
  mr: {
    ref: string
    status: 'active' | 'merged' | 'closed'
    head: string
    target: string | null
    url: string | null
  } | null
  ids: string[]
  complete: boolean
  originalHead: string | null
  pipelines: PipelineSnapshot[]
  repairs: { round: string; head: string; nextHead: string; order: number }[]
}

export function dependencyValue(e: GraphDesignDocument['elements'][number]) {
  const more =
    e.kind === 'scenario'
      ? [e.given, e.when, e.then]
      : e.kind === 'assumption'
        ? [e.condition, e.unknowns]
        : e.kind === 'constraint'
          ? [e.expression]
          : e.kind === 'interface'
            ? [e.inputs, e.outputs, e.failures]
            : e.kind === 'decision'
              ? [e.decision?.rationale, e.decision?.tradeoff, e.decision?.revisitWhen]
              : e.kind === 'entity'
                ? e.fields.map((f) => [f.name, f.type, f.key, f.required ? '*' : ''].join(' '))
                : e.kind === 'behavior'
                  ? [e.role]
                  : []
  return [e.label, e.description, ...more].filter(Boolean).join(' · ')
}
export function graphWatchState(
  watch: GraphDecisionWatch,
  document: GraphDesignDocument,
  traces: GraphTraceLink[],
  tree: string | null,
  judgments: GraphWatchChange['judgments'],
): GraphWatchChange {
  const refs = graphContentRefs(document).filter((r) => watch.dependencyIds.includes(r.id))
  const reasons: string[] = []
  let missing = false
  for (const ref of watch.fingerprints) {
    const now = refs.find((r) => r.id === ref.id)
    if (!now) {
      missing = true
      reasons.push('missing:' + ref.id)
    } else if (now.digest !== ref.digest) reasons.push('changed:' + ref.id)
  }
  const current = traces.filter((t) => t.candidateTreeOid === tree && t.status !== 'proposed')
  for (const blob of watch.blobs) {
    const now = current.find((t) => t.path === blob.path)
    if (!now) {
      missing = true
      reasons.push('unverified-path:' + blob.path)
    } else if (now.blobOid !== blob.blobOid) reasons.push('check-path:' + blob.path)
  }
  const dependencyDigest = graphDigest({ watch, refs, tree, reasons })
  // History is newest first. A different candidate invalidates an approval,
  // but cannot resolve a question or revive an older approval on a reverted tree.
  const history = judgments.filter((j) => j.watchId === watch.id)
  const latest = history[0]
  const needsFollowUp =
    !!latest && latest.result !== 'maintain' && latest.dependencyDigest !== dependencyDigest
  return {
    watch,
    dependencies: watch.dependencyIds.map((id) => {
      const element = document.elements.find((e) => e.id === id)
      return {
        id,
        before: watch.dependencyValues?.find((d) => d.id === id)?.value ?? null,
        after: element ? dependencyValue(element) : null,
      }
    }),
    paths: watch.blobs.map((b) => ({
      path: b.path,
      before: b.blobOid,
      current: current.find((t) => t.path === b.path) ?? null,
    })),
    dependencyDigest,
    state: missing ? 'unknown' : reasons.length ? 'changed' : 'unchanged',
    reasons,
    judgments: history,
    needsFollowUp,
  }
}

type Observation = Pick<GraphReviewItem, 'binding' | 'observed' | 'state' | 'reasons'>
export function projectGraphMrFact(
  history: GraphCareHistory,
  fact: GraphMrFact,
  pipelineEnabled: boolean,
): Observation {
  const { mr, pipelines, originalHead } = history
  const answer = (
    state: GraphReviewItem['state'],
    reason: string,
    identity: unknown,
    observed: string[] = [],
  ): Observation => ({
    state,
    reasons: reason ? [reason] : [],
    binding: mr && identity ? graphDigest({ mr: mr.ref, fact, identity }) : null,
    observed,
  })
  if (!mr)
    return answer(
      history.complete ? 'waiting' : 'unknown',
      history.complete ? 'mr-not-created' : 'history-unavailable',
      null,
    )
  const terminal = mr.status !== 'active'
  const unresolved = terminal ? 'unknown' : 'waiting'
  const terminalId = terminal ? [mr.status, mr.head] : null
  if (fact === 'merged' || fact === 'merged-or-closed') {
    if (!terminal) return answer('waiting', 'awaiting-disposition', null)
    return answer(
      mr.status === 'merged' || fact === 'merged-or-closed' ? 'passed' : 'failed',
      '',
      terminalId,
      [mr.status, mr.ref, mr.head],
    )
  }
  if (fact === 'single-mr') {
    const ids = [...new Set([...history.ids, mr.ref])]
    if (ids.length > 1) return answer('failed', 'multiple-mrs', terminalId, ids)
    if (!history.complete || !history.ids.includes(mr.ref))
      return answer('unknown', 'incomplete-history', terminalId, ids)
    return answer(
      terminal ? 'passed' : 'waiting',
      terminal ? '' : 'awaiting-disposition',
      terminalId,
      ids,
    )
  }
  const latest = pipelines.at(-1)
  // An unreadable completed first run cannot be replaced by a later green one.
  const first = pipelines.find((p) => p.runIds.length || p.status !== 'pending')
  const initial =
    first && first.runIds.length && first.head === originalHead && first.attempt === 1
      ? first
      : null
  const binding = fact === 'current-pipeline' && mr.target ? [mr.head, mr.target] : null
  if (!pipelineEnabled) return answer('unknown', 'pipeline-unavailable', binding)
  if (fact === 'current-pipeline') {
    if (!latest || !mr.target) return answer(unresolved, 'pipeline-missing', binding)
    const observed = [
      latest.round,
      ...latest.runIds,
      latest.head,
      latest.target ?? '?',
      latest.status,
    ]
    if (latest.head !== mr.head || latest.target !== mr.target)
      return answer('stale', 'different-head-or-target', binding, observed)
    if (latest.status === 'pending')
      return answer(unresolved, 'pipeline-running', binding, observed)
    if (!latest.readable || !latest.runIds.length)
      return answer('unknown', latest.failure ?? 'pipeline-unreadable', binding, observed)
    return answer(latest.status, '', binding, observed)
  }
  if (!initial || !history.complete)
    return answer(first ? 'unknown' : unresolved, 'first-run-unverified', binding)
  const run =
    pipelines
      .filter(
        (p) =>
          p.head === originalHead &&
          p.attempt === 1 &&
          p.target === initial.target &&
          graphDigest(p.runIds) === graphDigest(initial.runIds),
      )
      .find((p) => p.status !== 'pending') ?? initial
  const observed = [run.round, ...run.runIds, run.head, run.status]
  if (run.status === 'pending') return answer(unresolved, 'pipeline-running', null, observed)
  if (!run.readable || run.status === 'unknown')
    return answer('unknown', run.failure ?? 'pipeline-unreadable', null, observed)
  const eventBinding = [originalHead, run.runIds]
  if (fact === 'retained-evidence') {
    return answer(
      run.files.length ? 'passed' : 'unknown',
      run.files.length ? '' : 'missing-files',
      eventBinding,
      [...observed, ...run.files],
    )
  }
  if (run.status !== 'failed')
    return answer(
      'failed',
      'first-run-did-not-fail',
      fact === 'first-failure' ? eventBinding : null,
      observed,
    )
  if (fact === 'first-failure') return answer('passed', '', eventBinding, observed)
  const repair = history.repairs.find(
    (r) => r.order > run.order && r.head === run.head && r.nextHead !== run.head,
  )
  if (!repair) return answer(unresolved, 'no-repair-receipt', binding, observed)
  return answer(
    'passed',
    '',
    [originalHead, run.runIds, repair.round, repair.nextHead],
    [...observed, repair.round, repair.nextHead],
  )
}

export function projectGraphReview(input: {
  document: GraphDesignDocument
  basis: GraphImplementationBasis | null
  compare: GraphImplementationBasis | null
  tree: string | null
  history: GraphCareHistory
  delivery: GraphDeliveryOptions
  traces: GraphTraceLink[]
  evidence: GraphReviewItem['evidence']
  receipts: GraphObservationReceipt[]
  judgments: GraphWatchChange['judgments']
  verification?: GraphAcceptanceReview['verification']
  verificationGaps: string[]
  comparisonUnavailable?: boolean
}): GraphAcceptanceReview {
  const { document, basis, compare, tree, history } = input
  const target = {
    revision: document.revision,
    basisId: basis?.id ?? null,
    basisDigest: basis?.digest ?? null,
    candidateTreeOid: tree,
    commitSha: history.mr?.head ?? null,
    mergeRequestRef: history.mr?.ref ?? null,
    status: history.mr?.status ?? null,
    targetSha: history.mr?.target ?? null,
    webUrl: history.mr?.url ?? null,
    compareId: compare?.id ?? null,
  }
  const changes = (document.decisionWatches ?? []).map((w) =>
    graphWatchState(w, document, input.traces, tree, input.judgments),
  )
  const excluded: GraphAcceptanceReview['excluded'] = []
  const rows: GraphReviewRow[] = []
  const stale = basis && staleGraphReads(document, basis.readSet).length > 0
  const included = basis?.includedElementIds
  for (const requirement of document.elements) {
    if (requirement.kind !== 'requirement') continue
    if (included && !included.includes(requirement.id)) {
      excluded.push({
        id: requirement.id,
        label: requirement.label,
        reason: compare?.includedElementIds.includes(requirement.id) ? 'removed' : 'excluded',
      })
      continue
    }
    const obligations = document.obligations.filter((o) => o.elementIds.includes(requirement.id))
    const blockers: string[] = []
    if (!basis) blockers.push('no-basis')
    if (stale) blockers.push('basis-stale')
    if (!obligations.some((o) => o.stage !== 'mergeRequest')) blockers.push('missing-candidate')
    const sourceIds = new Set([
      ...requirement.sourceIds,
      ...obligations.flatMap((o) => o.expectation?.sourceIds ?? []),
    ])
    const items = obligations.map((obligation): GraphReviewItem => {
      const item: GraphReviewItem = {
        obligation,
        state: 'pending',
        reasons: [],
        observed: [],
        binding: null,
        receipts: [],
        evidence: [],
      }
      const method = obligation.verification
      const problem = arrangementProblem(obligation, input.delivery)
      if (problem && !(basis && problem === 'pipeline-required'))
        blockers.push(problem + ':' + obligation.id)
      if (!obligation.confirmation && obligation.stage)
        blockers.push('confirm-stage:' + obligation.id)
      if (method.kind === 'mr') {
        const fact = projectGraphMrFact(history, method.fact, input.delivery.pipeline)
        Object.assign(item, fact)
        if (!basis?.mrObservationIds?.includes(obligation.id) || stale) {
          item.state = basis ? 'stale' : 'waiting'
          item.binding = null
          item.reasons.push('unbound-observation')
        }
        item.receipts = input.receipts.filter((r) => r.obligationId === obligation.id)
        if (method.method === 'manual' && item.binding) {
          const latest = item.receipts.find(
            (r) =>
              r.binding === item.binding &&
              r.basisDigest === target.basisDigest &&
              r.mergeRequestRef === target.mergeRequestRef,
          )
          if (!latest) {
            item.state = 'pending'
            item.reasons.push('needs-observation')
          } else if (!latest.readable || latest.result === 'inconclusive') {
            item.state = 'unknown'
            item.reasons.push('evidence-unavailable')
          } else if (
            (fact.state === 'failed' || fact.state === 'passed') &&
            latest.result !== fact.state
          ) {
            item.state = 'conflict'
            item.reasons.push('care-conflict')
          } else {
            item.state = latest.result
            item.observed.push(latest.summary)
          }
        }
        if (method.method === 'manual' && !item.binding && item.state === 'passed')
          item.state = 'unknown'
      } else {
        item.evidence = input.evidence
          .filter(
            (e) =>
              e.evidence.obligationIds.includes(obligation.id) &&
              e.evidence.kind === (method.kind === 'manual' ? 'acceptance' : 'execution'),
          )
          .sort(
            (a, b) =>
              b.evidence.recordedAt - a.evidence.recordedAt ||
              b.evidence.id.localeCompare(a.evidence.id),
          )
        const current = item.evidence.find(
          (e) =>
            e.evidence.basisDigest === target.basisDigest && e.evidence.candidateTreeOid === tree,
        )
        if (current) item.currentEvidenceId = current.evidence.id
        item.reasons = current
          ? [...current.reasons]
          : [method.kind === 'execution' ? 'no-execution-receipt' : 'no-acceptance-receipt']
        if (stale || (!current && item.evidence.length)) item.state = 'stale'
        else if (current) {
          item.observed.push(current.evidence.summary)
          item.state =
            current.freshness !== 'current'
              ? current.freshness
              : current.evidence.result === 'not-run'
                ? 'pending'
                : current.evidence.result === 'inconclusive'
                  ? 'unknown'
                  : current.evidence.result
        }
        if (current && method.kind === 'execution' && current.evidence.result !== 'not-run')
          item.reasons.push('profile-level-only')
        if (
          method.kind === 'manual' &&
          !graphExpectationConfirmed(document, obligation) &&
          item.state === 'passed'
        )
          item.state = 'pending'
        if (item.state !== 'passed') blockers.push(obligation.id)
      }
      if (!graphExpectationConfirmed(document, obligation))
        item.reasons.push('expectation-unconfirmed')
      return item
    })
    const traces = input.traces.filter(
      (t) => t.elementId === requirement.id && t.candidateTreeOid === tree,
    )
    const watches = changes.filter((c) => c.watch.requirementId === requirement.id)
    const differences: NonNullable<GraphReviewRow['changes']> = []
    let evidenceUnavailable = false
    if (compare) {
      const prior = compare.document
      const wasIncluded = compare.includedElementIds.includes(requirement.id)
      const previous = prior.elements.find((e) => e.id === requirement.id)
      const checks = prior.obligations.filter((o) => o.elementIds.includes(requirement.id))
      if (!wasIncluded || !previous) differences.push({ kind: 'added', after: requirement.label })
      else {
        if (dependencyValue(previous) !== dependencyValue(requirement))
          differences.push({
            kind: 'requirement',
            before: dependencyValue(previous),
            after: dependencyValue(requirement),
          })
        const sources = (doc: GraphDesignDocument, ids: string[]) =>
          doc.sources.filter((s) => ids.includes(s.id))
        if (
          graphDigest(sources(prior, previous.sourceIds)) !==
          graphDigest(sources(document, requirement.sourceIds))
        )
          differences.push({ kind: 'source', after: requirement.label })
        for (const old of checks)
          if (!obligations.some((o) => o.id === old.id))
            differences.push({ kind: 'removed', before: old.statement })
        for (const item of items) {
          const o = item.obligation,
            old = checks.find((c) => c.id === o.id)
          if (!old) {
            differences.push({ kind: 'added', after: o.statement })
            continue
          }
          const expected = (v: typeof o) =>
            [v.statement, v.expectation?.expected, v.expectation?.pending, v.expectation?.inference]
              .filter(Boolean)
              .join(' · ')
          if (expected(old) !== expected(o))
            differences.push({ kind: 'expectation', before: expected(old), after: expected(o) })
          if (
            graphDigest(sources(prior, old.expectation?.sourceIds ?? [])) !==
            graphDigest(sources(document, o.expectation?.sourceIds ?? []))
          )
            differences.push({ kind: 'source', after: o.statement })
          if (graphDigest(old.verification) !== graphDigest(o.verification)) {
            const how = (v: typeof o.verification) =>
              v.kind === 'manual'
                ? [v.owner, v.instructions, v.when]
                : v.kind === 'execution'
                  ? [v.profileRef.id + ' v' + v.profileRef.revision, ...v.testRefs]
                  : v.kind === 'mr'
                    ? [v.fact, v.method, v.instructions, v.requiredEvidence]
                    : [v.reason]
            differences.push({
              kind: 'method',
              before: how(old.verification).filter(Boolean).join(' · '),
              after: how(o.verification).filter(Boolean).join(' · '),
            })
          }
          if (o.verification.kind === 'mr') {
            if (o.verification.method === 'manual') {
              const receipt = item.receipts.find((r) => r.basisDigest === compare.digest)
              if (!receipt) evidenceUnavailable = true
              else if (
                receipt.binding !== item.binding ||
                receipt.mergeRequestRef !== target.mergeRequestRef
              )
                differences.push({
                  kind: 'expired',
                  before: o.statement,
                  after: receipt.mergeRequestRef,
                })
            }
          } else {
            const receipt = item.evidence.find((e) => e.evidence.basisDigest === compare.digest)
            if (!receipt) evidenceUnavailable = true
            else if (
              receipt.freshness === 'stale' &&
              (!item.currentEvidenceId ||
                compare.digest !== target.basisDigest ||
                receipt.evidence.id === item.currentEvidenceId)
            )
              differences.push({
                kind: 'expired',
                before: o.statement,
                after: receipt.evidence.candidateTreeOid?.slice(0, 12),
              })
          }
        }
        const links = (doc: GraphDesignDocument) =>
          doc.decisionWatches?.filter((w) => w.requirementId === requirement.id) ?? []
        if (graphDigest(links(prior)) !== graphDigest(links(document)))
          differences.push({ kind: 'decision', after: requirement.label })
        for (const w of watches) {
          for (const id of w.watch.dependencyIds) {
            const before = prior.elements.find((e) => e.id === id),
              after = document.elements.find((e) => e.id === id)
            if (graphDigest(before ?? null) !== graphDigest(after ?? null))
              differences.push({
                kind: 'decision',
                before: before && dependencyValue(before),
                after: after && dependencyValue(after),
              })
          }
          if (w.needsFollowUp) differences.push({ kind: 'decision', after: w.watch.decision.label })
        }
      }
    }
    const changed = differences.length > 0
    if (tree && !traces.length) blockers.push('missing-trace')
    if (
      input.verification?.state === 'ready' &&
      input.verification.outcome !== 'passed' &&
      items.some(
        (i) =>
          i.obligation.stage === 'candidate' &&
          input.verification?.checks.some(
            (c) =>
              c.id === i.obligation.id &&
              (input.verification?.outcome === 'not-run' ||
                input.verificationGaps.some((g) => g.endsWith('：' + c.id))),
          ),
      )
    )
      blockers.push('verification-required')
    const requiresAttention =
      !!blockers.length ||
      items.some(
        (i) =>
          !['passed', 'waiting'].includes(i.state) || i.reasons.includes('expectation-unconfirmed'),
      ) ||
      watches.some((w) => {
        const latest = w.judgments[0]
        if (latest?.result === 'maintain' && latest.dependencyDigest === w.dependencyDigest)
          return false
        return (!!latest && latest.result !== 'maintain') || w.state !== 'unchanged'
      })
    rows.push({
      requirement,
      sources: document.sources.filter((s) => sourceIds.has(s.id)),
      items,
      traces,
      blockers,
      changed,
      changes: differences,
      evidenceUnavailable,
      requiresAttention,
    })
  }
  for (const old of compare?.document.elements ?? [])
    if (
      old.kind === 'requirement' &&
      compare?.includedElementIds.includes(old.id) &&
      !document.elements.some((e) => e.id === old.id)
    )
      excluded.push({ id: old.id, label: old.label, reason: 'removed' })
  const order = (r: GraphReviewRow) =>
    r.items.some((i) => i.state === 'failed' && i.obligation.stage === 'candidate')
      ? 0
      : r.blockers.length
        ? 1
        : r.requiresAttention
          ? 2
          : r.changed
            ? 3
            : 4
  return {
    target,
    requirements: rows.sort((a, b) => order(a) - order(b)),
    excluded,
    decisionChanges: changes,
    attention: rows.filter((r) => r.requiresAttention).length,
    blockers: rows.filter((r) => r.blockers.length).length,
    waiting: rows.filter((r) => r.items.some((i) => i.state === 'waiting')).length,
    delivery: input.delivery,
    verificationGaps: input.verificationGaps,
    comparisonUnavailable: input.comparisonUnavailable ?? false,
  }
}
