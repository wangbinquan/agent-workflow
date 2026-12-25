import type { EvidenceStagingFactory } from '@/modules/development-automation/public/types'
import type { DevelopmentAdapterContent } from '../../domain/developmentAdapterDefinition'
import type {
  AdapterConfigurationReference,
  ApprovalAdapterEffects,
  PipelineAdapterEffects,
  RequirementAdapterEffects,
} from './developmentAdapterEffects'

/** Composition resolves each freshly published configuration into its owner's reference. */
export interface AdapterConfigurationBinding {
  configurationFor(content: DevelopmentAdapterContent): AdapterConfigurationReference
}
/** Each purpose is chosen whole: its programs and the staging they write into (RFC-739: `staging` for all three). */
export interface RequirementAdapterBinding extends AdapterConfigurationBinding {
  readonly effects: RequirementAdapterEffects
  readonly staging: EvidenceStagingFactory
}
export interface PipelineAdapterBinding extends AdapterConfigurationBinding {
  readonly effects: PipelineAdapterEffects
  /** One staging area per operation. */
  readonly staging: Readonly<Record<'collect' | 'trigger' | 'rerun', EvidenceStagingFactory>>
}
export interface ApprovalAdapterBinding extends AdapterConfigurationBinding {
  readonly effects: ApprovalAdapterEffects
  readonly staging: EvidenceStagingFactory
}
