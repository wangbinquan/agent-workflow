import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { SkillContentBinding } from '../application/ports/skillContentBinding'
import type { SkillPackageContentReader } from '../application/skills/packageContentReader'
import { createDatabaseSkillContent } from '../infrastructure/databaseSkillContent'

export type { SkillContentBinding } from '../application/ports/skillContentBinding'
export { createFileSkillContentBinding } from '../infrastructure/local/fileSkillContentBinding'

/** Read every capability explicitly; complete bindings may expose prototype getters. */
export function selectSkillContentDependencies(binding: SkillContentBinding): Omit<
  SkillContentBinding,
  'rootReference' | 'packageContent' | 'treeContent'
> & {
  readonly appHome: string
} {
  return Object.freeze({
    appHome: binding.rootReference,
    content: binding.content,
    versionReader: binding.versionReader,
    lifecycleContent: binding.lifecycleContent,
    deletionContent: binding.deletionContent,
    versionContent: binding.versionContent,
    creationContent: binding.creationContent,
    versionPresence: binding.versionPresence,
    snapshotInspector: binding.snapshotInspector,
    versionRecovery: binding.versionRecovery,
    identityInspector: binding.identityInspector,
  })
}

/** RFC-370 — skill content selections of a CrewStation-hosted control plane.
 * Plugin installation and resource-package artifacts are the hosted artifact
 * owners (`composeCrewStationResourceArtifacts`, M2). */
export interface CrewStationResourceContentSelections {
  readonly skillContent: SkillContentBinding
  readonly resourcePackageSkillContent: SkillPackageContentReader
}

/** Skill trees live in the database (the service slot has no persistent disk). */
export function composeCrewStationResourceContent(input: {
  readonly db: PersistenceDb
}): CrewStationResourceContentSelections {
  const skills = createDatabaseSkillContent({ db: input.db })
  return Object.freeze({
    skillContent: skills,
    resourcePackageSkillContent: skills.packageContent,
  })
}
