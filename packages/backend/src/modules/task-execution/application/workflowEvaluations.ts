import { ulid } from 'ulid'
import type {
  EvaluationBlocker,
  EvaluationCandidate,
  EvaluationCandidateRequest,
  EvaluationChange,
  EvaluationCorrection,
  EvaluationFreeze,
  EvaluationList,
  EvaluationRetry,
  EvaluationSpec,
  EvaluationVerdictInput,
} from '@agent-workflow/shared'
import {
  ConflictError,
  DomainError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@/platform/errors/domainErrors'
import type { Actor } from './ports/actor'
import type { EvaluationDependencies } from './ports/workflowEvaluations'
import { reviewDigest } from '../domain/reviewExperiment'
import {
  buildEvaluationPreview,
  correctedAnswerConflicts,
  type EvaluationInputs,
  type EvaluationSeries,
} from '../domain/evaluationPreview'
import {
  blindQueue,
  closed,
  control,
  correctOracle,
  evaluationDetail,
  evaluationFacts,
  judge,
  newEvaluation,
  nextExecution,
  recordReceipt,
  retryEvaluation,
  summaryFor,
  type EvaluationRecord,
} from '../domain/workflowEvaluation'

const allocate = () => ({ now: Date.now(), taskId: ulid(), nonce: ulid() })
const requestKey = (actor: Actor, id: string) => reviewDigest([actor.user.id, id])
function prior(row: EvaluationRecord, key: string, content: string) {
  if (!row.requests[key]) return false
  if (row.requests[key] !== content)
    throw new ConflictError('evaluation-request-reused', 'Already submitted with different content')
  return true
}
function owner(row: EvaluationRecord, actor: Actor) {
  if (actor.user.id !== row.owner)
    throw new ForbiddenError('evaluation-owner', 'Only the owner can change this evaluation')
}
function reviewer(row: EvaluationRecord, actor: Actor) {
  if (actor.user.id !== row.spec.reviewerId)
    throw new ForbiddenError('evaluation-reviewer', 'Only the assigned reviewer may judge results')
}
function readable(row: EvaluationRecord, actor: Actor) {
  if (actor.user.id === row.owner) return
  reviewer(row, actor)
  if (!row.revealed)
    throw new ForbiddenError(
      'evaluation-blind',
      'Complete the blind review before revealing variants',
    )
}
function sameVersion(row: EvaluationRecord, version: number) {
  if (row.version !== version)
    throw new ConflictError(
      'evaluation-changed',
      'Reload the current evaluation and confirm again',
      { version: row.version },
    )
}
function historyDigest(rows: EvaluationSeries[]) {
  return reviewDigest(rows.map(reviewDigest).sort())
}

export function createWorkflowEvaluations(deps: EvaluationDependencies) {
  const { store, runs } = deps
  async function get(id: string) {
    const row = await store.get(id)
    if (!row) throw new NotFoundError('evaluation-unavailable', 'Evaluation unavailable')
    return row
  }
  // Historical corrections predate the conflict ledger. Hydrate every read,
  // including idempotent replies, from the immutable execution package.
  async function restoreConflicts(row: EvaluationRecord) {
    if (!row.corrections.some((c) => !c.conflicts)) return
    const pkg = await store.packages(row.id)
    for (const c of row.corrections)
      c.conflicts ??= correctedAnswerConflicts(c.key, c.oracle, row.preview, pkg)
  }
  async function detailOf(value: EvaluationRecord, revision?: number) {
    await restoreConflicts(value)
    return evaluationDetail(value, revision)
  }
  async function list(actor: Actor, query: EvaluationList) {
    const { items, total } = await store.list(actor.user.id, query)
    return {
      items: items.map((row) => summaryFor(row, actor.user.id)),
      total,
      page: query.page,
      size: query.size,
    }
  }
  async function resolve(actor: Actor, spec: EvaluationSpec) {
    const inputs: EvaluationInputs = { cases: [], methods: [] }
    const problems: EvaluationBlocker[] = []
    const at = Date.now()
    function problem(error: unknown, field: string) {
      if (!(error instanceof DomainError)) throw error
      problems.push({ code: error.code, field, detail: error.message })
    }
    if (
      spec.reviewerId === actor.user.id ||
      !(await deps.accounts.activeUserIds([spec.reviewerId])).includes(spec.reviewerId)
    )
      problems.push({ code: 'independent-reviewer', field: 'reviewerId' })
    for (const variant of spec.variants)
      try {
        const selected = await runs.method(actor, variant.method)
        const prices = await Promise.all(
          selected.method.agents.map((agent) => deps.price(agent.runtimeId, agent.model, at)),
        )
        const ref = variant.experience
        inputs.methods.push({
          variant,
          selected,
          prices,
          ...(ref ? { experience: await deps.check(actor, ref.id, ref.revision) } : {}),
        })
      } catch (error) {
        problem(error, variant.key)
      }
    for (const item of spec.cases)
      try {
        const snapshot = await runs.target(actor, item.target),
          ref = item.checkRef
        inputs.cases.push({
          item,
          ...snapshot,
          ...(ref ? { check: await deps.check(actor, ref.id, ref.revision, ref.trial?.id) } : {}),
        })
      } catch (error) {
        problem(error, item.key)
      }
    const scope = {
      workflowId: spec.variants[0]!.method.id,
      owner: actor.user.id,
      datasetId: spec.datasetId,
    }
    const history = await store.series(scope)
    return {
      ...buildEvaluationPreview(spec, inputs, history, problems),
      scope,
      history: historyDigest(history),
    }
  }
  async function preview(actor: Actor, spec: EvaluationSpec) {
    const frozen = await resolve(actor, spec)
    return { ...frozen.preview, materials: frozen.packages.samples }
  }
  async function freeze(actor: Actor, input: EvaluationFreeze) {
    const key = requestKey(actor, input.requestId),
      digest = reviewDigest(input)
    const existing = await store.existing(key)
    if (existing) {
      prior(existing, key, digest)
      return detailOf(existing)
    }
    const frozen = await resolve(actor, input.spec)
    if (input.previewDigest !== frozen.preview.digest)
      throw new ConflictError(
        'evaluation-preview-changed',
        'Inputs changed. Check the new preview.',
        { preview: frozen.preview },
      )
    if (frozen.preview.blockers.length)
      throw new ValidationError('evaluation-blocked', 'Correct the highlighted inputs', {
        blockers: frozen.preview.blockers,
      })
    const row = newEvaluation(
      ulid(),
      actor.user.id,
      input.spec,
      frozen.preview,
      frozen.series,
      Date.now(),
    )
    row.requests[key] = digest
    const recorded = await store.open(frozen.scope, key, (history) => {
      if (historyDigest(history) !== frozen.history)
        throw new ConflictError(
          'evaluation-history-changed',
          'Dataset history changed. Preview again.',
        )
      return { row, packages: frozen.packages }
    })
    prior(recorded, key, digest)
    return detailOf(recorded)
  }
  async function detail(actor: Actor, id: string, revision?: number, materials = false) {
    const row = await get(id)
    readable(row, actor)
    const value = await detailOf(row, revision)
    if (materials) value.preview.materials = (await store.packages(id)).samples
    return value
  }
  async function queue(actor: Actor, id: string) {
    const row = await get(id)
    reviewer(row, actor)
    return blindQueue(row)
  }
  async function material(actor: Actor, id: string, reviewId: string) {
    const row = await get(id)
    reviewer(row, actor)
    const cell = row.cells.find((c) => c.attempts.some((a) => a.reviewId === reviewId))
    if (!closed(row) || !cell)
      throw new NotFoundError('evaluation-result-unavailable', 'Review sample unavailable')
    return { files: (await store.packages(id)).samples.find((s) => s.key === cell.caseKey)!.files }
  }
  async function mutate(
    actor: Actor,
    id: string,
    action: string,
    input: { requestId: string; expectedVersion?: number },
    apply: (row: EvaluationRecord, at: number) => void,
  ) {
    const key = requestKey(actor, input.requestId),
      digest = reviewDigest([action, input]),
      at = Date.now()
    return store.update(id, (row) => {
      if (action === 'verdict' || action === 'reveal') reviewer(row, actor)
      else owner(row, actor)
      if (!prior(row, key, digest)) {
        if (input.expectedVersion !== undefined) sameVersion(row, input.expectedVersion)
        apply(row, at)
        row.requests[key] = digest
      }
      return row
    })
  }
  async function command(
    actor: Actor,
    id: string,
    action: Parameters<typeof control>[1],
    input: EvaluationChange,
  ) {
    const row = await mutate(actor, id, action, input, (r, at) =>
      control(r, action, actor.user.id, at),
    )
    return detailOf(row)
  }
  async function retry(actor: Actor, id: string, cellId: string, input: EvaluationRetry) {
    const allocation = allocate()
    const row = await mutate(actor, id, 'retry/' + cellId, input, (r) =>
      retryEvaluation(r, cellId, input.expectedAttempt, actor.user.id, allocation),
    )
    return detailOf(row)
  }
  async function verdict(actor: Actor, id: string, input: EvaluationVerdictInput) {
    const row = await mutate(actor, id, 'verdict', input, (r, at) =>
      judge(r, input, actor.user.id, at),
    )
    return blindQueue(row)
  }
  async function correct(actor: Actor, id: string, input: EvaluationCorrection) {
    owner(await get(id), actor)
    const pkg = await store.packages(id)
    const row = await mutate(actor, id, 'oracle', input, (r, at) => {
      correctOracle(r, input.caseKey, input.oracle, actor.user.id, at, input.reason, pkg)
    })
    return detailOf(row)
  }
  async function candidate(
    actor: Actor,
    id: string,
    input: EvaluationCandidateRequest,
  ): Promise<EvaluationCandidate> {
    const row = await get(id)
    owner(row, actor)
    sameVersion(row, input.expectedVersion)
    const report = row.reports.find((r) => r.revision === input.report)
    if (!report || report.provisional || !closed(row) || report.revision !== row.version)
      throw new ConflictError('evaluation-report-changed', 'Select the latest settled report')
    const baseline = row.spec.variants[0]!.method
    if (input.baselineDigest !== baseline.digest)
      throw new ConflictError('evaluation-baseline-changed', 'Check the frozen baseline')
    await runs.method(actor, baseline)
    const view = row.preview.variants.find((v) => v.key === input.variant)
    if (!view?.changes.length)
      throw new ValidationError('evaluation-no-difference', 'No editable differences')
    const ref = row.spec.variants.find((v) => v.key === input.variant)!
    await runs.method(actor, ref.method)
    const { workflow } = (await store.packages(id)).methods.find(
      (v) => v.key === input.variant,
    )!.selected
    const definition = {
      ...workflow.definition,
      nodes: workflow.definition.nodes.map((n) => {
        const { reviewFrozenAgent: _agent, reviewRuntimeDigest: _runtime, ...editable } = n
        return editable
      }),
    }
    return {
      id,
      report: report.revision,
      variant: input.variant,
      source: baseline.id,
      definition,
      agents: view.method.agents.map((a) => a.id),
      differences: view.changes,
    }
  }

  async function process(id: string) {
    const allocation = allocate()
    // Persist the task binding before calling out. A daemon restart enters
    // through exactly this branch and first reconciles the same task id.
    const pending = await store.update(id, (row) => {
      const cellId = nextExecution(row, allocation)
      if (!cellId) return null
      const cell = row.cells.find((c) => c.id === cellId)!,
        a = cell.attempts.at(-1)!
      const sample = row.preview.samples.find((s) => s.key === cell.caseKey)!
      return {
        cellId,
        variant: cell.variant,
        sample,
        repeat: cell.repeat,
        attempt: a,
        owner: row.owner,
        budget: row.spec.policy.budget,
      }
    })
    if (!pending) return
    const { cellId, variant, sample, repeat, attempt, budget } = pending
    const pkg = await store.packages(id)
    const selected = pkg.methods.find((v) => v.key === variant)!.selected
    const files = pkg.samples.find((s) => s.key === sample.key)!.files
    const plan = runs.plan({
      taskId: attempt.receipt.taskId!,
      purpose: 'evaluation',
      sampleId: reviewDigest([id, sample.key, repeat]),
      input: sample.input,
      budget,
      snapshot: { target: sample.snapshot, files },
      selected,
    })
    const receipt = await runs.reconcile({
      plan,
      receipt: attempt.receipt,
      requestedAt: attempt.requestedAt,
      requestedBy: pending.owner,
      cancelRequested: false,
    })
    const at = Date.now()
    await store.update(id, (row) => recordReceipt(row, cellId, attempt.receipt, receipt, at))
  }
  let ticking = false
  async function tick() {
    if (ticking) return
    ticking = true
    try {
      let failure: unknown
      for (const id of await store.pending()) {
        try {
          await process(id)
        } catch (error) {
          failure ??= error
        }
      }
      if (failure) throw failure
    } finally {
      ticking = false
    }
  }
  const facts = {
    async snapshot(actor: Actor, id: string, revision?: number) {
      const row = await get(id)
      readable(row, actor)
      await restoreConflicts(row)
      return evaluationFacts(row, revision)
    },
    list,
  }
  return Object.freeze({
    preview,
    freeze,
    list,
    detail,
    queue,
    material,
    command,
    retry,
    verdict,
    correct,
    candidate,
    tick,
    facts,
  })
}
export type WorkflowEvaluations = ReturnType<typeof createWorkflowEvaluations>
