// RFC-715 (RFC-294 W9-E, first batch) — the restore use cases. One durable operation per restore, driven through
// the journal: accepted → staged → replaced → verified. A cold restore drives it in the CLI process (daemon stopped,
// lock held); a staged one is driven by the boot step before the database is prepared. Every phase is resumable
// from the journal; a failure is recorded without changing the phase; nothing is reported as success, nor served,
// before verification.
import { DomainError } from '@/platform/errors/domainErrors'
import {
  canCancelRestore,
  decideBootRestoreAction,
  decideRestoreAdmission,
  latestVerifiedDuplicate,
  newRestoreOperation,
  RESTORE_PROVIDER_TRAITS,
  openRestoreView,
  restoreBoundStateServable,
  restoreGuidance,
  restoreOperationIdentity,
  restoreRollbackEligibility,
  type OpenPhysicalOperation,
  type RestoreOperation,
  type RestoreOperationOwner,
  type RestoreRollbackEligibility,
} from '../domain/restoreOperation'
import { recoveryOperationOpenError } from './physicalOperations'
import type {
  PhysicalOperationsView,
  RestoreArtifactFacts,
  RestoreGenerationAdapter,
  RestoreOperationJournal,
  RestoreRequest,
  RestoreStageInput,
  RestoreTestCheckpoint,
} from './ports/restoreOperations'

export interface RestoreOperationsDependencies {
  readonly journal: RestoreOperationJournal
  /** The provider mechanism of this installation (resolved lazily: a dry run never opens it). */
  adapter(): RestoreGenerationAdapter
  /** Provider moves and epoch switches (restore operations are read from the journal). */
  readonly physical: PhysicalOperationsView
  /** Settles an activated epoch switch past its rollback window, or refuses (RFC-395). */
  settleEpochSwitch(): Promise<void>
  digestOf(path: string): Promise<RestoreArtifactFacts>
  /**
   * RFC-716: the door's archive check (gunzip, digest against the receipt beside it) — refuses a damaged archive with
   * `restore-artifact-damaged` before it can become an operation; skipped with `skipIntegrityCheck` (CLI only).
   */
  checkArtifact?(path: string): Promise<void>
  owner(): RestoreOperationOwner
  readonly checkpoint: RestoreTestCheckpoint
  now(): number
  readonly log: {
    info(message: string, fields?: Record<string, unknown>): void
    warn(message: string, fields?: Record<string, unknown>): void
    error(message: string, fields?: Record<string, unknown>): void
  }
}

export type RestoreRequestOutcome =
  | {
      readonly kind: 'accepted'
      readonly operation: RestoreOperation
      readonly direction: 'same' | 'forward' | 'downgrade'
    }
  | { readonly kind: 'completed'; readonly operation: RestoreOperation }
  /** The same backup on the same generation was already verified: its recorded result, nothing done again. */
  | { readonly kind: 'duplicate'; readonly operation: RestoreOperation }

export interface RestoreOperationsApplication {
  request(input: RestoreRequest): Promise<RestoreRequestOutcome>
  /** The verified operation a request for this archive would return unchanged (null: it would do work). */
  duplicateOf(artifactPath: string): Promise<RestoreOperation | null>
  /** The operation id a request for this archive would drive (its own in-flight one after a pointer switch). */
  operationIdFor(artifactPath: string): Promise<string>
  /** Boot step (lock held, before the database is prepared). */
  applyDue(): Promise<'none' | 'applied' | 'cleaned' | 'canceled' | 'deferred'>
  resume(operationId: string): Promise<RestoreOperation>
  cancel(): Promise<{ readonly cleared: boolean; readonly operation: RestoreOperation | null }>
  rollback(operationId: string): Promise<RestoreOperation>
  status(): Promise<RestoreStatus>
}

export interface RestoreStatus {
  /** The open operation, or the most recent one. */
  readonly operation: RestoreOperation | null
  readonly rollback: RestoreRollbackEligibility | null
}

export function restoreIncompleteError(operation: RestoreOperation, cause?: unknown): DomainError {
  const p = operation.payload
  const reason = cause instanceof Error ? cause.message : cause === undefined ? null : String(cause)
  return new DomainError(
    'restore-operation-incomplete',
    // The callers (CLI, HTTP, boot) say "restore failed" themselves (implementation gate: the CLI printed it twice).
    `${reason === null ? '' : `${reason}\n`}${restoreGuidance(operation)}`,
    'conflict',
    {
      operationId: p.operationId,
      phase: p.phase,
      status: p.status,
      failure: p.failure,
    },
  )
}

const failureCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && code.length > 0) return code.slice(0, 160)
  return error instanceof Error && error.name !== 'Error' ? error.name : 'restore-step-failed'
}

export function createRestoreOperationsApplication(
  deps: RestoreOperationsDependencies,
): RestoreOperationsApplication {
  const openRestores = () =>
    deps.journal.list().filter((operation) => operation.payload.status === 'open')

  const openOperations = async (): Promise<OpenPhysicalOperation[]> => [
    ...openRestores().map(openRestoreView),
    ...(await deps.physical.open()),
  ]

  const stageInput = (operation: RestoreOperation): RestoreStageInput => ({
    operation,
    artifactPath: deps.journal.artifactPath(operation.payload.operationId),
    workDirectory: deps.journal.workDirectory(operation.payload.operationId),
  })

  /** Drive an open operation from its journaled phase to `verified` (and its cleanup). */
  const drive = async (start: RestoreOperation): Promise<RestoreOperation> => {
    const adapter = deps.adapter()
    let operation = deps.journal.revise(start, { kind: 'claim', owner: deps.owner() }, deps.now())
    let step = 'stage'
    try {
      if (operation.payload.phase === 'accepted') {
        step = 'stage'
        const staged = await adapter.stage(stageInput(operation))
        operation = deps.journal.revise(operation, { kind: 'staged', staged }, deps.now())
        await deps.checkpoint('restore-staged')
      }
      if (operation.payload.phase === 'staged') {
        // A pointer replacement must not race an epoch switch completion (RFC-395 settle, as before).
        await deps.settleEpochSwitch()
        for (const replaceStep of adapter.replaceSteps) {
          if (operation.payload.steps.includes(replaceStep)) continue
          step = `replace:${replaceStep}`
          await adapter.replaceStep(replaceStep, stageInput(operation))
          operation = deps.journal.revise(
            operation,
            { kind: 'step', step: replaceStep },
            deps.now(),
          )
          await deps.checkpoint(`restore-after-${replaceStep}`)
        }
        operation = deps.journal.revise(operation, { kind: 'replaced' }, deps.now())
        await deps.checkpoint('restore-replaced')
      }
      if (operation.payload.phase === 'replaced') {
        step = 'verify'
        const verified = await adapter.verify(stageInput(operation))
        operation = deps.journal.revise(
          operation,
          { kind: 'verified', result: verified },
          deps.now(),
        )
        await deps.checkpoint('restore-verified')
      }
      if (operation.payload.status === 'verified' && operation.payload.result?.cleaned === false) {
        step = 'cleanup'
        await adapter.cleanup(stageInput(operation))
        operation = deps.journal.revise(operation, { kind: 'cleaned' }, deps.now())
      }
      deps.log.info('restore operation verified', {
        operationId: operation.payload.operationId,
        generationId: operation.payload.generationId,
        previous: operation.payload.boundGenerationId,
      })
      return operation
    } catch (error) {
      const current = deps.journal.read(operation.payload.operationId) ?? operation
      // Cleanup after verification is not a restore failure: the next drive or boot finishes it.
      if (current.payload.status !== 'open') throw error
      const failed = deps.journal.revise(
        current,
        {
          kind: 'failed',
          failure: {
            step,
            code: failureCode(error),
            message: (error instanceof Error ? error.message : String(error)).slice(0, 4000),
          },
        },
        deps.now(),
      )
      deps.log.error('restore operation failed', {
        operationId: failed.payload.operationId,
        phase: failed.payload.phase,
        step,
        error: failed.payload.failure?.message,
      })
      throw restoreIncompleteError(failed, error)
    }
  }

  /**
   * The same backup requested again right after it was verified — the live generation is the one it installed and no
   * business write happened since (the same first-write rule as the rollback window) — is a duplicate: its recorded
   * result, nothing done again (research M10, M18). After live writes it is a deliberate new restore.
   */
  const duplicateFor = async (
    artifactDigest: string,
    liveGenerationId: string | null,
  ): Promise<RestoreOperation | null> => {
    const latest = latestVerifiedDuplicate({
      operations: deps.journal.list(),
      artifactDigest,
      liveGenerationId,
    })
    if (latest === null) return null
    return (await deps.adapter().firstLiveWriteAt(latest)) === null ? latest : null
  }

  const requireOperation = (operationId: string): RestoreOperation => {
    const operation = deps.journal.read(operationId)
    if (operation === null)
      throw new DomainError(
        'restore-operation-not-found',
        `restore operation not found: ${operationId}`,
        'not-found',
        { operationId },
      )
    return operation
  }

  const rollbackEligibility = async (operation: RestoreOperation) => {
    // The newest restore that is open or verified: a later one bound to this operation's generation (open or done)
    // owns that generation now, so rolling this one back would delete the later one's previous state.
    const newest = deps.journal
      .list()
      .filter(
        (candidate) =>
          candidate.payload.status === 'verified' || candidate.payload.status === 'open',
      )
      .at(-1)
    return restoreRollbackEligibility({
      operation,
      // A provider that never rolls back answers without opening its database (implementation gate).
      firstLiveWriteAt:
        operation.payload.status === 'verified' &&
        RESTORE_PROVIDER_TRAITS[operation.payload.provider].rollback
          ? await deps.adapter().firstLiveWriteAt(operation)
          : null,
      superseded:
        newest !== undefined && newest.payload.operationId !== operation.payload.operationId,
    })
  }

  const application: RestoreOperationsApplication = {
    async duplicateOf(artifactPath) {
      if (!deps.journal.list().some((operation) => operation.payload.status === 'verified'))
        return null
      const facts = await deps.digestOf(artifactPath)
      return await duplicateFor(facts.digest, deps.adapter().binding().generationId)
    },

    async operationIdFor(artifactPath) {
      const facts = await deps.digestOf(artifactPath)
      const live = deps.adapter().binding().generationId
      return (
        openRestores().find(
          (operation) =>
            operation.payload.artifactDigest === facts.digest &&
            operation.payload.generationId === live,
        )?.payload.operationId ??
        restoreOperationIdentity({ artifactDigest: facts.digest, boundGenerationId: live })
          .operationId
      )
    },

    async request(input: RestoreRequest): Promise<RestoreRequestOutcome> {
      await deps.settleEpochSwitch()
      if (!input.options.skipIntegrityCheck) await deps.checkArtifact?.(input.artifactPath)
      const adapter = deps.adapter()
      const facts = await deps.digestOf(input.artifactPath)
      const binding = adapter.binding()
      const identity = restoreOperationIdentity({
        artifactDigest: facts.digest,
        boundGenerationId: binding.generationId,
      })
      const duplicate = await duplicateFor(facts.digest, binding.generationId)
      if (duplicate !== null)
        return {
          kind: 'duplicate',
          // A cold request holds the daemon lock: it also finishes a cleanup a kill interrupted.
          operation:
            input.mode === 'cold' && duplicate.payload.result?.cleaned === false
              ? await drive(duplicate)
              : duplicate,
        }
      // A retry of an interrupted restore whose pointer switch already happened sees its own new generation live:
      // the open operation of the same archive is still this request (bound to the previous generation).
      const inFlight = openRestores().find(
        (operation) =>
          operation.payload.artifactDigest === facts.digest &&
          operation.payload.generationId === binding.generationId,
      )
      const admission = decideRestoreAdmission({
        operationId: inFlight?.payload.operationId ?? identity.operationId,
        existing: inFlight ?? deps.journal.read(identity.operationId),
        open: await openOperations(),
      })
      switch (admission.kind) {
        case 'conflict':
          throw recoveryOperationOpenError(admission.open)
        case 'result':
          return { kind: 'duplicate', operation: admission.operation }
        case 'resume':
          if (input.mode === 'staged')
            return {
              kind: 'accepted',
              operation: admission.operation,
              direction: admission.operation.payload.staged?.direction ?? 'same',
            }
          return { kind: 'completed', operation: await drive(admission.operation) }
        case 'reaccept':
          deps.journal.archive(admission.previous)
          break
        case 'accept':
          break
      }
      // Door-front validation: a bad archive never becomes an operation (RFC-213 P1-1).
      const { direction } = await adapter.validate({
        artifactPath: input.artifactPath,
        operationId: identity.operationId,
        mode: input.mode,
        options: input.options,
      })
      const created = newRestoreOperation({
        mode: input.mode,
        provider: adapter.provider,
        artifactDigest: facts.digest,
        artifactBytes: facts.bytes,
        boundGenerationId: binding.generationId,
        boundPointerDigest: binding.pointerDigest,
        options: input.options,
        owner: deps.owner(),
        now: deps.now(),
        // RFC-723: recorded once, here — the resume, duplicate and race paths above and below keep the journal's own.
        ...(input.request === undefined ? {} : { request: input.request }),
      })
      const accepted = await deps.journal.accept(created, input.artifactPath)
      if (accepted === null) {
        // Another request accepted the same identity between our read and our rename.
        const existing = requireOperation(identity.operationId)
        if (existing.payload.status === 'verified')
          return { kind: 'duplicate', operation: existing }
        if (input.mode === 'staged' || existing.payload.status !== 'open')
          return { kind: 'accepted', operation: existing, direction }
        return { kind: 'completed', operation: await drive(existing) }
      }
      await deps.checkpoint('restore-accepted')
      if (input.mode === 'staged') {
        deps.log.info('restore staged', { operationId: accepted.payload.operationId })
        return { kind: 'accepted', operation: accepted, direction }
      }
      return { kind: 'completed', operation: await drive(accepted) }
    },

    async applyDue() {
      // Fast path: an installation that never restored (or whose restores are all clean) is not touched.
      if (!deps.journal.hasAny()) return 'none'
      const swept = deps.journal.sweepTemporary()
      if (swept > 0) deps.log.warn('removed interrupted restore acceptances', { count: swept })
      const adapter = deps.adapter()
      const binding = adapter.binding()
      const { adopted, setAside } = await deps.journal.adoptLegacyPending({
        binding,
        provider: adapter.provider,
        digestOf: deps.digestOf,
        now: deps.now(),
        owner: deps.owner(),
      })
      for (const operation of adopted)
        deps.log.warn('adopted a legacy staged restore', {
          operationId: operation.payload.operationId,
          status: operation.payload.status,
        })
      for (const marker of setAside)
        deps.log.warn('a legacy staged restore was not applied', {
          marker: marker.marker,
          reason: marker.reason,
          movedTo: marker.movedTo,
        })
      const all = deps.journal.list()
      const open = all.filter((operation) => operation.payload.status === 'open')
      if (open.length > 1)
        throw new DomainError(
          'restore-operation-incomplete',
          `more than one restore operation is open (${open.map((o) => o.payload.operationId).join(', ')}); ` +
            'cancel or roll back all but one with agent-workflow restore status',
          'conflict',
        )
      const action = decideBootRestoreAction({
        open,
        unclean: all.filter(
          (operation) =>
            operation.payload.status === 'verified' && operation.payload.result?.cleaned === false,
        ),
        liveGenerationId: binding.generationId,
        retryFailed: true,
      })
      switch (action.kind) {
        case 'serve':
          return 'none'
        case 'cleanup':
          await adapter.cleanup(stageInput(action.operation))
          deps.journal.revise(action.operation, { kind: 'cleaned' }, deps.now())
          return 'cleaned'
        case 'cancel-stale': {
          const canceled = deps.journal.revise(
            action.operation,
            { kind: 'canceled', reason: 'stale-binding' },
            deps.now(),
          )
          deps.journal.removeWorkFiles(canceled.payload.operationId, [])
          deps.log.warn(
            'staged restore not applied: the live generation changed after it was staged',
            {
              operationId: canceled.payload.operationId,
              bound: canceled.payload.boundGenerationId,
              live: binding.generationId,
            },
          )
          return 'canceled'
        }
        case 'refuse':
          throw restoreIncompleteError(action.operation)
        case 'drive':
          deps.log.warn('driving restore operation before the database is prepared', {
            operationId: action.operation.payload.operationId,
            mode: action.operation.payload.mode,
            phase: action.operation.payload.phase,
          })
          try {
            await drive(action.operation)
            return 'applied'
          } catch (error) {
            const current =
              deps.journal.read(action.operation.payload.operationId) ?? action.operation
            if (current.payload.status === 'open' && restoreBoundStateServable(current.payload)) {
              // Nothing was replaced: the bound generation is intact, so the boot serves it (RFC-213 P1-1
              // anti-brick); the failed operation stays open and visible until it is resumed or canceled.
              deps.log.error(
                'restore not applied (nothing replaced); serving the current generation',
                {
                  operationId: current.payload.operationId,
                  error: error instanceof Error ? error.message : String(error),
                },
              )
              return 'deferred'
            }
            throw error
          }
      }
    },

    async resume(operationId) {
      const operation = requireOperation(operationId)
      if (operation.payload.status === 'verified' && operation.payload.result?.cleaned !== false)
        return operation
      if (operation.payload.status !== 'open' && operation.payload.status !== 'verified')
        throw restoreIncompleteError(operation)
      const conflict = (await deps.physical.open())[0]
      if (conflict !== undefined) throw recoveryOperationOpenError(conflict)
      return await drive(operation)
    },

    async cancel() {
      const operation = openRestores()[0] ?? null
      if (operation === null || !canCancelRestore(operation)) return { cleared: false, operation }
      const canceled = deps.journal.revise(
        operation,
        { kind: 'canceled', reason: 'requested' },
        deps.now(),
      )
      deps.journal.removeWorkFiles(canceled.payload.operationId, [])
      deps.log.info('restore operation canceled', { operationId: canceled.payload.operationId })
      return { cleared: true, operation: canceled }
    },

    async rollback(operationId) {
      const operation = requireOperation(operationId)
      const eligibility = await rollbackEligibility(operation)
      if (!eligibility.eligible)
        throw new DomainError(
          'restore-rollback-not-eligible',
          `restore operation ${operationId} cannot be rolled back (${eligibility.reason})`,
          'conflict',
          { operationId, reason: eligibility.reason },
        )
      const { worktreesParked } = await deps.adapter().rollback(stageInput(operation))
      const rolledBack = deps.journal.revise(
        operation,
        { kind: 'rolled-back', worktreesParked },
        deps.now(),
      )
      deps.journal.removeWorkFiles(rolledBack.payload.operationId, [])
      deps.log.warn('restore operation rolled back', { operationId, worktreesParked })
      return rolledBack
    },

    async status() {
      const all = deps.journal.list()
      const operation =
        all.find((candidate) => candidate.payload.status === 'open') ??
        [...all]
          .sort(
            (a, b) =>
              (a.payload.times.endedAt ?? a.payload.times.acceptedAt) -
              (b.payload.times.endedAt ?? b.payload.times.acceptedAt),
          )
          .at(-1) ??
        null
      return {
        operation,
        rollback: operation === null ? null : await rollbackEligibility(operation),
      }
    },
  }
  return Object.freeze(application)
}
