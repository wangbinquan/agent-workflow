import type { Skill } from '@agent-workflow/shared'
import type { ResourceCatalogAccountReadsFactory } from '../application/ports/accountReads'
import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import { assertDeleteConfirm, assertTokenDeleteConfirm } from '@/platform/http/deleteConfirm'
import { composeResourceAclOperationApplication } from './resourceAcl'
import { resourceAuthorizationFor } from '../infrastructure/databaseResourceAuthorization'
import {
  createSkillApplication,
  type SkillApplicationPorts,
} from '../application/skills/skillApplication'
import type { SkillAccessPort, SkillDeleteConfirmationPort } from '../application/skills/ports'
import { createAgentSkillReferenceLookup } from '../infrastructure/referenceLookup'
import { createSkillRowReads } from '../infrastructure/skills/skillRowReads'
import {
  createSkillWriteStore,
  type SkillRestoreMembershipPort,
} from '../infrastructure/skills/skillWriteStore'
import { listWritableGrantedResourceIds } from '../infrastructure/writableGrantReads'
import { createSkillOperationDescriptors } from '../application/catalogOperationDescriptors'
import type { SkillOperationContext } from '../public/participants'

import type { SkillCatalogModule } from '../application/catalogModules'
import type { ResourceAclChangeNotice } from '../application/ports/resourceAclChangeNotice'
import type { SkillContentBinding } from '../application/ports/skillContentBinding'

export interface SkillCatalogCompositionDependencies {
  readonly db: PersistenceDb
  /** RFC-659: identity-access's account reads (bootstrap binds the factory) for the skill ACL. */
  readonly accounts: ResourceCatalogAccountReadsFactory
  /** RFC-525: where the deployment keeps the content of its skills. */
  readonly content: SkillContentBinding
  /**
   * RFC-353 T7：回滚时「哪些记忆退回待用」由 knowledge-evolution 的协调器裁定。
   * 由 bootstrap 交进来——RFC-294 的目标边表里没有 `resource-catalog → knowledge-evolution`，
   * resource-catalog 不能自己去取。
   */
  readonly restoreMembership: SkillRestoreMembershipPort
  /** RFC-649: announced after every committed ACL write. */
  readonly aclChangeNotice: ResourceAclChangeNotice
}

type SkillAclOperationApplication = Parameters<typeof createSkillOperationDescriptors>[6]

export interface SkillCatalogAdapterCompositionDependencies extends SkillApplicationPorts {
  readonly acl: SkillAclOperationApplication
}

export function composeSkillCatalogFromAdapters(
  input: SkillCatalogAdapterCompositionDependencies,
): SkillCatalogModule {
  const application = createSkillApplication(input)
  const operations = createSkillOperationDescriptors(
    application.commands,
    application.queries,
    application.fileCommands,
    application.fileQueries,
    application.versionCommands,
    application.versionQueries,
    input.acl,
  )
  return Object.freeze({
    fileCommands: application.fileCommands,
    versionCommands: application.versionCommands,
    queries: application.queries,
    fileQueries: application.fileQueries,
    versionQueries: application.versionQueries,
    zipImport: application.zipImport,
    operations,
  })
}

/**
 * RFC-359 W4-D23c —— 技能目录：一份装配，两个数据库共用。
 *
 * 此前 SQLite 走 173 行薄适配器套成熟的崩溃安全机器，PostgreSQL 走 3342 行原生重写，
 * 归一化相似度 7%、行为覆盖 52:6 倒挂。D23a 的双引擎一致性套件按端口取证后，
 * D23b 把机器本身迁到中立事务原语，这里收口：原生重写整体退役。
 */
export function composeSkillCatalog(
  input: SkillCatalogCompositionDependencies,
): SkillCatalogModule {
  const rows = createSkillRowReads(input.db)
  const authorization = resourceAuthorizationFor(input.db)
  const access: SkillAccessPort = Object.freeze({
    filterVisible: (authority: SkillOperationContext, skills: readonly Skill[]) =>
      authorization.filterVisibleRows(authority, 'skill', skills),
    canView: (authority, row) => authorization.canViewResource(authority, 'skill', row),
    canEdit: (authority, row) => authorization.canEditResource(authority, 'skill', row),
    writableIds: (authority) => listWritableGrantedResourceIds(input.db, authority, 'skill'),
    requireResourceEdit: async (authority: SkillOperationContext, row: Skill) => {
      await authorization.requireResourceEdit(authority, 'skill', row)
    },
    requireResourceGovern: (authority: SkillOperationContext, row: Skill) =>
      authorization.requireResourceGovern(authority, 'skill', row),
    discloseReferences: (authority, references) =>
      authorization.discloseRefs(authority, 'agent', references),
  } satisfies SkillAccessPort)
  const confirmations: SkillDeleteConfirmationPort = Object.freeze({
    assertResource: (body, expectedName) => assertDeleteConfirm(body, expectedName, 'skill'),
    assertFile: (body, expectedPath, source) =>
      assertTokenDeleteConfirm(body, expectedPath, 'skill file', source),
  } satisfies SkillDeleteConfirmationPort)
  const acl = composeResourceAclOperationApplication<SkillOperationContext, Skill>({
    db: input.db,
    accounts: input.accounts,
    type: 'skill',
    load: (id) => rows.get(id),
    aclChangeNotice: input.aclChangeNotice,
  })
  return composeSkillCatalogFromAdapters({
    rows,
    content: input.content,
    writes: createSkillWriteStore(input),
    references: createAgentSkillReferenceLookup(input.db),
    access,
    confirmations,
    acl,
  })
}
