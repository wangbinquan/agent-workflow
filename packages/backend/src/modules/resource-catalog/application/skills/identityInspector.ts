/** Storage proofs for AW-selected operations; no database or phase writes. */
export interface SkillIdentityInspector {
  assertPublishedReserve(input: {
    readonly skillId: string
    readonly legacyName?: string
    readonly operationId: string
    readonly contentHash: string
  }): void | Promise<void>
  assertCommittedDelete(input: {
    readonly skillId: string
    readonly legacyName?: string
    readonly operationId: string
    readonly backupReference: string
  }): void | Promise<void>
}
