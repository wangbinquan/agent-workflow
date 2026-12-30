// RFC-715 — the ports of the restore operation (System Operations application). The journal keeps the operation
// durable; the generation adapter is the provider's stage / replace / verify / rollback mechanism; the physical
// operations view lets every physical recovery operation see the others; owners normalise their own rows.
import type { RestoreNormalizationParticipant } from './restoreNormalization'
export type { RestoreNormalizationParticipant }
import type { OperationRequestContext } from '../../domain/operationRequest'
import type {
  OpenPhysicalOperation,
  RestoreOperation,
  RestoreOperationEvent,
  RestoreOperationMode,
  RestoreOperationPayload,
  RestoreProvider,
  RestoreReplaceStep,
} from '../../domain/restoreOperation'

export interface RestoreArtifactFacts {
  /** `sha256:<hex>` of the archive bytes. */
  readonly digest: string
  readonly bytes: number
}

/** The live pointer as the operation binds it. */
export interface RestoreBinding {
  readonly generationId: string | null
  readonly pointerDigest: string | null
  /** The pointer's `activatedAt` (legacy markers carry only their request time). */
  readonly activatedAt: number | null
  readonly provider: RestoreProvider | null
}

export interface RestoreOperationJournal {
  /** Every operation with an operation directory (terminal ones included), oldest first. */
  list(): readonly RestoreOperation[]
  read(operationId: string): RestoreOperation | null
  /**
   * Atomic acceptance: the archive copy and the initial journal are written into a temporary directory that is then
   * renamed to the operation directory. Returns null when the directory already exists (the same operation).
   */
  accept(operation: RestoreOperation, artifactPath: string): Promise<RestoreOperation | null>
  /** Rewrite by compare-and-swap on (revision, digest); throws when another writer moved first. */
  revise(current: RestoreOperation, event: RestoreOperationEvent, now: number): RestoreOperation
  /** Move an ended operation directory aside (its identity is accepted again). */
  archive(operation: RestoreOperation): void
  /** The archived copy of the backup inside the operation directory. */
  artifactPath(operationId: string): string
  /** The operation's private working directory (staged config / skills, previous config / skills, extraction). */
  workDirectory(operationId: string): string
  /** Remove the operation's artifact and staging files (the journal stays). */
  removeWorkFiles(operationId: string, keep: readonly string[]): void
  /** Remove temporary acceptance directories left by an interrupted acceptance (M5). */
  sweepTemporary(): number
  /** Whether anything restore-related is on disk (operations, temporary acceptances, legacy markers). */
  hasAny(): boolean
  /**
   * Legacy (pre-RFC-715) pending markers (`.restore-pending/`, `.restore-pending-postgresql/`), adopted once as staged
   * operations bound to the generation they were staged against; a marker whose generation was replaced since, or one
   * staged on an epoch-1 installation (upgraded first), is quarantined (`.restore-pending.failed-<ms>/` with
   * `error.txt`, the legacy failed list) instead of applied.
   */
  adoptLegacyPending(input: {
    readonly binding: RestoreBinding
    readonly provider: RestoreProvider
    readonly digestOf: (path: string) => Promise<RestoreArtifactFacts>
    readonly now: number
    readonly owner: NonNullable<RestoreOperation['payload']['owner']>
  }): Promise<{
    readonly adopted: readonly RestoreOperation[]
    /** Markers not adopted (stale, staged on an epoch-1 installation, unreadable): where each went and why. */
    readonly setAside: readonly {
      readonly marker: string
      readonly reason: string
      readonly movedTo: string | null
    }[]
  }>
}

export interface RestoreStageInput {
  readonly operation: RestoreOperation
  readonly artifactPath: string
  readonly workDirectory: string
}

export type RestoreStageResult = NonNullable<RestoreOperationPayload['staged']>

export interface RestoreVerifyResult {
  readonly normalized: Readonly<Record<string, number>>
  readonly worktreesReconstructed: number
  /** RFC-717: the captured worktrees verification did not rebuild, with the reason (only when there is one). */
  readonly worktreesSkipped?: readonly { readonly taskId: string; readonly reason: string }[]
}

/**
 * A provider's restore mechanism. Every method is idempotent for the same operation: a resumed operation calls
 * them again from the journaled phase.
 */
export interface RestoreGenerationAdapter {
  readonly provider: RestoreProvider
  /** The live binding (pointer generation and pointer digest). */
  binding(): RestoreBinding
  /** Door-front validation before acceptance (version gate, integrity, payload checks, target preflight). */
  validate(input: {
    readonly artifactPath: string
    readonly operationId: string
    readonly mode: RestoreOperationMode
    readonly options: RestoreOperationPayload['options']
  }): Promise<{ readonly direction: 'same' | 'forward' | 'downgrade' }>
  /**
   * Build the new generation inactive (SQLite: `databases/<gen>/`; PostgreSQL: the logical copy). `writing` is called once
   * nothing can refuse the backup any more, before the first write outside the work directory.
   */
  stage(input: RestoreStageInput, writing: () => void): Promise<RestoreStageResult>
  /** One replacement step; `pointer-written` is the single authority switch. */
  replaceStep(step: RestoreReplaceStep, input: RestoreStageInput): Promise<void>
  /** The steps this provider runs, in order. */
  readonly replaceSteps: readonly RestoreReplaceStep[]
  /** Open the new generation as the boot will, check it, run the owner normalisation and record the event. */
  verify(input: RestoreStageInput): Promise<RestoreVerifyResult>
  /** After verification: retire what the operation no longer needs. */
  cleanup(input: RestoreStageInput): Promise<void>
  /** SQLite: the new generation's first-write marker (null: no business write since verification). */
  firstLiveWriteAt(operation: RestoreOperation): Promise<number | null>
  /**
   * SQLite: put the previous pointer, config and skills back; RFC-717: park the worktrees the operation reconstructed
   * (returned, recorded in the journal).
   */
  rollback(input: RestoreStageInput): Promise<{ readonly worktreesParked: readonly string[] }>
}

/** RFC-715 — every open physical recovery operation of the installation (restore, provider move, epoch switch). */
export interface PhysicalOperationsView {
  open(): Promise<readonly OpenPhysicalOperation[]>
}

/** RFC-398's env-gated test checkpoint (no I/O without its test variable). */
export type RestoreTestCheckpoint = (point: string) => Promise<void>

export interface RestoreRequest {
  readonly artifactPath: string
  readonly mode: RestoreOperationMode
  readonly options: RestoreOperationPayload['options']
  /** RFC-723: who asked — recorded in the journal when this request accepts the operation (a resume keeps the first). */
  readonly request?: OperationRequestContext
}
