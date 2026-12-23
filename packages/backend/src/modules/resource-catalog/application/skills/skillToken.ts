export interface SkillPreconditionToken {
  readonly skillId: string
  readonly contentVersion: number
  readonly metaRevision: number
}

/** The same bytes as `infrastructure/legacy/skillToken.ts` writes; that file reads every token back. */
export function encodeSkillToken(token: SkillPreconditionToken): string {
  return Buffer.from(
    JSON.stringify([token.skillId, token.contentVersion, token.metaRevision]),
    'utf-8',
  ).toString('base64url')
}
