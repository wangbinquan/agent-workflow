// RFC-715 (RFC-294 W9-E, first batch) — one durable restore operation.
//
// A standalone restore (cold `restore <tarball> --yes`, staged `restore --stage` / `POST /api/restore`, SQLite and
// PostgreSQL) is one operation with a deterministic id and a phase journal:
//
//   accepted → staged → replaced → verified
//
// A failure never changes the phase: it is recorded beside it and the operation stays open (resumable). Terminal
// states: `verified` (success), `canceled` (only before anything was staged), `rolled-back` (SQLite only). This file
// holds the shapes, the legal transitions, the identities and the pure decisions (admission, boot, cancel, rollback).
// No I/O.

import { z } from 'zod'
import { sha256Hex } from '@/platform/contracts/hash'
import { canonicalSchemaJson, digestSchemaContract } from '@/platform/persistence/schemaContract'
import type { DatabaseProvider } from '@/platform/persistence/databaseProviders'
import { OperationRequestContextSchema, type OperationRequestContext } from './operationRequest'

export const RESTORE_OPERATION_PHASES = ['accepted', 'staged', 'replaced', 'verified'] as const
export type RestoreOperationPhase = (typeof RESTORE_OPERATION_PHASES)[number]
export type RestoreOperationMode = 'cold' | 'staged'
export type RestoreProvider = DatabaseProvider

/**
 * What a provider's restore mechanism can do, by table (no provider-name branches in the decisions). SQLite installs
 * the new generation beside the live one and keeps the previous directory, so it can roll back and the bound state is
 * served while nothing is replaced; PostgreSQL restores into the configured (emptied) database, which is no longer the
 * bound generation once staging starts and cannot be rolled back.
 */
export const RESTORE_PROVIDER_TRAITS = {
  sqlite: { rollback: true, boundStateKeptWhileStaging: true },
  postgresql: { rollback: false, boundStateKeptWhileStaging: false },
} as const satisfies Record<
  RestoreProvider,
  { readonly rollback: boolean; readonly boundStateKeptWhileStaging: boolean }
>

const DigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const OperationIdSchema = z.string().regex(/^dbm_restore_[a-f0-9]{32}$/)
const GenerationIdSchema = z.string().regex(/^dbg_[A-Za-z0-9_-]{8,128}$/)
const At = z.number().int().nonnegative()

/** The replacement sub-steps, each journaled before the next one starts (resumable, idempotent). */
export const RESTORE_REPLACE_STEPS = [
  'generation-activated',
  'config-swapped',
  'skills-swapped',
  'pointer-retained',
  'pointer-written',
] as const
export type RestoreReplaceStep = (typeof RESTORE_REPLACE_STEPS)[number]

export const RestoreOperationFailureSchema = z
  .object({
    phase: z.enum(RESTORE_OPERATION_PHASES),
    /** The step that failed (`stage`, `replace:<step>`, `verify`, `cleanup`, `apply`). */
    step: z.string().min(1).max(64),
    code: z.string().min(1).max(160),
    message: z.string().max(4000),
    at: At,
  })
  .strict()
export type RestoreOperationFailure = z.infer<typeof RestoreOperationFailureSchema>

export const RestoreOperationOwnerSchema = z
  .object({
    pid: z.number().int().positive(),
    host: z.string().max(255),
    nonce: z.string().max(64),
    at: At,
  })
  .strict()
export type RestoreOperationOwner = z.infer<typeof RestoreOperationOwnerSchema>

const DirectionSchema = z.enum(['same', 'forward', 'downgrade'])

/** RFC-717: a captured worktree a restore's verification skipped (the backup receipt's shape and bounds). */
const RestoreWorktreeSkipSchema = z
  .object({ taskId: z.string().min(1).max(200), reason: z.string().max(500) })
  .strict()

export const RestoreOperationPayloadSchema = z
  .object({
    version: z.literal(1),
    operationId: OperationIdSchema,
    mode: z.enum(['cold', 'staged']),
    provider: z.enum(['sqlite', 'postgresql']),
    /** sha256 of the backup archive bytes. */
    artifactDigest: DigestSchema,
    artifactBytes: z.number().int().nonnegative(),
    /** The pointer generation live at acceptance (null: a home without a pointer). */
    boundGenerationId: GenerationIdSchema.nullable(),
    /** sha256 of the pointer bytes live at acceptance (null: no pointer). */
    boundPointerDigest: DigestSchema.nullable(),
    /** The generation this operation installs (`dbg_restore_<h>`), never the live one. */
    generationId: GenerationIdSchema,
    options: z
      .object({
        noSafetyBackup: z.boolean(),
        noMigrate: z.boolean(),
        skipIntegrityCheck: z.boolean(),
      })
      .strict(),
    phase: z.enum(RESTORE_OPERATION_PHASES),
    status: z.enum(['open', 'verified', 'canceled', 'rolled-back']),
    revision: z.number().int().nonnegative(),
    owner: RestoreOperationOwnerSchema.nullable(),
    steps: z.array(z.enum(RESTORE_REPLACE_STEPS)),
    times: z
      .object({
        acceptedAt: At,
        /**
         * When a drive of the accepted operation began to write outside its work directory (implementation gate S3): a
         * PostgreSQL target holds this operation's copy from then on, so the operation can no longer be canceled. Older
         * journals omit it.
         */
        stagingStartedAt: At.nullable().default(null),
        stagedAt: At.nullable(),
        replacedAt: At.nullable(),
        verifiedAt: At.nullable(),
        endedAt: At.nullable(),
      })
      .strict(),
    staged: z
      .object({
        direction: DirectionSchema,
        migrated: z.boolean(),
        safetyBackupPath: z.string().nullable(),
        filesystemSafetyBackupPath: z.string().nullable(),
        restoredConfig: z.boolean(),
        restoredSkills: z.boolean(),
        includesWorktrees: z.boolean(),
        /** The backup's own live generation (now retired lineage inside the restored metadata). */
        sourceGenerationId: z.string().max(160).nullable(),
        /** Row count of every application table of the staged generation (the verification receipt). */
        tableRows: z.record(z.string(), z.number().int().nonnegative()),
      })
      .strict()
      .nullable(),
    failure: RestoreOperationFailureSchema.nullable(),
    /** Why a canceled operation ended (`requested`, `stale-binding`). */
    endReason: z.enum(['requested', 'stale-binding', 'rollback']).nullable(),
    result: z
      .object({
        normalized: z.record(z.string(), z.number().int()),
        worktreesReconstructed: z.number().int().nonnegative(),
        /**
         * RFC-717: the captured worktrees verification did not rebuild, with the reason (written only when there is one —
         * an operation without skips keeps RFC-715's bytes; older journals omit it).
         */
        worktreesSkipped: z.array(RestoreWorktreeSkipSchema).optional(),
        cleaned: z.boolean(),
      })
      .strict()
      .nullable(),
    /**
     * RFC-717: the worktrees a rollback parked under `restore-operations/<op>/rolled-back-worktrees/` (the ones this
     * operation reconstructed; written only when there is one, older journals omit it).
     */
    worktreesParked: z.array(z.string().min(1).max(200)).optional(),
    /**
     * RFC-723: the request that accepted the operation (HTTP with its request id, or the CLI), recorded once at
     * acceptance — a resume of the same operation never rewrites it. Written only when the acceptance knew it (an
     * adopted pre-RFC-715 marker does not); older journals omit it.
     */
    request: OperationRequestContextSchema.optional(),
  })
  .strict()
export type RestoreOperationPayload = z.infer<typeof RestoreOperationPayloadSchema>
const DocumentSchema = z
  .object({ payload: RestoreOperationPayloadSchema, digest: DigestSchema })
  .strict()
export type RestoreOperation = z.infer<typeof DocumentSchema>

export class RestoreOperationError extends Error {
  constructor(
    readonly code:
      | 'restore-operation-corrupt'
      | 'restore-operation-illegal-transition'
      | 'restore-operation-stale-revision',
    message: string,
  ) {
    super(message)
    this.name = 'RestoreOperationError'
  }
}

export function sealRestoreOperation(payload: RestoreOperationPayload): RestoreOperation {
  const parsed = RestoreOperationPayloadSchema.parse(payload)
  return Object.freeze({ payload: parsed, digest: digestSchemaContract(parsed) })
}

export function parseRestoreOperation(text: string): RestoreOperation {
  let document: RestoreOperation
  try {
    document = DocumentSchema.parse(JSON.parse(text) as unknown)
  } catch (error) {
    throw new RestoreOperationError(
      'restore-operation-corrupt',
      `restore operation journal is unreadable: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (digestSchemaContract(document.payload) !== document.digest)
    throw new RestoreOperationError(
      'restore-operation-corrupt',
      'restore operation digest mismatch',
    )
  return document
}

export const serializeRestoreOperation = (operation: RestoreOperation): string =>
  canonicalSchemaJson(operation)

/**
 * Identity. `h` = the first 32 hex digits of sha256(`<artifactDigest>:<bound generation id | none>`). The same
 * backup requested against the same live generation is the same operation (a retry resumes it, a duplicate returns
 * its result); after a verified restore the live generation is the new one, so a deliberate second restore is a new
 * operation. A home with no pointer binds the constant `none`, never a per-process placeholder generation.
 */
export function restoreOperationIdentity(input: {
  readonly artifactDigest: string
  readonly boundGenerationId: string | null
}): { readonly operationId: string; readonly generationId: string } {
  const h = sha256Hex(`${input.artifactDigest}:${input.boundGenerationId ?? 'none'}`).slice(0, 32)
  return Object.freeze({ operationId: `dbm_restore_${h}`, generationId: `dbg_restore_${h}` })
}

export function isRestoreOperationId(value: string): boolean {
  return OperationIdSchema.safeParse(value).success
}

const phaseIndex = (phase: RestoreOperationPhase) => RESTORE_OPERATION_PHASES.indexOf(phase)

/** Whether the live state may already differ from the bound generation (any replacement step done). */
export function restoreReplacementStarted(payload: RestoreOperationPayload): boolean {
  return phaseIndex(payload.phase) >= phaseIndex('replaced') || payload.steps.length > 0
}

export function newRestoreOperation(input: {
  readonly mode: RestoreOperationMode
  readonly provider: RestoreProvider
  readonly artifactDigest: string
  readonly artifactBytes: number
  readonly boundGenerationId: string | null
  readonly boundPointerDigest: string | null
  readonly options: RestoreOperationPayload['options']
  readonly owner: RestoreOperationOwner
  readonly now: number
  /** RFC-723: the accepting request (omitted when unknown). */
  readonly request?: OperationRequestContext
}): RestoreOperation {
  const identity = restoreOperationIdentity(input)
  return sealRestoreOperation({
    version: 1,
    operationId: identity.operationId,
    mode: input.mode,
    provider: input.provider,
    artifactDigest: input.artifactDigest,
    artifactBytes: input.artifactBytes,
    boundGenerationId: input.boundGenerationId,
    boundPointerDigest: input.boundPointerDigest,
    generationId: identity.generationId,
    options: { ...input.options },
    phase: 'accepted',
    status: 'open',
    revision: 0,
    owner: input.owner,
    steps: [],
    times: {
      acceptedAt: input.now,
      stagingStartedAt: null,
      stagedAt: null,
      replacedAt: null,
      verifiedAt: null,
      endedAt: null,
    },
    staged: null,
    failure: null,
    endReason: null,
    result: null,
    ...(input.request === undefined
      ? {}
      : { request: { origin: input.request.origin, requestId: input.request.requestId } }),
  })
}

export type RestoreOperationEvent =
  | { readonly kind: 'claim'; readonly owner: RestoreOperationOwner }
  /** The drive is about to write outside its work directory: everything that can refuse the backup was asked before. */
  | { readonly kind: 'staging' }
  | { readonly kind: 'staged'; readonly staged: NonNullable<RestoreOperationPayload['staged']> }
  | { readonly kind: 'step'; readonly step: RestoreReplaceStep }
  | { readonly kind: 'replaced' }
  | {
      readonly kind: 'verified'
      readonly result: Omit<
        NonNullable<RestoreOperationPayload['result']>,
        'cleaned' | 'worktreesSkipped'
      > & {
        readonly worktreesSkipped?: readonly { readonly taskId: string; readonly reason: string }[]
      }
    }
  | { readonly kind: 'cleaned' }
  | { readonly kind: 'failed'; readonly failure: Omit<RestoreOperationFailure, 'phase' | 'at'> }
  | { readonly kind: 'canceled'; readonly reason: 'requested' | 'stale-binding' }
  /** RFC-717: with the worktrees the rollback parked (recorded only when there is one). */
  | { readonly kind: 'rolled-back'; readonly worktreesParked?: readonly string[] }

/** The single transition function: every journal rewrite is `revise(current, event)`. */
export function reviseRestoreOperation(
  current: RestoreOperation,
  event: RestoreOperationEvent,
  now: number,
): RestoreOperation {
  const p = current.payload
  const illegal: (why: string) => never = (why) => {
    throw new RestoreOperationError(
      'restore-operation-illegal-transition',
      `${p.operationId}: ${event.kind} is not legal in ${p.status}/${p.phase} (${why})`,
    )
  }
  const open = p.status === 'open'
  let next: RestoreOperationPayload
  switch (event.kind) {
    case 'claim':
      if (!open && !(p.status === 'verified' && p.result?.cleaned === false)) illegal('ended')
      next = { ...p, owner: event.owner }
      break
    case 'staging':
      if (!open || p.phase !== 'accepted') illegal('stage only after acceptance')
      next = { ...p, times: { ...p.times, stagingStartedAt: p.times.stagingStartedAt ?? now } }
      break
    case 'staged':
      if (!open || p.phase !== 'accepted') illegal('stage only after acceptance')
      next = {
        ...p,
        phase: 'staged',
        staged: event.staged,
        failure: null,
        times: { ...p.times, stagedAt: now },
      }
      break
    case 'step':
      if (!open || p.phase !== 'staged') illegal('replacement steps only while staged')
      next = p.steps.includes(event.step)
        ? p
        : { ...p, steps: [...p.steps, event.step], failure: null }
      break
    case 'replaced':
      if (!open || p.phase !== 'staged' || !p.steps.includes('pointer-written'))
        illegal('replaced only after the pointer is written')
      next = { ...p, phase: 'replaced', failure: null, times: { ...p.times, replacedAt: now } }
      break
    case 'verified': {
      if (!open || p.phase !== 'replaced') illegal('verified only after replacement')
      const { worktreesSkipped, ...result } = event.result
      next = {
        ...p,
        phase: 'verified',
        status: 'verified',
        failure: null,
        result: {
          ...result,
          // RFC-717: recorded only when a worktree was skipped (bounded like the backup receipt's skip list).
          ...(worktreesSkipped !== undefined && worktreesSkipped.length > 0
            ? {
                worktreesSkipped: worktreesSkipped.map((skip) => ({
                  taskId: skip.taskId.slice(0, 200) || '(none)',
                  reason: skip.reason.slice(0, 500),
                })),
              }
            : {}),
          cleaned: false,
        },
        times: { ...p.times, verifiedAt: now, endedAt: now },
      }
      break
    }
    case 'cleaned':
      if (p.status !== 'verified' || p.result === null) illegal('cleanup only after verification')
      next = { ...p, result: { ...p.result, cleaned: true } }
      break
    case 'failed':
      if (!open) illegal('ended')
      next = { ...p, failure: { ...event.failure, phase: p.phase, at: now } }
      break
    case 'canceled':
      if (!open || p.phase !== 'accepted') illegal('cancel only before staging')
      next = {
        ...p,
        status: 'canceled',
        endReason: event.reason,
        times: { ...p.times, endedAt: now },
      }
      break
    case 'rolled-back': {
      if (!RESTORE_PROVIDER_TRAITS[p.provider].rollback) illegal('rollback is SQLite-only')
      const parked = (event.worktreesParked ?? [])
        .filter((name) => name.length > 0)
        .map((name) => name.slice(0, 200))
      if (!(open && p.phase !== 'accepted') && p.status !== 'verified')
        illegal('nothing to roll back')
      next = {
        ...p,
        status: 'rolled-back',
        endReason: 'rollback',
        times: { ...p.times, endedAt: now },
        // The parked folders as the rollback found them (`<taskId>` or `<taskId>-<n>`), held to the journal's bounds.
        ...(parked.length > 0 ? { worktreesParked: parked } : {}),
      }
      break
    }
  }
  return sealRestoreOperation({ ...next, revision: p.revision + 1 })
}

// --- decisions ---------------------------------------------------------------------------------------------------

/** One open physical operation of another kind (or another restore) — the conflict a request meets. */
export interface OpenPhysicalOperation {
  readonly kind: 'restore' | 'provider-move' | 'epoch-switch'
  readonly operationId: string
  readonly phase: string
  /** The command that continues or ends it. */
  readonly next: string
}

export type RestoreAdmission =
  | { readonly kind: 'accept' }
  | { readonly kind: 'resume'; readonly operation: RestoreOperation }
  | { readonly kind: 'result'; readonly operation: RestoreOperation }
  /** The same identity ended without success: archive it and accept a new attempt. */
  | { readonly kind: 'reaccept'; readonly previous: RestoreOperation }
  | { readonly kind: 'conflict'; readonly open: OpenPhysicalOperation }

/**
 * Admission of a restore request whose identity is `operationId`: the same open operation resumes (a cold request
 * drives a staged one now; a staged request for an open operation only reports it), the same verified one returns
 * its recorded result, anything else open (another restore, a provider move, an epoch switch) refuses.
 */
export function decideRestoreAdmission(input: {
  readonly operationId: string
  readonly existing: RestoreOperation | null
  readonly open: readonly OpenPhysicalOperation[]
}): RestoreAdmission {
  const existing = input.existing
  const others = input.open.filter(
    (operation) => !(operation.kind === 'restore' && operation.operationId === input.operationId),
  )
  if (existing !== null) {
    const p = existing.payload
    if (p.status === 'verified') return { kind: 'result', operation: existing }
    if (p.status === 'open') {
      if (others.length > 0) return { kind: 'conflict', open: others[0]! }
      return { kind: 'resume', operation: existing }
    }
    if (others.length > 0) return { kind: 'conflict', open: others[0]! }
    return { kind: 'reaccept', previous: existing }
  }
  if (others.length > 0) return { kind: 'conflict', open: others[0]! }
  return { kind: 'accept' }
}

export function openRestoreView(operation: RestoreOperation): OpenPhysicalOperation {
  const p = operation.payload
  return Object.freeze({
    kind: 'restore' as const,
    operationId: p.operationId,
    phase: p.phase,
    next:
      p.phase === 'accepted'
        ? p.mode === 'staged' && p.failure === null && p.times.stagingStartedAt === null
          ? 'agent-workflow restore cancel (or restart the daemon to apply it)'
          : canCancelRestore(operation)
            ? `agent-workflow restore resume ${p.operationId} (or agent-workflow restore cancel)`
            : // A PostgreSQL target already holds this operation's copy (`canCancelRestore`).
              `agent-workflow restore resume ${p.operationId}`
        : rollbackEligibilityOfPhase(p) && RESTORE_PROVIDER_TRAITS[p.provider].rollback
          ? `agent-workflow restore resume ${p.operationId} or agent-workflow restore rollback ${p.operationId}`
          : `agent-workflow restore resume ${p.operationId}`,
  })
}

const rollbackEligibilityOfPhase = (p: RestoreOperationPayload) =>
  p.status === 'open' && p.phase !== 'accepted'

export type BootRestoreAction =
  | { readonly kind: 'serve' }
  /** A verified operation whose cleanup did not finish: finish it, then serve. */
  | { readonly kind: 'cleanup'; readonly operation: RestoreOperation }
  /** The staged operation was accepted against another generation: end it (`stale-binding`) and serve. */
  | { readonly kind: 'cancel-stale'; readonly operation: RestoreOperation }
  /** Drive the open operation (apply a staged one, resume an interrupted one) before the database is prepared. */
  | { readonly kind: 'drive'; readonly operation: RestoreOperation }
  /** A failure is recorded after replacement started: fail closed until it is resumed or rolled back. */
  | { readonly kind: 'refuse'; readonly operation: RestoreOperation; readonly guidance: string }

/**
 * What the boot does before the database is prepared. `liveGenerationId` is the pointer's generation now (null:
 * no pointer). The decision never serves a state that is not verified once replacement has started.
 */
export function decideBootRestoreAction(input: {
  readonly open: readonly RestoreOperation[]
  readonly unclean: readonly RestoreOperation[]
  readonly liveGenerationId: string | null
  /** The boot retries a failed operation once per start (`refuse` only when the retry is not wanted). */
  readonly retryFailed: boolean
}): BootRestoreAction {
  const operation = input.open[0]
  if (operation === undefined) {
    const unclean = input.unclean[0]
    return unclean === undefined ? { kind: 'serve' } : { kind: 'cleanup', operation: unclean }
  }
  const p = operation.payload
  if (
    p.mode === 'staged' &&
    p.phase === 'accepted' &&
    p.failure === null &&
    p.boundGenerationId !== input.liveGenerationId
  )
    return { kind: 'cancel-stale', operation }
  if (p.failure !== null && !input.retryFailed)
    return { kind: 'refuse', operation, guidance: restoreGuidance(operation) }
  return { kind: 'drive', operation }
}

/** Whether a failed or interrupted operation still leaves the bound (pre-restore) state servable. */
export function restoreBoundStateServable(payload: RestoreOperationPayload): boolean {
  // PostgreSQL restores into the configured (emptied) database: once staging started, the bound generation is gone.
  if (!RESTORE_PROVIDER_TRAITS[payload.provider].boundStateKeptWhileStaging)
    return payload.phase === 'accepted' && payload.failure === null
  return !restoreReplacementStarted(payload)
}

export function restoreGuidance(operation: RestoreOperation): string {
  const p = operation.payload
  const lines = [
    `restore operation ${p.operationId} (${p.mode}, ${p.provider}) is ${p.status} at phase ${p.phase}` +
      (p.failure ? `; it failed at ${p.failure.step}: ${p.failure.message}` : ''),
    `  status:   agent-workflow restore status`,
    `  resume:   agent-workflow restore resume ${p.operationId}`,
  ]
  const rollback = restoreRollbackEligibility({ operation, firstLiveWriteAt: null })
  if (rollback.eligible) lines.push(`  rollback: agent-workflow restore rollback ${p.operationId}`)
  else if (!RESTORE_PROVIDER_TRAITS[p.provider].rollback)
    lines.push('  PostgreSQL restores cannot be rolled back; resume it or restore another backup.')
  if (canCancelRestore(operation)) lines.push('  cancel:   agent-workflow restore cancel')
  if (p.mode === 'staged' && p.phase === 'accepted' && p.failure === null)
    lines.push('  apply:    restart the daemon (agent-workflow stop && agent-workflow start)')
  return lines.join('\n')
}

export type RestoreRollbackEligibility =
  | { readonly eligible: true }
  | {
      readonly eligible: false
      readonly reason: 'postgresql' | 'not-started' | 'first-write' | 'ended' | 'superseded'
    }

/**
 * SQLite only: before verification (staged / replaced, the previous generation directory is intact) or after it while
 * the new generation has no business write (its first-write marker is empty).
 */
export function restoreRollbackEligibility(input: {
  readonly operation: RestoreOperation
  readonly firstLiveWriteAt: number | null
  /**
   * A newer restore (open or verified) is another one: it is bound to this one's generation, so this one's previous
   * state is gone or about to be (rolling this one back would delete the newer one's rollback target).
   */
  readonly superseded?: boolean
}): RestoreRollbackEligibility {
  const p = input.operation.payload
  if (!RESTORE_PROVIDER_TRAITS[p.provider].rollback)
    return { eligible: false, reason: 'postgresql' }
  if (p.status === 'canceled' || p.status === 'rolled-back')
    return { eligible: false, reason: 'ended' }
  if (p.status === 'open')
    return p.phase === 'accepted' ? { eligible: false, reason: 'not-started' } : { eligible: true }
  if (input.superseded === true) return { eligible: false, reason: 'superseded' }
  return input.firstLiveWriteAt === null
    ? { eligible: true }
    : { eligible: false, reason: 'first-write' }
}

/**
 * The duplicate candidate of a request (design §0 2.2): the newest verified restore, if it restored this very backup and
 * its generation is still the live one. The caller also requires that generation to have had no live write.
 */
export function latestVerifiedDuplicate(input: {
  readonly operations: readonly RestoreOperation[]
  readonly artifactDigest: string
  readonly liveGenerationId: string | null
}): RestoreOperation | null {
  const latest = input.operations
    .filter((operation) => operation.payload.status === 'verified')
    .at(-1)
  if (
    latest === undefined ||
    latest.payload.artifactDigest !== input.artifactDigest ||
    latest.payload.generationId !== input.liveGenerationId
  )
    return null
  return latest
}

/**
 * Only an accepted operation can be canceled, and only while canceling leaves nothing behind: SQLite stages into private
 * directories (removed with the operation), but a PostgreSQL target holds this operation's copy once a drive began to
 * write it — canceling then would leave a non-empty target the next boot cannot use; resume it (implementation gate S3).
 * RFC-749: a backup that is refused before that can be called off; claiming the operation used to be taken for the copy.
 */
export function canCancelRestore(operation: RestoreOperation): boolean {
  const p = operation.payload
  return (
    p.status === 'open' &&
    p.phase === 'accepted' &&
    (RESTORE_PROVIDER_TRAITS[p.provider].boundStateKeptWhileStaging ||
      p.times.stagingStartedAt === null)
  )
}
