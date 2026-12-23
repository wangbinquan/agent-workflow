import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createCapabilityTemplateOperations,
  type CapabilityTemplateOperations,
  type CapabilityTemplateResourceAccess,
} from '../application/capability-templates/capabilityTemplateOperations'
import {
  createTemplateUpstreamOperations,
  type TemplateUpstreamOperations,
} from '../application/capability-templates/templateUpstreamStatus'
import { createCapabilityTemplatePersistence } from '../infrastructure/capability-templates/capabilityTemplatePersistence'
import { createTemplateUpstreamPersistence } from '../infrastructure/capability-templates/templateUpstreamPersistence'

// RFC-359 AC-1（plan §5fu）：两个品牌别名退役后，中立名从这里继续对外可见——
// 消费者原来 import 的就是这个模块，改名不该顺带改 import 路径。
export { createCapabilityTemplatePersistence }
export { createPostgresqlCapabilityTemplatePackageMutationOwner } from '../infrastructure/capability-templates/postgresqlCapabilityTemplatePackageMutationOwner'

/**
 * RFC-359：此前是两个**函数体逐字相同**的孪生，唯一差别是形参上 `db` 的声明类型——
 * 而 `createCapabilityTemplatePersistence` 本来就收中立客户端。收成一份（plan §5ds）。
 */
export function composeCapabilityTemplateOperations(input: {
  readonly db: PersistenceDb
  readonly access: CapabilityTemplateResourceAccess
  readonly now?: () => number
}): CapabilityTemplateOperations {
  return createCapabilityTemplateOperations({
    persistence: createCapabilityTemplatePersistence(input.db),
    access: input.access,
    ...(input.now === undefined ? {} : { now: input.now }),
  })
}

/** Reporting what a copy's upstream changed, and taking it over (RFC-309). */
export function composeTemplateUpstreamOperations(db: PersistenceDb): TemplateUpstreamOperations {
  return createTemplateUpstreamOperations(createTemplateUpstreamPersistence(db))
}
