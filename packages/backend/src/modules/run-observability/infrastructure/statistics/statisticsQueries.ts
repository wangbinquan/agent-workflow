// RFC-633 §8 — the projection's read port in SQL, for both engines.

import type { PersistenceDb } from '@/platform/persistence/persistenceDb'
import type { ProjectionQueries } from '../../application/statistics/projectionQueries'
import type { ProjectionStore } from '../../application/projection/ports'
import { queryGateDetails, queryGateHintFacts } from './gateQueries'
import {
  queryAttributeCounts,
  queryAttributeKeys,
  queryCandidateKeys,
  queryCapabilityGroups,
  queryEndedGateRounds,
  queryInvoked,
  queryNewestUnits,
  queryNote,
  queryResolvedAlerts,
  queryRevisions,
} from './miscQueries'
import { querySamples } from './sampleQueries'
import { queryStageReferences, queryStageTotals } from './stageQueries'

export function createProjectionQueries(
  db: PersistenceDb,
  store: Pick<ProjectionStore, 'definitions'>,
): ProjectionQueries {
  return {
    samples: (query) => querySamples(db, query),
    stageTotals: (input) => queryStageTotals(db, input),
    stageReferences: (scopes) => queryStageReferences(db, scopes),
    gateDetails: (input) => queryGateDetails(db, input),
    gateHintFacts: (scope, asOf, kinds) => queryGateHintFacts(db, scope, asOf, kinds),
    invoked: (input) => queryInvoked(db, input),
    resolvedAlerts: (scope, page) => queryResolvedAlerts(db, scope, page),
    revisions: (scopes) => queryRevisions(db, scopes),
    note: (scope) => queryNote(db, scope),
    newestUnits: (scope, limit) => queryNewestUnits(db, scope, limit),
    capabilityGroups: (scope) => queryCapabilityGroups(db, scope),
    candidateKeys: (input) => queryCandidateKeys(db, input),
    attributeKeys: (scope, kind) => queryAttributeKeys(db, scope, kind),
    definitions: (keys) => store.definitions(keys),
    attributeCounts: (scope, kind) => queryAttributeCounts(db, scope, kind),
    endedGateRounds: (scope) => queryEndedGateRounds(db, scope),
  }
}
