import { reviewHandoffRef } from '@agent-workflow/shared'
import { ulid } from 'ulid'
import {
  pendingReviewReceipt,
  reviewReceiptSettled,
  type ReviewCheckAction,
  type ReviewCheckDetail,
  type ReviewCheckList,
  type ReviewCheckRevisionRequest,
  type ReviewCheckSourceRef,
  type ReviewCheckSummary,
  type ReviewJudgmentInput,
  type ReviewTrialObservation,
  type ReviewTrialRequest,
  type ReviewTrialPreview,
  type ReviewTrialPreviewRequest,
  type ReviewTrial,
  type OriginalCheckReceipt,
} from '@agent-workflow/shared'
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '@/platform/errors/domainErrors'
import type { Actor } from './ports/actor'
import type { CheckDependencies } from './ports/reviewChecks'
import {
  checkDigest,
  checkRevision,
  checkState,
  checkStats,
  checkSummary,
  trialRelations,
  targetKey,
  recordTrialRelation,
  judgeTrial,
  newCheck,
  observeManually,
  requireOpen,
  revisionOf,
  sourceKey,
  transition,
  type CheckRecord,
} from '../domain/reviewCheck'

function canManage(actor: Actor, record: CheckRecord) {
  return (
    actor.permissions.has('tasks:update') &&
    (actor.user.id === record.owner || actor.permissions.has('resource-acl:bypass'))
  )
}
function requireManager(actor: Actor, record: CheckRecord) {
  if (!canManage(actor, record))
    throw new ForbiddenError(
      'review-check-owner-required',
      'Only the check owner or an administrator can change a check',
    )
}
function trialOf(row: CheckRecord, id: string) {
  const trial = row.trials.find((t) => t.id === id)
  if (!trial) throw new NotFoundError('review-trial-not-found', 'Trial not found')
  return trial
}
function requestKey(actor: Actor, id: string) {
  return checkDigest([actor.user.id, id])
}
type Request = { requestId: string; expectedVersion?: number }
function replay(row: CheckRecord, key: string, digest: string) {
  const found = row.requests[key]
  if (found && found.digest !== digest)
    throw new ConflictError(
      'review-request-reused',
      'Request already recorded with different content',
    )
  return found
}
function current(row: CheckRecord, input: ReviewTrialPreviewRequest) {
  if (
    row.status !== 'open' ||
    row.activeRevision !== input.revision ||
    row.repoId !== input.target.repoId
  )
    throw new ConflictError(
      'review-trial-reselect',
      'Select the current active revision and repository',
      { current: checkSummary(row) },
    )
  return revisionOf(row, input.revision).content
}
function requireSource(available: boolean) {
  if (!available)
    throw new ValidationError(
      'review-source-unavailable',
      'The exact submitted comment and document are required',
    )
}
export function createReviewChecks(deps: CheckDependencies) {
  async function get(actor: Actor, id: string) {
    const row = await deps.store.byId(id)
    if (!row || !(await deps.runs.visible(actor, row.sources[0]!.taskId)))
      throw new NotFoundError('review-check-not-found', 'Check unavailable')
    return row
  }
  // Merge copies the sources into the destination, but keeps trials on their
  // original check. Follow immutable links for classification only. Never
  // project another check's source documents onto this check's detail.
  async function trialOrigin(row: CheckRecord, rows?: Map<string, CheckRecord>) {
    const seen = new Set([row.id])
    let current = row
    while (current.destination) {
      const id = current.destination
      if (seen.has(id)) return null
      seen.add(id)
      const next = rows ? rows.get(id) : await deps.store.byId(id)
      if (!next || next.repoId !== row.repoId) return null
      current = next
    }
    return current
  }
  async function exact(actor: Actor, row: CheckRecord) {
    const source = row.sources[0]!
    const current = await deps.source(actor, source)
    return (
      current !== null &&
      current.bodyDigest === source.bodyDigest &&
      checkDigest(current.comment) === checkDigest(source.comment)
    )
  }
  async function originalReceipts(actor: Actor, row: CheckRecord, trial: ReviewTrial) {
    const choices: OriginalCheckReceipt[] = []
    for (const other of await deps.store.list(row.repoId)) {
      if (
        other.id === row.id ||
        other.destination === row.id ||
        row.destination === other.id ||
        !(await deps.runs.visible(actor, other.sources[0]!.taskId))
      )
        continue
      for (const t of other.trials) {
        if (
          t.target.taskId !== trial.target.taskId ||
          t.receipt.state !== 'completed' ||
          !t.target.candidate ||
          !t.receipt.digest ||
          !t.receipt.finishedAt ||
          t.receipt.finishedAt > trial.requestedAt
        )
          continue
        choices.push({
          ref: 'review-trial:' + t.id + '@' + t.receipt.digest,
          name: revisionOf(other, t.revision).content.name,
          candidate: t.target.candidate,
          revision: t.revision,
          at: t.receipt.finishedAt,
          actual: t.observation?.actual ?? t.receipt.output?.actual ?? t.receipt.raw ?? '',
        })
      }
    }
    return choices.sort((a, b) => b.at - a.at)
  }
  async function detail(
    actor: Actor,
    id: string,
    originalFor?: string,
  ): Promise<ReviewCheckDetail> {
    const row = await get(actor, id)
    const trials: ReviewTrial[] = []
    const origin = row.trials.length ? await trialOrigin(row) : row
    const relationOf = trialRelations(row, origin?.sources ?? null)
    const digests = new Map<string, string | null>()
    for (const trial of row.trials) {
      if (!(await deps.runs.visible(actor, trial.target.taskId))) continue
      const key = checkDigest([trial.target.taskId, trial.target.paths])
      if (!digests.has(key))
        digests.set(
          key,
          await deps.runs
            .target(actor, trial.target)
            .then((current) => current.target.digest)
            .catch(() => null),
        )
      const { currentRelation, automaticRelation, relationHistory } = relationOf(trial)
      trials.push({
        ...trial,
        currentRelation,
        automaticRelation,
        relationHistory,
        stale: trial.target.digest !== digests.get(key),
      })
    }
    const sources = []
    for (const source of row.sources)
      if (await deps.runs.visible(actor, source.taskId)) sources.push(source)
    const handoffs = await Promise.all(
      row.handoffs.map(async (h) =>
        h.kind === 'memory' && h.reference
          ? { ...h, candidateStatus: (await deps.memoryStatus(h.reference)) ?? 'unavailable' }
          : h,
      ),
    )
    const encounters = []
    for (const e of row.encounters)
      if (await deps.runs.visible(actor, e.targetTaskId)) encounters.push(e)
    return {
      ...checkSummary(row),
      ...(originalFor
        ? {
            originalReceipts: await originalReceipts(
              actor,
              row,
              trialOf({ ...row, trials }, originalFor),
            ),
          }
        : {}),
      sources,
      sourceAvailable: await exact(actor, row),
      revisions: row.revisions,
      suggestions: row.suggestions,
      handoffs,
      trials,
      encounters,
      stats: checkStats({ trials, encounters }),
      canManage: canManage(actor, row),
      canTrial: actor.permissions.has('tasks:execute'),
    }
  }
  async function list(actor: Actor, input: ReviewCheckList) {
    const filtered: ReviewCheckSummary[] = []
    const rows = await deps.store.list(input.repoId)
    const byId = input.filter === 'pending' ? new Map(rows.map((r) => [r.id, r])) : undefined
    for (const row of rows) {
      const summary = checkSummary(row)
      const head = revisionOf(row, row.editHead)
      if (input.filter === 'draft') summary.name = head.content.name
      if (input.sourceTaskId && !row.sources.some((s) => s.taskId === input.sourceTaskId)) continue
      if (
        input.q &&
        !summary.name.toLocaleLowerCase().includes(input.q.toLocaleLowerCase()) &&
        !(
          input.filter === 'all' &&
          head.content.name.toLocaleLowerCase().includes(input.q.toLocaleLowerCase())
        ) &&
        !row.sources.some((s) => s.commentId === input.q || s.taskId === input.q)
      )
        continue
      if (input.filter === 'active' && (row.status !== 'open' || row.activeRevision === null))
        continue
      if (
        input.filter === 'draft' &&
        (row.status !== 'open' || !['draft', 'needs-evidence'].includes(checkState(head)))
      )
        continue
      if ((input.filter === 'disabled' || input.filter === 'merged') && row.status !== input.filter)
        continue
      if (!(await deps.runs.visible(actor, summary.source.taskId))) continue
      if (input.filter === 'pending') {
        if (!row.trials.length) continue
        const origin = await trialOrigin(row, byId)
        const relationOf = trialRelations(row, origin?.sources ?? null)
        const trials: ReviewTrial[] = []
        for (const t of row.trials) {
          if (await deps.runs.visible(actor, t.target.taskId))
            trials.push({ ...t, currentRelation: relationOf(t).currentRelation })
        }
        if (
          !checkStats({ trials, encounters: [] }).unjudged &&
          !trials.some((t) => !t.judgments.length || t.judgments.at(-1)?.effective === 'unverified')
        )
          continue
      }
      filtered.push(summary)
    }
    const offset = (input.page - 1) * input.size
    return {
      items: filtered.slice(offset, offset + input.size),
      total: filtered.length,
      page: input.page,
    }
  }
  async function source(actor: Actor, input: ReviewCheckSourceRef) {
    const origin = await deps.source(actor, input)
    if (!origin)
      throw new NotFoundError(
        'review-source-unavailable',
        'Cannot read this exact archived comment',
      )
    let found = await deps.store.bySource(sourceKey(input), input.repoId)
    const visited = new Set<string>()
    while (found?.destination && !visited.has(found.id)) {
      visited.add(found.id)
      found = await get(actor, found.destination)
    }
    return { source: origin, existing: found ? checkSummary(found) : null }
  }
  async function create(actor: Actor, input: ReviewCheckSourceRef & Request) {
    const { source: origin, existing } = await source(actor, input)
    if (existing) return detail(actor, existing.id)
    const check = await deps.store.open(
      newCheck(ulid(), origin, actor.user.id, Date.now()),
      requestKey(actor, input.requestId),
    )
    return detail(actor, check.id)
  }
  // A storage revision protects the entire aggregate. The public edit version
  // changes only for authoring, so background settlement cannot erase a draft.
  async function change(
    actor: Actor,
    id: string,
    kind: string,
    input: Request,
    mutate: (row: CheckRecord, other: CheckRecord | null, at: number) => void | string,
    otherId?: string,
  ) {
    const key = requestKey(actor, input.requestId),
      digest = checkDigest([kind, input]),
      at = Date.now()
    return deps.store.update(
      id,
      (row, other) => {
        const prior = replay(row, key, digest)
        if (prior) return { ...prior, replayed: true }
        if (input.expectedVersion !== undefined && input.expectedVersion !== row.version)
          throw new ConflictError('review-check-changed', 'Refresh before applying this edit', {
            current: checkSummary(row),
          })
        const trialId = mutate(row, other, at)
        if (input.expectedVersion !== undefined && kind !== 'trial' && kind !== 'suggest')
          row.version++
        if (kind !== 'encounter') row.updatedAt = at
        const result = { digest, ...(trialId ? { trialId } : {}) }
        row.requests[key] = result
        return { ...result, replayed: false }
      },
      otherId,
    )
  }
  async function revise(actor: Actor, id: string, input: ReviewCheckRevisionRequest) {
    requireManager(actor, await get(actor, id))
    await change(actor, id, 'revise', input, (row, _other, at) => {
      requireOpen(row, input.expectedRevision)
      const next = checkRevision(row.editHead, input.content, actor.user.id, at)
      row.revisions.push(next)
      row.editHead = next.revision
    })
    return detail(actor, id)
  }
  async function suggest(
    actor: Actor,
    id: string,
    input: Extract<ReviewCheckAction, { action: 'suggest' }>,
  ) {
    const row = await get(actor, id)
    requireManager(actor, row)
    requireSource(await exact(actor, row))
    const result = await change(actor, id, 'suggest', input, (current) => {
      requireOpen(current, input.expectedRevision)
    })
    if (!result.replayed) {
      const suggestion = await deps
        .suggest(row.sources[0]!, input.expectedRevision, input.requestId)
        .then((fields) => ({ fields, error: null }))
        .catch(() => ({ fields: {}, error: 'review-suggestion-failed' }))
      const at = Date.now()
      await deps.store.update(id, (current) => {
        current.suggestions.push({ ...suggestion, revision: input.expectedRevision, at })
      })
    }
    return detail(actor, id)
  }
  async function requireVisibleTarget(actor: Actor, taskId: string) {
    if (!(await deps.runs.visible(actor, taskId))) throw new ForbiddenError()
  }
  async function encounter(
    actor: Actor,
    id: string,
    input: Extract<ReviewCheckAction, { action: 'shown' | 'selected' }>,
  ) {
    await get(actor, id)
    await requireVisibleTarget(actor, input.targetTaskId)
    await change(actor, id, 'encounter', input, (row, _other, at) => {
      if (row.activeRevision !== input.revision)
        throw new ConflictError('review-revision-changed', 'Select the active revision')
      row.encounters.push({
        type: input.action,
        revision: input.revision,
        at,
        targetTaskId: input.targetTaskId,
      })
    })
    return { recorded: true }
  }
  async function deliverHandoff(actor: Actor, id: string, handoffId: string) {
    const row = await get(actor, id)
    const draft = row.handoffs.find((h) => h.id === handoffId)
    if (!draft || draft.kind !== 'memory')
      throw new NotFoundError('review-handoff-missing', 'Handoff unavailable')
    if (draft.state !== 'linked') {
      const reference = await deps
        .handoff(actor, {
          repoId: row.repoId,
          title: revisionOf(row, draft.revision).content.name,
          body: draft.body,
          candidateId: draft.id,
        })
        .catch(() => null)
      await deps.store.update(id, (record) => {
        const h = record.handoffs.find((entry) => entry.id === handoffId)!
        if (h.state === 'linked') return
        h.reference = reference
        h.state = reference ? 'linked' : 'failed'
        h.error = reference ? null : 'review-memory-handoff-failed'
      })
    }
    return detail(actor, id)
  }
  async function designTargets(actor: Actor, id: string, term: string) {
    const row = await get(actor, id)
    requireManager(actor, row)
    return deps.designTargets(actor, row.repoId, term)
  }
  async function action(actor: Actor, id: string, input: ReviewCheckAction) {
    if (input.action === 'shown' || input.action === 'selected') {
      await encounter(actor, id, input)
      return detail(actor, id)
    }
    const row = await get(actor, id)
    requireManager(actor, row)
    if (input.action === 'correct-relation') {
      const trial = trialOf(row, input.trialId)
      await requireVisibleTarget(actor, trial.target.taskId)
      if (!input.reason.trim())
        throw new ValidationError('review-replacement-reason', 'Explain the change in relationship')
      const destination = row.destination ? await trialOrigin(row) : null
      await change(
        actor,
        id,
        'action',
        input,
        (record, other, at) => {
          if (
            record.destination !== row.destination ||
            (record.destination && (!other || other.destination || other.repoId !== record.repoId))
          )
            throw new ConflictError(
              'review-check-changed',
              'Refresh the merged check before correcting',
            )
          recordTrialRelation(record, (other ?? record).sources, trialOf(record, input.trialId), {
            actor: actor.user.id,
            at,
            related: input.related,
            reason: input.reason.trim(),
          })
        },
        destination?.id,
      )
      return detail(actor, id)
    }
    if (input.action === 'resume-handoff') {
      const draft = row.handoffs.find((h) => h.id === input.handoffId)
      if (!draft) throw new NotFoundError('review-handoff-missing', 'Handoff unavailable')
      if (input.decline || input.watch) {
        if (draft.kind !== 'reconsider' || input.reference || (input.decline && input.watch))
          throw new ValidationError(
            'review-handoff-invalid',
            'Select one disposition for a reconsideration',
          )
        const design =
          input.watch &&
          (await deps.watchDestination(
            actor,
            row.repoId,
            input.watch,
            reviewHandoffRef(id, draft.revision, draft.id),
          ))
        if (input.watch && !design)
          throw new ValidationError(
            'review-watch-unavailable',
            'The saved design watch could not be verified',
          )
        await change(actor, id, 'action', input, (record) => {
          const item = record.handoffs.find((h) => h.id === draft.id)!
          if (item.state === 'linked' || item.state === 'declined')
            throw new ConflictError('review-handoff-closed', 'Refresh the handoff')
          if (design) {
            item.design = design
            item.reference = design.designId + '@' + design.revision + '/' + design.watchId
            item.state = 'linked'
          } else if (input.decline) {
            item.declinedReason = input.decline
            item.state = 'declined'
          }
        })
        return detail(actor, id)
      }
      if (draft.state === 'declined')
        throw new ConflictError('review-handoff-closed', 'Refresh the handoff')
      if (draft.kind === 'memory') {
        if (input.reference)
          throw new ValidationError(
            'review-memory-reference',
            'Memory ids come from the candidate command',
          )
        return deliverHandoff(actor, id, input.handoffId)
      }
      const reference = input.reference?.trim()
      if (!reference)
        throw new ValidationError('review-handoff-reference', 'Supply the confirmed reference')
      await change(actor, id, 'action', input, (record) => {
        const item = record.handoffs.find((h) => h.id === input.handoffId)!
        if (item.state === 'linked' && item.reference !== reference)
          throw new ConflictError(
            'review-handoff-linked',
            'This handoff is already linked. Refresh before continuing.',
          )
        item.reference = reference
        item.state = 'linked'
      })
      return detail(actor, id)
    }
    if (input.action === 'suggest') return suggest(actor, id, input)
    const prior = replay(row, requestKey(actor, input.requestId), checkDigest(['action', input]))
    if (prior && !(input.action === 'handoff' && input.kind === 'memory')) return detail(actor, id)
    if (input.action === 'confirm') {
      requireSource(await exact(actor, row))
      const method = revisionOf(row, input.expectedRevision).content.method
      if (method.kind === 'workflow') {
        const { method: choice } = await deps.runs.method(actor, method.workflow)
        if (choice.limitations.length)
          throw new ValidationError(
            'review-method-unavailable',
            'Select a compatible workflow or use a manual method',
            { limitations: choice.limitations },
          )
      }
    }
    if (input.action === 'merge') await get(actor, input.destination)
    const linked = input.action === 'link-source' ? await source(actor, input.source) : null
    if (linked?.existing && linked.existing.id !== id)
      throw new ConflictError('review-source-linked', 'Use merge to preserve the existing check', {
        current: linked.existing,
      })
    const reservation = ulid()
    const result = await change(
      actor,
      id,
      'action',
      input,
      (record, other, at) => {
        const user = actor.user.id
        if (input.action === 'handoff') {
          revisionOf(record, input.revision)
          if (input.kind === 'memory' && input.reference)
            throw new ValidationError(
              'review-memory-reference',
              'Memory ids come from the candidate command',
            )
          record.handoffs.push({
            id: reservation,
            kind: input.kind,
            body: input.body,
            revision: input.revision,
            reference: input.reference.trim() || null,
            state: input.reference.trim() ? 'linked' : 'draft',
            at,
            error: null,
          })
          return reservation
        }
        requireOpen(record, 'expectedRevision' in input ? input.expectedRevision : undefined)
        if (input.action === 'link-source') {
          if (!linked || linked.source.repoId !== record.repoId)
            throw new ValidationError(
              'review-source-repository',
              'Choose a source from the same repository',
            )
          if (!record.sources.some((s) => sourceKey(s) === sourceKey(linked.source)))
            record.sources.push(linked.source)
        } else if (input.action === 'merge') {
          if (
            !other ||
            other.id === record.id ||
            other.status !== 'open' ||
            other.repoId !== record.repoId
          )
            throw new ValidationError(
              'review-merge-destination',
              'Choose a different open check in the same repository',
            )
          transition(record, 'merged', user, at, input.reason)
          record.destination = other.id
          const present = new Set(other.sources.map(sourceKey))
          for (const origin of record.sources)
            if (!present.has(sourceKey(origin))) other.sources.push(origin)
          other.updatedAt = at
          other.version++
        } else if (input.action === 'confirm') {
          if (input.activeRevision !== record.activeRevision)
            throw new ConflictError('review-active-changed', 'The active revision changed')
          transition(record, 'trial-ready', user, at, '')
        } else if ('reason' in input) {
          const state = {
            reject: 'rejected',
            file: 'filed',
            disable: 'disabled',
            'needs-evidence': 'needs-evidence',
          } as const
          transition(record, state[input.action], user, at, input.reason)
        }
      },
      input.action === 'merge' ? input.destination : undefined,
    )
    if (input.action === 'handoff' && input.kind === 'memory') {
      return deliverHandoff(actor, id, result.trialId!)
    }
    return detail(actor, id)
  }
  async function preview(
    actor: Actor,
    id: string,
    input: ReviewTrialPreviewRequest,
  ): Promise<ReviewTrialPreview> {
    const row = await get(actor, id)
    const content = current(row, input)
    const unknown = row.trials.find(
      (t) => t.target.taskId === input.target.taskId && t.receipt.state === 'unverified',
    )
    if (unknown)
      throw new ConflictError(
        'review-trial-reconcile',
        'Check the unknown receipt before starting a new attempt',
        { trialId: unknown.id },
      )
    const { target, files } = await deps.runs.target(actor, input.target)
    const method = content.method
    const limitations = [...target.limitations]
    const executionMethod =
      method.kind === 'workflow'
        ? (await deps.runs.method(actor, method.workflow)).method
        : undefined
    if (executionMethod) {
      limitations.push(...executionMethod.limitations)
      if (!target.files.length) limitations.push('files-required')
    }
    if (method.kind === 'unassigned') limitations.push('method-required')
    if (!(await exact(actor, row))) limitations.push('source-unavailable')
    const {
      currentRelation: relation,
      reasons,
      relationHistory,
    } = trialRelations(row, row.sources)({ revision: input.revision, target })
    let prior: ReviewTrial | undefined
    let priorTrials = 0
    {
      const key = targetKey({ revision: input.revision, target })
      for (const trial of [...row.trials].reverse()) {
        if (targetKey(trial) === key && (await deps.runs.visible(actor, trial.target.taskId))) {
          priorTrials++
          if (relationHistory.length) prior ??= trial
        }
      }
    }
    return {
      target,
      priorTrials,
      ...(executionMethod ? { executionMethod } : {}),
      files,
      ...(prior ? { priorTrialId: prior.id } : {}),
      methodDigest: method.kind === 'workflow' ? method.workflow.digest : checkDigest(method),
      relation,
      reasons,
      limitations,
      revision: input.revision,
      input: content.counterexample,
      budget: input.budget,
      method,
    }
  }
  async function start(actor: Actor, id: string, input: ReviewTrialRequest) {
    const row = await get(actor, id)
    const prior = replay(row, requestKey(actor, input.requestId), checkDigest(['trial', input]))
    if (prior?.trialId) return { trialId: prior.trialId, check: await detail(actor, id) }
    const plan = await preview(actor, id, input)
    if (plan.target.digest !== input.targetDigest || plan.methodDigest !== input.methodDigest)
      throw new ConflictError('review-reselect-target', 'The target or method has changed', {
        current: plan,
      })
    if (plan.limitations.length)
      throw new ValidationError('review-trial-unavailable', 'Resolve the missing trial materials', {
        limitations: plan.limitations,
      })
    const trialId = id + '~' + ulid()
    const run =
      plan.method.kind === 'workflow'
        ? await deps.runs.planTrial(actor, input, plan.method.workflow, plan.input, trialId)
        : null
    if (run && run.target.digest !== input.targetDigest)
      throw new ConflictError('review-reselect-target', 'Candidate changed during preparation')
    const result = await change(actor, id, 'trial', input, (record, _other, at) => {
      current(record, input)
      const receipt = pendingReviewReceipt(run?.taskId ?? null)
      const requestedBy = actor.user.id
      const effective = trialRelations(record, record.sources)(plan).currentRelation
      if (
        effective !== plan.relation ||
        (input.expectedRelation && input.expectedRelation !== effective)
      )
        throw new ConflictError(
          'review-relation-changed',
          'Preview the current relationship before starting',
        )
      const declare = input.declareRelated && effective === 'independent'
      const relation = declare ? 'regression' : effective
      // A lost HTTP response or a second tab can produce a fresh request ID.
      // Reuse a matching, live logical execution until it has actually settled.
      if (run) {
        const live = record.trials.find(
          (t) =>
            t.requestedBy === requestedBy &&
            t.revision === input.revision &&
            t.methodDigest === plan.methodDigest &&
            t.target.digest === plan.target.digest &&
            !reviewReceiptSettled(t.receipt.state),
        )
        if (live) {
          if (
            live.receipt.state === 'unverified' ||
            effective !== relation ||
            live.budget.maxTotalTokens !== input.budget.maxTotalTokens ||
            live.budget.maxDurationMs !== input.budget.maxDurationMs
          )
            throw new ConflictError(
              'review-trial-reconcile',
              'Check the existing attempt before changing its settings',
              { trialId: live.id },
            )
          return live.id
        }
      }
      if (declare)
        recordTrialRelation(record, record.sources, plan, {
          actor: requestedBy,
          at,
          related: true,
          reason: '',
        })
      record.trials.push({
        id: trialId,
        revision: input.revision,
        target: plan.target,
        methodDigest: plan.methodDigest,
        budget: input.budget,
        relation,
        requestedBy,
        requestedAt: at,
        receipt,
        observation: null,
        judgments: [],
        stale: false,
        cancelRequested: false,
      })
      if (run) {
        record.intents[trialId] = {
          plan: run,
          requestedBy,
          requestedAt: at,
          receipt,
          cancelRequested: false,
        }
        record.pending = true
      }
      return trialId
    })
    return { trialId: result.trialId!, check: await detail(actor, id) }
  }
  async function trialCommand(
    actor: Actor,
    trialId: string,
    input: ReviewTrialObservation | ReviewJudgmentInput | { requestId: string },
  ) {
    const id = trialId.split('~')[0]!
    const row = await get(actor, id)
    const trial = trialOf(row, trialId)
    if (
      (trial.requestedBy !== actor.user.id && !canManage(actor, row)) ||
      !(await deps.runs.visible(actor, trial.target.taskId))
    )
      throw new ForbiddenError()
    if ('classification' in input && input.classification === 'new-finding') {
      const refs = input.evidenceRefs.filter((s) => s.startsWith('review-trial:'))
      if (
        refs.length &&
        (refs.length !== 1 ||
          !(await originalReceipts(actor, row, trial)).some(
            (r) => r.ref === refs[0] && r.candidate === input.originalCandidate,
          ))
      )
        throw new ValidationError(
          'review-reselect-target',
          'Select the original receipt and its candidate again',
        )
    }
    // Both the historical check and the final destination are locked by
    // update. If either was merged again while resolving the chain, retry.
    const destination = 'classification' in input && row.destination ? await trialOrigin(row) : null
    await change(
      actor,
      id,
      trialId,
      input,
      (record, other, at) => {
        const active = trialOf(record, trialId)
        if ('classification' in input) {
          if (
            record.destination !== row.destination ||
            (record.destination && (!other || other.destination || other.repoId !== record.repoId))
          )
            throw new ConflictError(
              'review-check-changed',
              'Refresh the merged check before judging',
            )
          judgeTrial(
            trialRelations(record, (other ?? record).sources)(active).currentRelation,
            active,
            input,
            actor.user.id,
            at,
          )
          return
        }
        if ('actual' in input) {
          observeManually(
            active,
            revisionOf(record, active.revision).content,
            input,
            actor.user.id,
            at,
          )
          return
        }
        if (reviewReceiptSettled(active.receipt.state)) return
        const intent = record.intents[trialId]
        active.cancelRequested = true
        if (intent) intent.cancelRequested = true
        else active.receipt = { ...active.receipt, state: 'canceled', finishedAt: at }
      },
      destination?.id,
    )
    return detail(actor, id)
  }
  let ticking = false
  async function tick() {
    if (ticking) return
    ticking = true
    try {
      let failure: unknown
      for (const id of await deps.store.pending()) {
        const row = await deps.store.byId(id).catch((error: unknown) => {
          failure ??= error
          return null
        })
        if (!row) continue
        for (const [trialId, intent] of Object.entries(row.intents)) {
          if (reviewReceiptSettled(intent.receipt.state)) continue
          try {
            const result = await deps.runs.reconcile(intent)
            if (checkDigest(intent.receipt) === checkDigest(result)) continue
            await deps.store.update(id, (record) => {
              const run = record.intents[trialId]!
              if (reviewReceiptSettled(run.receipt.state)) return
              const trial = trialOf(record, trialId)
              run.receipt = result
              trial.receipt = result
              record.pending = Object.values(record.intents).some(
                (i) => !reviewReceiptSettled(i.receipt.state),
              )
            })
          } catch (error) {
            failure ??= error
          }
        }
      }
      if (failure) throw failure
    } finally {
      ticking = false
    }
  }
  async function confirmed(actor: Actor, id: string, revision: number, trialId?: string) {
    const row = await get(actor, id)
    const rev = revisionOf(row, revision)
    let trial
    if (trialId) {
      const selected = trialOf(row, trialId)
      const latest = selected.judgments.at(-1)
      const origin = await trialOrigin(row)
      if (
        selected.revision !== revision ||
        !rev.events.some((e) => e.state === 'trial-ready') ||
        !latest?.confirmed ||
        latest.effective === 'unverified' ||
        selected.receipt.state !== 'completed' ||
        !(await deps.runs.visible(actor, selected.target.taskId)) ||
        (latest.effective === 'new-finding' &&
          (!origin ||
            trialRelations(row, origin.sources)(selected).currentRelation !== 'independent'))
      )
        throw new ValidationError(
          'review-trial-unavailable',
          'Select a completed trial with a confirmed judgment',
        )
      trial = {
        id: selected.id,
        digest: selected.target.digest,
        sequence: selected.judgments.length,
        classification: latest.effective,
        independentExpectation: latest.independentExpectation,
        observedFailure: latest.observedFailure,
        explanation: latest.explanation,
        evidenceRefs: latest.evidenceRefs,
      }
    }
    if (
      (!trial && (checkState(rev) !== 'trial-ready' || row.activeRevision !== revision)) ||
      !(await exact(actor, row))
    )
      throw new ValidationError('review-check-not-active', 'Select a confirmed check')
    return {
      content: rev.content,
      ...(trial ? { trial } : {}),
      source: row.sources[0]!,
      sources: row.sources,
      digest: rev.digest,
    }
  }
  return Object.freeze({
    source,
    encounter,
    designTargets,
    list,
    create,
    detail,
    revise,
    action,
    suggest,
    preview,
    start,
    trialCommand,
    tick,
    confirmed,
  })
}
export type ReviewChecks = ReturnType<typeof createReviewChecks>
