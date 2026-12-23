import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type {
  ResourcePackageOwnedResourceLookupPort,
  ResourcePackageReadPort,
  ResourcePackageSkillTree,
} from '../application/package/ports'
import {
  createResourcePackageOwnedResourceLookup,
  createResourcePackageReadPort,
} from '../infrastructure/packageResourceRows'
import { readPackageSkillTree } from '../infrastructure/packageSkillTree'
import type { SkillPackageContentReader } from '../application/skills/packageContentReader'
import type { ResourceCatalogAccountReadsFactory } from '../application/ports/accountReads'
import type { CapabilityTemplatePackageRows } from '../application/ports/capabilityTemplatePackageOwner'

/** Read capabilities consumed by the external package execution owner. */
export interface ResourcePackageProviderComposition {
  readonly resources: ResourcePackageOwnedResourceLookupPort
  readonly reads: ResourcePackageReadPort
  readonly readSkillTree: (skillId: string) => Promise<ResourcePackageSkillTree>
}

/** Both mutation-session mechanisms share these exact readers and app-home
 * binding. Provider-specific artifact and transaction owners are added outside. */
export function composeResourcePackageProvider(input: {
  readonly db: PersistenceDb
  /** RFC-659: identity-access's account reads (bootstrap binds the factory). */
  readonly accounts: ResourceCatalogAccountReadsFactory
  readonly appHome: string
  /** RFC-525: the deployment's package content (the package command gives the local reader). */
  readonly skillPackageContent: SkillPackageContentReader
  /** RFC-667: the capability template rows of their owner (the package runtime's owner arm carries them). */
  readonly capabilityTemplates: CapabilityTemplatePackageRows
}): ResourcePackageProviderComposition {
  const content = input.skillPackageContent
  return Object.freeze({
    resources: createResourcePackageOwnedResourceLookup(input.db, input.capabilityTemplates),
    reads: createResourcePackageReadPort(input.db, input.accounts, input.capabilityTemplates),
    readSkillTree: (skillId: string) =>
      readPackageSkillTree(input.db, input.appHome, skillId, content),
  })
}
