import {
  checkEvidenceNames,
  emptyReviewCheck,
  missingReviewFields,
  reviewReceiptSettled,
  type ReviewCheckContent,
  type ReviewCheckDetail,
  type ReviewCheckRevision,
  type ReviewCheckSource,
  type ReviewCheckSourceRef,
  type ReviewCheckSummary,
  type ReviewCheckStats,
  type ReviewRevisionState,
  type ReviewTrial,
  type ReviewRelationChange,
  type ReviewTarget,
  type ReviewRunIntent,
  type ReviewJudgmentInput,
  type ReviewJudgment,
  type ReviewTrialObservation,
} from '@agent-workflow/shared'
import { ConflictError, ValidationError } from '@/platform/errors/domainErrors'
import { sha256Hex } from '@/platform/contracts/hash'

export type CheckRecord = Pick<
  ReviewCheckDetail,
  | 'id'
  | 'repoId'
  | 'version'
  | 'status'
  | 'destination'
  | 'editHead'
  | 'activeRevision'
  | 'updatedAt'
  | 'sources'
  | 'revisions'
  | 'trials'
  | 'encounters'
  | 'suggestions'
  | 'handoffs'
> & {
  createdAt: number
  owner: string
  requests: Record<string, { digest: string; trialId?: string }>
  intents: Record<string, ReviewRunIntent>
  relationChanges?: Record<string, ReviewRelationChange[]>
  pending: boolean
}
export function checkDigest(value: unknown): string {
  return sha256Hex(
    JSON.stringify(value, (_key, v: unknown) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
        : v,
    ),
  )
}
export function sourceKey({ repoId, taskId, docVersionId, commentId }: ReviewCheckSourceRef) {
  return checkDigest([repoId, taskId, docVersionId, commentId])
}
export function revisionOf(record: CheckRecord, n: number) {
  const rev = record.revisions.find((v) => v.revision === n)
  if (!rev) throw new ValidationError('review-revision-missing', 'Unknown check revision')
  return rev
}
export function checkState(rev: ReviewCheckRevision) {
  return rev.events.at(-1)?.state ?? 'draft'
}
export function checkSummary(record: CheckRecord): ReviewCheckSummary {
  const { id, repoId, version, status, destination, editHead, activeRevision, updatedAt } = record
  const { taskId, docVersionId, commentId } = record.sources[0]!
  const head = revisionOf(record, editHead)
  return {
    id,
    repoId,
    version,
    status,
    destination,
    editHead,
    activeRevision,
    updatedAt,
    source: { repoId, taskId, docVersionId, commentId },
    name: revisionOf(record, activeRevision ?? editHead).content.name,
    state: checkState(head),
  }
}
export function checkRevision(
  parent: number | null,
  content: ReviewCheckContent,
  actor: string,
  at: number,
): ReviewCheckRevision {
  return {
    parent,
    revision: (parent ?? 0) + 1,
    content,
    digest: checkDigest(content),
    author: actor,
    createdAt: at,
    events: [{ state: 'draft', reason: '', actor, at }],
  }
}
export function newCheck(
  id: string,
  source: ReviewCheckSource,
  actor: string,
  at: number,
): CheckRecord {
  const content = {
    ...emptyReviewCheck(),
    name: source.comment.commentText.slice(0, 120),
    references: [source.docVersionId + '#' + source.commentId],
  }
  return {
    id,
    repoId: source.repoId,
    version: 1,
    owner: actor,
    status: 'open',
    destination: null,
    editHead: 1,
    activeRevision: null,
    updatedAt: at,
    createdAt: at,
    sources: [source],
    revisions: [checkRevision(null, content, actor, at)],
    trials: [],
    requests: {},
    intents: {},
    pending: false,
    suggestions: [],
    handoffs: [],
    encounters: [],
  }
}
export function requireOpen(record: CheckRecord, expectedRevision?: number) {
  if (
    record.status !== 'open' ||
    (expectedRevision !== undefined && expectedRevision !== record.editHead)
  )
    throw new ConflictError('review-check-changed', 'The check is closed or has a new revision', {
      current: checkSummary(record),
    })
}
export function transition(
  record: CheckRecord,
  state: ReviewRevisionState,
  actor: string,
  at: number,
  reason: string,
) {
  const head = revisionOf(record, record.editHead)
  requireOpen(record)
  const active = record.activeRevision === null ? null : revisionOf(record, record.activeRevision)
  const event = { state, reason, actor, at }
  if (state === 'merged' || state === 'disabled') {
    record.status = state
    if (active && active !== head) active.events.push(event)
    record.activeRevision = null
  } else {
    if (!['draft', 'needs-evidence'].includes(checkState(head)))
      throw new ConflictError(
        'review-check-not-draft',
        'Save a new draft before changing this decision',
      )
    if (state === 'trial-ready') {
      const missing = missingReviewFields(head.content)
      if (missing.length)
        throw new ValidationError('review-check-incomplete', 'Complete the required fields', {
          missing,
        })
      if (active)
        active.events.push({ state: 'superseded', actor, at, reason: String(head.revision) })
      record.activeRevision = record.editHead
    }
  }
  head.events.push(event)
}
export function trialRelationship(
  sources: ReviewCheckSource[],
  target: ReviewTarget,
): { relation: ReviewTrial['relation']; reasons: string[] } {
  const reasons = new Set<string>()
  for (const { target: origin } of sources) {
    if (origin.taskId === target.taskId) reasons.add('original-task')
    if (origin.ancestry.some((id) => target.ancestry.includes(id))) reasons.add('shared-ancestor')
    if (origin.sourceRef && origin.sourceRef === target.sourceRef) reasons.add('shared-source')
    if (origin.family && origin.family === target.family) reasons.add('same-family')
    if (
      origin.inputDigest === target.inputDigest &&
      ![null, {}, ''].some((v) => checkDigest(v) === target.inputDigest)
    )
      reasons.add('same-input')
  }
  if (reasons.has('original-task')) return { relation: 'original', reasons: [...reasons] }
  if (reasons.size) return { relation: 'regression', reasons: [...reasons] }
  if (!target.family || sources.some((s) => !s.target.family))
    return { relation: 'unknown', reasons: ['unknown-origin'] }
  return { relation: 'independent', reasons: ['distinct-lineage', 'distinct-input'] }
}
const relationOrder = ['original', 'regression', 'unknown', 'independent'] as const

type Target = Pick<ReviewTrial, 'revision' | 'target'>
export function targetKey({ revision, target }: Target) {
  return checkDigest([
    revision,
    target.family ?? target.taskId,
    target.candidate,
    target.inputDigest,
  ])
}

// Preview, launch, readback and judgment share the statistical unit, including
// attempts on another task in the same family. Never override actual lineage.
export function trialRelations(record: CheckRecord, sources: ReviewCheckSource[] | null) {
  type Relation = ReviewTrial['relation']
  const groups = new Map<string, { automatic: Relation; reasons: string[]; legacy?: ReviewTrial }>()
  const inspect = (item: Target) =>
    sources
      ? trialRelationship(sources, item.target)
      : { relation: 'unknown' as const, reasons: ['unknown-origin'] }
  const strongest = (a: Relation, b: Relation) => relationOrder.find((r) => r === a || r === b)!
  for (const trial of record.trials) {
    const key = targetKey(trial)
    const known = inspect(trial)
    const group = groups.get(key) ?? { automatic: known.relation, reasons: known.reasons }
    if (strongest(group.automatic, known.relation) !== group.automatic) {
      group.automatic = known.relation
      group.reasons = known.reasons
    }
    // Previously only the launch relationship was stored. Sources are additive,
    // so a regression with independent lineage is an earlier manual declaration.
    if (trial.relation === 'regression' && known.relation === 'independent') group.legacy ??= trial
    groups.set(key, group)
  }
  return (item: Target) => {
    const key = targetKey(item)
    const group = groups.get(key)
    const observed = inspect(item)
    const automaticRelation = strongest(group?.automatic ?? 'independent', observed.relation)
    const legacy = group?.legacy
    const relationHistory =
      record.relationChanges?.[key] ??
      (legacy
        ? [{ actor: legacy.requestedBy, at: legacy.requestedAt, related: true, reason: '' }]
        : [])
    const declared = relationHistory.at(-1)?.related
    const currentRelation = declared
      ? strongest(automaticRelation, 'regression')
      : automaticRelation
    const reasons =
      automaticRelation === 'independent' && declared
        ? ['declared-related']
        : group && group.automatic === automaticRelation
          ? group.reasons
          : observed.reasons
    return { currentRelation, automaticRelation, relationHistory, reasons }
  }
}

export function recordTrialRelation(
  record: CheckRecord,
  sources: ReviewCheckSource[],
  item: Target,
  change: ReviewRelationChange,
) {
  const { automaticRelation, relationHistory } = trialRelations(record, sources)(item)
  if (
    automaticRelation !== 'independent' ||
    (relationHistory.at(-1)?.related ?? false) === change.related
  )
    throw new ConflictError('review-relation-changed', 'Review the current lineage and declaration')
  const changes = (record.relationChanges ??= {})
  changes[targetKey(item)] = [...relationHistory, change]
}

export function observeManually(
  trial: ReviewTrial,
  content: ReviewCheckContent,
  input: ReviewTrialObservation,
  actor: string,
  at: number,
) {
  if (
    content.method.kind !== 'manual' ||
    trial.receipt.state !== 'awaiting-observation' ||
    trial.observation ||
    input.expectedSequence !== 0
  )
    throw new ConflictError(
      'review-observation-changed',
      'Manual observation already recorded or unavailable',
    )
  const names = new Set(input.evidence.filter((e) => e.content.trim()).map((e) => e.name))
  const missing = checkEvidenceNames(content.method.requiredEvidence).filter(
    (name) => !names.has(name),
  )
  if (missing.length || names.size !== input.evidence.length)
    throw new ValidationError(
      'review-evidence-incomplete',
      'Provide distinct evidence for each required item',
      { missing },
    )
  trial.observation = { ...input, at, actor }
  trial.receipt = {
    ...trial.receipt,
    state: 'completed',
    startedAt: trial.requestedAt,
    finishedAt: at,
    raw: input.actual,
    digest: checkDigest(trial.observation),
  }
}
export function judgeTrial(
  relation: ReviewTrial['relation'],
  trial: ReviewTrial,
  input: ReviewJudgmentInput,
  actor: string,
  at: number,
): ReviewJudgment {
  if (input.expectedSequence !== trial.judgments.length)
    throw new ConflictError(
      'review-judgment-changed',
      'Read the latest judgment before replacing it',
    )
  if (trial.judgments.length && !input.replacementReason.trim())
    throw new ValidationError(
      'review-replacement-reason',
      'Explain why the earlier judgment changed',
    )
  if (!reviewReceiptSettled(trial.receipt.state))
    throw new ConflictError('review-observation-pending', 'Wait for the observation to settle')
  const missing: string[] = []
  const { classification } = input
  const usable =
    trial.receipt.state === 'completed' &&
    (trial.observation
      ? trial.observation.result !== 'inconclusive'
      : trial.receipt.output?.status === 'completed')
  if (!usable && !['unverified', 'not-applicable', 'design-change'].includes(classification))
    missing.push('observation')
  if (!input.confirmed && classification !== 'unverified') missing.push('confirmation')
  if (classification === 'new-finding') {
    if (relation !== 'independent') missing.push('independent-target')
    const failure = trial.observation
      ? trial.observation.result === 'failed'
      : trial.receipt.output?.checks.some((c) => !c.passed)
    if (!failure || !input.observedFailure.trim()) missing.push('observed-failure')
    if (!input.independentExpectation.trim()) missing.push('independent-expectation')
    if (!input.originalCheckEvidence.trim() || !input.evidenceRefs.some((s) => s.trim()))
      missing.push('original-evidence')
    if (!trial.target.candidate || input.originalCandidate !== trial.target.candidate)
      missing.push('same-candidate')
  }
  const next: ReviewJudgment = {
    ...input,
    actor,
    at,
    effective: missing.length ? 'unverified' : classification,
    missing,
  }
  trial.judgments.push(next)
  return next
}

export function checkStats(record: Pick<CheckRecord, 'trials' | 'encounters'>): ReviewCheckStats {
  const grouped = new Map<string, ReviewTrial[]>()
  for (const t of record.trials) {
    const key = targetKey(t)
    const members = grouped.get(key) ?? []
    members.push(t)
    grouped.set(key, members)
  }
  const groups = [...grouped].map(([id, trials]) => {
    const judgments = trials.flatMap((t) => t.judgments).sort((a, b) => a.at - b.at)
    const first = judgments.find((j) => j.effective !== 'unverified')
    const latest = judgments.at(-1)
    const relation = relationOrder.find((r) =>
      trials.some((t) => (t.currentRelation ?? t.relation) === r),
    )!
    return {
      id,
      relation,
      trialIds: trials.map((t) => t.id),
      first: first?.effective ?? null,
      latest: latest?.effective ?? null,
      classification:
        latest?.effective === 'new-finding' && relation !== 'independent'
          ? 'unverified'
          : (latest?.effective ?? 'unjudged'),
    }
  })
  const independent = groups.filter((g) => g.relation === 'independent')
  const automatic = record.trials.filter((t) => t.receipt.taskId !== null).length
  return {
    shown: record.encounters.filter((e) => e.type === 'shown').length,
    selected: record.encounters.filter((e) => e.type === 'selected').length,
    attempts: record.trials.length,
    automatic,
    manual: record.trials.length - automatic,
    independent: independent.length,
    verified: independent.filter(
      (g) =>
        !['unverified', 'unjudged', 'not-applicable', 'design-change'].includes(g.classification),
    ).length,
    unjudged: groups.filter((g) => ['unverified', 'unjudged'].includes(g.classification)).length,
    unavailable: record.trials.filter((t) =>
      ['failed', 'timeout', 'environment-missing', 'unverified', 'canceled'].includes(
        t.receipt.state,
      ),
    ).length,
    newFindings: independent.filter((g) => g.classification === 'new-finding').length,
    falsePositives: independent.filter((g) => g.classification === 'false-positive').length,
    originals: groups.filter((g) => g.relation === 'original').length,
    regressions: groups.filter((g) => g.relation === 'regression').length,
    unknownOrigins: groups.filter((g) => g.relation === 'unknown').length,
    groups,
  }
}
