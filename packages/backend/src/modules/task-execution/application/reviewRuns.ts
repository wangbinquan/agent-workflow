import {
  pendingReviewReceipt,
  reviewReceiptSettled,
  type ReviewMethodRef,
  type ReviewRunIntent,
  type ReviewRunPlan,
  type ReviewRunReceipt,
  type ReviewSample,
  type ReviewTargetSearch,
  type ReviewTargetRef,
  type ReviewTrialPreviewRequest,
} from '@agent-workflow/shared'
import { ulid } from 'ulid'
import { ConflictError, NotFoundError, ValidationError } from '@/platform/errors/domainErrors'
import type { Actor } from './ports/actor'
import type { ReviewFileSnapshot, ReviewRunDependencies } from './ports/reviewRuns'
import { canonicalJson } from '../domain/executionIntent'
import {
  observationFromReceipt,
  reviewDigest,
  sealReceipt,
  type FrozenReviewMethod,
  type ReviewWorkflow,
} from '../domain/reviewExperiment'
import { sha256Hex } from '@/platform/contracts/hash'

const bytes = (value: string) => new TextEncoder().encode(value).byteLength
function assertPath(path: string) {
  if (
    !path ||
    path.includes('\\') ||
    path.includes('\0') ||
    path.split('/').some((s) => s === '.' || s === '..' || !s) ||
    /^[a-z]:/iu.test(path)
  )
    throw new ValidationError('review-file-path', 'Invalid repository-relative path', { path })
}

export function createReviewRuns(deps: ReviewRunDependencies) {
  async function target(actor: Actor, ref: ReviewTargetRef): Promise<ReviewFileSnapshot> {
    const { repoId, taskId } = ref
    const row = (await deps.visible(actor, taskId)) ? await deps.facts.source(taskId, repoId) : null
    if (!row)
      throw new NotFoundError(
        'review-target-not-found',
        'Select a visible production task and one of its repositories',
      )
    const paths = [...new Set(ref.paths)].sort()
    const limitations: string[] = []
    let bytesRead = 0
    const files: ReviewSample['files'] = []
    const baseline = row.baseline ?? ''
    if (!baseline) limitations.push('baseline-missing')
    const diff = async () =>
      row.workspace && baseline ? await deps.diff(row.workspace, baseline).catch(() => null) : null
    const before = await diff()
    if (before === null) limitations.push('candidate-missing')
    for (const path of paths) {
      assertPath(path)
      const file = await deps
        .read(taskId, row.mount ? row.mount + '/' + path : path)
        .catch(() => null)
      if (!file || file.oversized || file.content.includes('\0')) {
        limitations.push('file-unreadable:' + path)
        continue
      }
      bytesRead += bytes(file.content)
      if (bytesRead > 500000)
        throw new ValidationError('review-files-too-large', 'Select up to 500000 bytes of text')
      files.push({ path, digest: sha256Hex(file.content), content: file.content })
    }
    if (before !== null && before !== (await diff()))
      throw new ConflictError(
        'review-candidate-changed',
        'Candidate changed while reading. Preview again.',
      )
    const evidence = files.map(({ path, digest, content }) => ({
      path,
      digest,
      bytes: bytes(content),
    }))
    const inputDigest = reviewDigest(row.input)
    const meaningfulInput = (value: unknown): boolean => {
      if (typeof value === 'string') return !!value.trim()
      if (value && typeof value === 'object') return Object.values(value).some(meaningfulInput)
      return typeof value === 'boolean' || typeof value === 'number'
    }
    const family =
      row.root && meaningfulInput(row.input)
        ? reviewDigest([repoId, row.sourceRef ?? row.root])
        : null
    const candidate = before === null ? '' : reviewDigest([baseline, sha256Hex(before), evidence])
    const identity = {
      taskId,
      repoId,
      baseline,
      candidate,
      paths,
      files: evidence,
      inputDigest,
      family,
      ancestry: row.ancestry,
      sourceRef: row.sourceRef,
    }
    return {
      target: { ...identity, digest: reviewDigest(identity), name: row.name, limitations },
      files,
    }
  }
  async function method(actor: Actor, ref: ReviewMethodRef) {
    const result = await deps.method(actor, ref.id)
    if (result.method.revision !== ref.revision || result.method.digest !== ref.digest)
      throw new ConflictError(
        'review-method-changed',
        'Review method changed. Select the current revision.',
        { current: result.method },
      )
    return result
  }
  async function available(actor: Actor) {
    const choices = []
    for (const workflow of await deps.available(actor)) {
      if (!workflow.definition.inputs.some((i) => i.key === 'reviewSample')) continue
      try {
        choices.push((await deps.method(actor, workflow.id)).method)
      } catch {
        continue
      }
    }
    return choices
  }
  function plan(args: {
    taskId: string
    purpose: ReviewRunPlan['purpose']
    sampleId: string
    input: string
    budget: ReviewRunPlan['budget']
    snapshot: ReviewFileSnapshot
    selected: FrozenReviewMethod
  }): ReviewRunPlan {
    const { taskId, purpose, sampleId, input, budget, selected, snapshot } = args
    const { target, files } = snapshot
    const { method, workflow } = selected
    const limitations = [...target.limitations, ...method.limitations]
    if (!files.length) limitations.push('files-required')
    if (limitations.length)
      throw new ValidationError(
        'review-method-unavailable',
        'Cannot execute this immutable review',
        { limitations },
      )
    const sample: ReviewSample = {
      schemaVersion: 1,
      sampleId,
      input,
      baseline: target.baseline,
      candidate: target.candidate,
      files,
      environment: {
        methodDigest:
          purpose === 'evaluation' ? reviewDigest(['blinded', sampleId]) : method.digest,
        materialsDigest: target.digest,
        memory: 'empty',
      },
    }
    return {
      taskId,
      purpose,
      sampleId,
      method,
      target,
      budget,
      packageJson: canonicalJson({ workflow, sample }),
    }
  }
  async function reconcile(intent: ReviewRunIntent): Promise<ReviewRunReceipt> {
    const { plan, receipt, requestedBy, cancelRequested } = intent
    if (reviewReceiptSettled(receipt.state)) return receipt
    const taskId = plan.taskId
    let row = await deps.facts.existing(taskId)
    if (!row) {
      if (receipt.state !== 'queued')
        return { ...receipt, state: 'unverified', error: 'review-launch-unverified' }
      if (cancelRequested)
        return sealReceipt({ ...receipt, state: 'canceled', finishedAt: Date.now() })
      const { workflow, sample } = JSON.parse(plan.packageJson) as {
        workflow: ReviewWorkflow
        sample: ReviewSample
      }
      if (
        reviewDigest(workflow) !== plan.method.digest ||
        sample.sampleId !== plan.sampleId ||
        sample.environment.materialsDigest !== plan.target.digest ||
        sample.files.some((file) => sha256Hex(file.content) !== file.digest)
      ) {
        return sealReceipt({
          ...receipt,
          state: 'environment-missing',
          finishedAt: Date.now(),
          error: 'frozen-package-mismatch',
        })
      }
      try {
        await deps.launch(requestedBy, plan, workflow, sample)
      } catch (error) {
        row = await deps.facts.existing(taskId)
        if (!row) {
          if (error instanceof ValidationError || error instanceof NotFoundError)
            return sealReceipt({
              ...receipt,
              state: 'environment-missing',
              finishedAt: Date.now(),
              error: error.code,
            })
          return { ...receipt, state: 'unverified', error: 'review-launch-unverified' }
        }
      }
      row ??= await deps.facts.existing(taskId)
      if (!row) return { ...receipt, state: 'unverified', error: 'review-launch-unverified' }
    }
    if (row.purpose !== plan.purpose || row.owner !== requestedBy)
      return { ...receipt, state: 'unverified', error: 'review-owner-mismatch' }
    const progress = {
      ...pendingReviewReceipt(taskId),
      startedAt: row.startedAt,
      generation: row.generation,
      environmentDigest: plan.method.dimensions.environment,
    }
    if (row.status === 'interrupted')
      return { ...progress, state: 'unverified', error: 'interrupted' }
    if (!['done', 'failed', 'canceled'].includes(row.status)) {
      if (cancelRequested && receipt.state !== 'canceling') await deps.cancel(taskId)
      return { ...progress, state: cancelRequested ? 'canceling' : 'running' }
    }
    const usage = await deps.usage(taskId)
    const { output, error } =
      row.status === 'done'
        ? observationFromReceipt(row.raw, plan.sampleId)
        : { output: null, error: row.error }
    const state =
      row.status === 'done'
        ? output?.status === 'unavailable'
          ? 'environment-missing'
          : 'completed'
        : /duration|time.?out|time.?limit/iu.test(error ?? '')
          ? 'timeout'
          : /review-runtime-revision|not-found|unavailable/iu.test(error ?? '')
            ? 'environment-missing'
            : row.status === 'canceled'
              ? 'canceled'
              : 'failed'
    return sealReceipt({
      ...progress,
      ...usage,
      finishedAt: row.finishedAt,
      raw: row.raw,
      output,
      error,
      state,
    })
  }
  async function choices(actor: Actor, search: ReviewTargetSearch) {
    const results = []
    for (const row of await deps.facts.choices(search))
      if (await deps.visible(actor, row.id)) results.push(row)
    if (
      search.source === 'comment' &&
      search.taskId &&
      !results.length &&
      (await deps.visible(actor, search.taskId))
    ) {
      const row = await deps.facts.reviewCase(search.taskId)
      const repo = row && (await deps.caseRepository(row.caseId))
      if (row && repo && (!search.repoId || search.repoId === repo))
        results.push({
          id: search.taskId,
          name: row.name,
          startedAt: row.startedAt,
          sourceCaseId: row.caseId,
          repos: [{ id: repo, name: repo }],
        })
    }
    return results
  }
  /** The case behind a comment, when the task it was made in reviewed a case's document. */
  async function commentOrigin(actor: Actor, taskId: string, repoId: string) {
    const options = await choices(actor, { source: 'comment', taskId, repoId })
    return options.find((option) => option.sourceCaseId)
  }
  /** One trial of a check: a task of its own that runs the check's example over the target as it is now. */
  async function planTrial(
    actor: Actor,
    request: ReviewTrialPreviewRequest,
    ref: ReviewMethodRef,
    example: string,
    trialId: string,
  ): Promise<ReviewRunPlan> {
    const snapshot = await target(actor, request.target)
    const selected = await method(actor, ref)
    return plan({
      taskId: ulid(),
      purpose: 'check-trial',
      sampleId: trialId,
      input: example,
      budget: request.budget,
      snapshot,
      selected,
    })
  }
  return Object.freeze({
    choices,
    commentOrigin,
    target,
    method,
    available,
    plan,
    planTrial,
    reconcile,
    production: deps.facts.production,
    visible: deps.visible,
  })
}
