import type { CapabilityTemplateRecord } from './capabilityTemplatePersistence'

export interface CapabilityTemplateDemoSeedAggregate {
  readonly template: CapabilityTemplateRecord
}
export interface CapabilityTemplateDemoSeedPersistence {
  ensure(aggregate: CapabilityTemplateDemoSeedAggregate): Promise<void>
}
