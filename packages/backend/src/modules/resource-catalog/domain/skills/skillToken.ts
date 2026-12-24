// The precondition token of a skill: which state of it a page last read. A version number alone does not say that: after
// a delete and a create under the same name the numbers start over, and a change of the description does not advance
// them. So the token binds three things:
//   - skillId         the row itself, which a new skill of the same name does not have;
//   - contentVersion  the version of the files;
//   - metaRevision    how often what stands beside the files (the description) was changed.
//
// The pages only hand it back. It is base64url of a compact JSON triple, so that reading it back can check its shape: a
// token that is none is refused, one that differs from the row in any of the three is a conflict.

export interface SkillPreconditionToken {
  readonly skillId: string
  readonly contentVersion: number
  readonly metaRevision: number
}

export function encodeSkillToken(token: SkillPreconditionToken): string {
  const payload = JSON.stringify([token.skillId, token.contentVersion, token.metaRevision])
  return Buffer.from(payload, 'utf-8').toString('base64url')
}

/** `null` for anything that is not a token this codec writes. */
export function decodeSkillToken(text: string): SkillPreconditionToken | null {
  let parts: unknown
  try {
    parts = JSON.parse(Buffer.from(text, 'base64url').toString('utf-8'))
  } catch {
    return null
  }
  if (!Array.isArray(parts) || parts.length !== 3) return null
  const [skillId, contentVersion, metaRevision] = parts
  if (typeof skillId !== 'string' || skillId.length === 0) return null
  if (!Number.isInteger(contentVersion) || contentVersion < 0) return null
  if (!Number.isInteger(metaRevision) || metaRevision < 0) return null
  return { skillId, contentVersion, metaRevision }
}

/** The three values the transaction that writes checks again. */
export interface SkillTokenFence {
  readonly expectedSkillId: string
  readonly expectedVersion: number
  readonly expectedMetaRevision: number
}

export function skillTokenFence(token: SkillPreconditionToken): SkillTokenFence {
  return {
    expectedSkillId: token.skillId,
    expectedVersion: token.contentVersion,
    expectedMetaRevision: token.metaRevision,
  }
}

/** Whether the token still describes the row: all three have to agree. */
export function skillTokenMatches(
  token: SkillPreconditionToken,
  current: SkillPreconditionToken,
): boolean {
  return (
    token.skillId === current.skillId &&
    token.contentVersion === current.contentVersion &&
    token.metaRevision === current.metaRevision
  )
}
