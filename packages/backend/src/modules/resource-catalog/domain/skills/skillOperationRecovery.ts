// What becomes of a skill operation an older release left unfinished in `skill_operations` (RFC-170 §6a). Nothing opens
// one any more: a write goes through the write scene, which has its own journal. What is left is to settle the old ones
// at boot: the rules are here, `infrastructure/skills/skillOperationRecovery.ts` applies them.
//
// A crash can only fall between two commits of an operation, so the boundary is the commit that wrote the skill's own
// rows, `db-committed`. Before it, nothing anybody can see depends on the half-done work: it is undone. From it on the
// rows say that the work is done: it is completed, never undone.

import { ValidationError } from '@/platform/errors/domainErrors'
import { assertPathSegment } from '@/platform/content/locations/skill'

export type SkillOpKind = 'reserve' | 'migrate' | 'delete' | 'version-write'

/** The phases of all kinds together; which of them a kind has, and in which order, is `SKILL_OP_PHASE_SEQUENCES`. */
export type SkillOpPhase =
  | 'intent'
  | 'fs-staged'
  | 'fs-captured'
  | 'fs-versioned'
  | 'fs-published'
  | 'db-committed'
  | 'done'

export type RecoveryDirection = 'noop' | 'rollback' | 'rollforward' | 'quarantine'

export const SKILL_OP_PHASE_SEQUENCES: Record<SkillOpKind, readonly SkillOpPhase[]> = {
  reserve: ['intent', 'fs-staged', 'fs-published', 'db-committed', 'done'],
  migrate: ['intent', 'fs-staged', 'db-committed', 'done'],
  delete: ['intent', 'fs-staged', 'db-committed', 'done'],
  'version-write': ['intent', 'fs-staged', 'fs-versioned', 'db-committed', 'fs-published', 'done'],
}

/**
 * The verdict on an operation found at (kind, phase). The phase alone does not decide: `fs-published` comes before
 * `db-committed` in `reserve` and after it in `version-write`. A phase its kind does not have, or a kind nobody knows (the
 * stored constraint once admitted more of them), is an impossible state: `quarantine`, never a guess.
 */
export function recoveryDirection(kind: SkillOpKind, phase: string): RecoveryDirection {
  const sequence: readonly string[] | undefined = SKILL_OP_PHASE_SEQUENCES[kind]
  if (sequence === undefined) return 'quarantine'
  const at = sequence.indexOf(phase)
  if (at === -1) return 'quarantine'
  if (phase === 'done') return 'noop'
  return at < sequence.indexOf('db-committed') ? 'rollback' : 'rollforward'
}

/** Whose files the operation is about: the skill, and the name its folder still had before folders were keyed by id. */
export interface SkillOperationIdentity {
  readonly skillId: string
  readonly legacyName?: string
}

/**
 * The two payloads that can be stored: `{skillId}`, which has to agree with the row's own `skill_id`, and the older
 * `{name}`, for which that column is the id.
 */
export function decodeSkillOperationIdentity(
  preconditionJson: string | null,
  operationSkillId: string,
): SkillOperationIdentity {
  if (preconditionJson === null) throw invalidPayload('skill operation payload is missing')
  let parsed: unknown
  try {
    parsed = JSON.parse(preconditionJson)
  } catch {
    throw invalidPayload('skill operation payload is not valid JSON')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw invalidPayload('skill operation payload must be an object')
  const payload = parsed as Record<string, unknown>
  if (typeof payload.skillId === 'string' && payload.skillId.length > 0) {
    if (Object.keys(payload).length !== 1)
      throw invalidPayload('canonical skill operation payload must contain only skillId')
    if (payload.skillId !== operationSkillId)
      throw new ValidationError(
        'skill-operation-identity-mismatch',
        'skill operation payload does not match its skill_id',
      )
    return { skillId: assertPathSegment(payload.skillId, 'skill id') }
  }
  if (typeof payload.name === 'string' && payload.name.length > 0) {
    if (Object.keys(payload).length !== 1)
      throw invalidPayload('legacy skill operation payload must contain only name')
    return {
      skillId: assertPathSegment(operationSkillId, 'skill id'),
      legacyName: assertPathSegment(payload.name, 'legacy skill name'),
    }
  }
  throw invalidPayload('skill operation payload must contain skillId or legacy name')
}

function invalidPayload(message: string): ValidationError {
  return new ValidationError('skill-operation-payload-invalid', message)
}

// -----------------------------------------------------------------------------
// Whether an operation agrees with the rows. Checked for every one of them before the first is touched, in the order in
// which the boot step reads: what the operation itself says, then the skill's row, then its version rows, then the files.
// -----------------------------------------------------------------------------

/** What the rules read of a `skill_operations` row. */
export interface SkillOperationRecord {
  readonly opId: string
  readonly skillId: string
  readonly kind: SkillOpKind
  readonly phase: string
  readonly preconditionJson: string | null
  readonly stagingPath: string | null
  readonly backupPath: string | null
  readonly candidatePath: string | null
  readonly targetVersion: number | null
}

/** An operation that has work left on the files, and which way it goes. */
export interface PendingSkillOperation {
  readonly record: SkillOperationRecord
  readonly identity: SkillOperationIdentity
  readonly direction: 'rollback' | 'rollforward'
}

/**
 * Before anything else is read: `null` when no files are left to settle. A move to folders keyed by id is the upgrade's
 * to finish, and so is every operation that still names its folder by the skill's name, except a deletion that was
 * committed: all that is left of it is its trash, which is keyed by id, and the old name only helps to show that the
 * folder is gone.
 */
export function pendingSkillOperation(record: SkillOperationRecord): PendingSkillOperation | null {
  if (record.kind === 'migrate') throw new Error('skill-legacy-upgrade-requires-conversion')
  const identity = decodeSkillOperationIdentity(record.preconditionJson, record.skillId)
  const direction = recoveryDirection(record.kind, record.phase)
  if (
    identity.legacyName !== undefined &&
    !(record.kind === 'delete' && direction === 'rollforward')
  )
    throw new Error('skill-legacy-upgrade-requires-conversion')
  if (direction !== 'rollback' && direction !== 'rollforward') return null
  return { record, identity, direction }
}

export function isCommittedSkillDeletion(operation: PendingSkillOperation): boolean {
  return operation.record.kind === 'delete' && operation.direction === 'rollforward'
}

/** A committed deletion: the row is gone and the record says where its files went. Answers where. */
export function committedSkillDeletionBackup(
  operation: PendingSkillOperation,
  rowExists: boolean,
): string {
  const { backupPath } = operation.record
  if (rowExists || backupPath === null)
    throw disagreement(operation, 'disagrees with committed deletion authority')
  return backupPath
}

/** Every other operation: the row is there, and it says where the live files are. */
export function assertSkillOperationRow(
  operation: PendingSkillOperation,
  row: { readonly livePath: string | null } | null,
): void {
  if (row === null) throw disagreement(operation, 'has no matching skills row')
  if (row.livePath === null)
    throw disagreement(operation, 'payload does not match its DB path generation')
}

export interface SkillOperationTarget {
  readonly reservationState: string
  readonly versionState: string | null
  readonly contentVersion: number
}

export interface SkillOperationTargetVersion {
  readonly versionIndex: number
  readonly contentHash: string | null
  /** Where the version's files are; `null` when its row does not say. */
  readonly path: string | null
}

/**
 * The version rows against the operation. For a creation that had published its files the answer is the digest these have
 * to have, for the caller to ask the disk; `null` when there is nothing to ask.
 */
export function assertSkillOperationVersions(
  operation: PendingSkillOperation,
  skill: SkillOperationTarget,
  versions: readonly SkillOperationTargetVersion[],
): string | null {
  if (versions.some((version) => version.path === null))
    throw disagreement(operation, 'payload does not match its DB path generation')
  switch (operation.record.kind) {
    case 'reserve':
      return assertCreation(operation, skill, versions)
    case 'version-write':
      assertVersionWrite(operation, skill, versions)
      return null
    default:
      if (skill.reservationState !== 'ready')
        throw disagreement(operation, 'does not target a ready skill')
      return null
  }
}

function assertCreation(
  operation: PendingSkillOperation,
  skill: SkillOperationTarget,
  versions: readonly SkillOperationTargetVersion[],
): string | null {
  const { direction, record } = operation
  if (skill.reservationState !== (direction === 'rollback' ? 'reserving' : 'ready'))
    throw disagreement(operation, 'disagrees with reservation state')
  const first = versions[0]
  const hasNone = versions.length === 0 && skill.contentVersion === 0
  const hasOnlyTheFirst =
    versions.length === 1 && first?.versionIndex === 1 && skill.contentVersion === 1
  // The first version is committed by an operation of its own, which may have ended before this one moved on.
  const expected =
    record.phase === 'intent'
      ? hasNone
      : record.phase === 'fs-staged'
        ? hasNone || hasOnlyTheFirst
        : hasOnlyTheFirst
  if (!expected) throw disagreement(operation, 'disagrees with v1 publication authority')
  if (direction === 'rollforward' && skill.versionState !== 'snapshot-authoritative')
    throw disagreement(operation, 'has incomplete published row authority')
  if (record.phase !== 'fs-published' && direction !== 'rollforward') return null
  if (first === undefined || first.contentHash === null)
    throw disagreement(operation, 'has no complete published v1 tree')
  return first.contentHash
}

function assertVersionWrite(
  operation: PendingSkillOperation,
  skill: SkillOperationTarget,
  versions: readonly SkillOperationTargetVersion[],
): void {
  const { direction, record } = operation
  const { targetVersion } = record
  if (targetVersion === null || targetVersion < 1)
    throw disagreement(operation, 'has no valid target version')
  const newest = versions.reduce((max, version) => Math.max(max, version.versionIndex), 0)
  const written = versions.some((version) => version.versionIndex === targetVersion)
  if (
    written !== (direction === 'rollforward') ||
    skill.reservationState !== 'ready' ||
    skill.contentVersion !== newest ||
    targetVersion !== (direction === 'rollback' ? newest + 1 : newest)
  )
    throw disagreement(operation, 'disagrees with version authority')
}

function disagreement(operation: PendingSkillOperation, message: string): ValidationError {
  const { kind, opId } = operation.record
  return new ValidationError(
    'skill-migration-operation-authority-invalid',
    `${kind} operation ${opId} ${message}`,
  )
}

// -----------------------------------------------------------------------------
// The version an interrupted write was making.
// -----------------------------------------------------------------------------

export interface SkillVersionWriteTarget extends SkillOperationIdentity {
  readonly operationId: string
  readonly version: number
  readonly stagingReference: string
  readonly versionReference: string
}

/** Which version it was, and where the record says its files are. */
export function skillVersionWriteTarget(record: SkillOperationRecord): SkillVersionWriteTarget {
  const identity = decodeSkillOperationIdentity(record.preconditionJson, record.skillId)
  if (record.stagingPath === null)
    throw new Error(`version-write ${record.opId} is missing its staging path`)
  if (record.candidatePath === null)
    throw new Error(`version-write ${record.opId} is missing its candidate path`)
  if (record.targetVersion === null)
    throw new Error(
      `version-write ${record.opId} candidate path does not match its identity/phase payload`,
    )
  return {
    ...identity,
    operationId: record.opId,
    version: record.targetVersion,
    stagingReference: record.stagingPath,
    versionReference: record.candidatePath,
  }
}

/** The version's row is there from `db-committed` on, and not before. */
export function assertSkillVersionWritePhase(
  record: SkillOperationRecord,
  direction: 'rollback' | 'rollforward',
  rowExists: boolean,
): void {
  if (rowExists !== (direction === 'rollforward'))
    throw new Error(`version-write ${record.opId} phase disagrees with target version authority`)
}

/** The digest of the version a committed write made: the files are published again from the snapshot that has it. */
export function committedSkillVersionHash(
  record: SkillOperationRecord,
  committed: {
    /** The skill's current version; `null` when the skill is gone. */
    readonly currentVersion: number | null
    /** Whether the version's row names the files the record names. */
    readonly namesTheSameFiles: boolean
    readonly contentHash: string | null
  },
): string {
  if (committed.currentVersion !== record.targetVersion)
    throw new Error(
      `version-write ${record.opId} target is not the skill's current committed version`,
    )
  if (!committed.namesTheSameFiles)
    throw new Error(
      `version-write ${record.opId} target row files_path does not match its candidate`,
    )
  if (committed.contentHash === null)
    throw new Error(`version-write ${record.opId} target version has no content fingerprint`)
  return committed.contentHash
}
