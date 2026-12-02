// RFC-633 §4–§7 — what the projection application asks of its store. One implementation per
// database is not needed: the store is written once over the neutral persistence layer.

import type { PersistenceTx } from '@/platform/persistence/persistenceDb'
import type {
  ProjectedDefinitionRow,
  ProjectedFactRow,
  ProjectedUnit,
  ProjectedUnitRow,
  ProjectedViewerRow,
} from '../../domain/projection/rows'
import type {
  ProjectionHostState,
  ProjectionMarkReason,
  ProjectionRowState,
  ProjectionUnitKind,
} from '../../domain/projection/vocabulary'

export interface UnitMark {
  readonly unitId: string
  readonly unitKind: ProjectionUnitKind
  readonly reason: ProjectionMarkReason
}

/** A unit the drain loop took to project (design §4 step 1). */
export interface ClaimedUnit {
  readonly unitId: string
  readonly unitKind: ProjectionUnitKind
  /** The mark sequence at the claim: clearing compares against it (design §4 step 4). */
  readonly claimedSeq: number
  /**
   * When this claim was taken. If dirty_seq moved before the write, dirty_first_at resets to it
   * (design §4 step 4). And a write for a unit that was projected after this moment writes
   * nothing: the lease ran out, someone else claimed the unit and has written what it read later
   * (design §4 step 1). Absent: the write is not checked.
   */
  readonly claimedAt?: number
  readonly reason: ProjectionMarkReason | null
  readonly rowState: ProjectionRowState
  readonly lastProjectedAt: number | null
  readonly archivedAt: number | null
  readonly deletedAt: number | null
  readonly hasArchivedHosts: boolean
  readonly failures: number
}

export interface ExistingProjection {
  readonly unit: ProjectedUnitRow | null
  readonly facts: readonly ProjectedFactRow[]
  readonly viewers: readonly ProjectedViewerRow[]
  /** A case's `host-ref` rows: which host tasks are archived or deleted. */
  readonly hosts: ReadonlyMap<string, ProjectionHostState>
}

/** What one projection of one claimed unit writes. */
export type ProjectionOutcome =
  | {
      readonly kind: 'projected'
      readonly claimed: ClaimedUnit
      readonly projected: ProjectedUnit
      /** When the facts were read: calls that ended later are added live (design §8.1). */
      readonly snapshotAt: number
      /** The unit has ended and nothing it depends on can still change (design §4 step 6). */
      readonly final: boolean
      readonly fingerprint: string
      /** Rows to keep as they are: those of a case's archived host tasks (design §7.3). */
      readonly keepSourceTasks: ReadonlySet<string>
    }
  | {
      readonly kind: 'non-unit'
      readonly claimed: ClaimedUnit
      readonly row: ProjectedUnitRow
      readonly viewers: readonly ProjectedViewerRow[]
    }
  | { readonly kind: 'tombstone'; readonly claimed: ClaimedUnit }
  /** Nothing to write (an archived or deleted unit): only the mark is cleared. */
  | { readonly kind: 'skip'; readonly claimed: ClaimedUnit }
  | { readonly kind: 'failed'; readonly claimed: ClaimedUnit; readonly error: string }

/** What a batch write changed, for the versions and the notifications (design §4 step 5). */
export interface ProjectionWriteResult {
  /** Units whose rows changed, with the scopes their numbers belong to. */
  readonly changedScopes: ReadonlySet<string>
  readonly written: number
  readonly failed: number
}

/** A unit the archive readiness check reads (design §7.3). */
export interface ArchiveReadinessRow {
  readonly unitId: string
  readonly rowState: ProjectionRowState
  /**
   * A task that belongs to no unit: the case it serves as a host or tool task, as its lookup
   * named it when it was projected (design §4 step 2); null for any other task.
   */
  readonly hostCaseId: string | null
  readonly current: boolean
  readonly failed: boolean
  readonly terminalAt: number | null
  readonly lastProjectedAt: number | null
}

export interface ProjectionStore {
  /** Upsert marks (design §5.1); `tx` keeps them in the caller's transaction. */
  mark(marks: readonly UnitMark[], now: number, tx?: PersistenceTx): Promise<void>
  /** Units holding the tasks: those that started them (`invoked`), the cases they serve (`host-ref`). */
  holders(
    taskIds: readonly string[],
    tx?: PersistenceTx,
  ): Promise<{ readonly tasks: readonly string[]; readonly cases: readonly string[] }>
  /**
   * Claim units to project, most urgent first: `live` takes the live reasons (transition, live,
   * sweep, review) in priority order, `background` the backfill and archive marks.
   */
  claim(input: {
    readonly owner: string
    readonly now: number
    readonly leaseMs: number
    readonly throttleMs: number
    readonly live: number
    readonly background: number
  }): Promise<readonly ClaimedUnit[]>
  existing(unitIds: readonly string[]): Promise<ReadonlyMap<string, ExistingProjection>>
  write(outcomes: readonly ProjectionOutcome[], now: number): Promise<ProjectionWriteResult>
  /** Hand claimed units back at once (a slice that failed as a whole): their marks stay. */
  unclaim(unitIds: readonly string[], owner: string): Promise<void>
  /**
   * Design §7.2 steps 1–4, inside the deletion transaction. Accepts caller-expanded `extraMarks`
   * (e.g. surviving ancestors and their holders) so tombstones, referencing units, and extra marks
   * are locked together in one canonical ascending `unit_id` pass. Late-arriving referencing units
   * discovered after locking under `READ COMMITTED` are returned in `deferredMarks` for post-commit
   * marking rather than locking out of order inside `tx`.
   */
  tombstoneInTx(
    tx: PersistenceTx,
    taskIds: readonly string[],
    now: number,
    extraMarks?: readonly UnitMark[],
  ): Promise<{
    readonly referencingUnits: readonly UnitMark[]
    readonly scopes: ReadonlySet<string>
    readonly deferredMarks: readonly UnitMark[]
  }>
  markArchivedInTx(tx: PersistenceTx, taskIds: readonly string[], now: number): Promise<void>
  /**
   * The rows the archive readiness rule reads, by task id; the cases that hold each as a host
   * (`host-ref`); and task ids referenced as invoked tool/child units (`invoked`).
   */
  readiness(taskIds: readonly string[]): Promise<{
    readonly rows: ReadonlyMap<string, ArchiveReadinessRow>
    readonly hostOf: ReadonlyMap<string, string>
    readonly invokedTasks: ReadonlySet<string>
  }>
  state<T>(key: string): Promise<T | null>
  setState(key: string, value: unknown, now: number): Promise<void>
  /** Move the versions of the scopes (design §8.10); returns the new versions. */
  bumpVersions(scopes: ReadonlySet<string>, now: number): Promise<ReadonlyMap<string, number>>
  /**
   * The scopes whose numbers hold the tasks' calls: their own units', and those of the units that
   * started them or that they serve as hosts (design §2.2 #15).
   */
  scopesOfTasks(taskIds: readonly string[]): Promise<ReadonlySet<string>>
  versions(): Promise<ReadonlyMap<string, number>>
  /** The live lag and the background backlog (design §5.5). */
  backlog(now: number): Promise<{
    readonly lagMs: number | null
    readonly byReason: ReadonlyMap<ProjectionMarkReason, number>
    readonly failedUnits: number
  }>
  /** Delete what is past retention (design §7.1); returns how many units went. */
  purge(input: {
    readonly floor: number
    readonly now: number
    readonly limit: number
  }): Promise<number>
  /** Delete `observation_definitions` rows no remaining projected unit references (design §7.1). */
  purgeUnusedDefinitions(): Promise<number>
  /** Design §4 step 7: retry `failure_state = 'failed'` units whose failure is older than `cutoff`. */
  retryFailed(input: {
    readonly cutoff: number
    readonly now: number
    readonly limit: number
  }): Promise<number>
  /**
   * True while a live-priority mark (`transition`/`live`/`sweep`/`review`) still waits; with
   * `firstMarkedBy`, only marks that have been waiting since that moment or longer.
   */
  hasPendingLiveMarks(firstMarkedBy?: number): Promise<boolean>
  /** Definitions saved with projected units, by key. */
  definitions(
    keys: readonly Pick<ProjectedDefinitionRow, 'subjectKind' | 'subjectId' | 'revision'>[],
  ): Promise<readonly ProjectedDefinitionRow[]>
}

/** Scope keys of versions and frames: `all`, `type:<t>`, `capability:<t>:<id>`. */
export function scopesOfUnit(unit: Pick<ProjectedUnitRow, 'type' | 'capability'>): string[] {
  if (unit.type === null) return ['all']
  return [
    'all',
    `type:${unit.type}`,
    ...(unit.capability === null ? [] : [`capability:${unit.type}:${unit.capability}`]),
  ]
}
