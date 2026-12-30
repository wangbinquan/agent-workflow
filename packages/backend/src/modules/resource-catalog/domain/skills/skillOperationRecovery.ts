// Which way a skill operation goes that a v0.19 database still holds unfinished in `skill_operations` (RFC-170 §6a). Only
// the conversion of such a database asks: a write goes through the write scene, which has a journal of its own.
//
// A crash can only fall between two commits of an operation, so the boundary is the commit that wrote the skill's own
// rows, `db-committed`. Before it, nothing anybody can see depends on the half-done work: it is undone. From it on the
// rows say that the work is done: it is completed, never undone.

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
