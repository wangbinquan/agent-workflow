export interface SkillVersionRecoveryPlan {
  readonly skillId: string
  readonly operationId: string
  readonly version: number
  readonly publicationId: string
  readonly rootRef: string
  readonly liveRef: string
  readonly stagingRef: string
  readonly versionRef: string
}

/** Publishes a committed version again after a crash, from its snapshot. */
export interface SkillVersionRecoveryContentStore {
  plan(input: {
    readonly skillId: string
    readonly operationId: string
    readonly version: number
    readonly stagingReference: string
    readonly versionReference: string
  }): SkillVersionRecoveryPlan
  rollForward(plan: SkillVersionRecoveryPlan, contentHash: string): void | Promise<void>
}
