// Schema-only composition exit for the live registry.
export {
  schemaContribution,
  observationCallModels,
  observationCalls,
  observationPrices,
  observationOperations,
  observationInsightAnalyses,
  capabilityGroups,
} from '../infrastructure/persistence/schema'
// RFC-633: the statistics projection's six tables.
export {
  observationUnits,
  observationUnitFacts,
  observationUnitViewers,
  observationDefinitions,
  observationStatisticJobs,
  observationProjectionState,
} from '../infrastructure/persistence/projectionSchema'
