// RFC-525 — what the resource-catalog compositions used to build when the caller left a selection out. The compositions now
// take these as required inputs (the daemon always gives them; the package command and the maintenance worker give the local
// ones explicitly). Tests that relied on the fallbacks give them through these helpers; each member is built only when the
// test did not give it, with the same factories and arguments the fallback used.
import { join } from 'node:path'
import type { SkillPackageContentReader } from '@/modules/resource-catalog/application/skills/packageContentReader'
import type {
  ResourcePackagePluginArtifactOwner,
  ResourcePackageSkillArtifactOwner,
} from '@/modules/resource-catalog/application/package/artifactOwners'
import type { ResourcePackageRecoveryEffectsFactory } from '@/modules/resource-catalog/application/package/recoveryContentEffects'
import {
  composeLocalResourcePackageArtifactRecovery,
  composeResourcePackageApplyMaintenance,
  requireExclusiveRecoverySelection,
} from '@/modules/resource-catalog/composition/resourcePackageMaintenance'
import type { ResourcePackageApplyArtifactRecoveryPort } from '@/modules/resource-catalog/application/resourcePackageMaintenance'
import { createFileSkillPackageContentReader } from '@/modules/resource-catalog/infrastructure/local/fileSkillPackageContentReader'
import {
  createFileResourcePackagePluginArtifactOwner,
  createFileResourcePackageSkillArtifactOwner,
  type FileResourcePackagePluginInstaller,
} from '@/modules/resource-catalog/infrastructure/local/fileResourcePackageArtifacts'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { createLogger, type Logger } from '@/platform/logging/logger'

/** The provider required an installer whenever it built the local plugin owner (the old dependency union). */
function localPluginArtifacts(input: {
  readonly appHome: string
  readonly pluginsDir?: string
  readonly pluginInstaller?: FileResourcePackagePluginInstaller
}): ResourcePackagePluginArtifactOwner {
  if (input.pluginInstaller === undefined)
    throw new Error('resource-package-test: give pluginArtifacts or pluginInstaller')
  return createFileResourcePackagePluginArtifactOwner({
    pluginsDir: input.pluginsDir ?? join(input.appHome, 'plugins'),
    installer: input.pluginInstaller,
  })
}

/** The resource-package provider's former fallbacks, in their former order: plugin owner, skill owner, package content. */
export function standaloneResourcePackageProviderSelections(input: {
  readonly db: PersistenceDb
  readonly appHome: string
  readonly pluginsDir?: string
  readonly pluginInstaller?: FileResourcePackagePluginInstaller
  readonly pluginArtifacts?: ResourcePackagePluginArtifactOwner
  readonly skillArtifacts?: ResourcePackageSkillArtifactOwner
  readonly skillPackageContent?: SkillPackageContentReader
}): {
  readonly pluginArtifacts: ResourcePackagePluginArtifactOwner
  readonly skillArtifacts: ResourcePackageSkillArtifactOwner
  readonly skillPackageContent: SkillPackageContentReader
} {
  const pluginArtifacts = input.pluginArtifacts ?? localPluginArtifacts(input)
  const skillArtifacts =
    input.skillArtifacts ??
    createFileResourcePackageSkillArtifactOwner({ db: input.db, appHome: input.appHome })
  return {
    pluginArtifacts,
    skillArtifacts,
    skillPackageContent:
      input.skillPackageContent ?? createFileSkillPackageContentReader(input.appHome, input.db),
  }
}

/**
 * `composeResourcePackageApplyMaintenance`'s former shape: the local versioned recovery unless the test selected one, with
 * the original conflict check (selecting both a recovery and recovery-content effects is still an error).
 */
export function composeStandaloneResourcePackageApplyMaintenance(input: {
  readonly db: PersistenceDb
  readonly appHome: string
  readonly pluginsDir: string
  readonly artifacts?: ResourcePackageApplyArtifactRecoveryPort
  readonly recoveryEffectsFactory?: ResourcePackageRecoveryEffectsFactory
  readonly now?: () => number
  readonly log?: Logger
}): ReturnType<typeof composeResourcePackageApplyMaintenance> {
  const log = input.log ?? createLogger('resourcePackageMaintenance')
  requireExclusiveRecoverySelection(input)
  return composeResourcePackageApplyMaintenance({
    db: input.db,
    artifacts:
      input.artifacts ??
      composeLocalResourcePackageArtifactRecovery({
        db: input.db,
        appHome: input.appHome,
        pluginsDir: input.pluginsDir,
        recoveryEffectsFactory: input.recoveryEffectsFactory,
        log,
      }),
    now: input.now,
    log,
  })
}
