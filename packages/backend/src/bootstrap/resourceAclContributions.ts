// RFC-667 (RFC-294 S17 batch 11): Resource Catalog's ACL contributions — the identity rows of the ACL types whose table
// another context owns, assembled from the owner's compositions (Development Automation: capability templates, action
// templates, verification profiles, digital employees, automation policies). The owner implements them structurally; this
// is where they meet Resource Catalog's port type. The daemon's resource catalog bundle is the one production caller
// (`composeResourceCatalogFor`).
import { createDevelopmentConfigAclIdentities } from '@/modules/development-automation/composition/configAclIdentity'
import type { ResourceAclContributions } from '@/modules/resource-catalog/composition/required-ports'

export function composeResourceAclContributions(): ResourceAclContributions {
  return createDevelopmentConfigAclIdentities()
}
