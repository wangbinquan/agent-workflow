import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import {
  createCapabilityTemplateDemoSeedParticipant,
  type CapabilityTemplateDemoSeedParticipant,
} from '../application/capability-templates/demoSeed'
import { createCapabilityTemplateDemoSeedPersistence } from '../infrastructure/capability-templates/demoSeedPersistence'

// RFC-474: the participant's type is offered from `public/types` (its only outside consumer, the demo seed
// orchestrator, takes it there); this entry composes the participant for bootstrap.

/**
 * RFC-359：此前是两个**函数体逐字相同**的孪生，唯一差别是形参上 `db` 的声明类型——
 * 而 `createCapabilityTemplateDemoSeedPersistence` 本来就收中立客户端。收成一份（plan §5ds）。
 */
export function composeCapabilityTemplateDemoSeedParticipant(
  db: PersistenceDb,
): CapabilityTemplateDemoSeedParticipant {
  return createCapabilityTemplateDemoSeedParticipant(
    createCapabilityTemplateDemoSeedPersistence(db),
  )
}
