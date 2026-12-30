import type { IntentApplyArtifact } from '@/modules/resource-catalog/public/types'

export type IntentSkillArtifact = Extract<
  IntentApplyArtifact,
  { kind: 'skill-stage' | 'skill-version-stage' }
>

/** AW selects and verifies committed metadata before asking storage to publish. */
export interface IntentSkillArtifactPublication {
  readonly artifact: IntentSkillArtifact
  readonly version: number
  readonly managedPath: string
  readonly disposition: 'current' | 'superseded'
  readonly filesPath: string
  readonly contentHash: string
}

/** Storage effects only; Intent retains journal decoding, commit and retry rules. */
export interface IntentArtifactContentPort {
  pluginExists(reference: string): boolean | Promise<boolean>
  discardPlugin(reference: string): void | Promise<void>
  publishSkill(publication: IntentSkillArtifactPublication): void | Promise<void>
  discardSkill(input: {
    readonly artifact: IntentSkillArtifact
    readonly version: number
  }): void | Promise<void>
  /**
   * The staged files of one skill write, named by that write. A converted record says where they were in the folder its
   * installation had then, which need not be this one.
   */
  discardSkillStage(stage: IntentSkillStage): void | Promise<void>
}

export interface IntentSkillStage {
  readonly skillId: string
  readonly operationId: string
  readonly version: number
}
