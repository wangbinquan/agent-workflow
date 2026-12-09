// RFC-359 W4-D3 —— ACL 表注册只有一份（resourceVisibility.ts）；这里放 owner + name 唯一性的类型集与约束名，两个 provider 共用。

import type { ResourceCatalogTableAclType } from '../application/ports/providerResourceCatalogPersistence'
import { ACL_TABLES } from './resourceVisibility'

export { ACL_TABLES }

/**
 * The catalog's own types with an owner × name unique index. RFC-667: the contributed types (capability templates and
 * development automation's four) answer `ownerNameIsUnique` themselves, with their identity rows.
 */
export const OWNER_NAME_UNIQUE_TYPES: ReadonlySet<ResourceCatalogTableAclType> = new Set([
  'agent',
  'skill',
  'mcp',
  'plugin',
  'workgroup',
])

/**
 * The owner × name unique constraints a PostgreSQL unique violation may name. RFC-667 keeps the contributed tables'
 * names here: the owner's CAS write runs in the catalog's ACL write, and the catalog classifies the error it throws.
 */
export const OWNER_NAME_UNIQUE_CONSTRAINTS = [
  'agents_owner_name_unique',
  'skills_owner_name_unique',
  'mcps_owner_name_unique',
  'plugins_owner_name_unique',
  'workgroups_owner_name_unique',
  'capability_templates_owner_name_unique',
  'action_templates_owner_name_unique',
  'verification_profiles_owner_name_unique',
  'digital_employees_owner_name_unique',
  'automation_policies_owner_name_unique',
] as const

/** RFC-359：旧名保留为别名，PG 侧原子改名后删除。 */
export const POSTGRESQL_ACL_TABLES = ACL_TABLES
export const POSTGRESQL_OWNER_NAME_UNIQUE_TYPES = OWNER_NAME_UNIQUE_TYPES
export const POSTGRESQL_OWNER_NAME_UNIQUE_CONSTRAINTS = OWNER_NAME_UNIQUE_CONSTRAINTS
