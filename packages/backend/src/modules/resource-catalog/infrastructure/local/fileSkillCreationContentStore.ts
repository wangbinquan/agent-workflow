import { rmSync } from 'node:fs'
import type {
  SkillContentRoot,
  SkillCreationContentStore,
} from '../../application/skills/creationContentStore'
import { skillRootAbs } from '../legacy/skillIdentityPaths'

/** Compatibility for pre-existing local compensation receipts. */
export function discardFileSkillContentRoot(root: SkillContentRoot): void {
  rmSync(root.rootRef, { recursive: true, force: true })
}

export function createFileSkillCreationContentStore(appHome: string): SkillCreationContentStore {
  return Object.freeze({
    plan: (skillId) => ({ skillId, rootRef: skillRootAbs(appHome, skillId) }),
    discard: discardFileSkillContentRoot,
  } satisfies SkillCreationContentStore)
}
